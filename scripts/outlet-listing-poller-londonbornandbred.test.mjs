/**
 * BRO-9215: londonbornandbred had no listing strategy, so the first pass relied on SERP and missed
 * Fly You Fools, Dick Whittington And His Cat and Stick Man (all found days later by audit-aggregator-gap).
 * The fixture is a live copy of https://www.londonbornandbred.co.uk/blog-feed.xml (2026-12-11).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.londonbornandbred;

test('londonbornandbred has an rss listing strategy on its blog feed', () => {
  assert.ok(cfg, 'londonbornandbred missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /londonbornandbred\.co\.uk\/blog-feed\.xml/);
  assert.equal(poller.SKIP_OUTLETS.has('londonbornandbred'), false);
});

test('feed fixture yields the three missed Off-West End reviews', () => {
  assert.ok(cfg, 'londonbornandbred missing from OUTLET_STRATEGY_CONFIG');
  const xml = fs.readFileSync(new URL('./fixtures/londonbornandbred-feed.xml', import.meta.url), 'utf8');
  const items = parseRssFeed(xml, new Date('2026-01-01'));
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  assert.ok(!kept.some((u) => /cinderella-buttons-undone|jack-off-the-beanstalk|sophie-s-surprise|christmas-shows-2026/.test(u)), 'promo and listicle posts must be dropped');
  for (const slug of ['review-of-fly-you-fools-at-southwark-playhouse', 'review-of-dick-whittington-and-his-cat-adults-only', 'stick-man-the-review']) {
    assert.ok(kept.some((u) => u.includes(slug)), slug);
  }
});

test('feed is title-led so promo, listicle and non-review posts are not filed as reviews', () => {
  assert.equal(cfg.titleLedReviews, true);
  const { itemReadsAsReview } = require('./lib/outlet-listing-helpers');
  const show = { id: 'x', title: 'Cinderella' };
  const base = 'https://www.londonbornandbred.co.uk/post/';
  const read = (slug, headline) => itemReadsAsReview({ url: base + slug, headline, description: '' }, show);
  assert.equal(read('christmas-shows-2026-london-s-best-festive-theatre-pantomimes-musicals', 'Christmas Shows 2026: best festive theatre'), false);
  assert.equal(read('sophie-s-surprise-christmas-party', "Sophie's Surprise Christmas Party"), false);
  assert.equal(read('review-of-fly-you-fools-at-southwark-playhouse', 'Review of Fly You Fools at Southwark Playhouse'), true);
});
