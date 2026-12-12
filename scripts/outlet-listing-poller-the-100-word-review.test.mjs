/**
 * BRO-9246: the-100-word-review was SERP-only, so the opening-window runs skipped it and the first pass missed
 * The Good Thief, Fantasma and The Conversation (each found days later by audit-aggregator-gap). It is a
 * Squarespace site with no feed; its sitemap lists every post with a lastmod, review slugs end "-at-<venue>".
 *
 * Fixture: scripts/fixtures/the100wordreview-sitemap-2026-12-12.xml, a cut of the live sitemap (2026-12-12).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const helpers = require('./lib/outlet-listing-helpers');
const { selectWindowOutlets } = require('./lib/outlet-opening-window');

const XML = fs.readFileSync(new URL('./fixtures/the100wordreview-sitemap-2026-12-12.xml', import.meta.url), 'utf8');
const BASE = 'https://www.the100wordreview.com/';
const show = (id, title, venue, openingDate) => ({ id, title, venue, category: 'off-broadway', status: 'open', openingDate, previewsStartDate: openingDate });
const CONVERSATION = show('the-conversation-off-broadway-2026', 'The Conversation', 'Astor Place Theatre', '2026-12-08');
const FANTASMA = show('fantasma-off-broadway-2026', 'Fantasma', '59E59 Theaters', '2026-11-23');
const GOOD_THIEF = show('the-good-thief-off-broadway-2026', 'The Good Thief', 'Irish Repertory Theatre', '2026-11-18');

test('the-100-word-review reads its sitemap and is not skipped', () => {
  assert.equal(poller.SKIP_OUTLETS.has('the-100-word-review'), false);
  const c = poller.OUTLET_STRATEGY_CONFIG['the-100-word-review'];
  assert.equal(c.strategy, 'sitemap');
  assert.equal(c.urlTemplate(2026), BASE + 'sitemap.xml');
});

test('the hourly opening-window run selects it for an Off-Broadway opening (it was SERP-only before)', () => {
  const { outlets } = selectWindowOutlets({
    windowShows: [CONVERSATION], allShows: [CONVERSATION, FANTASMA, GOOD_THIEF], allReviews: [FANTASMA, GOOD_THIEF].map((x) => ({ outletId: 'the-100-word-review', showId: x.id })), now: Date.parse('2026-12-09T13:00:00Z'),
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS,
  });
  assert.ok(outlets.includes('the-100-word-review'), `window outlets: ${outlets.join(', ')}`);
});

test('sitemap filter keeps the three missed reviews and drops the index, essays and commentary', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['the-100-word-review'];
  // Cutoff before every fixture date, so the negatives below are dropped by the filter, not by age.
  const urls = helpers.parseSitemapXml(XML, new Date('2000-01-01T00:00:00Z'), c.urlFilter).map((i) => i.url);
  for (const slug of ['the-good-thief-at-irish-rep', 'fantasma-at-59e59-theaters', 'the-conversation-at-astor-place-theatre']) {
    assert.ok(urls.includes(BASE + slug), `${slug} in ${urls.join(', ')}`);
  }
  for (const slug of ['about', 'subscribe', 'home', 'all-reviews', 'a-tale-of-two-musicals', '44themusical']) {
    assert.ok(!urls.includes(BASE + slug), `${slug} must be dropped`);
  }
  assert.ok(!urls.some((u) => /300-word-commentary/.test(u)), 'commentary dropped');
});
