import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { splitSupersededFailures } = require('./failed-fetch-prune.js');

const reviews = {
  'a/x.json': { contentTier: 'complete', textFetchedAt: '2026-12-10T00:00:00Z' },
  'a/y.json': { contentTier: 'truncated', textFetchedAt: '2026-12-10T00:00:00Z' },
  'a/z.json': { contentTier: 'complete', textFetchedAt: '2026-11-01T00:00:00Z' },
  'a/n.json': { contentTier: 'complete' },
};
const read = (id) => reviews[id] || null;
const row = (reviewId, lastFailedAt = '2026-12-01T00:00:00Z') => ({ reviewId, lastFailedAt, failureCount: 3 });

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
