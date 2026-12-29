// BRO-9078: All That Dazzles was counted as missed by the first pass on three London openings. Each is replayed here at
// the first hourly window tick after the review was posted (post times: the outlet's own feed), through the real window
// selection, outlet selection, poller config, filing decision and page check.
//  - The Lives of Others (opened 10-29, posted 11-01 23:59 UTC, sweep 11-02 04:12): only the daily poller existed (window
//    runs began 11-06), and the next tick was day 4, past the 3-day West End window of the time (7 since BRO-8828).
//  - Iphigenie en Tauride (posted 11-07 13:35 UTC, hand ingest 15:01): the window poller read it later the same day; its 3h
//    cron was being dropped for 6-10h. Cadence is guarded by first-pass-redispatch and nytimes-hourly-tick tests.
//  - Pinocchio: venue name, guarded by scripts/lib/outlet-listing-spoken-venue.test.mjs; replayed here end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ow = require('../../scripts/lib/outlet-opening-window.js');
const { decideFiling } = require('../../scripts/lib/outlet-item-filing.js');
const { parseRssFeed } = require('../../scripts/lib/outlet-listing-helpers.js');
const poller = require('../../scripts/outlet-listing-poller.js');
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');

const ATD = 'all-that-dazzles-uk';
const show = (o) => ({ status: 'open', market: 'west-end', category: 'west-end', closingDate: null, cast: [], creativeTeam: [], ...o });
const LIVES = show({ id: 'the-lives-of-others-west-end-2026', title: 'The Lives of Others', venue: 'Adelphi Theatre', previewsStartDate: '2026-10-14', openingDate: '2026-10-29', closingDate: '2027-01-09' });
const IPHIGENIE = show({ id: 'iphigenie-en-tauride-english-national-opera-west-end-2026', title: 'Iphigenie en Tauride - English National Opera', venue: 'London Coliseum', type: 'opera', previewsStartDate: '2026-11-06', openingDate: '2026-11-06', closingDate: '2026-11-14' });
const PINOCCHIO = show({ id: 'pinocchio-globe-off-west-end-2026', title: 'Pinocchio - Globe', venue: 'Globe Theatre', category: 'off-west-end', previewsStartDate: '2026-11-28', openingDate: '2026-12-06', closingDate: '2027-01-03' });
const SHOWS = [LIVES, IPHIGENIE, PINOCCHIO];
useShowsFixture(SHOWS);

const CASES = [
  { show: LIVES, headline: 'Review: The Lives Of Others (Adelphi Theatre)', slug: 'review-the-lives-of-others-adelphi-theatre', posted: '2026-11-01T23:59:01Z', tick: '2026-11-02T00:47:00Z' },
  { show: IPHIGENIE, headline: 'Review: Iphigénie en Tauride (London Coliseum)', slug: 'review-iphigenie-en-tauride-london-coliseum', posted: '2026-11-07T13:35:26Z', tick: '2026-11-07T13:47:00Z' },
  { show: PINOCCHIO, headline: 'Review: Pinocchio (Shakespeare’s Globe)', slug: 'review-pinocchio-shakespeare-s-globe-1', posted: '2026-12-06T23:30:00Z', tick: '2026-12-06T23:47:00Z' },
];

const feedOf = (c) => `<?xml version="1.0"?><rss version="2.0"><channel><item><title><![CDATA[${c.headline}]]></title><link>https://www.allthatdazzles.co.uk/post/${c.slug}</link><pubDate>${new Date(c.posted).toUTCString()}</pubDate></item></channel></rss>`;
// Only what the outlet prints in its page header; no review text.
const pageOf = (c) => `<html><head><title>${c.headline}</title></head><body><article><h1>${c.headline}</h1><p>All That Dazzles. 4 min read. Review by A Critic. ${'A review of the production. '.repeat(30)}</p></article></body></html>`;

async function fileAtTick(c) {
  const now = Date.parse(c.tick);
  const [item] = poller.applyRssFilters(parseRssFeed(feedOf(c), new Date(now - 14 * 86400000)), poller.OUTLET_STRATEGY_CONFIG[ATD]);
  assert.ok(item, 'the feed item survives the outlet filters');
  const activeShows = ow.selectWindowShows(SHOWS, now);
  const stats = { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 };
  const r = await decideFiling(item, {
    outletId: ATD, outletCfg: poller.OUTLET_STRATEGY_CONFIG[ATD], win: true, now, log: () => {},
    activeShows, lateShows: ow.selectLateWindowShows(SHOWS, now), feedPool: activeShows, liveShows: SHOWS, allShows: SHOWS,
    confirm: (url, candidates, o) => poller.confirmOnPage(url, candidates, stats, { ...o, fetcher: async () => pageOf(c) }),
  });
  return r.matchedShows.map((s) => s.id);
}

for (const c of CASES) {
  test(`${c.show.title}: the first window tick after the post reads the outlet and files the review`, async () => {
    const now = Date.parse(c.tick);
    const windowShows = ow.selectWindowShows(SHOWS, now);
    assert.ok(windowShows.some((s) => s.id === c.show.id), 'the show is in the window at the tick');
    // The outlet has reviewed this market before, and nothing else is needed for the run to read it.
    const reviews = SHOWS.filter((s) => s.category === c.show.category).map((s) => ({ outletId: ATD, showId: s.id }));
    const { outlets } = ow.windowRunOutlets({
      windowShows, lateShows: ow.selectLateWindowShows(SHOWS, now), allShows: SHOWS, allReviews: reviews, now,
      outletStrategyConfig: { [ATD]: poller.OUTLET_STRATEGY_CONFIG[ATD] }, wpApiConfig: {}, skipOutlets: poller.WINDOW_SKIP_OUTLETS,
    });
    assert.ok(outlets.includes(ATD), 'the run reads All That Dazzles');
    assert.deepEqual(await fileAtTick(c), [c.show.id]);
  });
}

test('the outlet stays on its free feed, so the hourly --max-paid 0 tick can read it', () => {
  assert.equal(poller.OUTLET_STRATEGY_CONFIG[ATD].strategy, 'rss');
  assert.ok(!poller.WINDOW_SKIP_OUTLETS.has(ATD) && !poller.SKIP_OUTLETS.has(ATD));
});

test('a review of the same title at another house files nothing', async () => {
  const other = { ...CASES[2], headline: 'Review: Pinocchio (Watermill Theatre)', slug: 'review-pinocchio-watermill-theatre' };
  assert.deepEqual(await fileAtTick(other), []);
});

// The class: outlets that print the house or the cast in brackets. normalizeTitle deletes "(...)", so the page check
// never saw them (BRO-9078). 253 of 8,492 live reviews of shows opened since 2026-06 confirm only with brackets read.
const h = require('../../scripts/lib/outlet-listing-helpers.js');
const at = { nowMs: Date.parse('2026-11-02'), otherShows: [] };

test('a credited show confirms on a cast member named only in brackets', () => {
  const credited = { ...LIVES, cast: [{ name: 'Stephen Dillane', role: 'Unknown' }] };
  assert.equal(h.pageConfirmsShow('The Lives of Others: a Stasi officer (Stephen Dillane) listens in.', credited, at), true);
  assert.equal(h.pageConfirmsShow('The Lives of Others: a Stasi officer (Another Actor) listens in.', credited, at), false);
});

test('a title interrupted by a bracket still matches, and no phrase spans the two readings', () => {
  assert.ok(h.pageNamesTitle('Tonight: The Lives (and loves) of Others.', LIVES));
  assert.equal(h.pageNamesTitle('Others came. (The) Lives of', LIVES), false);
});

test('a short credit-less title matches on a house the headline prints in brackets', () => {
  const fish = show({ id: 'fish', title: 'Fish', venue: 'Royal Court Theatre', previewsStartDate: '2026-10-20', openingDate: '2026-10-29' });
  const find = (hl) => h.findMatchingShows(hl, '/post/fish', [fish], '', { nowMs: at.nowMs, publishDate: '2026-11-01' }).map((s) => s.id);
  assert.deepEqual(find('Review: Fish (Royal Court Theatre)'), ['fish']);
  const pool = { allShows: [fish], publishDate: '2026-11-01' };
  assert.deepEqual(h.preferNamedVenue([fish], 'Review: Fish (Royal Court Theatre)', '/post/fish', pool), [fish]);
  assert.deepEqual(h.preferNamedVenue([fish], 'Review: Fish (Kiln Theatre)', '/post/fish', pool), [], 'another house in the brackets is another production');
  const london = show({ id: 'tide', title: 'London Tide', venue: 'Lyttelton Theatre' });
  assert.equal(h.headlineNamesOtherHouse(london, 'Review: London Tide (Lyttlelton Theatre)'), false, 'the outlet misspells the Lyttelton');
});

test('a same-house show mentioned only in a bracket does not void the match; one the page reviews does', () => {
  const rival = show({ id: 'rival', title: 'The Winter Plot', venue: 'Adelphi Theatre', openingDate: '2026-10-01' });
  const o = { ...at, otherShows: [rival] };
  assert.equal(h.pageConfirmsShow('The Lives of Others (Adelphi Theatre) stars A Critic (last seen in The Winter Plot).', LIVES, o), true);
  assert.equal(h.pageConfirmsShow('The Lives of Others and The Winter Plot, both at the Adelphi Theatre.', LIVES, o), false);
});

test('only a known London house in brackets vetoes; companies, origin notes and subtitles do not', () => {
  const other = (title, venue, headline) => h.headlineNamesOtherHouse(show({ id: 'x', title, venue }), headline);
  assert.equal(other('Iphigenie en Tauride', 'London Coliseum', 'Review: Iphigenie en Tauride (English National Opera)'), false);
  assert.equal(other('Fish', 'Royal Court Theatre', 'Review: Fish (Frantic Theatre Company)'), false);
  assert.equal(other('Fish', 'Adelphi Theatre', 'Review: Fish (direct from the Young Vic) – Adelphi'), false);
  assert.equal(other('Fish', 'Adelphi Theatre', 'Review: Fish (direct from the Young Vic)'), false);
  assert.equal(other('Fish', 'Adelphi Theatre', 'Review: Fish (Young Vic) – Adelphi Theatre'), false);
  assert.equal(other('Fish', 'Royal Court Theatre', 'Review: Fish (Kiln Theatre)'), true);
  assert.equal(other('Fish', 'Royal Court Theatre', 'Review: Fish (Adelphi Theatre)'), true);
  assert.equal(other('Fish', 'Royal Court Theatre', 'Review: Fish (A New Musical) at Hackney Empire'), true, 'a subtitle in brackets still vetoes on the house after it');
});
