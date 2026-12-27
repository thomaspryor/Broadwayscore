/**
 * BRO-9466: theatrely was SERP-only, so the opening-window runs skipped it and the first pass missed Specimen,
 * Wanted and Spring Awakening. Webflow site, no feed; its sitemap lists every /post/ with a lastmod.
 * Fixture: scripts/fixtures/theatrely-sitemap-2026-12-16.xml (cut of the live sitemap).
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

const XML = fs.readFileSync(new URL('./fixtures/theatrely-sitemap-2026-12-16.xml', import.meta.url), 'utf8');
const BASE = 'https://www.theatrely.com/post/';
const mk = (id, d) => ({ id, title: id, venue: 'V', category: 'off-broadway', status: 'open', openingDate: d, previewsStartDate: d });
const SPECIMEN = mk('specimen-off-broadway-2026', '2026-10-31');
const WANTED = mk('wanted-2022', '2026-11-09');
const SPRING = { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', venue: 'Brooklyn Academy of Music', category: 'off-broadway', status: 'open', openingDate: '2026-12-14', previewsStartDate: '2026-12-14' };

test('theatrely reads its sitemap and is not skipped', () => {
  assert.equal(poller.SKIP_OUTLETS.has('theatrely'), false);
  const c = poller.OUTLET_STRATEGY_CONFIG.theatrely;
  assert.equal(c.strategy, 'sitemap');
  assert.equal(c.urlTemplate(2026), 'https://www.theatrely.com/sitemap.xml');
});

test('the hourly opening-window run selects theatrely (it was SERP-only before)', () => {
  const { outlets } = selectWindowOutlets({
    windowShows: [SPRING], allShows: [SPRING, SPECIMEN, WANTED], allReviews: [SPECIMEN, WANTED].map((x) => ({ outletId: 'theatrely', showId: x.id })), now: Date.parse('2026-12-14T13:00:00Z'),
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS,
  });
  assert.ok(outlets.includes('theatrely'), `window outlets: ${outlets.join(', ')}`);
});

test('sitemap filter keeps the missed reviews (incl. one with no "review" in the slug) and drops non-posts', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG.theatrely;
  const urls = helpers.parseSitemapXml(XML, new Date('2000-01-01T00:00:00Z'), c.urlFilter).map((i) => i.url);
  for (const slug of ['an-astonishing-new-spring-awakening-for-today', 'the-clarke-sisters-get-their-broadway-debut-in-wanted-review']) {
    assert.ok(urls.includes(BASE + slug), `${slug} in sitemap results`);
  }
  for (const u of ['https://www.theatrely.com', 'https://www.theatrely.com/advertise', 'https://www.theatrely.com/fall-preview']) {
    assert.ok(!urls.includes(u), `${u} must be dropped`);
  }
  assert.ok(!urls.some((u) => /\/tag\//.test(u)), 'tag pages dropped');
  for (const slug of ['the-executrix-waiting-for-lefty-review-roundup', 'just-in-time-maybe-happy-ending-review-refreshers', 'just-in-time-will-close-on-broadway', 'the-heart-announces-broadway-transfer-this-spring', 'exit-interview-the-team-behind-two-strangers-carry-a-cake-across-new-york-say-farewell-to-broadway']) {
    assert.ok(!urls.includes(BASE + slug), `${slug} must be dropped`);
  }
  assert.equal(c.reviewsOnly, true);
  assert.equal(c.pageConfirmAll, true);
});

test('a headline-style slug with no "review" (Spring Awakening) becomes a page-confirm candidate on this outlet', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG.theatrely;
  const item = { url: BASE + 'an-astonishing-new-spring-awakening-for-today', publishDate: '2026-12-14' };
  const got = helpers.findPageConfirmCandidates(item, [SPRING], { reviewOnlyFeed: !!c.reviewsOnly, nowMs: Date.parse('2026-12-14T20:00:00Z') });
  assert.deepEqual(got.map((g) => g.show.id), [SPRING.id]);
});
