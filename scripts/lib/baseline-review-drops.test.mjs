import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { reviewLosses, reviewKeysByShow } = createRequire(import.meta.url)('./baseline-review-drops.js');

const rows = (counts) => Object.entries(counts).flatMap(([showId, n]) => Array.from({ length: n }, () => ({ showId })));
const shows = (...ids) => ids.map((id) => ({ id }));
const base = (perShowReviews) => ({ perShowReviews, totalReviews: Object.values(perShowReviews).reduce((a, b) => a + b, 0) });

test('three merged reviews out of thousands is not a loss (2026-12-23: 57901 vs 57904)', () => {
  const before = { a: 3000, b: 40, c: 12 };
  assert.deepEqual(reviewLosses(shows('a', 'b', 'c'), rows({ a: 2999, b: 39, c: 11 }), base(before)), { shows: [], total: null });
});

test('a show that lost most of its reviews is caught on a day the total rose', () => {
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

const run = (id, title) => ({ id, title });
/** reviews `from`..`to` of one title, as filed on showId; the same number is the same review wherever it sits. */
const filed = (showId, from, to, prefix = 'r') => Array.from({ length: to - from }, (_, i) => ({ showId, url: `https://x.test/${prefix}${from + i}` }));
const snapshot = (reviews) => ({
  totalReviews: reviews.length,
  perShowReviews: reviews.reduce((a, r) => ({ ...a, [r.showId]: (a[r.showId] || 0) + 1 }), {}),
  perShowReviewKeys: reviewKeysByShow(reviews),
});
const totoro = [run('t25', 'My Neighbour Totoro'), run('t23', 'My Neighbour Totoro'), run('t22', 'My Neighbour Totoro')];
const flagged = (shows, now, was) => reviewLosses(shows, now, snapshot(was)).shows.map((s) => s.id);

test('reviews refiled to another run of the same title are not lost (BRO-9829: Totoro 25 to 4)', () => {
  assert.deepEqual(flagged(totoro, [...filed('t25', 0, 4), ...filed('t22', 4, 25)], filed('t25', 0, 25)), []);
});

test('a wiped page still fires when the other run gained its own new reviews (a revival opening night)', () => {
  assert.deepEqual(flagged(totoro, filed('t22', 0, 25, 'new'), filed('t25', 0, 25)), ['t25']);
});

test('the run that really lost reviews is the one named, not the one whose reviews moved', () => {
  const was = [...filed('t25', 0, 40, 'a'), ...filed('t23', 0, 25, 'b')];
  assert.deepEqual(flagged(totoro, [...filed('t25', 0, 10, 'a'), ...filed('t23', 0, 3, 'b'), ...filed('t22', 3, 25, 'b')], was), ['t25']);
});

test('removing the wrong copy of a review the other run already shows is not a loss (BRO-9844)', () => {
  // Real titles, links and counts from BRO-9844's replay: [page, other run, reviews before, after, of those gone
  // how many the other run shows]. Pride also lost two with no address and gained three of its own that day.
  const life = "It's a Wonderful Life: A Live Radio Play";
  const pride = { ...run('pride-bridge-theatre-off-west-end-2026', 'Pride - Bridge Theatre'), priorRuns: [{ id: 'pride-west-end-2026' }] };
  const cases = [
    [run('medea-off-broadway-2026', 'Medea'), run('medea-off-broadway-2022', 'Medea'), 11, 3, 8],
    [run('tosca-off-broadway-2026', 'Tosca'), run('tosca-off-broadway-2017', 'Tosca'), 8, 0, 6],
    [run('samson-et-dalila-off-broadway-2026', 'Samson et Dalila'), run('samson-et-dalila-off-broadway-2018', 'Samson et Dalila'), 7, 0, 7],
    [run('otello-off-broadway-2027', 'Otello'), run('otello-off-broadway-2015', 'Otello'), 4, 0, 4],
    [pride, run('pride-west-end-2026', 'Pride'), 25, 6, 19],
    [run('its-a-wonderful-life-a-live-radio-play-regional-2026', life), run('its-a-wonderful-life-a-live-radio-play-2026', life), 10, 0, 10],
  ];
  for (const [page, other, was, now, shared] of cases) {
    const both = filed(other.id, now, now + shared);
    assert.deepEqual(flagged([page, other], [...filed(page.id, 0, now), ...both], [...filed(page.id, 0, was), ...both]), [], page.id);
  }
});

test('runs with different titles are matched by any link either record declares, and only then', () => {
  const at = (a, b) => flagged([{ ...run('a', 'Pride - Bridge'), ...a }, { ...run('b', 'Pride'), ...b }], filed('b', 0, 25), [...filed('a', 0, 25), ...filed('b', 0, 25)]);
  for (const [a, b] of [[{ priorRuns: [{ id: 'b' }] }, {}], [{ transferOf: 'b' }, {}], [{}, { transferredTo: 'a' }]]) assert.deepEqual(at(a, b), []);
  assert.deepEqual(at({ priorRuns: [{ venue: 'no id' }] }, {}), ['a']);
});

test('reviews that left and show on no other run are lost, even when the other run shares a few', () => {
  const both = filed('t22', 0, 5);
  assert.deepEqual(flagged(totoro, both, [...filed('t25', 0, 25), ...both]), ['t25']);
});

test('shared reviews wiped from every run are lost on every run', () => {
  assert.deepEqual(flagged(totoro, [], [...filed('t25', 0, 25), ...filed('t22', 0, 25)]).sort(), ['t22', 't25']);
});

test('reviews that turn up under another title are lost', () => {
  assert.deepEqual(flagged([run('a', 'Hamlet'), run('b', 'Macbeth')], filed('b', 0, 25), filed('a', 0, 25)), ['a']);
});

test('moved reviews do not water down the loss of the rest (19 moved, 5 of 6 own reviews gone)', () => {
  const shows = [run('a', 'Show'), run('b', 'Show')];
  const was = [...filed('a', 0, 19), ...filed('b', 0, 19), ...filed('a', 100, 106, 'own')];
  const now = [...filed('b', 0, 19), ...filed('a', 100, 101, 'own')];
  assert.deepEqual(flagged(shows, now, was), ['a']);
});

test('a baseline written before keys existed excuses nothing', () => {
  const { perShowReviewKeys, ...old } = snapshot(filed('t25', 0, 25));
  assert.equal(reviewLosses(totoro, filed('t22', 0, 25), old).shows.length, 1);
});

test('a review with no address is never excused: the same critic may have reviewed both runs', () => {
  const byCritic = (showId) => Array.from({ length: 25 }, (_, i) => ({ showId, outletId: 'thestage', criticName: `C${i}` }));
  assert.deepEqual(flagged(totoro, byCritic('t22'), byCritic('t25')), ['t25']);
});
