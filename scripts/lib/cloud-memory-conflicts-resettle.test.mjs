// BRO-8840: saved memory conflict copies must settle on their own and never
// reach the owner's part of the morning digest.
//
// Production history: BRO-7228's archive cleared the report to 0 on
// 2026-11-10, then the same four MEMORY.md copies re-appeared in _conflicts/
// and were reported again on 2026-11-30. The archive skipped any copy whose
// twin already sat in _resolved/, so a re-appeared copy stayed forever and the
// owner saw "4 saved copies need review" with file paths every morning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applySync } = require('./cloud-memory-merge.js');
const { readConflictDigest } = require('./cloud-memory-conflicts.js');

const PROD_NAMES = [
  'MEMORY.cloud-conflict-2026-09-29T18-45-43-335-9.md',
  'MEMORY.cloud-conflict-2026-10-12T10-51-09-599-0.md',
  'MEMORY.cloud-conflict-2026-10-19T03-04-20-322-1.md',
  'MEMORY.cloud-conflict-2026-10-22T22-26-14-556-1.md',
];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-resettle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'memory');
  const dest = path.join(root, 'cloud-memory');
  fs.mkdirSync(path.join(src, '_conflicts', '_resolved'), { recursive: true });
  fs.mkdirSync(dest);
  return { src, dest, conflicts: path.join(src, '_conflicts'), resolved: path.join(src, '_conflicts', '_resolved'),
    args: { src, dest, manifestPath: path.join(root, 'manifest.json') }, reportPath: path.join(dest, 'sync-conflicts.json') };
}

test('re-appeared MEMORY.md copies whose twins are already archived clear on the next sync', t => {
  const f = fixture(t);
  for (const n of PROD_NAMES) {
    fs.writeFileSync(path.join(f.resolved, n), `old index ${n}`);
    fs.writeFileSync(path.join(f.conflicts, n), `old index ${n}`); // came back, identical
  }
  // Production state on 2026-11-30: the committed report lists all four.
  fs.writeFileSync(f.reportPath, JSON.stringify({ version: 1, generatedAt: 'x', conflictCount: 4,
    paths: PROD_NAMES.map(n => `_conflicts/${n}`) }) + '\n');
  applySync(f.args);
  assert.deepEqual(fs.readdirSync(f.conflicts).filter(n => n.endsWith('.md')), []);
  assert.deepEqual(fs.readdirSync(f.resolved).sort(), PROD_NAMES);
  assert.equal(JSON.parse(fs.readFileSync(f.reportPath, 'utf8')).conflictCount, 0);
  assert.equal(readConflictDigest(f.dest), null);
});

test('a re-appeared copy with different text is kept, never lost or overwritten', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.resolved, PROD_NAMES[0]), 'archived text');
  fs.writeFileSync(path.join(f.conflicts, PROD_NAMES[0]), 'different text');
  applySync(f.args);
  assert.equal(fs.readFileSync(path.join(f.resolved, PROD_NAMES[0]), 'utf8'), 'archived text');
  const dup = PROD_NAMES[0].replace(/\.md$/, '.dup-1.md');
  assert.equal(fs.readFileSync(path.join(f.resolved, dup), 'utf8'), 'different text');
  assert.equal(readConflictDigest(f.dest), null);
});

test('a memo copy identical to the live memo needs no review and settles', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.src, 'topic.md'), 'same body');
  fs.writeFileSync(path.join(f.conflicts, 'topic.cloud-conflict-x.md'), 'same body');
  fs.writeFileSync(path.join(f.conflicts, 'other.cloud-conflict-y.md'), 'differs from a missing memo');
  applySync(f.args);
  assert.deepEqual(fs.readdirSync(f.resolved), ['topic.cloud-conflict-x.md']);
  const digest = readConflictDigest(f.dest);
  assert.equal(digest.items.length, 1);
  assert.equal(digest.items[0].title, '_conflicts/other.cloud-conflict-y.md');
});

test('the digest ignores MEMORY.md copies in a report written by an older checkout', t => {
  const f = fixture(t);
  fs.writeFileSync(f.reportPath, JSON.stringify({ version: 1, generatedAt: '2026-11-30T01:25:29.651Z',
    conflictCount: 4, paths: PROD_NAMES.map(n => `_conflicts/${n}`) }) + '\n');
  assert.equal(readConflictDigest(f.dest), null);
});

// Class guard: machinery rows (the automation checking itself) belong in the
// attached technical report, never in the owner's email body. Owner rule
// 2026-09-24 (digest-audience.js). Adding a technical section to the owner
// head should add it here and fail.
test('a copy whose live memo changed after the scan is left for review (re-check before acting)', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.src, 'topic.md'), 'v2 differs');
  fs.writeFileSync(path.join(f.conflicts, 'topic.cloud-conflict-x.md'), 'v1');
  const { archiveIndexConflictCopies } = require('./cloud-memory-conflicts.js');
  assert.deepEqual(archiveIndexConflictCopies({ src: f.src }).archived, []);
  assert.ok(fs.existsSync(path.join(f.conflicts, 'topic.cloud-conflict-x.md')));
});

test('one unreadable copy does not stop the others from settling', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.src, 'weird.md')); // memo path is a directory: EISDIR
  fs.writeFileSync(path.join(f.conflicts, 'weird.cloud-conflict-x.md'), 'x');
  fs.writeFileSync(path.join(f.conflicts, PROD_NAMES[0]), 'index copy');
  const { archiveIndexConflictCopies } = require('./cloud-memory-conflicts.js');
  const r = archiveIndexConflictCopies({ src: f.src });
  assert.deepEqual(r.archived, [PROD_NAMES[0]]);
  assert.equal(r.error, undefined);
});

test('settle errors never publish absolute local paths', t => {
  const f = fixture(t);
  const { publishConflictReport } = require('./cloud-memory-conflicts.js');
  publishConflictReport({ src: f.src, dest: f.dest, settleError: "x: EACCES: permission denied, open '/Volumes/Mac HD/Users/tom/.claude/memory/a.md'" });
  const r = JSON.parse(fs.readFileSync(f.reportPath, 'utf8'));
  assert.doesNotMatch(r.settleError, /Volumes|tom|\.claude/);
});
