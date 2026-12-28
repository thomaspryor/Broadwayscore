// BRO-10105: a recent visual hold in a shallow checkout deepens main by date; that fetch hit the 110 s bound four
// times (BRO-9949, BRO-9241), so the owner's yes was never recorded. The deepen is now blobless (107 s -> 4 s), and a
// fetch that still times out is settled through GitHub: landed => Void, not landed or unknown => refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const roa = require('../../scripts/record-owner-answer.js');
const { changeOnMain } = require('../../scripts/lib/visual-approval.js');

const HOLD = 'visual-hold/bro-1';
const BLOB_A = 'a'.repeat(40);
const BLOB_B = 'b'.repeat(40);
const issue = () => ({
  identifier: 'BRO-1', createdAt: new Date(Date.now() - 3600 * 1000).toISOString(), comments: { nodes: [] },
  description: `DECISION NEEDED: Does it look right?\nOption A — Approve: ships / none\nOption B — Reject: nothing / none\nVISUAL-APPROVAL: patch=0123456789abcdef0123456789abcdef01234567 verdict=0123456789abcdef hold=${HOLD}`,
});
const timeout = () => Object.assign(new Error('git fetch timed out after 110s and was stopped'), { timedOut: true });

// The by-date deepen times out; every other network call works. ls-tree answers main's blob for src/p.tsx.
function setup({ shallow = true, mainBlob = BLOB_A, holdExists = true, failOn = (a) => a.some((x) => String(x).startsWith('--shallow-since')) || (!shallow && a[0] === 'fetch') } = {}) {
  const fetches = [];
  const git = (args) => {
    if (args[0] === 'rev-parse') return String(shallow);
    if (args.includes('ls-tree')) return `100644 blob ${mainBlob}\tsrc/p.tsx\0`;
    return '';
  };
  const netGit = async (args) => {
    if (args[0] === 'ls-remote') return holdExists ? `deadbeef\trefs/heads/${HOLD}` : '';
    fetches.push(args);
    if (failOn(args)) throw timeout();
    return '';
  };
  return { git, netGit, fetches, changeOnMain: () => { throw new Error('local proof must not run after a timeout'); }, landedSameChange: () => false };
}
const compare = async () => ({ ahead_by: 1, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB_A }] });

test('timed-out fetch, change is on main => Void', async () => {
  const r = await roa.decide(issue(), 'void', 'ok', { ...setup(), githubApi: compare });
  assert.equal(r.error, undefined);
  assert.equal(r.choiceKey, 'void');
});

test('timed-out fetch, change not on main => refused, and never told to ship the hold again', async () => {
  const r = await roa.decide(issue(), 'void', 'yes', { ...setup({ mainBlob: BLOB_B }), githubApi: compare });
  assert.match(r.error, /could not check the held change/);
  assert.match(r.error, /cannot confirm/);
  assert.doesNotMatch(r.error, /git push origin FETCH_HEAD/);
});

test('timed-out fetch, GitHub cannot tell => refused', async () => {
  const r = await roa.decide(issue(), 'void', 'ok', { ...setup(), githubApi: async () => { throw new Error('HTTP 502'); } });
  assert.match(r.error, /HTTP 502/);
});

test('the deepen is blobless (the 107 s fetch was file contents)', async () => {
  const s = setup();
  await roa.voidFacts(issue(), 'ok', { ...s, githubApi: compare });
  const deepen = s.fetches.find((a) => a.some((x) => String(x).startsWith('--shallow-since')));
  assert.ok(deepen.includes('--filter=blob:none'), deepen.join(' '));
});

test('a full clone that times out is refused: no API fallback, no depth fetch into it', async () => {
  const s = setup({ shallow: false });
  const facts = await roa.voidFacts(issue(), 'ok', { ...s, githubApi: async () => { throw new Error('not used'); } });
  assert.match(facts.error, /timed out/);
  assert.equal(s.fetches.length, 1);
});

test('a non-timeout fetch failure is still refused without asking GitHub', async () => {
  const s = setup({ failOn: () => false });
  const netGit = async (a) => { if (a[0] === 'fetch') throw new Error('git fetch failed (exit 128)'); return s.netGit(a); };
  const facts = await roa.voidFacts(issue(), 'ok', { ...s, netGit, githubApi: async () => { throw new Error('not used'); } });
  assert.match(facts.error, /exit 128/);
});

test('approve: a timed-out fetch takes the signed-patch-bound read', async () => {
  const base = 'c'.repeat(40);
  const api = async () => ({ ahead_by: 1, merge_base_commit: { sha: base }, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB_A }] });
  const ok = await roa.decide(issue(), 'approve', '', { ...setup(), githubApi: api, patchIdOfDiff: () => '0123456789abcdef0123456789abcdef01234567' });
  assert.equal(ok.choiceKey, 'void');
  const other = await roa.decide(issue(), 'approve', '', { ...setup(), githubApi: api, patchIdOfDiff: () => 'd'.repeat(40) });
  assert.match(other.error, /cannot confirm/);
});

test('hold gone, owner said yes, deepen times out => GitHub commit search decides', async () => {
  const found = await roa.voidFacts(issue(), 'Yes', { ...setup({ holdExists: false }), githubApi: async () => ({ items: [{ commit: { message: 'BRO-1: ship it' } }] }) });
  assert.equal(found.holdSettled, true);
  const none = await roa.voidFacts(issue(), 'Yes', { ...setup({ holdExists: false }), githubApi: async () => ({ items: [] }) });
  assert.deepEqual([none.holdSettled, none.holdGone], [false, true]);
});

// A real blobless clone whose remote has gone: the proof cannot download the file it needs, which is not a "no".
test('blobless checkout that cannot download a file => changeOnMain throws instead of answering "not on main"', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'roa-blobless-'));
  try {
    const src = path.join(root, 'src');
    const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['init', '-q', '-b', 'main', src]);
    g(src, 'config', 'uploadpack.allowFilter', 'true');
    const put = (text, msg) => { writeFileSync(path.join(src, 'f.txt'), text); g(src, 'add', 'f.txt'); g(src, 'commit', '-qm', msg); };
    put('one\n', 'base');
    g(src, 'checkout', '-qb', 'hold'); put('two\n', 'held');
    g(src, 'checkout', '-q', 'main'); put('three\n', 'later');
    const clone = path.join(root, 'clone');
    execFileSync('git', ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${src}`, clone], { stdio: 'ignore' });
    // The hold's side of the diff is downloaded; main's copy of the file is not.
    g(clone, 'diff', 'origin/main...origin/hold');
    rmSync(src, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    assert.throws(() => changeOnMain('origin/hold', clone));
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
