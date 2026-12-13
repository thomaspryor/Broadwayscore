// BRO-9285: venue listing titles come from the card's heading, not the URL.
// Fixtures are trimmed copies of the real listing markup (Park Theatre,
// Southwark Playhouse, Kiln Theatre, Dec 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { cardHeadingTitle, unshout } = require('../../scripts/lib/venue-card-title.js');
const { parseVenueListingPage, VENUE_LISTING_PAGES } = require('../../scripts/discover-new-shows.js');

const PAD = `<!-- ${'x'.repeat(1200)} -->`;
const park = VENUE_LISTING_PAGES.find(v => v.name === 'Park Theatre');
const southwark = VENUE_LISTING_PAGES.find(v => v.name === 'Southwark Playhouse');

const PARK_HTML = `<html><body><ul>
<li class="listing-item"><article class="card card--event">
  <div class="card__image"><a href="https://parktheatre.co.uk/events/dickens-of-a-christmas/"><img alt=""></a></div>
  <div class="card__content"><div class="card__heading"><h3 class="type-card">A Dickens of a Christmas</h3></div>
  <p class="card__dates">15 Dec 2026 &ndash; 9 Jan 2027</p></div>
</article></li>
<li class="listing-item"><article class="card card--event">
  <div class="card__heading"><a href="https://parktheatre.co.uk/events/miss-bennet-christmas-at-pemberley/"> <h3 class="type-card">Miss Bennet: Christmas at Pemberley</h3> </a></div>
</article></li>
<li class="listing-item"><article class="card card--event">
  <a href="https://parktheatre.co.uk/events/the-weddings/"><img alt=""></a>
</article></li>
</ul>${PAD}</body></html>`;

test('Park Theatre: the card heading names the show, not the URL slug', () => {
  const rows = parseVenueListingPage(park, PARK_HTML);
  const titles = rows.map(r => r.title);
  assert.ok(titles.includes('A Dickens of a Christmas'), titles.join(' | '));
  assert.ok(titles.includes('Miss Bennet: Christmas at Pemberley'), titles.join(' | '));
  const dickens = rows.find(r => r.title === 'A Dickens of a Christmas');
  assert.equal(dickens.titleFromUrl, undefined);
});

test('a card with no heading falls back to the slug and is flagged titleFromUrl', () => {
  const rows = parseVenueListingPage(park, PARK_HTML);
  const w = rows.find(r => /weddings/i.test(r.title));
  assert.ok(w, 'weddings row exists');
  assert.equal(w.titleFromUrl, true);
});

test('a headingless card never borrows a neighbouring card heading', () => {
  const doc = new JSDOM(PARK_HTML).window.document;
  const link = doc.querySelector('a[href*="the-weddings"]');
  assert.equal(cardHeadingTitle(link), null);
});

test('Southwark Playhouse: venue titleSelector reads a non-heading title element', () => {
  const html = `<html><body>
  <article class="wpgb-card"><div class="wpgb-card-media"><a class="wpgb-card-layer-link" href="https://southwarkplayhouse.co.uk/productions/fly-you-fools/"></a></div>
  <div class="wpgb-card-body"><div class="wpgb-block-1 lexend">Fly, You Fools!</div><div class="wpgb-block-3">25 Nov 2026 - 16 Jan 2027</div></div></article>
  <article class="wpgb-card"><div class="wpgb-card-media"><a class="wpgb-card-layer-link" href="https://southwarkplayhouse.co.uk/productions/sherlocks-last-tape/"></a></div>
  <div class="wpgb-card-body"><div class="wpgb-block-1 lexend">Sherlock's Last Tape</div></div></article>
  ${PAD}</body></html>`;
  const titles = parseVenueListingPage(southwark, html).map(r => r.title);
  assert.ok(titles.includes('Fly, You Fools!'), titles.join(' | '));
  assert.ok(titles.includes("Sherlock's Last Tape"), titles.join(' | '));
});

test('an all-capitals heading is title-cased (Kiln "NINE NIGHT")', () => {
  assert.equal(unshout('NINE NIGHT'), 'Nine Night');
  assert.equal(unshout('RICHARD II'), 'Richard II');
  assert.equal(unshout('THE MERCHANT OF VENICE'), 'The Merchant of Venice');
  assert.equal(unshout('Miss Bennet'), 'Miss Bennet');
});
