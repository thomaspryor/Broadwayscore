// BRO-8189: the first pass kept missing New York Sun reviews (A Few Good Men, 2:22 - A Ghost Story,
// Blue Man Group, The Dead, 1904). Requires the real extractor, matcher and poller config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// No live data: every show row is declared inline (live-data-lane gate).
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { extractListingUrls, findMatchingShows } = require('../../scripts/lib/outlet-listing-helpers.js');
const { OUTLET_STRATEGY_CONFIG } = require('../../scripts/outlet-listing-poller.js');

// The card markup nysun.com serves on /section/culture and /author/<slug> (2026-12-08): a photo credit
// in <figcaption>, the headline in <h3>, the deck and byline in <p>, all inside one anchor.
const card = (slug, credit, headline, deck) => `<a class="flex flex-col gap-y-2.5" href="/article/${slug}"><figure class="shrink-0">`
  + `<img alt="" title="${credit}" src="/_next/image?x=1"/><figcaption class="label-xs mt-2">${credit}</figcaption></figure>`
  + `<div><h3 class="title-lg">${headline}</h3><p class="body-sm mt-2">${deck}</p>`
  + `<div class="body-xs mt-3"><p>By <!-- -->ELYSA GARDNER</p><span>|</span><span> </span></div></div></a>`;

const TWO_22 = { id: '222-a-ghost-story-off-broadway-2026', title: '2:22 - A Ghost Story', status: 'open', category: 'off-broadway', openingDate: '2026-11-05', previewsStartDate: '2026-10-20', venue: 'Lucille Lortel Theatre' };
const DEAD = { id: 'the-dead-1904-off-broadway-2026', title: 'The Dead, 1904', status: 'open', category: 'off-broadway', openingDate: '2026-12-01', previewsStartDate: '2026-11-21' };
const NOW = Date.parse('2026-11-06T12:00:00Z');

test('a photo credit before the headline no longer glues onto the title (2:22 - A Ghost Story)', () => {
  const html = card('222-a-ghost-story-not-quite-a-screaming-good-time', 'Joan Marcus',
    '‘2:22 — A Ghost Story’: Not Quite a Screaming Good Time', 'An impressively unsettling climactic twist.');
  const [item] = extractListingUrls(html, 'nysun.com');
  assert.ok(item, 'card extracted');
  assert.match(item.headline, /^Joan Marcus ‘2:22/);
  // The slug says "222", the title "2:22": only the headline can match, and only with the credit kept apart.
  const matched = findMatchingShows(item.headline, new URL(item.url).pathname, [TWO_22], '', { nowMs: NOW });
  assert.deepEqual(matched.map((s) => s.id), [TWO_22.id]);
});

test('blocks are separated but inline markup inside a word still joins', () => {
  const html = '<a href="/reviews/hamlet-review"><h3>Review: Ham<em>let</em></h3><p>At the Park</p></a>';
  const [item] = extractListingUrls(html, 'example.com');
  assert.equal(item.headline, 'Review: Hamlet At the Park');
});

test('NY Sun also reads its chief critic\'s author page, where a review stays listed for weeks', () => {
  const cfg = OUTLET_STRATEGY_CONFIG['new-york-sun'];
  assert.equal(cfg.strategy, 'listing-html');
  assert.ok((cfg.extraUrls || []).includes('https://www.nysun.com/author/elysa-gardner'));
  const html = card('the-dead-1904-is-a-feast-for-all-the-senses', 'Carol Rosegg', '‘The Dead, 1904’ Is a Feast for the Senses',
    'Irish Repertory Theatre’s immersive staging of James Joyce’s celebrated short story.');
  const items = extractListingUrls(html, 'nysun.com').filter((i) => cfg.urlFilter.test(i.url));
  assert.equal(items.length, 1);
  const matched = findMatchingShows(items[0].headline, new URL(items[0].url).pathname, [DEAD], '', { nowMs: Date.parse('2026-12-02T15:00:00Z') });
  assert.deepEqual(matched.map((s) => s.id), [DEAD.id]);
});

// What the fetcher gets from a metered nysun.com article: headline, deck, photo caption, byline, lede, paywall.
const { confirmOnPage } = require('../../scripts/outlet-listing-poller.js');
const { titleOnlyHookFor, feedMatchCandidates } = require('../../scripts/lib/outlet-listing-helpers.js');
const meteredPage = (published) => `<html><head><title>‘The Dead, 1904’ Is a Feast for the Senses | The New York Sun</title>
<script type="application/ld+json">{"@type":"NewsArticle","datePublished":"${published}"}</script></head><body>
<h1>‘The Dead, 1904’ Is a Feast for the Senses</h1><p>Irish Repertory Theatre’s immersive staging of James Joyce’s celebrated short story serves up a holiday dinner party.</p>
<figcaption>Ali Ewoldt, Judy Kaye, and Mary Beth Peil in 'The Dead, 1904.' Carol Rosegg</figcaption><p>ELYSA GARDNER</p>
<p>The most wonderful time of the year has returned, bringing locals and tourists plenty of opportunities to celebrate the season.</p>
<p>Already have a subscription? Sign in to continue reading</p></body></html>`;
const DEAD_FULL = { ...DEAD, isRevival: true, venue: 'American Irish Historical Society', cast: [],
  creativeTeam: [{ role: 'Adaptation', name: 'Paul Muldoon' }, { role: 'Adaptation', name: 'Jean Hanff Korelitz' }, { role: 'Director', name: "Ciarán O'Reilly" }] };
const URL_DEAD = 'https://nysun.com/article/the-dead-1904-is-a-feast-for-all-the-senses';
const stats = () => ({ fetched: 0, confirmed: 0, unconfirmed: 0, failed: 0, overBudget: 0 });
const confirm = (html, rivals = [DEAD_FULL], cfg = OUTLET_STRATEGY_CONFIG['new-york-sun']) => confirmOnPage(URL_DEAD,
  feedMatchCandidates([DEAD_FULL], { confirmAll: true, publishDate: null }), stats(),
  { activeShows: rivals, rivalShows: rivals, fetcher: async () => html, titleOnly: titleOnlyHookFor(cfg, rivals) });

test('a metered NY Sun page naming the title, dated at the opening, confirms The Dead, 1904', async () => {
  const out = await confirm(meteredPage('2026-12-02T12:08:57.000Z'));
  assert.deepEqual(out.map((s) => s.id), [DEAD.id]);
});

test('the title alone is not enough far from the opening, beside a same-title show, or for an outlet not opted in', async () => {
  // The Sun's 2024 preview of the earlier staging: outside the run window, refused.
  assert.deepEqual((await confirm(meteredPage('2024-11-26T10:00:00.000Z'))).map((s) => s.id), []);
  // Inside the run window but over 14 days past opening: a feature or second look, refused without a credit.
  assert.deepEqual((await confirm(meteredPage('2026-12-19T10:00:00.000Z'))).map((s) => s.id), []);
  const twin = { ...DEAD_FULL, id: 'the-dead-1904-regional-2026', category: 'regional' };
  assert.deepEqual((await confirm(meteredPage('2026-12-02T12:08:57.000Z'), [DEAD_FULL, twin])).map((s) => s.id), []);
  assert.equal(titleOnlyHookFor({ strategy: 'listing-html' }, [DEAD_FULL]), null);
  assert.deepEqual((await confirm(meteredPage('2026-12-02T12:08:57.000Z'), [DEAD_FULL], { strategy: 'listing-html' })).map((s) => s.id), []);
});

test('a closed same-title earlier staging does not block; a page naming only a main title does not confirm', async () => {
  const old = { ...DEAD_FULL, id: 'the-dead-1904-2024', openingDate: '2024-12-01', closingDate: '2025-01-05', status: 'closed' };
  assert.deepEqual((await confirm(meteredPage('2026-12-02T12:08:57.000Z'), [DEAD_FULL, old])).map((s) => s.id), [DEAD.id]);
  const hook = titleOnlyHookFor(OUTLET_STRATEGY_CONFIG['new-york-sun'], []);
  const show = { id: 'bmg', title: 'Blue Man Group “A New Holiday Surprise”', openingDate: '2026-11-18' };
  assert.equal(hook(show, { pageDate: '2026-11-18', pageText: 'blue man group is back' }), false);
  assert.equal(hook(show, { pageDate: '2026-11-18', pageText: 'Blue Man Group “A New Holiday Surprise” review' }), true);
});

test('the full title must be in the headline/deck, not a passing mention further down the page', () => {
  const hook = titleOnlyHookFor(OUTLET_STRATEGY_CONFIG['new-york-sun'], []);
  const show = { id: 'dead', title: 'The Dead, 1904', openingDate: '2026-12-02' };
  const filler = 'A film essay about memory and winter. '.repeat(30);
  assert.equal(hook(show, { pageDate: '2026-12-02', pageText: `A film essay. ${filler} Also in town: The Dead, 1904.` }), false);
  assert.equal(hook(show, { pageDate: '2026-12-02', pageText: "‘The Dead, 1904’ Is a Feast for the Senses. Irish Rep's staging." }), true);
});

test('a closed earlier same-title staging with no closingDate does not block', () => {
  const old = { id: 'dead-old', title: 'The Dead, 1904', openingDate: '2024-12-01', status: 'closed' };
  const hook = titleOnlyHookFor(OUTLET_STRATEGY_CONFIG['new-york-sun'], [old]);
  assert.equal(hook({ id: 'dead', title: 'The Dead, 1904', openingDate: '2026-12-02' }, { pageDate: '2026-12-02', pageText: 'The Dead, 1904 review' }), true);
});
