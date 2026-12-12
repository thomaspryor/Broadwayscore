// BRO-8820: the first pass kept missing The Spy in the Stalls reviews (Speculations, A Homo Alone 2, Jack and The Beanstalk).
// Its RSS feed holds only the 2 newest posts, so reviews fell off before the run read them. Read the posts API instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');

test('Spy in the Stalls is a page-confirmed wp-api window feed, not the 2-item RSS', () => {
  const cfg = poller.WP_API_CONFIG['the-spy-in-the-stalls'];
  assert.ok(cfg, 'needs a WP_API_CONFIG entry');
  assert.match(cfg.params, /per_page=100/);
  assert.equal(cfg.pageConfirmAll, true);
  assert.equal(cfg.keepCensus, true);
  for (const u of ['https://thespyinthestalls.com/2026/11/speculations/', 'https://thespyinthestalls.com/2026/12/jack-and-the-beanstalk/'])
    assert.ok(cfg.urlFilter.test(u), u);
  assert.ok(!cfg.urlFilter.test('https://thespyinthestalls.com/about/'));
  assert.equal(ow.windowStrategyFor('the-spy-in-the-stalls', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'wp-api');
});

test('an Off-West End opening selects the-spy-in-the-stalls for the window run', () => {
  const NOW = Date.parse('2026-12-04T09:00:00Z');
  const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);
  const show = { id: 'jack-and-the-beanstalk-off-west-end-2026', category: 'off-west-end', openingDate: day(1), status: 'open' };
  const past = [1, 2].map((i) => ({ id: `owe-${i}`, category: 'off-west-end', openingDate: day(20 * i), status: 'open' }));
  const reviews = past.map((s) => ({ outletId: 'the-spy-in-the-stalls', showId: s.id }));
  const sel = ow.selectWindowOutlets({
    windowShows: [show], allShows: [show, ...past], allReviews: reviews,
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, now: NOW,
  });
  assert.ok(sel.outlets.includes('the-spy-in-the-stalls'), sel.outlets.join(','));
});
