/**
 * BRO-9466: every past theatrely first-pass miss (Specimen, Wanted, Spring Awakening), replayed an hour after posting
 * through the poller's own listing read, filing decision and page check in opening-window mode.
 *
 * The first fix read theatrely's sitemap. Webflow rebuilds that only on a full site publish (on 2027-01-01 it was still the
 * 2026-12-14 copy, without 4 newer posts), and Wanted was dropped even when listed: its title is a common word. The old guard
 * tested only the url filter, so it stayed green. Fixture: cut of the live /category/reviews page.
 * Run: node --test scripts/outlet-listing-poller-theatrely.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const row = (id, title, venue, category, previewsStartDate, openingDate, extra) => ({ id, title, venue, category, market: 'broadway', status: 'open', previewsStartDate, openingDate, closingDate: null, ...extra });
// Rows as in shows.json (credits cut to the names the reviews print).
const WANTED = row('wanted-2022', 'Wanted', 'James Earl Jones Theatre', 'broadway', '2026-10-15', '2026-11-08', { cast: [{ name: 'Solea Pfeiffer', role: 'Mary Clarke' }] });
const SPRING = row('spring-awakening-off-broadway-2026', 'Spring Awakening', 'Studio Seaview', 'off-broadway', '2026-11-27', '2026-12-13', { cast: [{ name: 'Amalia Yoo', role: 'Ilse' }] });
const SPECIMEN = row('specimen-off-broadway-2026', 'Specimen', 'Axis Theatre', 'off-broadway', '2026-10-28', '2026-10-30', { closingDate: '2026-11-21', cast: [{ name: 'Brian Barnhart', role: 'Performer' }] });
const INVALID = row('the-imaginary-invalid-2026', 'The Imaginary Invalid', 'Todd Haimes Theatre', 'broadway', '2026-09-25', '2026-10-22', { cast: [{ name: 'Rachel Bloom', role: 'Toinette' }] });
const SHOWS = [WANTED, SPRING, SPECIMEN, INVALID];
process.on('exit', require('./lib/shows-json-fixture.js').useShowsFixture(SHOWS));
const poller = require('./outlet-listing-poller.js');
const helpers = require('./lib/outlet-listing-helpers');
const ow = require('./lib/outlet-opening-window');
const { decideFiling } = require('./lib/outlet-item-filing.js');
const og = require('./lib/opening-grade.js');

const CFG = poller.OUTLET_STRATEGY_CONFIG.theatrely;
const LISTING = fs.readFileSync(new URL('./fixtures/theatrely-category-reviews-2027-01-01.html', import.meta.url), 'utf8');
const POST = 'https://www.theatrely.com/post/';
const HOUR = 3600e3;
// postedAt: the page's own "publish-date" (New York time), in UTC.
const CASES = [
  { show: WANTED, slug: 'the-clarke-sisters-get-their-broadway-debut-in-wanted-review', printed: 'November 8, 2026 10:00 PM', day: '2026-11-08', posted: '2026-11-09T03:00:00Z' },
  { show: SPRING, slug: 'an-astonishing-new-spring-awakening-for-today', printed: 'December 14, 2026 10:00 AM', day: '2026-12-14', posted: '2026-12-14T15:00:00Z' },
  // Not one of the card's shows: the sitemap fix's url filter threw it out on "cast-".
  { show: INVALID, slug: 'the-imaginary-invalid-with-a-starry-cast-hits-broadway-review', printed: 'October 22, 2026 10:20 PM', day: '2026-10-22', posted: '2026-10-23T02:20:00Z' },
];

const listed = () => poller.fetchViaListingConfig('theatrely', CFG, {
  listingFetch: (id, url, filter, plain, o) => poller.fetchViaListingHtml(id, url, filter, plain, { ...o, plainFetch: async () => LISTING }),
});
async function filed(item, show, printed, now, body = `${show.title} at ${show.venue}, with ${show.cast[0].name}.`) {
  const html = `<html><body><h1>${item.headline}</h1><div class="publish-date">${printed}</div><p>${body} ${'It runs ninety minutes. '.repeat(80)}</p></body></html>`;
  const pool = ow.selectWindowShows(SHOWS, now);
  const r = await decideFiling(item, {
    outletId: 'theatrely', outletCfg: CFG, win: true, activeShows: pool, feedPool: pool, lateShows: ow.selectLateWindowShows(SHOWS, now), liveShows: SHOWS, allShows: SHOWS, now, log: () => {},
    confirm: (u, c, { lateOnly, ...o }) => poller.confirmOnPage(u, c, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => html }),
  });
  return { ids: r.matchedShows.map((s) => s.id), date: r.stubDate };
}

test('the first pass reads the reviews page, free, in every opening-window run', () => {
  assert.equal(CFG.strategy, 'listing-html', 'the sitemap goes weeks without an update');
  assert.equal(CFG.usePlainFetch, true);
  const { outlets } = ow.selectWindowOutlets({
    windowShows: [SPRING], allShows: SHOWS, allReviews: [SPECIMEN, SPRING].map((x) => ({ outletId: 'theatrely', showId: x.id })), now: Date.parse('2026-12-14T13:00:00Z'),
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS,
  });
  assert.ok(outlets.includes('theatrely'), `window outlets: ${outlets.join(', ')}`);
});

for (const c of CASES) {
  test(`${c.show.title}: the read an hour after posting files the review, with its own date`, async () => {
    const item = (await listed()).find((i) => i.url === POST + c.slug); // www: the bare host refuses TLS
    assert.ok(item, 'on the listing, on the www host');
    assert.equal(item.publishDate, undefined, 'the listing prints author join dates, never used');
    assert.deepEqual(await filed(item, c.show, c.printed, Date.parse(c.posted) + HOUR), { ids: [c.show.id], date: c.day });
  });
}

test('the headline is the story title, never the "read more" button', async () => {
  const items = await listed();
  assert.ok(items.length >= 18); // the fixture has 24 posts, six of them roundups or revisits
  assert.ok(!items.some((i) => /read more/i.test(i.headline)));
  assert.ok(!items.some((i) => /refreshers/.test(i.url)), 'revisits of long-runners stay out');
  assert.ok(!items.some((i) => /round-?up/.test(i.url)), 'multi-show roundups are never one show\'s review');
});

test('multi-show slugs are not listed', () => {
  const re = require('./outlet-listing-poller.js').THEATRELY_REVIEW_URL_FILTER;
  assert.ok(!re.test('https://www.theatrely.com/post/journeys-of-the-soul-a-christmas-carol-and-interstate-reviews'));
  assert.ok(re.test('https://www.theatrely.com/post/an-excellent-downstate-has-moved-to-broadway-review'));
});

test('a common-word title needs capitals in the headline and a credit on the page', async () => {
  const c = CASES[0];
  const now = Date.parse(c.posted) + HOUR;
  const item = { url: POST + c.slug, headline: 'The Clarke Sisters Get Their Broadway Debut In WANTED — Review' };
  assert.deepEqual((await filed({ ...item, headline: 'The Most Wanted Seat On Broadway — Review' }, c.show, c.printed, now)).ids, []);
  assert.deepEqual((await filed(item, c.show, c.printed, now, 'Wanted posters everywhere.')).ids, []);
  const caps = helpers.headlinePrintsCapsTitle;
  assert.ok(caps('GIANT: John Lithgow’s Uneasy Dahl – Review', 'giant'));
  assert.ok(!caps('A LITTLE GIANT Stands Tall — Review', 'giant'), 'part of a longer title');
  assert.ok(!caps('WANTED MUSICAL OPENS ON BROADWAY', 'wanted'), 'an all-capitals headline says nothing');
});

test('Specimen was never a miss: theatrely only announced it, and the history forgets such a row', async () => {
  const slug = 'specimen-returns-to-axis-theatre-company-this-fall';
  assert.ok(!(await listed()).some((i) => i.url.includes(slug)), 'not on the reviews page');
  const miss = (showId, outletId = 'theatrely') => ({ category: 'off-broadway', outletId, showId, title: showId, embargoAt: '2026-10-31T02:00:00.000Z', cause: 'discovery-gap', at: '2026-10-31T10:22:02.000Z' });
  const files = {
    [SPECIMEN.id]: [{ _file: `${SPECIMEN.id}/theatrely--emily-wyrwa.json`, outletId: 'theatrely', wrongProduction: true, contentTier: 'invalid', rejectionReason: 'not_a_review' },
      { _file: `${SPECIMEN.id}/variety--a.json`, outletId: 'variety', contentTier: 'invalid', rejectionReason: 'garbage_text' }],
    [WANTED.id]: [{ _file: `${WANTED.id}/theatrely--joey-sims.json`, outletId: 'theatrely', contentTier: 'complete' }],
  };
  const kept = og.mergeMissHistory([miss(SPECIMEN.id), miss(WANTED.id), miss(SPECIMEN.id, 'variety'), miss(SPRING.id)], [], { nowMs: Date.parse('2026-12-20T00:00:00Z'), filesOf: (id) => files[id] || [] });
  assert.deepEqual(kept.map((r) => `${r.showId}|${r.outletId}`).sort(), [SPECIMEN.id + '|variety', SPRING.id + '|theatrely', WANTED.id + '|theatrely'].sort(),
    'a real review holding a 404 page, and a row with no file on disk, still count');
});
