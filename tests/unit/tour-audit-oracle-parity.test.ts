/**
 * BRO-7118: the tour page audit (scripts/lib/tour-page-audit.js) restates the
 * site's tour rules on purpose, as an independent oracle. Every time the page
 * code changed a rule and the restatement did not follow, the next morning's
 * audit filed false "National tour pages show wrong information" cards:
 * scored-only city set (BRO-4979/4980/4982/4983/4984, 72 + 273 errors), hub
 * local rows (BRO-6728), hub suburbs (BRO-8576, 65 errors).
 *
 * This test runs both sides on the same inputs, so a rule change in
 * src/lib/tour-cities.ts or src/lib/tour-schedule.ts that the audit does not
 * mirror fails in the change's own PR, not in production a day later.
 * Calls the real exported functions on both sides (CLAUDE.md rule 15).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { citySlug, hubSuburbMap, pageSlugFor, tourCityPages, stopDateRange } from '../../src/lib/tour-cities';
import { getTourNowNext, type TourStop } from '../../src/lib/tour-schedule';

const require = createRequire(import.meta.url);
const A = require('../../scripts/lib/tour-page-audit.js');

const HUBS = {
  'los-angeles-ca': { name: 'Los Angeles, CA', launched: true, tic: { venueCities: [['Costa Mesa', 'CA'], ['Long Beach', 'CA'], ['Los Angeles', 'CA']] } },
  'washington-dc': { name: 'Washington, DC', launched: true, tic: { venueCities: [['Tysons', 'VA']] } },
  'chicago-il': { name: 'Chicago, IL', launched: false, tic: { venueCities: [['Aurora', 'IL']] } },
};
const CITIES = ['Los Angeles, CA', 'Costa Mesa, CA', 'Long Beach, CA', 'Washington, DC', 'Tysons, VA', 'Chicago, IL', 'Aurora, IL',
  'Montréal, QC', 'St. Louis, MO', 'Winston-Salem, NC', 'Boston, MA', 'Portland, OR', 'Portland, ME', 'Mexico City, MX'];

// Seeded PRNG so a failure reproduces.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;

function fixture(seed: number, today: string) {
  const r = rng(seed);
  const base = Date.parse(`${today}T00:00:00Z`);
  const tours = Array.from({ length: 30 }, (_, i) => {
    const stops: TourStop[] = [];
    let t = base - Math.floor(r() * 500) * DAY;
    for (let k = 0, n = 1 + Math.floor(r() * 14); k < n; k++) {
      const len = Math.floor(r() * 20);
      stops.push({ city: CITIES[Math.floor(r() * CITIES.length)], venue: `V${k}`, start: iso(t), end: iso(t + len * DAY) });
      t += (len + 1 + Math.floor(r() * 40)) * DAY;
    }
    return { id: `t${i}`, status: r() < 0.2 ? 'closed' : 'open', listed: r() < 0.7, stops };
  });
  return tours;
}

test('hubSuburbMap and the page slug a stop links agree (audit vs src)', () => {
  const src = hubSuburbMap(HUBS);
  const audit = A.hubSuburbMap(HUBS);
  assert.deepEqual([...audit.entries()].sort(), [...src.entries()].sort());
  for (const c of CITIES) {
    assert.equal(A.citySlug(c), citySlug(c), c);
    assert.equal(A.stopPageSlug(c, audit), pageSlugFor(c, src), c);
  }
});

test('the city pages the audit expects are the pages the site builds (BRO-4979, BRO-8576 class)', () => {
  const subs = hubSuburbMap(HUBS);
  for (const seed of [1, 2, 3, 7, 42, 2026]) {
    for (const today of ['2026-10-12', '2026-12-01', '2027-03-15']) {
      const tours = fixture(seed, today);
      const schedules = Object.fromEntries(tours.map(t => [t.id, { stops: t.stops }]));
      const listedIds = new Set(tours.filter(t => t.listed).map(t => t.id));
      const audit = A.expectedCities({ tours, schedules, listedIds, today, suburbMap: subs });
      // The site's caller (data-tour-cities.ts getTourCities) passes non-closed tours only.
      const src = tourCityPages(tours.filter(t => t.status !== 'closed'), today, subs);
      const at = `seed ${seed} on ${today}`;
      assert.deepEqual([...audit.keys()].sort(), [...src.keys()].sort(), `${at}: city page set`);
      for (const [slug, p] of src) {
        const e = audit.get(slug);
        assert.equal(e.city, p.city, `${at}: ${slug} city`);
        assert.equal(e.indexed, p.indexed, `${at}: ${slug} indexed`);
        assert.deepEqual(e.stops.map((s: { showId: string; start: string }) => `${s.showId}@${s.start}`), p.stops.map(s => `${s.showId}@${s.start}`), `${at}: ${slug} stops`);
      }
    }
  }
});

test('Now in / Next agree with the site (audit nowNext vs getTourNowNext)', () => {
  for (const seed of [5, 11]) {
    for (const t of fixture(seed, '2026-12-01')) {
      for (const d of ['2025-01-01', '2026-06-30', '2026-12-01', '2027-08-01']) {
        assert.deepEqual(A.nowNext(t.stops, d), getTourNowNext(t.stops, d), `${t.id} on ${d}`);
      }
    }
  }
});

test('the audit reads back the date ranges the site renders', () => {
  for (const t of fixture(9, '2026-12-01')) {
    for (const s of t.stops) assert.ok(A.rangeMatchesStop(stopDateRange(s.start, s.end), s), `${stopDateRange(s.start, s.end)} vs ${s.start}..${s.end}`);
  }
});

// The 2026-12-01 cascade: the live build trailed a schedule refresh by one
// stop, so page row i was data stop i+1 and every row's own correct city link
// was judged against the next stop's city (44 false schedule-city-unlinked).
test('a schedule row\'s city link is judged by its own city, not the data stop at its index (BRO-7118)', () => {
  const stops = [
    { city: 'Boston, MA', venue: 'Opera House', start: '2026-12-01', end: '2026-12-13' },
    { city: 'Portland, ME', venue: 'Merrill', start: '2026-12-15', end: '2026-12-20' },
  ];
  // Live page still shows a dropped first stop, so its rows sit one index off.
  const rows = [
    { city: 'St. Louis, MO', venue: 'Fox', range: 'Nov 24–29', cityHref: '/tours/st-louis-mo' },
    { city: 'Boston, MA', venue: 'Opera House', range: 'Dec 1–13', cityHref: '/tours/boston-ma' },
    { city: 'Portland, ME', venue: 'Merrill', range: 'Dec 15–20', cityHref: '/tours/portland-me' },
  ];
  const pages = new Set(['st-louis-mo', 'boston-ma', 'portland-me']);
  const page = {
    tourSubtitle: 'National Tour', now: null, next: null, hasSchedule: true, scheduleCount: 3,
    scheduleAll: rows, scheduleShown: [], ticketHrefs: [], jsonLd: [],
  };
  const f = A.checkShowPage({ url: '/show/a', page, show: { id: 'a', status: 'open' }, schedule: { stops }, todays: ['2026-11-30', '2026-12-01'], cityPages: pages, cityPagesPrev: pages, pageSlug: (c: string) => A.citySlug(c) });
  assert.deepEqual(f.filter((x: { code: string }) => /^schedule-city-/.test(x.code)), [], 'every row links its own city page');
  // A row that really lacks its link is still caught.
  rows[2].cityHref = null as unknown as string;
  const g = A.checkShowPage({ url: '/show/a', page, show: { id: 'a', status: 'open' }, schedule: { stops }, todays: ['2026-11-30', '2026-12-01'], cityPages: pages, cityPagesPrev: pages, pageSlug: (c: string) => A.citySlug(c) });
  assert.deepEqual(g.filter((x: { code: string }) => x.code === 'schedule-city-unlinked').map((x: { message: string }) => x.message), ['row Portland, ME should link /tours/portland-me']);
});
