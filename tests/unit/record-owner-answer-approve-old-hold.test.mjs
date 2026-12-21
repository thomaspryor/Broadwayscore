// BRO-9473: an owner approve on a visual hold forked before the shallow window must not die with
// "could not check the held change against main (git diff origin/main...origin/<hold>)".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const roa = require('../../scripts/record-owner-answer.js');

const HOLD = 'visual-hold/bro-1';
const PATCH = '0123456789abcdef0123456789abcdef01234567';
const BASE = 'c'.repeat(40);
const BLOB = 'a'.repeat(40);
const issue = { identifier: 'BRO-1', createdAt: new Date(Date.now() - 3600e3).toISOString(), comments: { nodes: [] },
  description: `VISUAL-APPROVAL: patch=${PATCH} verdict=0123456789abcdef hold=${HOLD}` };
const noBase = () => { const e = new Error('Command failed: git diff --binary origin/main...origin/' + HOLD); e.stderr = 'fatal: origin/main...origin/hold: no merge base'; throw e; };

function deps({ id = PATCH, mainBlob = BLOB, compare } = {}) {
  const calls = [];
  const git = (args) => { calls.push(args);
    if (args[0] === 'rev-parse') return 'true';
    if (args[0] === 'ls-remote') return `deadbeef\trefs/heads/${HOLD}`;
    if (args[0] === 'merge-base') throw new Error('no merge base');
    if (args.includes('ls-tree')) return mainBlob ? `100644 blob ${mainBlob}\tsrc/p.tsx\0` : '';
    return 'DIFF'; };
  return { calls, git, changeOnMain: noBase, landedSameChange: () => false, patchIdOfDiff: () => id,
    githubApi: async () => compare || { ahead_by: 1, merge_base_commit: { sha: BASE }, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB }] } };
}

test('approve, no merge base, hold bound to signed patch and on main => settled (no error)', async () => {
  const d = deps();
  const facts = await roa.voidFacts(issue, 'yes', { ...d, forceAffirmative: true });
  assert.equal(facts.error, undefined);
  assert.equal(facts.holdSettled, true);
  assert.ok(d.calls.some((a) => a[0] === 'diff' && a.includes('refs/remotes/void-check/base')), 'two-tree diff against fetched merge base');
});

test('approve, no merge base, not on main => holdSettled false (actionable refusal, not a git error)', async () => {
  const facts = await roa.voidFacts(issue, 'yes', { ...deps({ mainBlob: 'b'.repeat(40) }), forceAffirmative: true });
  assert.equal(facts.error, undefined);
  assert.equal(facts.holdSettled, false);
});

test('approve, no merge base, hold NOT the signed patch => never settled', async () => {
  const facts = await roa.voidFacts(issue, 'yes', { ...deps({ id: 'f'.repeat(40) }), forceAffirmative: true });
  assert.equal(facts.holdSettled, false);
});

test('approve, no merge base, compare gives no merge base => fails closed with an error', async () => {
  const facts = await roa.voidFacts(issue, 'yes', { ...deps({ compare: { ahead_by: 1, files: [] } }), forceAffirmative: true });
  assert.match(facts.error, /no merge base/);
});

test('non-approve path unchanged: other errors still propagate as error', async () => {
  const d = deps(); d.changeOnMain = () => { throw new Error('boom'); };
  const facts = await roa.voidFacts(issue, 'yes', { ...d, forceAffirmative: true });
  assert.match(facts.error, /boom/);
});

test('a failing fetch of the merge base is not settled (no wrong true, no throw)', async () => {
  const d = deps();
  const facts = await roa.voidFacts(issue, 'yes', { ...d, forceAffirmative: true,
    netGit: async (a) => { if (a.some((x) => String(x).includes('void-check/base'))) throw new Error('not our ref'); return d.git(a); } });
  assert.equal(facts.holdSettled, false);
});

test('old ask + approve goes through the signed-patch binding, not the unbound compare', async () => {
  const d = deps({ id: 'f'.repeat(40) }); // diff is not the signed patch, but compare alone would say settled
  const old = { ...issue, createdAt: new Date(Date.now() - 5 * 86400e3).toISOString() };
  const facts = await roa.voidFacts(old, 'yes', { ...d, forceAffirmative: true });
  assert.equal(facts.holdSettled, false);
});

test('real git: two-tree diff from the merge base hashes to the same patch-id as main...hold', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs'); const path = await import('node:path');
  const va = require('../../scripts/lib/visual-approval.js');
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'roa-');
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n'); g('add', '.'); g('commit', '-qm', 'base');
  const base = g('rev-parse', 'HEAD');
  g('checkout', '-qb', 'hold'); fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n'); g('commit', '-qam', 'hold');
  g('checkout', '-q', 'main'); fs.writeFileSync(path.join(dir, 'b.txt'), 'x\n'); g('add', '.'); g('commit', '-qm', 'main moves');
  const viaMain = va.patchId('main', 'hold', dir);
  const viaBase = va.patchIdOfDiff(va.git(['diff', '--binary', base, 'hold'], { cwd: dir }), dir);
  assert.ok(viaMain); assert.equal(viaBase, viaMain);
});
