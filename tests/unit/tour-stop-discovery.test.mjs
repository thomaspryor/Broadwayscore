/**
 * tour-stop-discovery (BRO-4656): which tour stops get a local-review search,
 * the query and window, and the publish-date check after ingest.
 *
 * Run: node --test tests/unit/tour-stop-discovery.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeUrl } = require('../../scripts/lib/regional-serp-discovery.js');
const { selectDueStops, buildStopQuery, buildStopDateRange, stopDateWindowArg, looksLikeScreenVersion, unregisteredLooksLikeStopReview, stopKey } = require('../../scripts/lib/tour-stop-discovery.js');

const now = new Date('2026-10-05T12:00:00Z');
const show = { id: 'spamalot-tour-2025', title: 'Spamalot' };
const schedules = { 'spamalot-tour-2025': { stops: [
  { city: 'Worcester, MA', start: '2026-10-02', end: '2026-10-04' },
  { city: 'Spokane, WA', start: '2026-08-25', end: '2026-08-26' },
  { city: 'Denver, CO', start: '2026-01-06', end: '2026-01-18' },
  { city: 'Tampa, FL', start: '2026-11-03', end: '2026-11-08' },
] } };

test('recent stops are due weekly; older ones until done (max 3 attempts), newest first, up to the cap; future never', () => {
  const [worcester, spokane, denver] = schedules[show.id].stops;
  const due = selectDueStops([show], schedules, {}, { now, backfill: 1 });
  assert.deepEqual(due.map(d => `${d.why}:${d.stop.city}`), ['recent:Worcester, MA', 'backfill:Spokane, WA']);
  const state = {
    [stopKey(show.id, worcester)]: { at: '2026-10-03', done: true, attempts: 1 },
    [stopKey(show.id, spokane)]: { at: '2026-10-01', done: true, attempts: 1 },
  };
  assert.deepEqual(selectDueStops([show], schedules, state, { now, backfill: 5 }).map(d => d.stop.city), ['Denver, CO']);
  // Searched a week ago: due again while the stop is recent.
  state[stopKey(show.id, worcester)].at = '2026-09-28';
  assert.deepEqual(selectDueStops([show], schedules, state, { now, backfill: 0 }).map(d => d.stop.city), ['Worcester, MA']);
  // Cut short twice: retried; a third failed attempt retires it.
  state[stopKey(show.id, denver)] = { at: '2026-10-04', done: false, attempts: 2 };
  assert.deepEqual(selectDueStops([show], schedules, state, { now, backfill: 5 }).map(d => d.stop.city), ['Worcester, MA', 'Denver, CO']);
  state[stopKey(show.id, denver)].attempts = 3;
  assert.deepEqual(selectDueStops([show], schedules, state, { now, backfill: 5 }).map(d => d.stop.city), ['Worcester, MA']);
  assert.deepEqual(selectDueStops([{ id: 'none', title: 'X' }], schedules, {}, { now, backfill: 5 }), []);
  // A long engagement stays recent while it plays, past the 4-week mark.
  const long = { boston: { stops: [{ city: 'Boston, MA', start: '2026-08-23', end: '2026-11-15' }] } };
  assert.equal(selectDueStops([{ id: 'boston', title: 'Wicked' }], long, {}, { now })[0].why, 'recent');
});

test('query names the city; window runs a week before opening to a month after closing, never past tomorrow', () => {
  const denver = schedules[show.id].stops[2];
  assert.equal(buildStopQuery(show, denver), '"Spamalot" review Denver');
  const r = buildStopDateRange(denver, now);
  assert.equal(r.dateMin.toISOString().slice(0, 10), '2025-12-30');
  assert.equal(r.dateMax.toISOString().slice(0, 10), '2026-02-17');
  assert.equal(buildStopDateRange(schedules[show.id].stops[0], now).dateMax.toISOString().slice(0, 10), '2026-10-06');
});

test('ingest gets the full stop window, never clipped to today', () => {
  assert.equal(stopDateWindowArg(schedules[show.id].stops[2]), '2025-12-30,2026-02-17');
});

test('screen versions are rejected by title, URL section or release wording; stage reviews mentioning the movie pass', () => {
  assert.equal(looksLikeScreenVersion({ url: 'https://buffalonews.com/entertainment/movies/wicked-for-good/', title: "'Wicked: For Good' review" }), true);
  assert.equal(looksLikeScreenVersion({ url: 'https://x.com/a', title: 'Wicked movie review: Ariana shines' }), true);
  assert.equal(looksLikeScreenVersion({ url: 'https://x.com/a', title: 'Review: Wicked', description: 'now in theaters nationwide' }), true);
  assert.equal(looksLikeScreenVersion({ url: 'https://x.com/a', title: 'Beetlejuice tour review: the movie, live on stage', description: 'fans of the movie will love it' }), false);
  assert.equal(looksLikeScreenVersion({ url: 'https://x.com/theater/a', title: 'Review: Spamalot at the Buell' }), false);
  // A bare "box office" or "opening weekend" is the theatre's (BRO-4656 QA: Buffalo Rising's Suffs review).
  assert.equal(looksLikeScreenVersion({ url: 'https://x.com/a', title: 'Review: Suffs', description: 'The box office is at 650 Main St. Tickets remain for opening weekend.' }), false);
  assert.equal(looksLikeScreenVersion({ url: 'https://x.com/a', title: 'Wicked: For Good', description: 'a record opening weekend box office' }), true);
  // A news video clip found for the Des Moines stop (BRO-4656 first dry run).
  assert.equal(looksLikeScreenVersion({ url: 'https://www.yahoo.com/news/videos/wicked-musical-brings-oz-magic-214317790.html', title: 'Wicked musical brings Oz magic' }), true);
});

test('an unregistered domain is ingested only when its title names the show and says review', () => {
  assert.equal(unregisteredLooksLikeStopReview(show, { title: 'Spamalot review: knights who say ni' }), true);
  assert.equal(unregisteredLooksLikeStopReview(show, { title: 'Things to do in Denver this weekend' }), false);
  assert.equal(unregisteredLooksLikeStopReview(show, { title: 'Review: Wicked at the Buell' }), false);
  // Whole words only: SIX is not "Six Flags", Spamalot is not "Spamalotish".
  assert.equal(unregisteredLooksLikeStopReview({ title: 'SIX' }, { title: 'Six Flags Fright Fest review' }), false);
  assert.equal(unregisteredLooksLikeStopReview({ title: 'SIX' }, { title: 'Review: SIX at the Fox' }), true);
  assert.equal(unregisteredLooksLikeStopReview({ title: 'SIX' }, { title: 'Six the musical review: queens rule' }), true);
  assert.equal(unregisteredLooksLikeStopReview(show, { title: 'Spamalotish review' }), false);
  assert.equal(unregisteredLooksLikeStopReview({ title: 'Oh, Mary!' }, { title: 'Review: Oh, Mary! at the Bushnell' }), true);
});

test('a schedule row ending before it starts is never searched', () => {
  const tours = [{ id: 't' }];
  const schedules = { t: { stops: [{ city: 'Chicago, IL', start: '2022-11-17', end: '2022-01-14' }] } };
  assert.deepEqual(selectDueStops(tours, schedules, {}, { now: new Date('2026-10-05'), backfill: 5 }), []);
});

test('parseDateRange: a cross-New-Year run whose source repeats the start year ends the next year', () => {
  const { parseDateRange } = require('../../scripts/lib/tour-schedule.js');
  const r = parseDateRange('November 17, 2022–January 14, 2022');
  assert.equal(r.end.toISOString().slice(0, 10), '2023-01-14');
  assert.equal(parseDateRange('March 5, 2022–January 14, 2021'), null);
  assert.equal(parseDateRange('June 1, 2022–June 5, 2022').end.toISOString().slice(0, 10), '2022-06-05');
});

test('an overseas production on a country domain is never a tour stop review (BRO-4656)', () => {
  const { isOverseasHost } = require('../../scripts/lib/tour-stop-discovery.js');
  const { tourCandidateIsTour } = require('../../scripts/lib/regional-serp-discovery.js');
  const tour = { id: 'spamalot-tour-2025', title: 'Spamalot', market: 'tour' };
  // The Melbourne season review the first scheduled run ingested.
  const melbourne = { url: 'https://australianpridenetwork.com.au/monty-pythons-spamalot-review/', title: "Monty Python's SPAMALOT (review)" };
  assert.equal(isOverseasHost(melbourne.url), true);
  assert.equal(tourCandidateIsTour(tour, melbourne), false);
  for (const url of ['https://www.whatsonstage.com/x', 'https://www.thestage.co.uk/reviews/x', 'https://kurier.at/kultur/x']) {
    assert.equal(isOverseasHost(url), url.includes('.co.uk') || url.includes('.at/'), url);
  }
  // US, Canadian and Mexican sites, and generic ccTLDs used by US outlets.
  for (const url of ['https://www.theglobeandmail.com/x', 'https://nowtoronto.ca/x', 'https://www.milenio.mx/x', 'https://broadwayradio.fm/x', 'https://thetheatre.co/x', 'https://ladyadventure.tv/x']) {
    assert.equal(isOverseasHost(url), false, url);
  }
  assert.equal(tourCandidateIsTour(tour, { url: 'https://roughdraftatlanta.com/2026/07/23/spamalot-atlanta-review/', title: 'Spamalot review' }), true);
  // Non-tour shows are untouched (a West End review on a .co.uk site).
  assert.equal(tourCandidateIsTour({ id: 'x', market: 'west-end' }, { url: 'https://www.thestage.co.uk/reviews/x' }), true);
});

// BRO-10189: the provider hid most links and sent false empties; Anastasia's tour had 2 reviews.
const lib = () => require('../../scripts/lib/tour-stop-discovery.js');
const outlet = (u) => /washingtonpost|broadwayworld/.test(u);
const anastasia = { id: 'anastasia-tour-2018', title: 'Anastasia', market: 'tour' };

test('a hidden review is searched by its headline on its own site, and only that page is taken', () => {
  const { hiddenReviewQuery, pickHiddenPage } = lib();
  const row = { displayed_link: 'https://www.washingtonpost.com › Arts & Entertainment › Theater', title: "If you've seen one princess fairy tale, you know what to expect with ...", snippet: 'Anastasia at the Kennedy Center' };
  const w = hiddenReviewQuery(anastasia, row, outlet);
  assert.equal(w.query, "site:washingtonpost.com If you've seen one princess fairy tale, you know what to expect with");
  const page = { url: 'https://www.washingtonpost.com/lifestyle/x.html', title: 'If you\u2019ve seen one princess fairy tale, you know what to expect with Anastasia' };
  assert.equal(pickHiddenPage([{ url: 'https://www.washingtonpost.com/other', title: 'Anastasia at the Kennedy Center: tickets' }, page], w), page);
  assert.equal(pickHiddenPage([{ ...page, url: 'https://example.com/x' }], w), null);
});

test('hidden rows that do not name the show or do not look like a review are not paid for', () => {
  const { hiddenReviewQuery } = lib();
  for (const row of [
    { displayed_link: 'https://www.washingtonpost.com › theater', title: "Review: 'Contemporary Masters' by The Washington Ballet", snippet: '' },
    { displayed_link: 'https://www.zocdoc.com › Chicago', title: 'Dr. Anastasia Boksa, Optometrist', snippet: '' },
    { displayed_link: 'https://forum.broadwayworld.com › thread › Frozen-or-Anastasia', title: 'Frozen or Anastasia!? Or neither?', snippet: '' },
    { displayed_link: '', title: 'Anastasia review', snippet: '' },
  ]) assert.equal(hiddenReviewQuery(anastasia, row, outlet), null, row.title);
  assert.ok(hiddenReviewQuery(anastasia, { displayed_link: 'https://coolcleveland.com › 2020/02', title: 'Theater review: Anastasia at Playhouse Square', snippet: '' }, outlet));
});

test('the search uses the title the press prints', () => {
  const { searchTitle, buildStopQuery } = lib();
  assert.equal(searchTitle({ title: 'School of Rock – The Musical' }), 'School of Rock');
  assert.equal(searchTitle({ title: 'Back to the Future: The Musical' }), 'Back to the Future');
  assert.equal(searchTitle({ title: 'The Prom' }), 'The Prom');
  assert.equal(searchTitle({ title: 'High School Musical' }), 'High School Musical');
  assert.equal(buildStopQuery({ title: 'School of Rock – The Musical' }, { city: 'Houston, TX' }), '"School of Rock" review Houston');
});

test('a stop searched while the provider was failing is searched again, once', () => {
  const { SEARCH_VERSION } = lib();
  const stop = { city: 'Houston, TX', start: '2019-03-05', end: '2019-03-10' };
  const due = (prev) => selectDueStops([anastasia], { 'anastasia-tour-2018': { stops: [stop] } }, { 'anastasia-tour-2018|2019-03-05|Houston': prev }, { now: new Date('2026-12-31'), backfill: 5 }).length;
  assert.equal(due({ at: '2026-12-30', done: true, attempts: 1 }), 1);
  assert.equal(due({ at: '2026-10-20', done: true, attempts: 1 }), 0);
  assert.equal(due({ at: '2026-12-31', done: true, attempts: 1, v: SEARCH_VERSION }), 0);
});

test('a one-word title is confirmed by the stop it was searched for', () => {
  const { checkGenericTitleCandidate } = require('../../scripts/lib/generic-title-matching.js');
  const tour = { ...anastasia, venue: 'North American Tour', openingDate: '2018-10-09' };
  const ok = (stop, title, snippet = '', url = 'https://x.com/a', show = tour) => checkGenericTitleCandidate({ show: { ...show, tourStop: stop }, candidate: { title, snippet, url }, df: new Map([['anastasia', 2], ['chicago', 2]]) }).ok;
  const detroit = { city: 'Detroit, MI', venue: 'Fisher Theatre', start: '2019-06-11' };
  assert.equal(ok(detroit, 'Anastasia delights at the Fisher'), true);
  assert.equal(ok(detroit, 'Anastasia review', 'The tour plays Detroit this week'), true);
  assert.equal(ok(undefined, 'Anastasia delights at the Fisher'), false);
  // Local headlines that name no place: a quoted title, or a stage word beside it.
  assert.equal(ok(detroit, "'Anastasia' is musically and technically inviting but underlying story"), true);
  assert.equal(ok(detroit, 'Musical Review: \u201cAnastasia\u201d - The UCSD Guardian'), true);
  assert.equal(ok(detroit, "Anastasia Hayes - Women's Basketball - Middle Tennessee State"), false);
  assert.equal(ok(detroit, "'Judd' Review: Plainspoken Poetry", 'Anastasia'), false);
  assert.equal(ok(undefined, "'Anastasia' is a national tour musical"), false);
  // Another show whose text mentions the name; the year or city in the URL only; a city that is a common word.
  assert.equal(ok(detroit, 'On Your Feet! at the Fisher', 'Anastasia follows in June'), false);
  assert.equal(ok(detroit, 'Anastasia Steele returns', '', 'https://x.com/detroit-20190612'), false);
  assert.equal(ok({ city: 'Reading, PA', venue: '', start: '2019-06-11' }, 'Anastasia: worth reading'), false);
  // The title's own word is no proof of the stop.
  assert.equal(ok({ city: 'Chicago, IL', venue: '' }, 'Chicago review', '', 'https://x.com/a', { ...tour, title: 'Chicago' }), false);
});

test('a listing page titled with the show name alone is not the hidden review', () => {
  const { pickHiddenPage } = lib();
  const w = { host: 'cleveland.com', headline: 'Anastasia at Playhouse Square is a delight' };
  assert.equal(pickHiddenPage([{ url: 'https://www.cleveland.com/anastasia', title: 'Anastasia' }], w), null);
  assert.ok(pickHiddenPage([{ url: 'https://www.cleveland.com/r', title: 'Anastasia at Playhouse Square is' }], w));
});

test('a dated empty answer is asked again; undated, press-night and all-hidden ones are not', () => {
  const { datedEmptyReasks } = require('../../scripts/lib/serp-second-opinion-policy.js');
  const base = { query: '"Cats" review McAllen', dated: true, sdResults: [] };
  assert.equal(datedEmptyReasks(base, {}), 1);
  assert.equal(datedEmptyReasks({ ...base, emptyReasks: 3 }, {}), 3);
  assert.equal(datedEmptyReasks({ ...base, emptyReasks: 50 }, {}), 3);
  assert.equal(datedEmptyReasks({ ...base, dated: false, query: 'cats after:2019-10-11' }, {}), 1);
  assert.equal(datedEmptyReasks({ ...base, dated: false }, {}), 0);
  assert.equal(datedEmptyReasks({ ...base, emptyAuthoritative: false }, {}), 0);
  assert.equal(datedEmptyReasks({ ...base, opaqueDropped: 6 }, {}), 0);
  assert.equal(datedEmptyReasks({ ...base, sdResults: null }, {}), 0);
  assert.equal(datedEmptyReasks({ ...base, sdResults: [{}] }, {}), 0);
  assert.equal(datedEmptyReasks(base, { SERP_DATED_REASK: '0' }), 0);
});

test('each stop is asked a second time with the kind and year; only results naming the stop are kept from it', async () => {
  const { searchStop } = require('../../scripts/discover-tour-stop-reviews.js');
  const show = { id: 'rent-tour-2021', title: 'Rent', type: 'musical', market: 'tour', openingDate: '2021-09-30', closingDate: '2022-04-22' };
  const stop = { city: 'Detroit, MI', venue: 'Fisher Theatre', start: '2021-10-19', end: '2021-10-24' };
  const page = (url, title) => ({ url, title, description: '' });
  const bww = page('https://www.broadwayworld.com/michigan/article/Review-RENT', 'Review: RENT at Fisher Theatre');
  const car = page('https://cars.example.com/detroit', 'Car rental reviews');
  const chicago = page('https://www.broadwayworld.com/chicago/article/Review-RENT', 'Review: RENT National Tour in Chicago');
  const asked = [];
  // Every page is already known, so nothing is fetched; `candidates` counts what the search kept.
  const known = new Set([bww, car, chicago].map((p) => normalizeUrl(p.url)));
  const run = (dated, year) => searchStop({ show, stop }, [show], { ingests: 0 }, {}, Infinity, {}, known, async (q, o) => {
    asked.push(q); return o.dateRange ? dated : year;
  });
  const both = await run([car], [bww, { ...car }, chicago]);
  assert.deepEqual(asked, ['"Rent" review Detroit', '"Rent" musical review Detroit 2021']);
  assert.equal(both.candidates, 2);
  assert.equal(both.complete, true);
  // Either question failing leaves the stop open; only a dated failure is reported as one.
  const noDated = await run(null, [bww]);
  assert.deepEqual([noDated.searched, noDated.complete, noDated.serpFailed], [true, false, true]);
  const noYear = await run([car], null);
  assert.deepEqual([noYear.complete, noYear.serpFailed], [false, false]);
  assert.equal((await run(null, null)).searched, false);
});
