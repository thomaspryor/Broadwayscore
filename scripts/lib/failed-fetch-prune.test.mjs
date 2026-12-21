import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { splitSupersededFailures, writeLedgerAtomic } = require('./failed-fetch-prune.js');
import fs from 'node:fs';
import path from 'node:path';

const reviews = {
  'a/x.json': { contentTier: 'complete', url: 'https://ex.com/r', textFetchedAt: '2026-12-10T00:00:00Z' },
  'a/y.json': { contentTier: 'truncated', url: 'https://ex.com/r', textFetchedAt: '2026-12-10T00:00:00Z' },
  'a/z.json': { contentTier: 'complete', url: 'https://ex.com/r', textFetchedAt: '2026-11-01T00:00:00Z' },
  'a/n.json': { contentTier: 'complete' },
};
const read = (id) => reviews[id] || null;
const row = (reviewId, lastFailedAt = '2026-12-01T00:00:00Z') => ({ reviewId, url: 'https://ex.com/r', lastFailedAt, failureCount: 3 });

test('drops only complete files fetched after the last failure', () => {
  const { kept, removed } = splitSupersededFailures([row('a/x.json'), row('a/y.json'), row('a/z.json')], read);
  assert.deepEqual(removed.map((e) => e.reviewId), ['a/x.json']);
  assert.deepEqual(kept.map((e) => e.reviewId), ['a/y.json', 'a/z.json']);
});

test('keeps rows with a missing file, missing timestamps or no reviewId', () => {
  const rows = [row('a/gone.json'), row('a/n.json'), { lastFailedAt: '2026-12-01T00:00:00Z' }, row('a/x.json', 'bad')];
  const { kept, removed } = splitSupersededFailures(rows, read);
  assert.equal(removed.length, 0);
  assert.equal(kept.length, 4);
});

test('non-array input is empty', () => {
  assert.deepEqual(splitSupersededFailures(null, read), { kept: [], removed: [] });
});

test('keeps a row whose url differs from the file url, drops a legacy showId+file row', () => {
  const other = { reviewId: 'a/x.json', url: 'https://other.com/r', lastFailedAt: '2026-12-01T00:00:00Z' };
  const legacy = { showId: 'a', file: 'x.json', url: 'https://ex.com/r', lastFailedAt: '2026-12-01T00:00:00Z' };
  const { kept, removed } = splitSupersededFailures([other, legacy], read);
  assert.deepEqual(kept, [other]);
  assert.deepEqual(removed, [legacy]);
});

test('fetched exactly at the failure time is not superseded', () => {
  const r = { 'a/e.json': { contentTier: 'complete', url: 'https://ex.com/r', textFetchedAt: '2026-12-01T00:00:00Z' } };
  assert.equal(splitSupersededFailures([row('a/e.json')], (id) => r[id] || null).removed.length, 0);
});

test('writeLedgerAtomic replaces the ledger and leaves no temp file', (t) => {
  const dir = makeTmpDir(t, 'ffp-');
  const f = path.join(dir, 'failed-fetches.json');
  fs.writeFileSync(f, '[{"old":1}]');
  writeLedgerAtomic(f, [{ n: 2 }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), [{ n: 2 }]);
  assert.deepEqual(fs.readdirSync(dir), ['failed-fetches.json']);
});

test('writeLedgerAtomic keeps the original ledger when the write fails midway', (t) => {
  const dir = makeTmpDir(t, 'ffp-');
  const f = path.join(dir, 'failed-fetches.json');
  fs.writeFileSync(f, '[{"old":1}]');
  const broken = { ...fs, writeFileSync: (p) => { fs.writeFileSync(p, '[{"par'); throw new Error('disk full'); } };
  assert.throws(() => writeLedgerAtomic(f, [{ n: 2 }], broken), /disk full/);
  assert.equal(fs.readFileSync(f, 'utf8'), '[{"old":1}]');
  assert.deepEqual(fs.readdirSync(dir), ['failed-fetches.json']);
});

test('writeLedgerAtomic keeps the original ledger and removes the temp file when the rename fails', (t) => {
  const dir = makeTmpDir(t, 'ffp-');
  const f = path.join(dir, 'failed-fetches.json');
  fs.writeFileSync(f, '[{"old":1}]');
  const broken = { ...fs, renameSync: () => { throw new Error('rename denied'); } };
  assert.throws(() => writeLedgerAtomic(f, [{ n: 2 }], broken), /rename denied/);
  assert.equal(fs.readFileSync(f, 'utf8'), '[{"old":1}]');
  assert.deepEqual(fs.readdirSync(dir), ['failed-fetches.json']);
});

test('writeLedgerAtomic can add the trailing newline the unabandon script writes', (t) => {
  const dir = makeTmpDir(t, 'ffp-');
  const f = path.join(dir, 'failed-fetches.json');
  writeLedgerAtomic(f, [], fs, { trailingNewline: true });
  assert.equal(fs.readFileSync(f, 'utf8'), '[]\n');
});
