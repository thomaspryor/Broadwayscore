/**
 * BRO-9656: theatre-south-east had no listing strategy, so the first pass relied on SERP and missed
 * It's a Wonderful Life, One Day the Musical and Sherlock's Last Tape (found later by audit-aggregator-gap).
 * Fixture is a live copy of https://theatresoutheast.com/feed/ (2026-12-20).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG['theatre-south-east'];

test('theatre-south-east has an rss listing strategy', () => {
  assert.ok(cfg, 'theatre-south-east missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /theatresoutheast\.com\/feed/);
  assert.equal(poller.SKIP_OUTLETS.has('theatre-south-east'), false);
});

test('feed fixture yields the missed reviews and drops listings/features', () => {
  assert.ok(cfg, 'theatre-south-east missing from OUTLET_STRATEGY_CONFIG');
  const xml = fs.readFileSync(new URL('./fixtures/theatre-south-east-feed.xml', import.meta.url), 'utf8');
  const items = parseRssFeed(xml, new Date('2026-01-01'));
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  for (const slug of ['sherlocks-last-tape-southwark-playhouse-borough-review', 'one-day-the-musical-garrick-theatre-review']) {
    assert.ok(kept.some((u) => u.includes(slug)), slug);
  }
  assert.ok(!kept.some((u) => /listings|round-up|artistic-director/.test(u)), 'non-reviews must be filtered');
});
