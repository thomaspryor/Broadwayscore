import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { findStalledUnmapped } = createRequire(import.meta.url)('./showscore-gap-detector.js');
const now = Date.parse('2026-12-17T00:00:00Z');
const d = (n) => new Date(now - n * 864e5).toISOString();
test('closed + recently tried is worked, not stalled', () => {
  assert.equal(findStalledUnmapped([{ id: 'a', status: 'closed', lastAttempt: d(6) }], now).length, 0);
});
test('open, never-tried and stale-retry closed shows still warn', () => {
  const hits = [{ id: 'o', status: 'open', lastAttempt: d(1) }, { id: 'n', status: 'closed', lastAttempt: null }, { id: 's', status: 'closed', lastAttempt: d(60) }];
  assert.deepEqual(findStalledUnmapped(hits, now).map((h) => h.id), ['o', 'n', 's']);
});
