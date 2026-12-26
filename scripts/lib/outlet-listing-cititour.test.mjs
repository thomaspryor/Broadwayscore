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

// BRO-8945 follow-up: the home page is a curated subset and Spring Awakening (2026-12-14) was still missed with it.
// Shapes below are cititour.com/NYC_News/ as served 2026-12-22 (preview text shortened).
const NEWS_PAGE = `
<p><a href="https://cititour.com/NYC_News/Spring-Awakening-Is-the-Perfect-Antidote-to-Winter/11281">Details</a></p>
<p><a href="https://cititour.com/NYC_Broadway/Spring-Awakening/1421"><strong>SEE DETAILS/TICKETS</strong></a></p>
<div class="story-card"><a href="https://cititour.com/NYC_News/Spring-Awakening-Is-the-Perfect-Antidote-to-Winter/11281">
  <span class="story-content"><span class="story-title">Spring Awakening Is the Perfect Antidote to Winter</span>
  <span class="story-preview">By Brian Scott Lipton. Recent productions of The Outsiders and John Proctor ...</span></span></a></div>
<div class="story-card"><a href="https://cititour.com/NYC_News/Donna-Vivino-Kills-It-in-Kilgallen/11258">
  <span class="story-content"><span class="story-title">Donna Vivino Kills It in Kilgallen</span>
  <span class="story-preview">By Brian Scott Lipton ...</span></span></a></div>`;

test('cititour reads the full news list, not the curated home page', () => {
  assert.equal(new URL(poller.OUTLET_STRATEGY_CONFIG.cititour.url).pathname, '/NYC_News/');
});

test('news list: story-title is the headline; "Details" links and previews never are; missed shows match', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const c = poller.OUTLET_STRATEGY_CONFIG.cititour;
  const items = helpers.extractListingUrls(NEWS_PAGE, 'cititour.com', { altHeadline: c.altHeadline }).filter((i) => c.urlFilter.test(i.url));
  assert.deepEqual(items.map((i) => i.headline), ['Spring Awakening Is the Perfect Antidote to Winter', 'Donna Vivino Kills It in Kilgallen']);
  const shows = [
    { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', status: 'open', category: 'off-broadway', openingDate: '2026-12-13' },
    { id: 'kilgallen-off-broadway-2026', title: 'Kilgallen', status: 'open', category: 'off-broadway', openingDate: '2026-12-03' },
    { id: 'much-ado-about-nothing-2026', title: 'Much Ado About Nothing', status: 'open', category: 'broadway', openingDate: '2026-11-19' },
  ];
  const ids = (headline) => helpers.findMatchingShows(headline, '', shows, '', { rivalIndex: null }).map((s) => s.id);
  assert.deepEqual(ids(items[0].headline), ['spring-awakening-off-broadway-2026']);
  assert.deepEqual(ids(items[1].headline), ['kilgallen-off-broadway-2026']);
  assert.deepEqual(ids('Tom Hiddleston and Hayley Atwell Make the Most of Much Ado About Nothing'), ['much-ado-about-nothing-2026']);
});

test('a badge over a thumbnail gives way to the image alt', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const html = '<a href="https://cititour.com/NYC_Broadway/Much-Ado-About-Nothing/1414"><span class="image-badge">HOT TICKET</span><img src="x.jpg" alt="MUCH ADO ABOUT NOTHING"></a>';
  assert.deepEqual(helpers.extractListingUrls(html, 'cititour.com', { altHeadline: true }).map((i) => i.headline), ['MUCH ADO ABOUT NOTHING']);
});

test('page confirm: Theater/Theatre spelling does not refuse a venue-only show, and another house still does', () => {
  const { pageConfirmsShow } = require('./outlet-listing-helpers.js');
  const show = { id: 'kilgallen-off-broadway-2026', title: 'Kilgallen', venue: "Theater at St. Jean's", cast: [], creativeTeam: [] };
  assert.equal(pageConfirmsShow("Donna Vivino Kills It in Kilgallen. Kilgallen, being presented by the York Theatre Company at the Theatre at St. Jean's, succeeds.", show), true);
  assert.equal(pageConfirmsShow('Kilgallen, now at the Lucille Lortel Theatre, succeeds.', show), false);
});
