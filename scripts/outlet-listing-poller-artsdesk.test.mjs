/**
 * BRO-9429: artsdesk files dance-led reviews under /dance/, so the /theatre-only
 * filter and listing never saw Matthew Bourne's Cinderella (found 4 days late by
 * audit-aggregator-gap). The poller must read the dance and opera sections.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const { extractListingUrls } = require('./lib/outlet-listing-helpers');

const c = poller.OUTLET_STRATEGY_CONFIG.artsdesk;

test('artsdesk reads the dance and opera listings as well as theatre', () => {
  assert.equal(c.strategy, 'listing-html');
  assert.match(c.url, /theartsdesk\.com\/theatre$/);
  assert.ok(c.extraUrls.includes('https://theartsdesk.com/dance'));
  assert.ok(c.extraUrls.includes('https://theartsdesk.com/opera'));
});

test('filter keeps the Cinderella dance review and theatre reviews, drops section pages', () => {
  const html = fs.readFileSync(new URL('./fixtures/artsdesk-dance-listing.html', import.meta.url), 'utf8');
  const urls = extractListingUrls(html, 'theartsdesk.com').filter((i) => c.urlFilter.test(i.url)).map((i) => i.url);
  assert.ok(urls.some((u) => u.includes('/dance/matthew-bournes-cinderella-sadlers-wells-review-')), 'Cinderella');
  assert.ok(c.urlFilter.test('https://theartsdesk.com/theatre/lives-others-adelphi-theatre-review-slick-staging'));
  assert.ok(!c.urlFilter.test('https://theartsdesk.com/dance'));
  assert.ok(!c.urlFilter.test('https://theartsdesk.com/film/some-film-review-x'));
});

test('the recovery census also lists artsdesk dance and opera reviews', () => {
  const src = require('./lib/outlet-census-sources.js');
  const reg = src.LONDON_SOURCES.artsdesk ? src.LONDON_SOURCES : src.SOURCES;
  const f = reg.artsdesk.urlFilter;
  assert.ok(f.test('https://theartsdesk.com/dance/matthew-bournes-cinderella-sadlers-wells-review-rhinestones-amid-rubble'));
  assert.ok(f.test('https://theartsdesk.com/theatre/lives-others-adelphi-theatre-review-slick-staging'));
  assert.ok(!f.test('https://theartsdesk.com/dance/best-2025-dance'));
});
