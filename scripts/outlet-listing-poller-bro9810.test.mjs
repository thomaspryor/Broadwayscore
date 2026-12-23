// BRO-9810: fringereview was read from /feed/ (interviews/news only), so reviews were missed at first pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const ow = require('./lib/outlet-opening-window.js');

test('fringereview reads the reviews feed, not the interviews/news feed', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG.fringereview;
  assert.equal(c.strategy, 'rss');
  assert.equal(c.url, 'https://fringereview.co.uk/review/feed/');
  // bare-title headlines on a UK-wide feed must be page-confirmed (reviewer warning)
  assert.equal(c.pageConfirmUnlabelled, true);
  assert.equal(c.titleLedReviews, true);
});

test('fringereview is window-pollable for the missed Off-West-End openings', () => {
  assert.ok(ow.windowStrategyFor('fringereview', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG));
  for (const [id, d] of [['relative-motion-off-west-end-2026', '2026-11-17'], ['attention-off-west-end-2026', '2026-11-24'], ['sherlocks-last-tape-off-west-end-2026', '2026-12-16']]) {
    const win = ow.selectWindowShows([{ id, category: 'off-west-end', openingDate: d }], Date.parse(d + 'T15:00:00Z'));
    assert.equal(win.length, 1, id);
  }
});
