import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { searchIntent, splitRows, isZeroClickSuspect, ctrByPosition, clickShortfall, pageKind, weekly, sameWeekLastYear, movers, brandSplit, mondayOf } = require('./gsc-context.js');

test('weekly buckets Monday weeks with impression-weighted position', () => {
  const rows = [
    { date: '2026-12-14', clicks: 10, impressions: 100, position: 10 },
    { date: '2026-12-20', clicks: 30, impressions: 300, position: 6 },
    { date: '2026-12-21', clicks: 5, impressions: 50, position: 9 },
  ];
  const w = weekly(rows);
  assert.equal(w.length, 2);
  assert.equal(w[0].week, '2026-12-14');
  assert.equal(w[0].clicks, 40);
  assert.equal(w[0].position, 7);
  assert.equal(mondayOf('2026-12-20'), '2026-12-14');
});

test('same week last year is 364 days back', () => {
  const weeks = [{ week: '2025-12-15', clicks: 1 }, { week: '2026-12-14', clicks: 2 }];
  assert.equal(sameWeekLastYear(weeks, '2026-12-14').clicks, 1);
  assert.equal(sameWeekLastYear(weeks, '2026-12-07'), null);
});

test('movers compares to the weekly average of the baseline', () => {
  const cur = [{ keys: ['a'], clicks: 10, impressions: 100, position: 3 }, { keys: ['b'], clicks: 50, impressions: 500, position: 2 }];
  const base = [{ keys: ['a'], clicks: 120, impressions: 800, position: 2 }, { keys: ['b'], clicks: 80, impressions: 900, position: 3 }];
  const m = movers(cur, base);
  assert.equal(m.losers[0].key, 'a');
  assert.equal(m.losers[0].diff, -20);
  assert.equal(m.gainers[0].key, 'b');
});

test('brand split', () => {
  const s = brandSplit([{ keys: ['broadway scorecard'], clicks: 5, impressions: 9 }, { keys: ['wicked reviews'], clicks: 3, impressions: 40 }]);
  assert.equal(s.brand.clicks, 5);
  assert.equal(s.other.clicks, 3);
});

test('click rate is judged against the normal rate at the same position and page kind', () => {
  const row = (q, page, clicks, impressions, position) => ({ keys: [q, `https://broadwayscorecard.com${page}`], clicks, impressions, position });
  const rows = [
    row('best broadway shows', '/best/a', 30, 1000, 6.2), row('top broadway', '/best/b', 32, 1000, 5.9),
    row('best broadway flops', '/best/c', 5, 1000, 6.0), // well under the list norm at 6
    row('hamlet review', '/show/hamlet', 120, 1000, 6.1), // show pages click more, must not lift the list norm
    row('broadway scorecard', '/best/c', 500, 600, 1.0), // branded: ignored
  ];
  const curve = ctrByPosition(rows);
  assert.equal(pageKind('https://broadwayscorecard.com/show/x'), 'show');
  assert.ok(Math.abs(curve.list['6'].ctr - 67 / 3000) < 1e-9);
  const s = clickShortfall(rows, curve, { minImpressions: 500, minBucketImpressions: 500 });
  assert.deepEqual(s.under.map((p) => p.page), ['https://broadwayscorecard.com/best/c']);
  // A page at the norm for its position is not flagged even with a low raw rate.
  assert.ok(!s.all.find((p) => p.page.endsWith('/best/a')).beyondChance);
});

test('a page that dominates its bucket does not set its own norm', () => {
  const row = (q, page, clicks, impressions, position) => ({ keys: [q, `https://broadwayscorecard.com${page}`], clicks, impressions, position });
  const rows = [row('a', '/best/big', 20, 9000, 3), row('b', '/best/x', 60, 1000, 3), row('c', '/best/y', 55, 1000, 3)];
  const s = clickShortfall(rows, ctrByPosition(rows), { minImpressions: 500, minBucketImpressions: 500 });
  assert.deepEqual(s.under.map((p) => p.page), ['https://broadwayscorecard.com/best/big']);
});

test('one search with 1,000+ showings and zero clicks is set aside, not counted as people', () => {
  const row = (q, page, clicks, impressions, position) => ({ keys: [q, `https://broadwayscorecard.com${page}`], clicks, impressions, position });
  const rows = [
    row('jukebox musical', '/guides/jukebox', 0, 28441, 8.4),
    row('best jukebox musicals', '/guides/jukebox', 6, 900, 8.2),
    row('other guide', '/guides/other', 7, 1000, 8.1),
    row('third guide', '/guides/third', 6, 1000, 8.3),
  ];
  assert.ok(isZeroClickSuspect(rows[0]));
  assert.ok(!isZeroClickSuspect(row('x', '/a', 0, 1500, 14)));
  const curve = ctrByPosition(rows);
  assert.equal(curve.other['8'].impressions, 2900);
  const s = clickShortfall(rows, curve, { minImpressions: 500, minBucketImpressions: 500 });
  assert.equal(s.under.length, 0);
});

test('splitRows: per-day averages on each side of a change, impression-weighted position', () => {
  const r = (date, q, clicks, impressions, position) => ({ keys: [date, q], clicks, impressions, position });
  const out = splitRows([r('2026-12-20', 'a', 2, 100, 4), r('2026-12-21', 'a', 0, 300, 8), r('2026-12-22', 'a', 5, 50, 2), r('2026-12-22', 'b', 0, 10, 9)], '2026-12-22');
  assert.deepEqual(out[0], { query: 'a', before: { clicks: 1, impressions: 200, position: 7 }, after: { clicks: 5, impressions: 50, position: 2 } });
  assert.equal(out[1].before.position, null);
});

test('a page found by "how long is it" searches is not held to the click rate of reviews searches (BRO-10177)', () => {
  assert.deepEqual(['how long is the dolly broadway show', 'dolly broadway run time', 'best seats dolly', 'dolly broadway reviews', 'is dolly worth seeing', 'dolly musical'].map(searchIntent), ['facts', 'facts', 'facts', 'reviews', 'reviews', 'other']);
  // Titles that hold "good" or "top" are not reviews searches.
  assert.deepEqual(['how long is good night and good luck', 'good night oscar run time', 'top hat tickets', 'top hat reviews', 'best broadway shows', 'top 10 musicals', 'hamlet cast'].map(searchIntent), ['facts', 'facts', 'other', 'reviews', 'reviews', 'reviews', 'facts']);
  const row = (q, page, clicks, impressions) => ({ keys: [q, `https://broadwayscorecard.com${page}`], clicks, impressions, position: 7 });
  const others = Array.from({ length: 20 }, (_, i) => [row(`s${i} reviews`, `/show/s${i}`, 40, 1000), row(`s${i} run time`, `/show/s${i}`, 2, 1000)]).flat();
  const judge = (mine) => { const rows = [...others, ...mine]; return clickShortfall(rows, ctrByPosition(rows)); };
  const dolly = judge([row('how long is the dolly broadway show', '/show/dolly', 6, 2400)]);
  assert.deepEqual(dolly.under, []);
  assert.ok(dolly.all.find((p) => p.page.endsWith('/dolly')).expected < 10);
  assert.equal(judge([row('dolly broadway reviews', '/show/dolly', 6, 2400)]).under.length, 1, 'a page weak on reviews searches is still found');
});
