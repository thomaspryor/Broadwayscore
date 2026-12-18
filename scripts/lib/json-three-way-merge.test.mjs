// BRO-4688: key-wise 3-way JSON merge used by push-with-retry.sh's autostash restore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeJson } = require('./json-three-way-merge.js');
const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), 'json-three-way-merge.js');

const base = { _meta: { lastUpdated: '2026-10-16T05:00:00.000Z' }, outlets: { nyt: { name: 'NYT', tier: 1 } } };

test('both sides add different outlets: both kept, later lastUpdated wins', () => {
  const ours = { _meta: { lastUpdated: '2026-10-16T06:00:00.000Z' }, outlets: { ...base.outlets, a: { name: 'A' } } };
  const theirs = { _meta: { lastUpdated: '2026-10-16T06:05:00.000Z' }, outlets: { ...base.outlets, b: { name: 'B' } } };
  const r = mergeJson(base, ours, theirs);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.merged.outlets), ['nyt', 'b', 'a']);
  assert.equal(r.merged._meta.lastUpdated, '2026-10-16T06:05:00.000Z');
});

test('a stale snapshot never reverts an upstream edit of a shared entry', () => {
  const ours = { ...base, outlets: { ...base.outlets, a: { name: 'A' } } };
  const theirs = { ...base, outlets: { nyt: { name: 'NYT', tier: 2 } } };
  const r = mergeJson(base, ours, theirs);
  assert.equal(r.ok, true);
  assert.equal(r.merged.outlets.nyt.tier, 2);
  assert.ok(r.merged.outlets.a);
});

test('one-sided deletes apply; untouched keys survive', () => {
  const b = { q: [1], keep: 1, gone: 2 };
  assert.deepEqual(mergeJson(b, { q: [1], keep: 1 }, { q: [1, 2], keep: 1, gone: 2 }).merged, { q: [1, 2], keep: 1 });
});

test('the same value changed differently on both sides is a conflict', () => {
  const ours = { outlets: { nyt: { name: 'NYT', tier: 3 } } };
  const theirs = { outlets: { nyt: { name: 'NYT', tier: 2 } } };
  assert.equal(mergeJson(base, ours, theirs).ok, false);
});

test('arrays are atomic: both sides appending to the same array conflicts', () => {
  assert.equal(mergeJson([{ k: 'a' }], [{ k: 'a' }, { k: 'c' }], [{ k: 'a' }, { k: 'b' }]).ok, false);
  assert.equal(mergeJson({ q: [1] }, { q: [1, 3] }, { q: [1, 2] }).ok, false);
});

test('non-timestamp strings changed on both sides conflict', () => {
  assert.equal(mergeJson({ s: 'x' }, { s: 'y' }, { s: 'z' }).ok, false);
});

test('CLI writes theirs layout and exits 0; exits 1 on conflict without writing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j3w-'));
  const w = (n, v, indent, nl) => { fs.writeFileSync(path.join(dir, n), JSON.stringify(v, null, indent) + (nl ? '\n' : '')); return path.join(dir, n); };
  const out = path.join(dir, 'out');
  execFileSync('node', [CLI, w('b', { a: 1 }, 2, false), w('o', { a: 1, o: 1 }, 2, false), w('t', { a: 1, t: 1 }, 4, true), out]);
  assert.equal(fs.readFileSync(out, 'utf8'), JSON.stringify({ a: 1, t: 1, o: 1 }, null, 4) + '\n');
  const out2 = path.join(dir, 'out2');
  assert.throws(() => execFileSync('node', [CLI, w('b2', { a: 1 }), w('o2', { a: 2 }), w('t2', { a: 3 }), out2], { stdio: 'ignore' }));
  assert.equal(fs.existsSync(out2), false);
  // no base file: both-added keys still merge
  execFileSync('node', [CLI, path.join(dir, 'missing'), w('o3', { o: 1 }, 2, true), w('t3', { t: 1 }, 2, true), out]);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { t: 1, o: 1 });
});

test('CLI refuses files that would not round-trip byte-identically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j3w-'));
  const w = (n, text) => { fs.writeFileSync(path.join(dir, n), text); return path.join(dir, n); };
  const out = path.join(dir, 'out');
  const b = w('b', '{\n  "a": 1\n}\n');
  const o = w('o', '{\n  "a": 1,\n  "o": 1\n}\n');
  for (const t of ['{\r\n  "a": 1,\r\n  "t": 1\r\n}\r\n', '{\n  "a": 1, "t": 1\n}\n', '{\n  "a": 1,\n  "t": 12345678901234567890\n}\n']) {
    assert.throws(() => execFileSync('node', [CLI, b, o, w('t', t), out], { stdio: 'ignore' }));
    assert.equal(fs.existsSync(out), false);
  }
});

test('a literal __proto__ key survives as a key', () => {
  const r = mergeJson({}, JSON.parse('{"__proto__": {"x": 1}}'), { t: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.merged), ['t', '__proto__']);
  assert.equal(JSON.stringify(r.merged), '{"t":1,"__proto__":{"x":1}}');
});

test('append-only arrays: both sides appended -> union, theirs first', () => {
  const r = mergeJson([{ id: 1 }], [{ id: 1 }, { id: 2 }], [{ id: 1 }, { id: 3 }], { appendArrays: true });
  assert.equal(mergeJson([{ id: 1 }], [{ id: 1 }, { id: 2 }], [{ id: 1 }, { id: 3 }]).ok, false); // opt-in only
  assert.equal(r.ok, true);
  assert.deepEqual(r.merged, [{ id: 1 }, { id: 3 }, { id: 2 }]);
  // same row appended on both sides is not duplicated
  assert.deepEqual(mergeJson([], [{ id: 2 }], [{ id: 2 }, { id: 3 }], { appendArrays: true }).merged, [{ id: 2 }, { id: 3 }]);
});

test('arrays that are wholesale rewrites still conflict', () => {
  assert.equal(mergeJson([1, 2, 3], [7, 8, 9], [1, 2, 3, 5], { appendArrays: true }).ok, false);
  assert.equal(mergeJson([1, 2], [8, 9], [1, 2, 5], { appendArrays: true }).ok, false);
});

// BRO-9564: a log row dropped from the middle (rebase-resolved commit) or rewritten in
// place is not "base tail + new rows", which used to conflict the whole file
// (autostash-conflict rows for llm-scoring-runs / url-mismatch-suspects).
test('append log: ours rewrote or dropped one row and added another -> union, nothing of theirs lost', () => {
  const baseRows = Array.from({ length: 20 }, (_, i) => ({ id: i }));
  const ours = [...baseRows.slice(0, 10), ...baseRows.slice(11), { id: 'ours-new' }];
  const theirs = [...baseRows, { id: 'theirs-new' }];
  const r = mergeJson(baseRows, ours, theirs, { appendArrays: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.merged, [...theirs, { id: 'ours-new' }]);
  const rewritten = mergeJson([1, 2], [1, 9], [1, 2, 5], { appendArrays: true });
  assert.equal(rewritten.ok, true);
  assert.deepEqual(rewritten.merged, [1, 2, 5, 9]);
});

test('capped log: real appendRunSummary on both sides at the cap keeps both new rows', async () => {
  const { createRequire } = await import('node:module');
  const { appendRunSummary } = createRequire(import.meta.url)('./llm-scoring-cost-recording.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j3w-cap-'));
  const row = (i) => ({ startedAt: new Date(2020, 0, 1, i).toISOString(), completedAt: new Date(2020, 0, 1, i).toISOString(), runId: String(i) });
  const mk = (n, extra) => { const f = path.join(dir, n); fs.writeFileSync(f, JSON.stringify(Array.from({ length: 100 }, (_, i) => row(i)), null, 2) + '\n'); appendRunSummary(row(extra), { runsLogPath: f }); return JSON.parse(fs.readFileSync(f, 'utf8')); };
  const base = Array.from({ length: 100 }, (_, i) => row(i));
  const o = mk('o', 500), t = mk('t', 600);
  assert.equal(o.length, 100); assert.equal(o[0].runId, '1');
  const r = mergeJson(base, o, t, { appendArrays: true });
  assert.equal(r.ok, true);
  const ids = r.merged.map((x) => x.runId);
  assert.ok(ids.includes('500') && ids.includes('600'));
});

test('row-set fallback applies to a top-level log array only, never an array nested in an object (BRO-9564)', () => {
  const rows = Array.from({ length: 20 }, (_, i) => i);
  const wrap = (a) => ({ log: a });
  const r = mergeJson(wrap(rows), wrap([...rows.slice(0, 5), ...rows.slice(6), 99]), wrap([...rows, 100]), { appendArrays: true });
  assert.equal(r.ok, false);
});

test('row-set fallback also refuses when THEIRS wholesale-rewrote the log (BRO-9564)', () => {
  const rows = Array.from({ length: 20 }, (_, i) => i);
  assert.equal(mergeJson(rows, [...rows, 50], [100, 101, 102], { appendArrays: true }).ok, false);
});
