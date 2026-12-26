/**
 * BRO-8509: londonlivinglarge had no listing strategy, so the first pass relied on SERP and missed
 * Desire Under the Elms, Eurotrash and The Afronauts (all found days later by audit-aggregator-gap).
 * Its Blogger Atom feed lists every review. The fixture is a trimmed live copy of
 * https://www.londonlivinglarge.com/feeds/posts/default (2026-11-29).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.londonlivinglarge;

test('londonlivinglarge has an rss listing strategy on the Blogger feed', () => {
  assert.ok(cfg, 'londonlivinglarge missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /londonlivinglarge\.com\/feeds\/posts\/default/);
  assert.equal(poller.SKIP_OUTLETS.has('londonlivinglarge'), false);
});

test('feed fixture yields the three missed Off-West End / West End reviews', () => {
  assert.ok(cfg, 'londonlivinglarge missing from OUTLET_STRATEGY_CONFIG');
  const xml = fs.readFileSync(new URL('./fixtures/londonlivinglarge-feed.xml', import.meta.url), 'utf8');
  const items = parseRssFeed(xml, new Date('2026-01-01'));
  const urls = items.map((i) => i.url);
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  assert.ok(items.some((i) => /Tate Britain/.test(i.headline)), 'fixture must hold the exhibition negative');
  assert.ok(!poller.applyRssFilters(items, cfg).some((i) => /Tate Britain/.test(i.headline)), 'gallery exhibition must be filtered out');
  for (const slug of ['desire-under-elms-almeida-theatre-nov', 'eurotrash-young-vic-nov-13-2026-jan-9', 'the-afronauts-royal-court-theatre-nov']) {
    assert.ok(kept.some((u) => u.includes(slug)), slug);
  }
});
