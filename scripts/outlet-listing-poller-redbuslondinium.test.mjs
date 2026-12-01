/**
 * BRO-8611: redbuslondinium had no listing strategy, so the first pass relied on SERP and missed
 * The Bridge, Goblin and Attention (all found days later by audit-aggregator-gap).
 * Fixture is a trimmed live copy of https://redbuslondinium.uk/feed/ (2026-12-01).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.redbuslondinium;

test('redbuslondinium has an rss listing strategy on the WordPress feed', () => {
  assert.ok(cfg, 'redbuslondinium missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /redbuslondinium\.uk\/feed/);
  assert.equal(poller.SKIP_OUTLETS.has('redbuslondinium'), false);
});

test('feed fixture yields Goblin and Attention reviews, drops non-review posts', () => {
  assert.ok(cfg, 'redbuslondinium missing from OUTLET_STRATEGY_CONFIG');
  const xml = fs.readFileSync(new URL('./fixtures/redbuslondinium-feed.xml', import.meta.url), 'utf8');
  const items = parseRssFeed(xml, new Date('2026-01-01'));
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  assert.ok(items.some((i) => /Pantomimes/.test(i.headline)), 'fixture must hold the non-review negative');
  assert.ok(!kept.some((u) => /pantomime/i.test(u)), 'non-review post must be filtered out');
  for (const slug of ['review-goblin-park-theatre', 'review-attention-bush-theatre']) {
    assert.ok(kept.some((u) => u.includes(slug)), slug);
  }
});
