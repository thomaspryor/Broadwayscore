import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { reviewLosses } = createRequire(import.meta.url)('./baseline-review-drops.js');

const rows = (counts) => Object.entries(counts).flatMap(([showId, n]) => Array.from({ length: n }, () => ({ showId })));
const shows = (...ids) => ids.map((id) => ({ id }));
const base = (perShowReviews) => ({ perShowReviews, totalReviews: Object.values(perShowReviews).reduce((a, b) => a + b, 0) });

test('three merged reviews out of thousands is not a loss (2026-12-23: 57901 vs 57904)', () => {
  const before = { a: 3000, b: 40, c: 12 };
  assert.deepEqual(reviewLosses(shows('a', 'b', 'c'), rows({ a: 2999, b: 39, c: 11 }), base(before)), { shows: [], total: null });
});

test('a show that lost most of its reviews is caught on a day the total rose (pride-bridge, 25 to 6)', () => {
  const r = reviewLosses(shows('pride', 'other'), rows({ pride: 6, other: 400 }), base({ pride: 25, other: 100 }));
  assert.deepEqual(r, { shows: [{ id: 'pride', was: 25, now: 6 }], total: null });
});

test('a show that lost every review is caught; one no longer in shows.json is not this check', () => {
  const r = reviewLosses(shows('gone', 'other'), rows({ other: 400 }), base({ gone: 5, renamed: 9, other: 100 }));
  assert.deepEqual(r.shows, [{ id: 'gone', was: 5, now: 0 }]);
});

test('a loss spread thin across many shows is caught by the total', () => {
  const before = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`s${i}`, 10]));
  const after = Object.fromEntries(Object.keys(before).map((k) => [k, 9]));
  const r = reviewLosses(shows(...Object.keys(before)), rows(after), base(before));
  assert.deepEqual(r, { shows: [], total: { was: 2000, now: 1800 } });
});

test('a baseline without per-show counts keeps the strict total', () => {
  assert.deepEqual(reviewLosses(shows('a'), rows({ a: 9 }), { totalReviews: 10 }).total, { was: 10, now: 9 });
});

test('the per-show limits, each side of the line', () => {
  const fires = (was, now) => reviewLosses(shows('x'), rows({ x: now, other: 9000 }), base({ x: was, other: 9000 })).shows.length === 1;
  for (const [was, now] of [[10, 5], [3, 0], [200, 180]]) assert.equal(fires(was, now), true, `${was} to ${now}`);
  for (const [was, now] of [[8, 4], [11, 6], [2, 0], [200, 181]]) assert.equal(fires(was, now), false, `${was} to ${now}`);
});

test('the total limit is a quarter of one percent', () => {
  const total = (now) => reviewLosses([], rows({ x: now }), base({ x: 10000 })).total;
  assert.equal(total(9975), null);
  assert.deepEqual(total(9974), { was: 10000, now: 9974 });
});
