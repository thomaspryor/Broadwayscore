/**
 * computeYearRecap: the facts on the "My 2026 in theater" picture (BRO-10204).
 * Runs the REAL src/lib/stats/year-recap.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { computeYearRecap, recapPosterGrid, recapPosterHeight, recapTitle, recapYearFor } from '../../src/lib/stats/year-recap';
import { wrapText } from '../../src/lib/stats-ui/recap-canvas';

const TODAY = '2026-12-29';
const row = (show_id, rating, date_seen) => ({ show_id, rating, date_seen });
const META = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => [id, { type: 'play', venue: `House ${id}`, category: 'off-broadway' }]));
const recap = (rows, extra = {}) => computeYearRecap({ rows, showMeta: META, reviews: null, year: 2026, today: TODAY, ...extra });

test('counts one year only: other years, undated rows and future plans stay out', () => {
  const r = recap([
    row('a', '4.0', '2026-01-01'),
    row('b', '3.0', '2026-12-29'),
    row('c', null, '2026-06-01'),
    row('d', '5.0', '2025-12-31'),
    row('e', '5.0', null),
    row('f', '5.0', '2026-12-30'),
  ]);
  assert.equal(r.shows, 3);
  assert.equal(r.theaters, 3);
  assert.deepEqual(r.topShowIds, ['a']);
  assert.equal(r.topRating, 4);
});

test('a repeat visit counts once as a show, twice as a visit, and keeps its best rating', () => {
  const r = recap([row('a', '3.0', '2026-01-01'), row('a', '4.5', '2026-02-01'), row('a', null, '2026-03-01'), row('b', '4.0', '2026-01-02'), row('c', 2, '2026-01-03')]);
  assert.equal(r.shows, 3);
  assert.equal(r.visits, 5);
  assert.equal(r.topRating, 4.5);
  assert.deepEqual(r.showIds, ['a', 'b', 'c']);
});

test('ties at the top are all offered, latest first; nothing rated means no top show', () => {
  const r = recap([row('a', 5, '2026-01-01'), row('b', '5.0', '2026-05-01'), row('c', 4, '2026-06-01')]);
  assert.deepEqual(r.topShowIds, ['b', 'a']);
  // The website stores "logged, not rated" as 0.
  const none = recap([row('a', 0, '2026-01-01'), row('b', null, '2026-05-01'), row('c', 0, '2026-06-01')]);
  assert.equal(none.topRating, null);
  assert.deepEqual(none.topShowIds, []);
});

test('a busiest month needs two visits: "May, 1 visit" is not a fact worth printing', () => {
  assert.equal(recap([row('a', 5, '2026-01-01'), row('b', 5, '2026-05-01'), row('c', 4, '2026-06-01')]).busiestMonth, null);
  assert.deepEqual(recap([row('a', 5, '2026-01-01'), row('b', 5, '2026-05-01'), row('c', 4, '2026-05-02')]).busiestMonth, { month: '2026-05', count: 2 });
});

test('fewer than three shows in the year: no picture', () => {
  assert.equal(recap([row('a', 5, '2026-01-01'), row('a', 5, '2026-02-01'), row('b', 5, '2026-03-01')]), null);
});

test('the critic comes from this year only, needs five shared shows and at least half agreement', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const rows = ids.map((id, i) => row(id, 4, `2026-0${i + 1}-01`));
  const reviews = {
    critics: ['Agrees', 'Four Only', 'Disagrees'],
    outlets: [['Paper', 1]],
    shows: Object.fromEntries(ids.map((id, i) => [id, [[0, 0, i === 0 ? 20 : 80], ...(i < 4 ? [[1, 0, 80]] : []), [2, 0, 20]]])),
  };
  assert.deepEqual(recap(rows, { reviews }).critic, { name: 'Agrees', outlet: 'Paper', aligned: 4, shared: 5 });
  // Same critic, but one of the shared shows was seen last year.
  const spread = [...rows.slice(0, 4), row('e', 4, '2025-05-01')];
  assert.equal(recap(spread, { reviews }).critic, null);
  assert.equal(recap(rows.map((r) => ({ ...r, rating: 2.5 })), { reviews }).critic, null);
});

test('more shared shows beat a perfect score on a few', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `s${i}`);
  const reviews = {
    critics: ['Five of Five', 'Nineteen of Twenty'],
    outlets: [['Paper', 1]],
    shows: Object.fromEntries(ids.map((id, i) => [id, [...(i < 5 ? [[0, 0, 80]] : []), [1, 0, i === 0 ? 20 : 80]]])),
  };
  const r = recap(ids.map((id) => row(id, 4, '2026-03-01')), { reviews });
  assert.equal(r.critic.name, 'Nineteen of Twenty');
});

test("the critic's outlet comes from the rated shows, one vote each", () => {
  const rated = ['a', 'b', 'c', 'd', 'e'];
  const unrated = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
  const reviews = {
    critics: ['Critic'],
    outlets: [['Paper A', 1], ['Paper B', 2]],
    shows: Object.fromEntries([...rated.map((id) => [id, [[0, 0, 80]]]), ...unrated.map((id) => [id, [[0, 1, 80]]])]),
  };
  const r = recap([...rated.map((id) => row(id, 4, '2026-03-01')), ...unrated.map((id) => row(id, 0, '2026-04-01'))], { reviews });
  assert.deepEqual(r.critic, { name: 'Critic', outlet: 'Paper A', aligned: 5, shared: 5 });
});

test('two months tied for busiest: neither is named', () => {
  assert.equal(recap(['a', 'b', 'c', 'd'].map((id, i) => row(id, 4, i < 2 ? '2026-02-01' : '2026-05-01'))).busiestMonth, null);
});

test('posters shrink to the space left, so the cards never reach the footer', () => {
  const o = { columnWidth: 300, rows: 2, gap: 18, oneRowMax: 420, twoRowMax: 330 };
  assert.equal(recapPosterHeight({ ...o, available: 2000 }), 330);
  const tight = recapPosterHeight({ ...o, available: 616 });
  assert.equal(tight * 2 + 18, 616);
  assert.equal(recapPosterHeight({ ...o, rows: 0, available: 500 }), 0);
});

test('the button offers the year being viewed, or the year just lived around New Year', () => {
  assert.equal(recapYearFor({ kind: 'year', year: 2024 }, '2026-07-01'), 2024);
  assert.equal(recapYearFor({ kind: 'all' }, '2026-12-01'), 2026);
  assert.equal(recapYearFor({ kind: 'all' }, '2027-01-31'), 2026);
  assert.equal(recapYearFor({ kind: 'all' }, '2027-02-01'), null);
  assert.equal(recapYearFor({ kind: 'season' }, '2026-12-29'), null);
});

test('"so far" until December of that year', () => {
  const rows = ['a', 'b', 'c'].map((id) => row(id, 4, '2026-02-01'));
  assert.equal(recap(rows, { today: '2026-11-30' }).soFar, true);
  assert.equal(recap(rows, { today: '2026-12-01' }).soFar, false);
  assert.equal(recap(rows, { today: '2027-01-05' }).soFar, false);
  assert.equal(recapTitle({ year: 2026 }), 'My 2026 in theater');
});

test('poster rows are always full', () => {
  for (let n = 0; n <= 30; n++) {
    const { count, columns } = recapPosterGrid(n);
    assert.ok(count <= n);
    assert.equal(columns ? count % columns : 0, 0, `${n} posters leave a hole`);
  }
});

test('long titles wrap, then end in an ellipsis inside the width', () => {
  const measure = (s) => s.length;
  assert.deepEqual(wrapText(measure, 'Death Becomes Her', 12, 2), ['Death', 'Becomes Her']);
  const long = wrapText(measure, 'What We Did Before Our Moth Days and Several More Words', 20, 2);
  assert.equal(long.length, 2);
  assert.ok(long.every((l) => l.length <= 20));
  assert.ok(long[1].endsWith('…'));
});
