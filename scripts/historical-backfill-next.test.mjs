import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { nextBackfillSlice, alreadyRanToday } = require('./historical-backfill-next.js');

const all = ['a', 'b', 'c', 'd', 'e'];

test('takes the next slice and advances the cursor', () => {
  assert.deepEqual(nextBackfillSlice(all, {}, 2), { shows: ['a', 'b'], next: 2, cycle: 0 });
  assert.deepEqual(nextBackfillSlice(all, { next: 2, cycle: 0 }, 2), { shows: ['c', 'd'], next: 4, cycle: 0 });
});

test('wraps at the end and counts a new cycle', () => {
  assert.deepEqual(nextBackfillSlice(all, { next: 4, cycle: 0 }, 2), { shows: ['e', 'a'], next: 1, cycle: 1 });
  assert.deepEqual(nextBackfillSlice(all, { next: 3, cycle: 0 }, 2), { shows: ['d', 'e'], next: 0, cycle: 1 });
});

test('an out-of-range cursor (list shrank) restarts from the top', () => {
  assert.deepEqual(nextBackfillSlice(all, { next: 99, cycle: 2 }, 1), { shows: ['a'], next: 1, cycle: 3 });
});

test('count larger than the list returns each show once; duplicates removed', () => {
  assert.deepEqual(nextBackfillSlice(['a', 'b', 'a'], {}, 10), { shows: ['a', 'b'], next: 0, cycle: 1 });
});

test('alreadyRanToday: same UTC day only; missing or bad stamps never block', () => {
  const now = Date.parse('2026-10-09T07:17:00Z');
  assert.equal(alreadyRanToday({ updatedAt: '2026-10-09T06:40:00Z' }, now), true);
  assert.equal(alreadyRanToday({ updatedAt: '2026-10-08T23:59:00Z' }, now), false);
  assert.equal(alreadyRanToday({}, now), false);
  assert.equal(alreadyRanToday({ updatedAt: 'garbage' }, now), false);
});

// BRO-6866: backfill-batches.json is static, so renamed or removed shows stay in
// it and gather-reviews fails their single-show shard red ("Show not found",
// exit 2 by design, BRO-8502). The picker drops ids shows.json no longer has.
const { pickLiveBackfillSlice } = require('./historical-backfill-next.js');
const bigLive = (ids) => new Set([...ids, ...Array.from({ length: 120 }, (_, i) => `filler-${i}`)]);

test('pickLiveBackfillSlice drops ids missing from shows.json and reports them', () => {
  const r = pickLiveBackfillSlice(['a', 'gone', 'b', 'c'], { next: 0 }, 3, bigLive(['a', 'b', 'c']));
  assert.deepEqual(r.shows, ['a', 'b']);
  assert.deepEqual(r.dropped, ['gone']);
  assert.equal(r.next, 3);
});

test('pickLiveBackfillSlice skips a window that is entirely stale so the cursor never stalls on it', () => {
  const r = pickLiveBackfillSlice(['x', 'y', 'a', 'b'], { next: 0 }, 2, bigLive(['a', 'b']));
  assert.deepEqual(r.shows, ['a', 'b']);
  assert.deepEqual(r.dropped, ['x', 'y']);
  assert.equal(r.next, 0);
  assert.equal(r.cycle, 1);
});

test('pickLiveBackfillSlice fails open: no shows.json (null) or a stub below the floor filters nothing', () => {
  assert.deepEqual(pickLiveBackfillSlice(['a', 'gone'], { next: 0 }, 2, null).shows, ['a', 'gone']);
  assert.deepEqual(pickLiveBackfillSlice(['a', 'gone'], { next: 0 }, 2, new Set(['a'])).shows, ['a', 'gone']);
});

test('pickLiveBackfillSlice with every id stale returns nothing after one full pass, not an endless loop', () => {
  const r = pickLiveBackfillSlice(['x', 'y', 'z'], { next: 1 }, 2, bigLive([]));
  assert.deepEqual(r.shows, []);
  assert.equal(r.dropped.length, 3);
  assert.equal(r.next, 2, 'cursor advances past the scanned windows');
});

test('pickLiveBackfillSlice reports the window start (from), not next minus kept count', () => {
  // 3 of 4 ids in the window are stale: the old log said position 3 instead of 5.
  const all = ['a','b','c','d','e','x1','x2','x3','f','g'];
  const r = pickLiveBackfillSlice(all, { next: 5 }, 4, bigLive(['a','b','c','d','e','f','g']));
  assert.deepEqual(r.shows, ['f']);
  assert.equal(r.from, 5);
  const w = pickLiveBackfillSlice(all, { next: 9 }, 3, bigLive(['a','b','c','d','e','f','g']));
  assert.equal(w.from, 9);
});
