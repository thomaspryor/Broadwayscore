/**
 * BRO-8619: london-theatre-reviews (slugless /post.cfm?p=N URLs) had no listing strategy and was
 * dropped by extractListingUrls' 2-segment nav guard, so the first pass missed it on Nero,
 * Relative Motion and Club NVRLND (all found later by audit-aggregator-gap).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { extractListingUrls } = require('./lib/outlet-listing-helpers');

test('london-theatre-reviews has a listing-html strategy on its homepage', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['london-theatre-reviews'];
  assert.equal(c.strategy, 'listing-html');
  assert.match(c.url, /londontheatrereviews\.co\.uk\/$/);
  assert.equal(poller.SKIP_OUTLETS.has('london-theatre-reviews'), false);
});

test('listing fixture yields post.cfm review URLs with titles (Club NVRLND)', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['london-theatre-reviews'];
  const html = fs.readFileSync(new URL('./fixtures/londontheatrereviews-home.html', import.meta.url), 'utf8');
  const items = extractListingUrls(html, 'londontheatrereviews.co.uk').filter((i) => c.urlFilter.test(i.url));
  const club = items.find((i) => i.url.endsWith('post.cfm?p=29763'));
  assert.ok(club, 'Club NVRLND post found');
  assert.match(club.headline, /Club NVRLND/);
});

test('numeric-id query guard does not admit bare nav pages', () => {
  const html = '<a href="/index.cfm">Home page nav</a><a href="/post.cfm?x=1">Other thing here</a>';
  assert.equal(extractListingUrls(html, 'londontheatrereviews.co.uk').length, 0);
});
