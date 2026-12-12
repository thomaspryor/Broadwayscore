/**
 * BRO-9178: columbiaspectator had no listing strategy (SERP-only, skipped in opening-window runs), so
 * The Fantasticks, Much Ado and To the Playground were found days later by audit-aggregator-gap.
 * Fixture is trimmed anchors from the live https://www.columbiaspectator.com/arts-and-culture/ (2026-12-11).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { extractListingUrls } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.columbiaspectator;

test('columbiaspectator has a listing-html strategy on the arts section', () => {
  assert.ok(cfg, 'columbiaspectator missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'listing-html');
  assert.equal(cfg.perShowSerp, true, 'keeps the per-show SERP the outlet had before, so a review off the section page is still found');
  assert.match(cfg.url, /columbiaspectator\.com\/arts-and-culture\//);
  assert.equal(poller.SKIP_OUTLETS.has('columbiaspectator'), false);
});

test('listing fixture yields the To The Playground review and drops non-review posts', () => {
  assert.ok(cfg, 'columbiaspectator missing from OUTLET_STRATEGY_CONFIG');
  const html = fs.readFileSync(new URL('./fixtures/columbiaspectator-listing.html', import.meta.url), 'utf8');
  const all = extractListingUrls(html, 'columbiaspectator.com', {});
  const kept = all.filter((i) => cfg.urlFilter.test(i.url)).map((i) => i.url);
  assert.ok(all.length > kept.length, 'fixture must hold a non-review negative');
  assert.ok(kept.some((u) => u.includes('review-to-the-playground')), 'To The Playground review');
  assert.ok(kept.every((u) => /\/review-/.test(u)));
});

test('a listing URL on the bare host counts as already filed when the stored review uses www (BRO-9178)', () => {
  const { sameArticleUrl } = require('./lib/url-utils');
  const stored = 'https://www.columbiaspectator.com/arts-and-culture/2026/11/24/review-its-a-wonderful-life-a-live-radio-play/';
  const polled = 'https://columbiaspectator.com/arts-and-culture/2026/11/24/review-its-a-wonderful-life-a-live-radio-play/';
  assert.equal(sameArticleUrl(stored, polled), true);
  assert.equal(sameArticleUrl(stored, polled.replace('11/24', '11/25')), false);
});
