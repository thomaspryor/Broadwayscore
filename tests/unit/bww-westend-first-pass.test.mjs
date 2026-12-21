// BRO-8126: the first pass kept missing BroadwayWorld's Off-West End reviews. Ceilidh The Musical (10-31),
// Speculations (11-06) and Goblin (11-20) were each found first by the hourly audit-aggregator-gap sweep
// (data/audit/opening-grades.json firstPassMisses). BWW's only first-pass reader was the per-show poller's
// broadwayworld-westend site search, which runs in the press-night windows, and the outlet-listing poller's
// opening-window run never read BWW because it sat in SKIP_OUTLETS. The window run now reads BWW's London listing.
// URLs are the recorded review URLs (data/review-texts/<show>/broadwayworld--*.json). The anchor text follows BWW's
// "Review: TITLE, Venue" form; matching reads the headline, never metadata taken from the URL (CLAUDE.md section 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([])); // never the live shows.json
const poller = require('../../scripts/outlet-listing-poller.js');
const ow = require('../../scripts/lib/outlet-opening-window.js');
const { findMatchingShows } = require('../../scripts/lib/outlet-listing-helpers.js');

const CEILIDH_URL = 'https://www.broadwayworld.com/westend/article/Review-CEILIDH-Shoreditch-Town-Hall-20261030';
const SPECULATIONS_URL = 'https://www.broadwayworld.com/westend/article/Review-SPECULATIONS-Marylebone-Theatre-20261104';
const GOBLIN_URL = 'https://www.broadwayworld.com/westend/article/Review-GOBLIN-Park-Theatre-20261119';
const LISTING = `<html><body>
  <a href="/westend/article/Review-GOBLIN-Park-Theatre-20261119"><img src="/img/goblin.jpg" alt=""></a>
  <a href="/westend/article/Review-GOBLIN-Park-Theatre-20261119">Review: GOBLIN, Park Theatre</a>
  <a href="${SPECULATIONS_URL}">Review: SPECULATIONS, Marylebone Theatre</a>
  <a href="/westend/article/Review-CEILIDH-Shoreditch-Town-Hall-20261030">Review: CEILIDH, Shoreditch Town Hall</a>
  <a href="/westend/article/Review-Roundup-Critics-Weigh-In-On-SOMETHING-20261101">Review Roundup: SOMETHING</a>
  <a href="/westend/article/Photos-First-Look-at-GOBLIN-at-Park-Theatre-20261110">Photos: First Look at GOBLIN</a>
  <a href="/article/Review-HAMILTON-Richard-Rodgers-Theatre-20261101">Review: HAMILTON</a>
</body></html>`;

const goblin = { id: 'goblin-off-west-end-2026', title: 'Goblin', category: 'off-west-end', status: 'open', openingDate: '2026-11-19', venue: 'Park Theatre' };
const ceilidh = { id: 'ceilidh-the-musical-off-west-end-2026', title: 'Ceilidh The Musical', category: 'off-west-end', status: 'open', openingDate: '2026-10-29', venue: 'Shoreditch Town Hall' };
const speculations = { id: 'speculations-off-west-end-2026', title: 'Speculations', category: 'off-west-end', status: 'open', openingDate: '2026-11-05', venue: 'Marylebone Theatre' };
const DAY = 86400000;

// The window run that should have filed Goblin: 2026-11-20 01:00Z, about 3h after the 22:00Z embargo and before
// the sweep's 03:49Z find. BWW reviewed earlier London shows, as reviews.json records.
function windowSelection(windowShows, now, skipOutlets) {
  const past = [1, 2, 3].map((i) => ({ id: `owe-${i}`, category: 'off-west-end', openingDate: new Date(now - 20 * i * DAY).toISOString().slice(0, 10), status: 'open' }));
  const pastBway = [1, 2, 3].map((i) => ({ id: `bway-${i}`, category: 'broadway', openingDate: new Date(now - 20 * i * DAY).toISOString().slice(0, 10), status: 'open' }));
  const allShows = [...windowShows, ...past, ...pastBway];
  const allReviews = [...past, ...pastBway].map((s) => ({ outletId: 'broadwayworld', showId: s.id }));
  return ow.windowRunOutlets({
    windowShows, allShows, allReviews, outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets, now,
  }).outlets;
}

test('Goblin: the opening-window run polls broadwayworld (it was in SKIP_OUTLETS, so the run never read BWW)', () => {
  const now = Date.parse('2026-11-20T01:00:00Z');
  const win = ow.selectWindowShows([goblin], now);
  assert.deepEqual(win.map((s) => s.id), [goblin.id]);
  assert.ok(windowSelection(win, now, poller.WINDOW_SKIP_OUTLETS).includes('broadwayworld'));
  assert.equal(ow.windowStrategyFor('broadwayworld', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'listing-html');
});

test('the daily run still skips broadwayworld; only the window run reads its London listing', () => {
  assert.ok(poller.SKIP_OUTLETS.has('broadwayworld'));
  assert.ok(!poller.WINDOW_SKIP_OUTLETS.has('broadwayworld'));
  assert.ok(poller.WINDOW_SKIP_OUTLETS.has('loureviews'), 'loureviews keeps its own poller in both modes');
});

test('a Broadway-only window never fetches the London listing', () => {
  const now = Date.parse('2026-11-20T01:00:00Z');
  const bway = { id: 'some-play-broadway-2026', title: 'Some Play', category: 'broadway', status: 'open', openingDate: '2026-11-19' };
  assert.ok(!windowSelection([bway], now, poller.WINDOW_SKIP_OUTLETS).includes('broadwayworld'));
  assert.ok(windowSelection([bway, goblin], now, poller.WINDOW_SKIP_OUTLETS).includes('broadwayworld'), 'a mixed window reads it');
  assert.deepEqual(ow.poolForMarkets([bway, goblin], poller.OUTLET_STRATEGY_CONFIG.broadwayworld.markets).map((s) => s.id), [goblin.id],
    'its items are matched to London shows only');
  assert.deepEqual(ow.poolForMarkets([bway, goblin], undefined).length, 2, 'configs without markets keep the whole pool');
});

test('urlFilter keeps single London reviews and drops roundups, photos and US articles', () => {
  const f = poller.BWW_WESTEND_REVIEW_URL_FILTER;
  for (const u of [CEILIDH_URL, SPECULATIONS_URL, GOBLIN_URL, 'https://www.broadwayworld.com/westend/article/BWW-Review-OLD-STYLE-20190101']) assert.ok(f.test(u), u);
  for (const u of [
    'https://www.broadwayworld.com/westend/article/Review-Roundup-Critics-Weigh-In-On-SOMETHING-20261101',
    'https://www.broadwayworld.com/westend/article/Photos-First-Look-at-GOBLIN-at-Park-Theatre-20261110',
    'https://www.broadwayworld.com/article/Review-HAMILTON-Richard-Rodgers-Theatre-20261101',
    'https://www.broadwayworld.com/westend/local-reviews/',
  ]) assert.ok(!f.test(u), u);
});

test('the listing read yields all three missed reviews, each matched to its show by headline', async () => {
  const c = poller.OUTLET_STRATEGY_CONFIG.broadwayworld;
  assert.equal(c.strategy, 'listing-html');
  assert.equal(c.url, 'https://www.broadwayworld.com/westend/local-reviews/');
  let paid = 0;
  const log = console.log; console.log = () => {};
  let items;
  try {
    items = await poller.fetchViaListingHtml('broadwayworld', c.url, c.urlFilter, c.usePlainFetch,
      { paidFallback: c.paidFallback, plainFetch: async () => LISTING, paidFetch: async () => { paid++; return null; } });
  } finally { console.log = log; }
  assert.equal(paid, 0, 'a good plain read costs nothing');
  const path = (u) => new URL(u).pathname;
  assert.deepEqual(items.map((i) => path(i.url)).sort(), [CEILIDH_URL, GOBLIN_URL, SPECULATIONS_URL].map(path).sort());
  const shows = [goblin, ceilidh, speculations];
  for (const [url, id] of [[GOBLIN_URL, goblin.id], [CEILIDH_URL, ceilidh.id], [SPECULATIONS_URL, speculations.id]]) {
    const it = items.find((i) => path(i.url) === path(url));
    // Headline only: the URL slug is not consulted for the match.
    assert.deepEqual(findMatchingShows(it.headline, '', shows, '').map((s) => s.id), [id], it.headline);
  }
});

test('a Cloudflare-blocked plain read falls back to one paid fetch on the full run', async () => {
  const c = poller.OUTLET_STRATEGY_CONFIG.broadwayworld;
  let paid = 0;
  const log = console.log; console.log = () => {};
  let items;
  try {
    items = await poller.fetchViaListingHtml('broadwayworld', c.url, c.urlFilter, c.usePlainFetch, {
      paidFallback: c.paidFallback,
      plainFetch: async () => { throw new Error('HTTP 403'); },
      paidFetch: async () => { paid++; return { content: LISTING }; },
    });
  } finally { console.log = log; }
  assert.equal(paid, 1);
  assert.ok(items.some((i) => i.url.endsWith('/westend/article/Review-GOBLIN-Park-Theatre-20261119')));
});
