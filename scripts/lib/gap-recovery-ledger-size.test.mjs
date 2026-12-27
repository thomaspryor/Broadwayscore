// BRO-10090: the published gap-recovery ledger stays far below GitHub's 100 MiB
// push limit, and splitting it changes no decision derived from its rows.
// Run: node --test scripts/lib/gap-recovery-ledger-size.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const A = require('./gap-recovery-archive.js');
const L = require('./gap-recovery-ledger.js');
const P = require('./gap-recovery-publish.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REL = A.ATTEMPTS_REL;
const DIR = A.archiveDirOf(REL);
const LIMITS = { maxBytes: 6000, keepBytes: 2500, shardBytes: 4000 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-size-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
let n = 0;
const scratch = () => { const d = path.join(tmp, String(n++)); fs.mkdirSync(d); return d; };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const START = Date.parse('2026-11-09T00:00:00Z');
const at = (h) => new Date(START + h * 3600000).toISOString();
/** A mixed history over 5 reviews: evidence, stamps, landings, reopens, probes. */
function history(count = 60) {
  const outcomes = ['no_evidence', 'rejected', 'non_evidence', 'pending_push', 'recovered', 'reopened', 'auth_failed'];
  const strategies = ['REFETCH_FREE', 'PAID_FETCH', 'URL_FIND', 'ARCHIVE', 'URL_FIND_PROBE'];
  const outcomeOf = (i) => (i >= count - 2 ? 'pending_push' : i % 5 > 1 && outcomes[(i * 5) % 7] === 'reopened' ? 'rejected' : outcomes[(i * 5) % 7]);
  return Array.from({ length: count }, (_, i) => JSON.stringify(L.makeRow({
    ts: at(i - (i % 4 === 3 ? 1 : 0)), // every fourth row shares the previous row's ts
    seq: i + 1, reviewKey: `s-2026/r${i % 5}.json`, gapClass: 'STUB', strategy: strategies[i % 4 === 3 ? 0 : (i * 3) % 5],
    outcome: outcomeOf(i), reason: outcomeOf(i) === 'reopened' ? 'recovered_text_lost' : 'fetch_error',
    url: `https://x.test/${i % 5}`, bytesAfter: 900 + i, retryAfter: i % 6 ? null : at(i + 72), abandoned: i % 23 === 0, runId: `run-${i}`,
    detail: { policy: 2, methods: { SERP: 'error' }, foundUnreadable: [] },
  })));
}
/** Everything the engine derives from the rows. */
function derived(rows, nowMs) {
  const index = L.indexRows(rows);
  const states = {};
  for (const [key, list] of index) for (const s of new Set(list.map((r) => r.strategy))) states[`${key}|${s}`] = L.strategyState(index, key, s);
  return { index: Object.fromEntries([...index].sort(([a], [b]) => (a < b ? -1 : 1))), states: Object.fromEntries(Object.entries(states).sort()), pending: [...L.pendingPushInfo(rows)].sort(), today: L.acceptedToday(rows, nowMs) };
}
function writeLedger(dir, active, shards) {
  const file = path.join(dir, 'gap-recovery-attempts.jsonl');
  fs.writeFileSync(file, A.joinLines(active));
  if (shards.length) fs.mkdirSync(A.archiveDirOf(file), { recursive: true });
  for (const s of shards) fs.writeFileSync(path.join(A.archiveDirOf(file), s.name), s.text);
  return file;
}
function remote(files) {
  const root = scratch();
  const bare = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  const work = path.join(root, 'work');
  git(root, 'clone', '-q', bare, work);
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.hooksPath', '/dev/null']]) git(work, 'config', k, v);
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true }); fs.writeFileSync(path.join(work, rel), text); }
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'init'); git(work, 'push', '-q', 'origin', 'HEAD:main');
  const local = path.join(root, 'state.jsonl');
  return {
    root, bare, work, local,
    publish: (o = {}) => P.publishLedgers({ repoDir: work, files: [{ rel: REL, localPath: local }], message: 'm', attempts: 1, archiveLimits: LIMITS, ...o }),
    active: () => git(bare, 'show', `main:${REL}`),
    shards: () => git(bare, 'ls-tree', '--name-only', 'main', `${DIR}/`).split('\n').filter(Boolean),
    all() { return [this.active(), ...this.shards().map((s) => git(bare, 'show', `main:${s}`))].flatMap(A.splitLines); },
  };
}
const oldUnionPublish = (originText, localText) => P.unionLines(originText, localText).text; // what a checkout from before BRO-10090 writes

test('split: nothing moves under the limit; over it every row lands in exactly one place and both sides fit', () => {
  const lines = history();
  assert.deepEqual(A.splitForArchive(lines, { ...LIMITS, maxBytes: 1e9 }), { active: lines, shards: [] });
  const { active, shards } = A.splitForArchive(lines, LIMITS);
  assert.ok(shards.length > 1 && active.length > 0);
  assert.deepEqual([...active, ...shards.flatMap((s) => A.splitLines(s.text))].sort(), [...lines].sort());
  assert.ok(Buffer.byteLength(A.joinLines(active)) <= LIMITS.keepBytes);
  for (const s of shards) { assert.ok(Buffer.byteLength(s.text) <= LIMITS.shardBytes); assert.match(s.name, /^\d{8}T\d{6}Z-\d{8}T\d{6}Z-[0-9a-f]{8}\.jsonl$/); }
  const newestArchived = Math.max(...shards.flatMap((s) => A.splitLines(s.text)).map((l) => Date.parse(JSON.parse(l).ts)));
  assert.ok(active.every((l) => Date.parse(JSON.parse(l).ts) >= newestArchived));
});

test('split: a row with no ts counts as oldest and is kept in a shard, not lost', () => {
  const undated = JSON.stringify({ reviewKey: 's-2026/u.json', outcome: 'no_evidence' });
  const { shards } = A.splitForArchive([...history(), undated], LIMITS);
  assert.match(shards[0].name, /^undated-/);
  assert.equal(A.splitLines(shards[0].text)[0], undated);
});

test('readRows: a split ledger derives the same state as the whole one, wherever the cut falls (same-ts rows included)', () => {
  const lines = history();
  const nowMs = START + 59 * 3600000;
  const whole = derived(L.readRows(writeLedger(scratch(), lines, [])), nowMs);
  assert.ok(whole.pending.length && whole.today && Object.values(whole.states).some((s) => s.evidenceAttempts > 1), 'fixture exercises the state');
  for (let keepBytes = 500; keepBytes < 6000; keepBytes += 450) {
    const { active, shards } = A.splitForArchive(lines, { ...LIMITS, keepBytes });
    assert.deepEqual(derived(L.readRows(writeLedger(scratch(), active, shards)), nowMs), whole, `keepBytes ${keepBytes}`);
  }
  // Archived rows back in the file (an older checkout republished it) are still one attempt each.
  assert.deepEqual(derived(L.readRows(writeLedger(scratch(), lines, A.splitForArchive(lines, LIMITS).shards)), nowMs), whole);
});

test('readRows: an unreadable shard throws, never a partial history', () => {
  const lines = history();
  const { active, shards } = A.splitForArchive(lines, LIMITS);
  const file = writeLedger(scratch(), active, shards);
  fs.rmSync(path.join(A.archiveDirOf(file), shards[0].name));
  fs.mkdirSync(path.join(A.archiveDirOf(file), shards[0].name));
  assert.throws(() => L.readRows(file), /EISDIR/);
  const cut = writeLedger(scratch(), active, [{ ...shards[0], text: shards[0].text.slice(0, -200) }]);
  assert.throws(() => L.readRows(cut), /does not match its content hash/);
  const dir = scratch();
  assert.throws(() => L.readRows(dir), /EISDIR/, 'an unreadable active file is not "no attempts yet"');
  assert.deepEqual(L.readRows(path.join(dir, 'none.jsonl')), []);
});

test('stuck-push count: a landing in the same ms as its pending_push wins, whichever shard it is in', () => {
  const N = require('./gap-recovery-nightly.js');
  const row = (outcome, seq) => L.makeRow({ ts: at(0), seq, reviewKey: 's-2026/r.json', strategy: 'REFETCH_FREE', outcome });
  const rows = [row('pending_push', 1), row('recovered', 2)];
  assert.deepEqual(N.pendingStuckKeys(rows, START + 99 * 3600000), []);
  assert.deepEqual(N.pendingStuckKeys([...rows].reverse(), START + 99 * 3600000), []);
  assert.deepEqual(N.pendingStuckKeys(rows.slice(0, 1), START + 99 * 3600000), ['s-2026/r.json']);
});

test('publish: archives with zero new rows, then stays quiet; the full local ledger never brings rows back', () => {
  const lines = history();
  const r = remote({ [REL]: A.joinLines(lines) });
  fs.writeFileSync(r.local, A.joinLines(lines));
  const first = r.publish();
  assert.equal(first.pushed, true);
  assert.equal(first.added[REL], 0);
  assert.ok(Buffer.byteLength(r.active()) <= LIMITS.keepBytes);
  assert.deepEqual(r.all().sort(), [...lines].sort());
  assert.equal(r.publish().upToDate, true);
  const fresh = JSON.stringify(L.makeRow({ ts: at(100), seq: 999, reviewKey: 's-2026/new.json', outcome: 'no_evidence' }));
  fs.appendFileSync(r.local, `${fresh}\n`);
  assert.equal(r.publish().added[REL], 1);
  assert.deepEqual(r.all().sort(), [...lines, fresh].sort());
});

test('publish: an older checkout that put every row back is undone by the next publish', () => {
  const lines = history();
  const r = remote({ [REL]: A.joinLines(lines) });
  fs.writeFileSync(r.local, A.joinLines(lines));
  r.publish();
  const shards = r.shards();
  git(r.work, 'pull', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(r.work, REL), oldUnionPublish(r.active(), A.joinLines(lines)));
  git(r.work, 'commit', '-qam', 'old publisher'); git(r.work, 'push', '-q', 'origin', 'HEAD:main');
  assert.equal(A.splitLines(r.active()).length, lines.length);
  r.publish();
  assert.deepEqual(r.shards(), shards, 'no duplicate shard');
  assert.deepEqual(r.all().sort(), [...lines].sort());
});

test('publish: a push rejected because another publisher archived first recomputes on the new tip', () => {
  const lines = history();
  const r = remote({ [REL]: A.joinLines(lines) });
  fs.writeFileSync(r.local, A.joinLines(lines));
  const other = path.join(r.root, 'other');
  git(r.root, 'clone', '-q', r.bare, other);
  // Our first push finds the other publisher's commit already on main.
  const flag = path.join(r.root, 'raced');
  const hooks = path.join(r.root, 'hooks');
  fs.mkdirSync(hooks);
  const script = `const fs=require('fs');if(!fs.existsSync(${JSON.stringify(flag)})){fs.writeFileSync(${JSON.stringify(flag)},'');for(const k of Object.keys(process.env))if(k.startsWith('GIT_'))delete process.env[k];` +
    `const cp=require('child_process');for(const [k,v] of [['user.email','t@t'],['user.name','t'],['core.hooksPath','/dev/null']])cp.execFileSync('git',['config',k,v],{cwd:${JSON.stringify(other)}});` +
    `require(${JSON.stringify(path.join(ROOT, 'scripts/lib/gap-recovery-publish.js'))}).publishLedgers({repoDir:${JSON.stringify(other)},files:[{rel:${JSON.stringify(REL)},localPath:${JSON.stringify(r.local)}}],message:'other',archiveLimits:${JSON.stringify(LIMITS)}});}`;
  fs.writeFileSync(path.join(r.root, 'race.cjs'), script);
  fs.writeFileSync(path.join(hooks, 'pre-push'), `#!/bin/sh\ncat >/dev/null\nexec "${process.execPath}" "${path.join(r.root, 'race.cjs')}"\n`, { mode: 0o755 });
  git(r.work, 'config', 'core.hooksPath', hooks);
  const fresh = JSON.stringify(L.makeRow({ ts: at(100), seq: 999, reviewKey: 's-2026/new.json', outcome: 'no_evidence' }));
  const mine = path.join(r.root, 'mine.jsonl');
  fs.writeFileSync(mine, A.joinLines([...lines, fresh]));
  const res = r.publish({ files: [{ rel: REL, localPath: mine }], attempts: 3 });
  assert.ok(fs.existsSync(flag) && res.attempts > 1, 'the race happened');
  assert.deepEqual(r.all().sort(), [...lines, fresh].sort());
  assert.equal(git(r.bare, 'log', '--format=%s', 'main').trim().split('\n').includes('other'), true);
});

test('publish and seed: a failed git read throws; origin and the local ledger are left alone', () => {
  const lines = history();
  const r = remote({ [REL]: A.joinLines(lines) });
  fs.writeFileSync(r.local, A.joinLines(lines.slice(0, 2)));
  const blob = git(r.work, 'rev-parse', `HEAD:${REL}`).trim();
  const obj = path.join(r.work, '.git/objects', blob.slice(0, 2), blob.slice(2));
  fs.chmodSync(obj, 0o644); fs.writeFileSync(obj, 'corrupt');
  assert.throws(() => r.publish(), /not published after 1 attempts/);
  assert.equal(r.active(), A.joinLines(lines));
  const before = fs.readFileSync(r.local, 'utf8');
  assert.throws(() => P.seedStateFile({ repoDir: r.work, rel: REL, localPath: r.local }));
  assert.equal(fs.readFileSync(r.local, 'utf8'), before);
});

test('seed: a fresh machine gets the archived rows too', () => {
  const lines = history();
  const r = remote({ [REL]: A.joinLines(lines) });
  fs.writeFileSync(r.local, '');
  r.publish();
  git(r.work, 'fetch', '-q', 'origin');
  const seeded = path.join(r.root, 'fresh', 'attempts.jsonl');
  assert.equal(P.seedStateFile({ repoDir: r.work, rel: REL, localPath: seeded }), lines.length);
  assert.deepEqual(A.splitLines(fs.readFileSync(seeded, 'utf8')).sort(), [...lines].sort());
});

test('limits leave room for a big day under the 100 MiB push limit', () => {
  assert.ok(A.ACTIVE_KEEP_BYTES < A.ACTIVE_MAX_BYTES);
  assert.ok(Math.max(A.ACTIVE_MAX_BYTES, A.SHARD_MAX_BYTES) <= 40e6);
});

// A raw parse of the ledger sees only the rows not archived yet and reads the rest as "never tried".
test('no script parses the ledger file itself: every reader goes through readRows', () => {
  const NAMES = /ledgerPathDefault\(|stateLedgerPath\(|gap-recovery-attempts\.jsonl|gap-recovery\/attempts\.jsonl|'attempts\.jsonl'/;
  const rawReads = (src) => [...src.matchAll(/(?:const|let|var)\s+(\w+)\s*=([^\n]*)/g)].filter((m) => NAMES.test(m[2]) && !m[2].includes('publishLedgers(')).map((m) => m[1])
    .filter((v) => new RegExp(`\\b(?!readRows\\b)(?:read\\w*|createReadStream)\\(\\s*${v}\\b`).test(src))
    .concat(/(?:readFileSync|createReadStream)\([^\n]*(?:ledgerPathDefault\(|gap-recovery-attempts\.jsonl)/.test(src) ? ['inline'] : []);
  assert.deepEqual(rawReads("const x = path.join(R, 'gap-recovery-attempts.jsonl');\nfs.readFileSync(x, 'utf8')"), ['x'], 'the scan catches a raw read');
  assert.deepEqual(rawReads("const x = arg('l') || path.join(STATE, 'attempts.jsonl');\nreadJsonl(x)"), ['x'], 'and one through a helper');
  assert.deepEqual(rawReads("const x = L.ledgerPathDefault();\nL.readRows(x)"), []);
  const files = fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true }).map(String)
    .filter((f) => /\.(js|mjs|ts)$/.test(f) && !f.includes('node_modules') && path.basename(f) !== 'gap-recovery-ledger-size.test.mjs');
  assert.ok(files.length > 500);
  const bad = files.flatMap((f) => { const src = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'); return NAMES.test(src) ? rawReads(src).map((v) => `${f}: ${v}`) : []; });
  assert.deepEqual(bad, []);
});

test('the committed ledger files are each well under the push limit', () => {
  const file = path.join(ROOT, REL);
  const dir = A.archiveDirOf(file);
  const shards = fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => path.join(dir, f)) : []; // absent in a slim worktree
  // 75 MB, not the 20 MB archive limit: an older checkout may put archived rows back until the next publish.
  if (fs.existsSync(file)) assert.ok(fs.statSync(file).size < 75e6, 'the active ledger is not being archived');
  for (const f of shards) assert.ok(fs.statSync(f).size <= A.SHARD_MAX_BYTES, `${path.basename(f)} is over the shard size`);
});
