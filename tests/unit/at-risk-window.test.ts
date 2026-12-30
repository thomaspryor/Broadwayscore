/** BRO-8802: exercise the real list/status callers with isolated JSON fixtures. */
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { getClosingLabel } from '../../src/lib/closing-label';
import { splitStruggling } from '../../src/lib/closing-watch';
import type { RawShow } from '../../src/lib/engine';
import type { ShowCommercial } from '../../src/lib/data-types';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const dates = Array.from({ length: 20 }, (_, i) => day(-i * 7));
const cases = {
  full: { grosses: [500, 500, 500, 500], performances: [8, 8, 8, 8], older: true },
  dark: { grosses: [500, null, 500, 500], performances: [8, 0, 8, 8], older: true },
  stale: { grosses: [null, 500, 500, 500], performances: [0, 8, 8, 8], older: true },
  partial: { grosses: [500, 500, 500, 500], performances: [8, 8, 4, 4], older: false },
  previews: { grosses: [500, 500, 500, 500], performances: [4, 4, 4, 4], older: false },
  revival: { grosses: [500, 500, 500, 500], performances: [8, 8, 8, 8], older: true },
  conversion: { grosses: [500, 500, 500, 500], performances: [8, 8, 8, 8], older: true },
  'undated-conversion': { grosses: [500, 500, 500, 500], performances: [8, 8, 8, 8], older: true },
  near: { grosses: [1050, 1050, 1050, 1050], performances: [8, 8, 8, 8], older: true },
  'stale-near': { grosses: [null, 1050, 1050, 1050], performances: [0, 8, 8, 8], older: true },
  reconcile: { grosses: [1300, 1300, 1300, 10], performances: [8, 8, 8, 1], older: false },
};
const shows = Object.keys(cases).map(slug => ({
  id: slug, slug, title: slug, category: 'broadway', status: slug === 'previews' ? 'previews' : 'open', type: 'play', venue: 'Test Theatre',
  closingDate: null, openingDate: day(-400), previewsStartDate: slug === 'revival' ? day(-1) : day(-410),
})) as RawShow[];
const records = Object.fromEntries(Object.keys(cases).map(slug => [slug, {
  designation: 'TBD', recouped: false, capitalization: 10_000,
  weeklyRunningCost: 1000, weeklyRunningCostBasis: 'breakeven',
  modelRecoupmentPct: [0, 10, 20], modelDataQuality: 'high', modelMethod: 'weekly-model',
  ...(slug === 'conversion' ? { commercialConversion: { date: day(-8), sourceUrl: 'https://example.com/conversion' } } : {}),
  ...(slug === 'undated-conversion' ? { commercialConversion: { date: null, sourceUrl: 'https://example.com/conversion' } } : {}),
}])) as Record<string, ShowCommercial>;
const weeks = Object.fromEntries(dates.map((date, i) => [date, Object.fromEntries(
  Object.entries(cases).filter(([, c]) => i < 4 || c.older).map(([slug, c]) => [slug, {
    gross: i < 4 ? c.grosses[i] : c.grosses[3], performances: i < 4 ? c.performances[i] : 8,
    attendance: 100, capacity: 80, atp: 50,
  }]),
)]));

// Replace only data imports while loading the actual module and its actual rules.
// No files are written, and this test runs without private core data installed.
const fixtures: Record<string, unknown> = {
  'shows.json': { shows },
  'commercial.json': { _meta: { lastUpdated: day(0) }, shows: records },
  'grosses-history.json': { weeks },
  'grosses.json': { weekEnding: dates[0], shows: {} },
  'awards.json': { shows: {} },
  'show-origins.json': {},
};
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
const loader = Module as any;
const originalLoad = loader._load;
let data: typeof import('../../src/lib/data-commercial');
try {
  loader._load = function(request: string, ...rest: unknown[]) {
    const name = request.match(/\/data\/([^/]+\.json)$/)?.[1];
    if (name && name in fixtures) return fixtures[name];
    return originalLoad.call(this, request, ...rest);
  };
  data = require('../../src/lib/data-commercial');
} finally {
  loader._load = originalLoad;
}

test('at-risk list rejects partial previews, stale weeks and other productions', () => {
  assert.deepEqual(data.getShowsAtRisk().map(s => s.slug).sort(), ['dark', 'full']);
});

test('Closing Watch uses the same eligible gross window', () => {
  const slugs = data.getClosingWatch().map(s => s.slug);
  assert.ok(slugs.includes('full'), 'a full below-cost run remains on the watch');
  for (const slug of ['partial', 'previews', 'stale', 'revival', 'conversion', 'undated-conversion']) {
    assert.ok(!slugs.includes(slug), `${slug} must not be on Closing Watch`);
  }
});

test('near-break-even list excludes stale and preview-only windows', () => {
  const slugs = data.getNearBreakEven().map(s => s.slug);
  assert.ok(slugs.includes('near'), 'a current near-cost run remains listed');
  for (const slug of ['partial', 'previews', 'stale', 'stale-near', 'revival', 'conversion', 'undated-conversion', 'reconcile']) {
    assert.ok(!slugs.includes(slug), `${slug} must not be near break-even`);
  }
});

test('status reconciliation does not cap an above-cost window using a partial preview', () => {
  assert.equal(data.getShowBoxOfficeV2('reconcile')?.band, 'above');
});

test('health weeks preserve calendar gaps and scope revivals and conversions', () => {
  const rows = (slug: string) => data.healthWeeks(shows.find(s => s.slug === slug)!, records[slug]);
  assert.equal(rows('stale')[0].gross, null);
  assert.equal(rows('revival').length, 2);
  assert.equal(rows('conversion').length, 2);
  assert.deepEqual(rows('undated-conversion'), []);
  assert.equal(rows('full').length, dates.length);
});

test('final extensions stay announced through the last New York evening on cards and season rows', (t) => {
  const final = shows.find(s => s.slug === 'full')!;
  const ordinary = shows.find(s => s.slug === 'dark')!;
  const date = day(0);
  const earlier = { announcedAt: day(-45), from: day(-30), to: day(-14), source: 'Press' };
  const last = { announcedAt: day(-20), from: earlier.to, to: date, source: 'Producer' };
  const midnight = Date.parse(date + 'T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: midnight });
  t.after(() => {
    final.category = 'broadway';
    for (const s of [final, ordinary]) {
      s.closingDate = null;
      delete s.closingExtensions;
      delete s.closingExtensionCount;
    }
  });
  Object.assign(final, { closingDate: date, closingExtensions: [earlier, { ...last, isFinal: true }], closingExtensionCount: 3 });
  Object.assign(ordinary, { closingDate: date, closingExtensions: [earlier, last], closingExtensionCount: 5 });
  for (const hour of [1, 18, 26]) {
    // Prior evening, closing afternoon, then 10pm or 9pm on closing night in New York.
    t.mock.timers.setTime(midnight + hour * 3_600_000);
    const rows = data.getShowsAtRisk();
    const closing = rows.find(r => r.slug === 'full')!;
    const extending = rows.find(r => r.slug === 'dark')!;
    assert.equal(closing.closingDate, date);
    assert.equal(extending.closingDate, date);
    assert.deepEqual(splitStruggling(rows), { closing: [closing], atRisk: [extending] });
    // AtRiskCard has already formatted the date and passes only the extension fields.
    const label = ({ closingExtensions, closingExtensionCount }: typeof closing) =>
      getClosingLabel({ closingExtensions, closingExtensionCount }, 'today').text;
    assert.equal(label(closing), 'Closes today');
    assert.equal(label(extending), 'Extended through today (5th extension)');
    assert.deepEqual(extending.closingExtensions, [earlier, last]);
    assert.equal(data.getAllOpenShowsWithCommercial().find(r => r.slug === 'full')?.closingDate, date);
    assert.ok(!data.getClosingWatch().some(s => s.slug === 'full'));
    assert.deepEqual(data.getUpcomingClosings().map(s => s.slug), ['full']);
  }
  // At 02:00 UTC the same closing day is already over in London.
  final.category = 'west-end';
  assert.ok(!data.getUpcomingClosings().some(s => s.slug === 'full'));
  final.category = 'broadway';
  t.mock.timers.setTime(midnight + 36 * 3_600_000);
  assert.deepEqual(data.getUpcomingClosings(), []);
  assert.equal(data.getShowsAtRisk().find(r => r.slug === 'full')?.closingDate, null);
  assert.equal(data.getAllOpenShowsWithCommercial().find(r => r.slug === 'full')?.closingDate, null);
});
