// BRO-8618: the first pass kept missing Theatre Weekly's Off-West End reviews (Cranford, Nine Night, Club NVRLND).
// Its RSS feed holds only the 10 newest posts (news included), so reviews fell off before the run read them.
// The opening-window lane must read the posts API (100 newest) instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');

const URLS = [
  'https://theatreweekly.com/review-cranford-at-orange-tree-theatre/',
  'https://theatreweekly.com/review-nine-night-at-kiln-theatre',
  'https://theatreweekly.com/review-club-nvrlnd-at-the-vaults/',
];

test('Theatre Weekly is a wp-api window feed, page-confirmed, not the 10-item RSS', () => {
  const cfg = poller.WP_API_CONFIG['theatre-weekly'];
  assert.ok(cfg, 'theatre-weekly needs a WP_API_CONFIG entry');
  assert.match(cfg.params, /per_page=100/);
  assert.equal(cfg.pageConfirmAll, true);
  assert.equal(cfg.keepCensus, true);
  for (const u of URLS) assert.ok(cfg.urlFilter.test(u), u);
  assert.ok(!cfg.urlFilter.test('https://theatreweekly.com/first-look-rehearsal-images-released-for-new-revival-of-nine-night-at-kiln-theatre/'));
  assert.equal(ow.windowStrategyFor('theatre-weekly', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'wp-api');
});

test('an Off-West End opening selects theatre-weekly for the window run', () => {
  const NOW = Date.parse('2026-11-04T09:00:00Z');
  const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);
  const show = { id: 'cranford-off-west-end-2026', category: 'off-west-end', openingDate: day(1), status: 'open' };
  const past = [1, 2].map((i) => ({ id: `owe-${i}`, category: 'off-west-end', openingDate: day(20 * i), status: 'open' }));
  const reviews = past.map((s) => ({ outletId: 'theatre-weekly', showId: s.id }));
  const sel = ow.selectWindowOutlets({
    windowShows: [show], allShows: [show, ...past], allReviews: reviews,
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, now: NOW,
  });
  assert.ok(sel.outlets.includes('theatre-weekly'), sel.outlets.join(','));
});
