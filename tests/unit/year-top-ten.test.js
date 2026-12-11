const test = require('node:test');
const assert = require('node:assert');
const { selectYearTopTen } = require('../../scripts/lib/year-top-ten');
const { hasEnoughReviews } = require('../../scripts/lib/min-reviews');
const ok = s => hasEnoughReviews(s.reviewCount, s.category);
const mk = (id, score, o = {}) => ({ id, title: id, category: 'broadway', openingDate: '2026-04-01', score, reviewCount: 30, ...o });

test('keeps calendar-2026 Broadway openings only', () => {
  const r = selectYearTopTen([mk('a', 80), mk('b', 90, { openingDate: '2025-12-31' }), mk('c', 85, { category: 'off-broadway' }), mk('d', 70, { openingDate: '2026-12-01' })], 2026, ok);
  assert.deepStrictEqual(r.map(x => x.id), ['a', 'd']);
});
test('drops shows under the review minimum', () => {
  const r = selectYearTopTen([mk('a', 95, { reviewCount: 2 }), mk('b', 70)], 2026, ok);
  assert.deepStrictEqual(r.map(x => x.id), ['b']);
});
test('ties share a rank (competition ranking) and are flagged', () => {
  const r = selectYearTopTen([mk('a', 86.81), mk('b', 86.78), mk('c', 86.48), mk('d', 70)], 2026, ok);
  assert.deepStrictEqual(r.map(x => x.rank), [1, 1, 3, 4]);
  assert.deepStrictEqual(r.map(x => x.tied), [true, true, false, false]);
});
test('ties at the cut line are all kept; caps otherwise', () => {
  const shows = Array.from({ length: 14 }, (_, i) => mk('s' + i, 60 + i));
  assert.strictEqual(selectYearTopTen(shows, 2026, ok).length, 10);
  const t = [...shows, mk('x', 64.2)]; // rounds to 64, ties s4 (rank 10)
  assert.strictEqual(selectYearTopTen(t, 2026, ok).length, 11);
});
test('excludes openings after today', () => {
  assert.deepStrictEqual(selectYearTopTen([mk('a', 80, { openingDate: '2026-12-20' })], 2026, ok, 10, '2026-12-11'), []);
});
