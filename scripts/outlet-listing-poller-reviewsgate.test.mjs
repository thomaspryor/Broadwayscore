/**
 * BRO-8610: reviewsgate had no listing strategy, so the first pass missed The Moth, Dogstar and
 * Relative Motion (all found days later by audit-aggregator-gap). Squarespace RSS lists every review.
 * Fixture: 3 live items (2026-12-01) + 3 items rebuilt from the real URLs/headline format of the misses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, findMatchingShows } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.reviewsgate;

test('reviewsgate has an rss listing strategy on the .co.uk Squarespace feed', () => {
  assert.ok(cfg, 'reviewsgate missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /reviewsgate\.co\.uk\/all-reviews\?format=rss/);
  assert.equal(cfg.pageConfirmAll, true, 'mixed feed + venue addresses (Swiss Cottage) need page confirmation');
  const reg = JSON.parse(fs.readFileSync(new URL('../data/outlet-registry.json', import.meta.url), 'utf8'));
  const rg = (reg.outlets || reg).reviewsgate;
  assert.equal(rg.domain, 'reviewsgate.co.uk', 'reviewsgate.com is an unrelated site; SERP fallback must use .co.uk');
  assert.equal(poller.SKIP_OUTLETS.has('reviewsgate'), false);
});

test('feed fixture yields the three missed Off-West End reviews and matches their shows', () => {
  assert.ok(cfg, 'reviewsgate missing from OUTLET_STRATEGY_CONFIG');
  const xml = fs.readFileSync(new URL('./fixtures/reviewsgate-feed.xml', import.meta.url), 'utf8');
  const kept = poller.applyRssFilters(parseRssFeed(xml, new Date('2026-01-01')), cfg);
  const want = {
    'the-moth-off-west-end-2026': 'the-mothby-paul-herzberg',
    'dogstar-off-west-end-2026': '/dogstar-by-daisy-hall',
    'relative-motion-off-west-end-2026': '/relative-motion-by-stephanie-greenwood',
  };
  for (const [, slug] of Object.entries(want)) {
    assert.ok(kept.some((i) => i.url.includes(slug)), slug);
  }
  const all = JSON.parse(fs.readFileSync(new URL('../data/shows.json', import.meta.url), 'utf8'));
  const shows = (all.shows || all).filter((s) => s.id in want);
  assert.equal(shows.length, 3, 'real shows.json entries for the three misses');
  for (const [id, slug] of Object.entries(want)) {
    const item = kept.find((i) => i.url.includes(slug));
    const hits = findMatchingShows(item.headline, item.url.split('/').pop(), shows).map((m) => m.id || m.showId || m.show?.id);
    assert.ok(hits.includes(id), `${id} not matched from "${item.headline}" (got ${JSON.stringify(hits)})`);
  }
});
