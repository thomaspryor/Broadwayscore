const test = require('node:test');
const assert = require('node:assert');
const { selectYearBestLists, audienceWithoutReddit, BEST_OF_RULES } = require('../../scripts/lib/year-top-ten');
const { hasEnoughReviews } = require('../../scripts/lib/min-reviews');
const criticOk = s => hasEnoughReviews(s.reviewCount, s.category);
const mk = (id, criticScore, audienceScore, o = {}) => ({ id, title: id, category: 'broadway', openingDate: '2026-04-01', criticScore, reviewCount: 30, audienceScore, audienceCount: 500, ...o });
const opts = { criticOk, today: '2026-12-11' };

test('keeps calendar-year Broadway openings up to today only', () => {
  const r = selectYearBestLists([
    mk('a', 80, 80), mk('b', 90, 90, { openingDate: '2025-12-31' }), mk('c', 85, 85, { category: 'off-broadway' }),
    mk('d', 70, 70, { openingDate: '2026-12-01' }), mk('e', 99, 99, { openingDate: '2026-12-20' }),
  ], 2026, opts);
  assert.deepStrictEqual(r.critics.map(x => x.id), ['a', 'd']);
  assert.deepStrictEqual(r.overall.map(x => x.id), ['a', 'd']);
});

test('three lists rank by their own score, overall is the 50/50 mean', () => {
  const r = selectYearBestLists([mk('critic-fav', 90, 70), mk('crowd-fav', 70, 95), mk('both', 85, 88)], 2026, opts);
  assert.deepStrictEqual(r.critics.map(x => x.id), ['critic-fav', 'both', 'crowd-fav']);
  assert.deepStrictEqual(r.audiences.map(x => x.id), ['crowd-fav', 'both', 'critic-fav']);
  assert.deepStrictEqual(r.overall.map(x => x.id), ['both', 'crowd-fav', 'critic-fav']);
  assert.strictEqual(r.overall[0].overallScore, 86.5);
});

test('review minimums apply per list; overall needs both', () => {
  const r = selectYearBestLists([mk('few-critics', 95, 80, { reviewCount: 2 }), mk('few-fans', 80, 99, { audienceCount: 5 }), mk('ok', 70, 70)], 2026, opts);
  assert.deepStrictEqual(r.critics.map(x => x.id), ['few-fans', 'ok']);
  assert.deepStrictEqual(r.audiences.map(x => x.id), ['few-critics', 'ok']);
  assert.deepStrictEqual(r.overall.map(x => x.id), ['ok']);
});

test('caps at the limit and breaks near-ties by the unrounded score', () => {
  const shows = Array.from({ length: 8 }, (_, i) => mk('s' + i, 60 + i, 60 + i));
  shows.push(mk('near', 66.6, 50)); // rounds to 67 like s7 (67) but sits just below it
  const r = selectYearBestLists(shows, 2026, opts);
  assert.strictEqual(r.critics.length, 5);
  assert.deepStrictEqual(r.critics.map(x => x.id), ['s7', 'near', 's6', 's5', 's4']);
  assert.deepStrictEqual(r.critics.map(x => x.rank), [1, 2, 3, 4, 5]);
});

test('audienceWithoutReddit drops Reddit and suppressed sources', () => {
  const sources = {
    showScore: { score: 80, reviewCount: 100 },
    reddit: { score: 60, reviewCount: 1000, positiveRate: 0.5 },
    mezzanine: { score: 99, reviewCount: 100, suppressed: true },
  };
  const a = audienceWithoutReddit(sources, { category: 'broadway', status: 'open', openingDate: '2026-04-01' });
  assert.strictEqual(a.score, 80);
  assert.strictEqual(a.count, 100);
});

test('off-Broadway rules: plays and musicals only, higher floors', () => {
  const ob = (id, c, a, o = {}) => mk(id, c, a, { category: 'off-broadway', type: 'play', ...o });
  const rows = [
    ob('tiny', 95, 95, { reviewCount: 3, audienceCount: 18 }),
    ob('opera', 92, 92, { type: 'opera' }),
    ob('real', 85, 90, { reviewCount: 17, audienceCount: 1000 }),
    mk('broadway-show', 99, 99, { type: 'play' }),
  ];
  const r = selectYearBestLists(rows, 2026, { ...BEST_OF_RULES['off-broadway'], today: '2026-12-11' });
  assert.deepStrictEqual(r.critics.map(x => x.id), ['real']);
  assert.deepStrictEqual(r.audiences.map(x => x.id), ['real']);
  assert.deepStrictEqual(r.overall.map(x => x.id), ['real']);
});

test('audienceWithoutReddit counts only sources that fed the score', () => {
  const r = audienceWithoutReddit({
    showScore: { score: 80, reviewCount: 10 },
    mezzanine: { score: null, reviewCount: 200 },
    madeUpSite: { score: 90, reviewCount: 500 },
  }, { category: 'broadway', openingDate: '2026-03-01' });
  assert.strictEqual(r.score, 80);
  assert.strictEqual(r.count, 10);
});
