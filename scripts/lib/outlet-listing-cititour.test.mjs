// BRO-8945: cititour was SERP-only, so opening-window runs skipped it and 3 shows were found late.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('../outlet-listing-poller.js');
const ow = require('./outlet-opening-window.js');

test('cititour has a window-pollable strategy (not SERP-only)', () => {
  assert.ok(ow.windowStrategyFor('cititour', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG));
  assert.ok(!poller.SKIP_OUTLETS.has('cititour'));
});

test('urlFilter keeps the real missed reviews and drops section pages', () => {
  const f = poller.CITITOUR_URL_FILTER;
  for (const u of [
    'https://cititour.com/NYC_News/Donna-Vivino-Kills-It-in-Kilgallen/11258',
    'https://cititour.com/NYC_News/Tom-Hiddleston-and-Hayley-Atwell-Make-the-Most-of-Much-Ado-About-Nothing/11227',
  ]) assert.ok(f.test(u), u);
  assert.ok(!f.test('https://cititour.com/NYC_News/'));
  assert.ok(!f.test('https://cititour.com/'));
});

test('Kilgallen opening is polled with cititour in window mode', () => {
  const shows = [{ id: 'kilgallen-off-broadway-2026', category: 'off-broadway', openingDate: '2026-12-04' }];
  const now = Date.parse('2026-12-04T15:00:00Z');
  const win = ow.selectWindowShows(shows, now);
  assert.equal(win.length, 1);
  assert.ok(ow.windowStrategyFor('cititour', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG));
});

test('image-only story anchors yield their alt text as headline (cititour home page shape)', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const html = '<a href="https://cititour.com/NYC_News/Donna-Vivino-Kills-It-in-Kilgallen/11258"><img src="https://cititour.com/NYC_News/photos/x.jpg" alt="Donna Vivino Kills It in Kilgallen"></a>'
    + '<a href="https://cititour.com/NYC_News/The-Stars-Cant-Save-Galileo/11265"><img src="x.jpg" alt="The Stars Can’t Save Galileo"></a>';
  const items = helpers.extractListingUrls(html, 'cititour.com', { altHeadline: true });
  assert.deepEqual(items.map((i) => i.headline), ['Donna Vivino Kills It in Kilgallen', 'The Stars Can’t Save Galileo']);
});

test('alt fallback is opt-in and a text anchor wins in either order; cititour page-confirms every match', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const img = '<a href="https://cititour.com/NYC_News/A-Story-Here/1"><img alt="Alt Headline Text"></a>';
  const txt = '<a href="https://cititour.com/NYC_News/A-Story-Here/1">Text Headline Wins</a>';
  assert.equal(helpers.extractListingUrls(img, 'cititour.com').length, 0);
  for (const html of [img + txt, txt + img]) {
    const items = helpers.extractListingUrls(html, 'cititour.com', { altHeadline: true });
    assert.deepEqual(items.map((i) => i.headline), ['Text Headline Wins']);
  }
  const c = poller.OUTLET_STRATEGY_CONFIG.cititour;
  assert.equal(c.pageConfirmAll, true);
  assert.equal(c.altHeadline, true);
});
