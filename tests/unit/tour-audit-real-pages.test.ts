/**
 * BRO-7118: runs the whole daily tour page audit (scripts/audit-tour-pages.js
 * auditTourPages) against the pages the CURRENT source renders, and expects no
 * errors.
 *
 * tour-audit-oracle-parity.test.ts compares the pure rules on both sides (page
 * set, slugs, dates). It could not see what lives only in page markup or in
 * how the audit is wired: the hub h1 "Bay Area Theater" (BRO-9110) is a string
 * in src/app/tours/[city]/page.tsx, so the audit called a correct page wrong
 * the morning after San Francisco launched. Here the real page components are
 * rendered and fed through the real audit, so page copy, markup, city hubs or
 * audit wiring that disagree fail in the change's own landing.
 *
 * Every city in data/city-hubs.json is rendered as launched, staged ones too:
 * a hub is checked before the day it goes live.
 *
 * Hermetic: shows, reviews, schedules and tickets are a fixture (tourFixture in
 * scripts/lib/tour-pages-from-source.js) and the clock is fixed. To run the
 * same comparison on the real corpus:
 *   TOUR_AUDIT_REAL_DATA=1 npx tsx --test tests/unit/tour-audit-real-pages.test.ts
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const REAL = process.env.TOUR_AUDIT_REAL_DATA === '1';
const TODAY = REAL ? new Date().toISOString().slice(0, 10) : '2026-12-22';
if (!REAL) mock.timers.enable({ apis: ['Date'], now: Date.parse(`${TODAY}T15:00:00Z`) });
process.env.NEXT_PUBLIC_FEATURES = 'tour,regional,westEnd,offBroadway,criticPages,castPages';

const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/tour-pages-from-source.js');
const fx = REAL ? S.realData() : S.tourFixture(S.allHubsLaunched(), TODAY);
if (!REAL) S.serveFixture(fx, TODAY);
const fromSource: (url: string) => Promise<{ status: number; text: string }> = S.siteFromSource(fx);
const A = require('../../scripts/lib/tour-page-audit.js');
const { auditTourPages } = require('../../scripts/audit-tour-pages.js');

interface Finding { severity: string; code: string; where: string; message: string }
async function errorsOf(today = TODAY): Promise<{ errors: string[]; pagesChecked: number; cityCount: number }> {
  const r = await auditTourPages({ data: fx, fetchText: fromSource, imageStatus: async () => 200, base: S.ORIGIN, today });
  // On the real corpus only the pages are judged here: data: findings are the daily job's.
  const errors = (r.findings as Finding[]).filter(f => f.severity === 'error' && !(REAL && f.where.startsWith('data:')));
  return { ...r, errors: errors.map(f => `${f.code} ${f.where}: ${f.message}`) };
}

test('the daily tour audit finds no error on the pages the current source renders', async () => {
  const r = await errorsOf();
  assert.deepEqual(r.errors, []);
});

const skip = REAL && 'fixture only';
const dayAfter = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// The turn of the year, and the days the fixture's tours play their
// last stop. Yesterday's build is still live until the next deploy.
test('no error day by day, from a build made that day or the day before', { skip }, async () => {
  const bad: string[] = [];
  try {
    for (const n of [0, 1, 2, 3, 7, 8, 9, 10, 24, 25, 26, 27, 28]) {
      const built = dayAfter(TODAY, n);
      mock.timers.setTime(Date.parse(`${built}T15:00:00Z`));
      for (const today of [built, dayAfter(built, 1)]) {
        bad.push(...(await errorsOf(today)).errors.map(e => `built ${built}, audited ${today}: ${e}`));
      }
    }
  } finally { mock.timers.setTime(Date.parse(`${TODAY}T15:00:00Z`)); }
  assert.deepEqual(bad.slice(0, 20), [], `${bad.length} error(s)`);
});

test('the fixture reaches every page shape the audit judges', { skip }, async () => {
  const html = async (p: string) => (await fromSource(S.ORIGIN + p)).text;
  for (const [slug, h] of Object.entries(fx.hubs as Record<string, { short: string }>)) {
    const page = A.parseCityPage(await html(`/tours/${slug}`));
    const locals = page.rows.filter((r: { showId: string }) => r.showId.endsWith('-regional-2026'));
    assert.deepEqual(locals.map((r: { section: string }) => r.section).sort(), ['ahead', 'now', 'now', 'past'], `${slug} lists its own productions (not the one closed before the hub started)`);
    assert.ok(page.rows.length > locals.length, `${slug} lists tour stops`);
    assert.ok(page.h1.includes(h.short), `${slug} h1 "${page.h1}"`);
  }
  assert.ok(A.parseCityPage(await html('/tours/threetour-ks')).robots.includes('noindex'), 'three scored tours: a noindex page');
  assert.equal((await fromSource(`${S.ORIGIN}/tours/twotour-ia`)).status, 404, 'two scored and two unscored tours: no page');
  const show = A.parseShowPage(await html('/show/fixture-a-tour-2026'));
  assert.ok(show.now, 'an open tour says "Now in"');
  assert.ok(show.scheduleAll.some((r: { ticketHref: string | null }) => r.ticketHref), 'a stop on sale links tickets');
  assert.ok(show.scheduleAll.some((r: { cityHref: string | null }) => r.cityHref) && show.scheduleAll.some((r: { cityHref: string | null }) => !r.cityHref), 'rows with and without a city page');
  assert.ok(A.parseShowPage(await html('/show/fixture-k-tour-2026')).next, 'an upcoming tour says "Next:"');
  assert.ok(show.reviewCount > 0);
});

// Each past false alarm, replayed: the audit rule as it was when the card was
// filed, against today's pages. Every one must turn the audit red here, which
// is what makes the first test stop that kind of drift before it deploys.
type Args = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const REPLAYS: Array<{ cards: string; fn: string; old: (a: Args) => Args; codes: string[] }> = [
  {
    cards: 'BRO-9110: a hub h1 had to name the home city', fn: 'checkCityPage', codes: ['city-h1'],
    old: a => ({ ...a, expected: { ...a.expected, hub: a.expected.hub && { ...a.expected.hub, short: undefined, name: undefined } } }),
  },
  { cards: 'BRO-8576: a suburb row had to link its own city', fn: 'checkShowPage', codes: ['schedule-city-dead-link'], old: a => ({ ...a, pageSlug: A.citySlug }) },
  { cards: 'BRO-6728: a hub could list tours only', fn: 'checkCityPage', codes: ['city-row-unknown-show'], old: a => ({ ...a, localShows: [] }) },
  {
    cards: 'BRO-4979, 4980, 4982, 4983, 4984: unscored tours counted towards a city page', fn: 'expectedCities',
    codes: ['list-city-missing', 'schedule-city-unlinked', 'city-should-index', 'city-missing-from-sitemap', 'city-page-status'],
    old: a => ({ ...a, listedIds: new Set(a.tours.map((t: { id: string }) => t.id)) }),
  },
];
for (const { cards, fn, old, codes } of REPLAYS) {
  test(`the old rule goes red here: ${cards}`, { skip }, async () => {
    const now = A[fn];
    A[fn] = (a: Args) => now(old(a));
    try {
      const got = new Set((await errorsOf()).errors.map(e => e.split(' ')[0]));
      assert.deepEqual(codes.filter(c => !got.has(c)), [], `errors raised: ${[...got].join(', ')}`);
    } finally { A[fn] = now; }
  });
}
