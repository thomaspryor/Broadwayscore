// BRO-8742: the first pass kept missing New York Notebook reviews (Rope, Ms. Blakk for President, Inter Alia,
// Wild Rose). After the paid-slot reserve fixed the feed read (2026-12-11), every item was still dropped: NYN sat in
// MIXED_TOPIC_OUTLETS, whose rule wants a stage word in headline/url/subtitle, and NYN items are "*** <Show>" plus
// a one-line subtitle. Replays the four real feed items through the real parser, poller config, lane rule and matcher.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// No live data: every show row is declared inline (live-data-lane gate).
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { parseRssFeed, findMatchingShows, preferOutletHomeMarket } = require('../../scripts/lib/outlet-listing-helpers.js');
const { laneFeedAccepts, MIXED_TOPIC_OUTLETS } = require('../../scripts/lib/daily-lane-feeds.js');
const { OUTLET_STRATEGY_CONFIG, applyRssFilters } = require('../../scripts/outlet-listing-poller.js');

// The items as newyorknotebook.substack.com/feed served them (titles, links, subtitles, pubDates verbatim).
const ITEMS = [
  ['*** Rope', 'rope', 'The infamous Leopold and Loeb murder case of 1924, transplanted to late ‘50s Manhattan', 'Wed, 04 Nov 2026 03:05:00 GMT'],
  ['*** Ms. Blakk for President', 'ms-blakk-for-president', 'A raucous memorial &#8211; and a renewed call to arms', 'Mon, 09 Nov 2026 03:10:00 GMT'],
  ['**** Inter Alia', 'inter-alia', 'The strong arm of justice swings close to home', 'Wed, 02 Dec 2026 03:02:00 GMT'],
  ['*** Wild Rose', 'wild-rose', 'A small-beer contender harbors top-shelf dreams', 'Mon, 14 Dec 2026 23:01:29 GMT'],
];
const FEED = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>New York Notebook</title>${ITEMS.map(([t, slug, d, p]) =>
  `<item><title><![CDATA[${t}]]></title><description><![CDATA[${d}]]></description><link>https://newyorknotebook.substack.com/p/${slug}</link>`
  + `<dc:creator><![CDATA[Sandy MacDonald]]></dc:creator><pubDate>${p}</pubDate></item>`).join('')}</channel></rss>`;

const SHOWS = [
  { id: 'rope-off-broadway-2026', title: 'Rope', status: 'open', category: 'off-broadway', market: 'broadway', openingDate: '2026-11-03', previewsStartDate: '2026-10-14' },
  { id: 'msblackforpresident-off-broadway-2026', title: 'Ms. Blakk for President', status: 'open', category: 'off-broadway', market: 'broadway', openingDate: '2026-11-08', previewsStartDate: '2026-10-20' },
  { id: 'inter-alia-2026', title: 'Inter Alia', status: 'open', category: 'broadway', market: 'broadway', openingDate: '2026-12-01', previewsStartDate: '2026-11-10' },
  { id: 'wild-rose-off-broadway-2026', title: 'Wild Rose', status: 'open', category: 'off-broadway', market: 'broadway', openingDate: '2026-12-14', previewsStartDate: '2026-11-24', venue: 'New York Theatre Workshop' },
];

test('NYN is read with lane rules and is not a mixed-topic feed', () => {
  const cfg = OUTLET_STRATEGY_CONFIG['new-york-notebook'];
  assert.equal(cfg.strategy, 'rss');
  assert.equal(cfg.laneRules, true);
  assert.equal(MIXED_TOPIC_OUTLETS.has('new-york-notebook'), false, 'NYN titles carry no stage word: the mixed-topic rule drops every review');
  assert.ok(!cfg.mixedTopic);
});

test('each missed NYN review is filed to its show at first pass (Rope, Ms. Blakk, Inter Alia, Wild Rose)', () => {
  const cfg = OUTLET_STRATEGY_CONFIG['new-york-notebook'];
  const items = applyRssFilters(parseRssFeed(FEED, new Date('2026-10-01')), cfg);
  assert.equal(items.length, 4, 'all four items survive the feed parse');
  for (const show of SHOWS) {
    const item = items.find((i) => i.url.endsWith(`/p/${show.id.startsWith('ms') ? 'ms-blakk-for-president' : show.id.replace(/-(off-broadway-)?2026$/, '')}`));
    assert.ok(item, `${show.id}: item parsed`);
    const nowMs = Date.parse(`${show.openingDate}T12:00:00Z`) + 86400000;
    const matched = findMatchingShows(item.headline, new URL(item.url).pathname, SHOWS, item.description, { nowMs, publishDate: item.publishDate });
    assert.deepEqual(matched.map((s) => s.id), [show.id], `${show.id}: title match from "${item.headline}"`);
    assert.equal(laneFeedAccepts(cfg, 'new-york-notebook', item, show), true, `${show.id}: lane rule accepts "${item.headline}"`);
  }
});

test('mixed-topic feeds keep refusing film reviews of stage titles', () => {
  const beast = OUTLET_STRATEGY_CONFIG.dailybeast;
  const ham = { id: 'hamilton-2015', title: 'Hamilton', category: 'broadway' };
  assert.equal(laneFeedAccepts(beast, 'dailybeast', { url: 'https://www.thedailybeast.com/review-disney-hamilton-movie', headline: 'Review: Disney+ Hamilton movie', description: '' }, ham), false);
});

// Same-title productions in two cities: an outlet's item goes to the production in the market it reviews.
const VIEW_NY = { id: 'a-view-from-the-bridge-off-broadway-2026', title: 'A View from the Bridge', market: 'broadway', category: 'off-broadway' };
const VIEW_CHI = { id: 'a-view-from-the-bridge-regional-2026', title: 'A View from the Bridge', market: 'regional', city: 'chicago-il', category: 'regional' };
const counts = new Map([
  ['new-york-notebook', { total: 23, broadway: 23 }],
  ['chicago-reader', { total: 120, 'regional:chicago-il': 118, broadway: 2 }],
  ['both', { total: 100, broadway: 50, 'regional:chicago-il': 50 }],
  ['tiny', { total: 5, broadway: 5 }],
]);

test('preferOutletHomeMarket: a New York outlet keeps the New York production, a Chicago outlet the Chicago one', () => {
  assert.deepEqual(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'new-york-notebook', counts).map((s) => s.id), [VIEW_NY.id]);
  assert.deepEqual(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'chicago-reader', counts).map((s) => s.id), [VIEW_CHI.id]);
});

test('preferOutletHomeMarket: unchanged when both are home, history is thin, titles differ, or one show matched', () => {
  assert.equal(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'both', counts).length, 2);
  assert.equal(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'tiny', counts).length, 2);
  assert.equal(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'unknown-outlet', counts).length, 2);
  assert.equal(preferOutletHomeMarket([VIEW_NY, { ...VIEW_CHI, title: 'Other' }], 'new-york-notebook', counts).length, 2);
  assert.deepEqual(preferOutletHomeMarket([VIEW_CHI], 'new-york-notebook', counts).map((s) => s.id), [VIEW_CHI.id], 'a sole match is never dropped');
});

test('preferOutletHomeMarket: an item naming the other production\'s city keeps every match (Theater Pizzazz London Dispatch)', () => {
  const pizzazz = new Map([['theater-pizzazz', { total: 456, broadway: 453, 'west-end': 1 }]]);
  const rjWe = { id: 'romeo-and-juliet-west-end-2026', title: 'Romeo and Juliet', market: 'west-end' };
  const rjNy = { id: 'romeo-and-juliet-off-broadway-2026', title: 'Romeo and Juliet', market: 'broadway' };
  const text = 'London Dispatch: A Raw and Riveting Romeo and Juliet /london-dispatch-a-raw-and-riveting-romeo-and-juliet-for-the-new-generation/';
  assert.equal(preferOutletHomeMarket([rjWe, rjNy], 'theater-pizzazz', pizzazz, { text }).length, 2);
  assert.equal(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'new-york-notebook', counts, { text: 'A View from the Bridge in Chicago' }).length, 2);
  assert.deepEqual(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'new-york-notebook', counts, { text: '*** A View from the Bridge /p/a-view-from-the-bridge' }).map((s) => s.id), [VIEW_NY.id]);
});

test('outletHomeMarketCounts keys regional reviews per city and Broadway/West End per market', () => {
  const { outletHomeMarketCounts } = require('../../scripts/lib/outlet-listing-helpers.js');
  const c = outletHomeMarketCounts(
    [{ outletId: 'o', showId: VIEW_NY.id }, { outletId: 'o', showId: VIEW_CHI.id }, { outletId: 'o', showId: VIEW_CHI.id }, { outletId: 'p', showId: 'gone' }, { showId: VIEW_NY.id }],
    [VIEW_NY, VIEW_CHI]);
  assert.deepEqual(c.get('o'), { total: 3, broadway: 1, 'regional:chicago-il': 2 });
  assert.deepEqual(c.get('p'), { total: 1, unknown: 1 });
});

test('"Broadway in Chicago" from a Chicago outlet does not count as naming the New York production', () => {
  assert.deepEqual(preferOutletHomeMarket([VIEW_NY, VIEW_CHI], 'chicago-reader', counts, { text: 'Broadway in Chicago: A View from the Bridge' }).map((s) => s.id), [VIEW_CHI.id]);
});

test('poller wiring: the home-market tie-break runs after the house rules and its drops feed venueDropped', () => {
  const [poller, filing] = ['outlet-listing-poller.js', 'lib/outlet-item-filing.js'].map((f) => require('node:fs').readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8'));
  assert.match(poller, /await decideFiling\(article, \{[^}]*outletHomeMarkets,/, 'the counts reach the decision');
  const src = poller + filing;
  assert.match(src, /const venueKept = preferOutletHomeMarket\(houseKept, outletId, outletHomeMarkets,/);
  assert.match(src, /const houseKept = ow\.yieldClosedToRunningRelated\(\s*preferNamedVenue\(titleMatched,/);
  assert.match(src, /const venueDropped = new Set\(titleMatched\.filter\(\(s\) => !venueKept\.includes\(s\)\)/);
  assert.match(src, /const outletHomeMarkets = outletHomeMarketCounts\(allReviews, allShows\)/);
});
