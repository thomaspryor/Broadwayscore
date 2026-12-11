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
test('ranks by raw score, caps at 10, assigns ranks', () => {
  const shows = Array.from({ length: 14 }, (_, i) => mk('s' + i, 60 + i));
  const r = selectYearTopTen(shows, 2026, ok);
  assert.strictEqual(r.length, 10);
  assert.strictEqual(r[0].id, 's13');
  assert.deepStrictEqual(r.map(x => x.rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});
