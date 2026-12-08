import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { rotateShowWindow, prioritizeOnStage, isStaleEmptyCastFile, isTombstoneShape } = createRequire(import.meta.url)('./rotate-show-window.js');

const list = (n) => Array.from({ length: n }, (_, i) => i);

test('step 0 and invalid inputs leave the order alone', () => {
  assert.deepEqual(rotateShowWindow(list(5), 2, 0), list(5));
  assert.deepEqual(rotateShowWindow(list(5), 0, 3), list(5));
  assert.deepEqual(rotateShowWindow(list(5), 2, NaN), list(5));
  assert.deepEqual(rotateShowWindow([], 2, 1), []);
});

test('successive steps walk the whole list, including when n is a multiple of 2*limit', () => {
  for (const n of [100, 150, 37, 40]) {
    const seen = new Set();
    for (let step = 0; step < n; step++) rotateShowWindow(list(n), 25, step).slice(0, 25).forEach((x) => seen.add(x));
    assert.equal(seen.size, n, `n=${n} fully covered`);
  }
});

// BRO-7381 (Dec 2026): the weekly run filled 39 of 40 slots with 2027 shows while running shows waited.
const mk = (id, status) => ({ id, status });
test('shows on stage take the window before upcoming and closed shows, at every rotation step', () => {
  const pool = [...Array.from({ length: 60 }, (_, i) => mk(`u${i}`, 'upcoming')), mk('o1', 'open'), mk('p1', 'previews'), mk('c1', 'closed')];
  for (const step of [0, 1, 7, 990]) {
    const head = prioritizeOnStage(pool, 40, step).slice(0, 40).map((s) => s.id);
    assert.ok(head.includes('o1') && head.includes('p1'), `step ${step}: on-stage shows in window`);
  }
  assert.equal(prioritizeOnStage(pool, 40, 3).length, pool.length, 'nothing dropped');
});

test('more on-stage shows than the window rotate among themselves', () => {
  const pool = Array.from({ length: 50 }, (_, i) => mk(`o${i}`, 'open')).concat([mk('u', 'upcoming')]);
  const seen = new Set();
  for (let step = 0; step < 5; step++) prioritizeOnStage(pool, 20, step).slice(0, 20).filter((s) => s.status === 'open').forEach((s) => seen.add(s.id));
  assert.equal(seen.size, 50);
});

test('stale empty cast files are retried only for on-stage shows, never populated or manual files', () => {
  const now = Date.parse('2026-12-08T00:00:00Z');
  const old = '2026-08-05T07:00:00Z';
  const fresh = '2026-12-01T00:00:00Z';
  const open = mk('x', 'open');
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], currentCast: null, scrapedAt: old }, open, now), true);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], scrapedAt: fresh }, open, now), false);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], scrapedAt: old }, mk('x', 'closed'), now), false);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [{ name: 'A' }], scrapedAt: old }, open, now), false);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], currentCast: [{ name: 'A' }], scrapedAt: old }, open, now), false);
  assert.equal(isStaleEmptyCastFile({ source: 'manual', openingNightCast: [], scrapedAt: old }, open, now), false);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [] }, open, now), true, 'undated tombstone retried');
});

test('on-stage shows never take the whole window: the rest of the queue keeps moving', () => {
  const pool = Array.from({ length: 80 }, (_, i) => mk(`o${i}`, 'open')).concat(Array.from({ length: 30 }, (_, i) => mk(`u${i}`, 'upcoming')));
  const seenRest = new Set();
  for (let step = 0; step < 3; step++) {
    const head = prioritizeOnStage(pool, 40, step).slice(0, 40);
    assert.equal(head.filter((s) => s.status === 'open').length, 30, `step ${step}: on-stage capped at 3/4`);
    head.filter((s) => s.status === 'upcoming').forEach((s) => seenRest.add(s.id));
  }
  assert.equal(seenRest.size, 30, 'rest pool fully covered in 3 runs');
  const out = prioritizeOnStage(pool, 40, 5);
  assert.equal(new Set(out.map((s) => s.id)).size, pool.length, 'no show dropped or duplicated');
});

test('a few on-stage shows leave their unused slots to the rest', () => {
  const pool = [mk('o1', 'open')].concat(Array.from({ length: 60 }, (_, i) => mk(`u${i}`, 'upcoming')));
  const head = prioritizeOnStage(pool, 40, 2).slice(0, 40);
  assert.equal(head[0].id, 'o1');
  assert.equal(head.length, 40);
});

test('only plain tombstones are retryable: extra data, manual source or a cast blocks it', () => {
  assert.equal(isTombstoneShape({ showId: 'x', source: 'web-search', scrapedAt: 'z', openingNightCast: [], currentCast: null }), true);
  assert.equal(isTombstoneShape({ showId: 'x', ibdbUrl: 'u', openingNightCast: [], currentCast: [] }), true);
  assert.equal(isTombstoneShape({ openingNightCast: [], replacements: [{ name: 'A' }] }), false, 'replacements kept');
  assert.equal(isTombstoneShape({ openingNightCast: [], notes: 'hand note' }), false);
  assert.equal(isTombstoneShape({ source: 'manual-fix', openingNightCast: [] }), false);
  assert.equal(isTombstoneShape({ openingNightCast: [{ name: 'A' }] }), false);
  assert.equal(isTombstoneShape(null), false);
  assert.equal(isTombstoneShape([]), false);
});

test('a failed retry (lastAttemptAt) waits another month; 30-day boundary', () => {
  const now = Date.parse('2026-12-08T00:00:00Z');
  const open = mk('x', 'open');
  const day = 86400000;
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], scrapedAt: '2026-08-01T00:00:00Z', lastAttemptAt: '2026-12-01T00:00:00Z' }, open, now), false);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], scrapedAt: new Date(now - 29 * day).toISOString() }, open, now), false);
  assert.equal(isStaleEmptyCastFile({ openingNightCast: [], scrapedAt: new Date(now - 31 * day).toISOString() }, open, now), true);
});
