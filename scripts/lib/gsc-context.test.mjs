import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { weekly, sameWeekLastYear, movers, brandSplit, mondayOf } = require('./gsc-context.js');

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
