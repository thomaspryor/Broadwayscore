/**
 * BRO-9179: london-box-office sat in SKIP_OUTLETS ("dedicated scraper"), but that scraper only runs on the
 * 05:00/17:00 heavy ticks and the West End poller only in the press-night windows. LBO's own byline review goes
 * up midday the day after press night (The Afronauts 09:47, Adriana Mater 12:38, Monument 12:42 UTC), so the
 * hourly audit-aggregator-gap sweep found all three. The hourly opening-window run of outlet-listing-poller now
 * reads LBO's news sitemap. Adriana Mater also never matched in the poller's own LBO lookup: its title carries a
 * company suffix ("Adriana Mater - English National Opera") the slug does not.
 *
 * Fixture: scripts/fixtures/lbo-news-sitemap-2026-12-11.xml, a cut of the live sitemap (2026-12-11).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // tests pass their own shows; never the live data/shows.json
const poller = require('./outlet-listing-poller.js');
const helpers = require('./lib/outlet-listing-helpers');
const { selectWindowOutlets } = require('./lib/outlet-opening-window');
const { findLboRoundupInSitemap, validateLboPageTitle } = require('./lib/lbo-roundup-discover');

const XML = fs.readFileSync(new URL('./fixtures/lbo-news-sitemap-2026-12-11.xml', import.meta.url), 'utf8');
const LBO = 'https://www.londonboxoffice.co.uk/news/post/';

const show = (id, title, venue, category, status, openingDate) => ({ id, title, venue, category, status, openingDate, previewsStartDate: openingDate });
const AFRONAUTS = show('the-afronauts-west-end-2026', 'The Afronauts', 'Royal Court', 'west-end', 'open', '2026-11-23');
const ADRIANA = show('adriana-mater-english-national-opera-west-end-2026', 'Adriana Mater - English National Opera', 'London Coliseum', 'west-end', 'open', '2026-11-28');
const MONUMENT = show('monument-west-end-2026', 'Monument', 'Royal Court', 'west-end', 'open', '2026-12-09');
const CIND_PALLADIUM = show('cinderella-west-end-2026', 'Cinderella', 'London Palladium', 'west-end', 'previews', '2026-12-17');
const CIND_LYRIC = show('cinderella-lyric-hammersmith-off-west-end-2026', 'Cinderella', 'Lyric Hammersmith Theatre', 'off-west-end', 'open', '2026-11-21');
const CIND_BOURNE = show('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella", "Sadler's Wells", 'off-west-end', 'open', '2026-12-01');
const JC_GLOBE = show('julius-caesar-globe-off-west-end-2026', 'Julius Caesar', 'Sam Wanamaker Playhouse', 'off-west-end', 'open', '2026-11-14');
const OMNIBUS = show('some-show-omnibus-off-west-end-2026', 'Some Show', 'Omnibus Theatre', 'off-west-end', 'open', '2026-10-01');
const ALL = [AFRONAUTS, ADRIANA, MONUMENT, CIND_PALLADIUM, CIND_LYRIC, CIND_BOURNE, JC_GLOBE, OMNIBUS];

test('london-box-office is not skipped and reads its news sitemap', () => {
  assert.equal(poller.SKIP_OUTLETS.has('london-box-office'), false);
  const c = poller.OUTLET_STRATEGY_CONFIG['london-box-office'];
  assert.equal(c.strategy, 'sitemap');
  assert.equal(c.urlTemplate(2026), 'https://www.londonboxoffice.co.uk/news-sitemap.xml');
  assert.equal(c.slugNamesVenue, true);
  // Not page-confirm-all: the page check drops LBO's Monument and Afronauts reviews (see the config comment).
  assert.ok(!c.pageConfirmAll);
});

test('the hourly opening-window run selects london-box-office for a West End opening', () => {
  const allReviews = [AFRONAUTS, ADRIANA, MONUMENT].map((s) => ({ outletId: 'london-box-office', showId: s.id }));
  const { outlets } = selectWindowOutlets({
    windowShows: [MONUMENT], allShows: ALL, allReviews, now: Date.parse('2026-12-10T13:00:00Z'),
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS,
  });
  assert.ok(outlets.includes('london-box-office'), `window outlets: ${outlets.join(', ')}`);
});

test('sitemap filter keeps the three missed byline reviews, drops round-ups, news and the index', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['london-box-office'];
  const urls = helpers.parseSitemapXml(XML, new Date('2026-11-01T00:00:00Z'), c.urlFilter).map((i) => i.url);
  for (const slug of ['the-afronauts-royal-court-theatre-review', 'adriana-mater-london-coliseum-review', 'monument-royal-court-upstairs-review', 'review-cinderella-lyric-hammersmith']) {
    assert.ok(urls.includes(LBO + slug), slug);
  }
  assert.ok(!urls.some((u) => /review-round-?up/.test(u)), 'round-ups stay with scrape-london-box-office-roundups.js');
  assert.ok(!urls.some((u) => /cast-announced|nominees/.test(u)), 'news posts dropped');
  assert.ok(!urls.some((u) => u.endsWith('/news/theatre/reviews')), 'index page dropped');
});

test('the missed reviews match their show from the slug (title match or page-confirm candidate)', () => {
  const pool = ALL.filter((s) => s.status !== 'closed');
  for (const [s, slug] of [[AFRONAUTS, 'the-afronauts-royal-court-theatre-review'], [MONUMENT, 'monument-royal-court-upstairs-review']]) {
    const m = helpers.findMatchingShows('', `/news/post/${slug}`, pool, '', { nowMs: Date.parse('2026-12-10T13:00:00Z') });
    assert.ok(m.some((x) => x.id === s.id), `${slug} -> ${m.map((x) => x.id)}`);
  }
  // Adriana Mater's slug drops the company suffix: the poller page-confirms it (verified live in the dry run).
  const c = helpers.findPageConfirmCandidates({ url: `${LBO}adriana-mater-london-coliseum-review`, headline: '' }, pool, { nowMs: Date.parse('2026-11-29T13:00:00Z') });
  assert.ok(c.some((x) => x.show.id === ADRIANA.id), `candidates: ${c.map((x) => x.show.id)}`);
});

test('slugNamesOtherHouse vetoes another production named by its house, keeps our own', () => {
  const veto = (s, slug) => helpers.slugNamesOtherHouse(s, `/news/post/${slug}`, ALL);
  assert.equal(veto(CIND_PALLADIUM, 'cinderella-sadlers-wells-review'), true);
  assert.equal(veto(CIND_PALLADIUM, 'review-cinderella-lyric-hammersmith'), true);
  assert.equal(veto(CIND_LYRIC, 'cinderella-sadlers-wells-review'), true);
  // Julius Caesar (Remixed) at the Omnibus is not the Sam Wanamaker Julius Caesar (it was filed there 2026-11-17).
  assert.equal(veto(JC_GLOBE, 'review-julius-caesar-remixed-omnibus-theatre'), true);
  assert.equal(veto(CIND_LYRIC, 'review-cinderella-lyric-hammersmith'), false);
  assert.equal(veto(MONUMENT, 'monument-royal-court-upstairs-review'), false);
  assert.equal(veto(AFRONAUTS, 'the-afronauts-royal-court-theatre-review'), false);
  assert.equal(veto(ADRIANA, 'adriana-mater-london-coliseum-review'), false);
  assert.equal(veto(CIND_PALLADIUM, 'review-cinderella'), false, 'a slug with no house never vetoes');
  // "Upstairs" is not a house: a Royal Court Upstairs show in the pool must not veto another show's "...-upstairs" slug.
  const UPSTAIRS = show('x-upstairs-2026', 'X', 'Royal Court Upstairs', 'off-west-end', 'open', '2026-11-01');
  const GATE = show('y-gate-2026', 'Y', 'Gate Theatre', 'off-west-end', 'open', '2026-11-01');
  assert.equal(helpers.slugNamesOtherHouse(GATE, 'review-y-upstairs', [...ALL, UPSTAIRS, GATE]), false);
  assert.equal(helpers.slugNamesOtherHouse(CIND_LYRIC, 'cinderella-sadlers-wells-review', null), false, 'no show list: no veto, no throw');
  // A short shared word ("of") is not our house: Duke of York's must not keep a Sadler's Wells slug (ship-check).
  const ENEMY = show('an-enemy-of-the-people-west-end-2026', 'An Enemy of the People', "Duke of York's Theatre", 'west-end', 'open', '2026-12-01');
  assert.equal(helpers.slugNamesOtherHouse(ENEMY, 'review-an-enemy-of-the-people-sadlers-wells', [...ALL, ENEMY]), true);
  assert.equal(helpers.slugNamesOtherHouse(ENEMY, 'review-an-enemy-of-the-people-duke-of-yorks', [...ALL, ENEMY]), false);
});

test('poller LBO lookup: Adriana Mater matches on its main title, wrong-house Cinderellas do not', () => {
  assert.equal(findLboRoundupInSitemap(XML, ADRIANA, { allShows: ALL }), `${LBO}adriana-mater-london-coliseum-review`);
  assert.equal(findLboRoundupInSitemap(XML, MONUMENT, { allShows: ALL }), `${LBO}monument-royal-court-upstairs-review`);
  assert.equal(findLboRoundupInSitemap(XML, AFRONAUTS, { allShows: ALL }), `${LBO}the-afronauts-royal-court-theatre-review`);
  assert.equal(findLboRoundupInSitemap(XML, CIND_LYRIC, { allShows: ALL }), `${LBO}review-cinderella-lyric-hammersmith`);
  assert.equal(findLboRoundupInSitemap(XML, CIND_PALLADIUM, { allShows: ALL }), null);
  assert.equal(findLboRoundupInSitemap(XML, JC_GLOBE, { allShows: ALL }), null);
  // A trailing slash on <loc> must not switch the venue veto off (ship-check).
  const slashXml = `<urlset><url><loc>${LBO}cinderella-sadlers-wells-review/</loc></url><url><loc>${LBO}review-cinderella-lyric-hammersmith/</loc></url></urlset>`;
  assert.equal(findLboRoundupInSitemap(slashXml, CIND_LYRIC, { allShows: ALL }), `${LBO}review-cinderella-lyric-hammersmith`, 'a slashed <loc> is still read');
  assert.equal(findLboRoundupInSitemap(slashXml, CIND_PALLADIUM, { allShows: ALL }), null);
});

test('the fetched page <title> is checked with the same title forms discovery used (Adriana Mater)', () => {
  const html = '<html><head><title>Review: Adriana Mater at the London Coliseum</title></head><body></body></html>';
  assert.equal(validateLboPageTitle(html, ADRIANA, ALL).ok, true);
  const other = '<html><head><title>Review: Monument at the Royal Court</title></head></html>';
  assert.equal(validateLboPageTitle(other, ADRIANA, ALL).ok, false);
});

test('LBO scraper SERP picker skips a byline review of another house (cousin of the sitemap path)', () => {
  const { pickLboIndividualReviewUrls } = require('./lib/lbo-individual-serp');
  const urls = [`${LBO}review-julius-caesar-remixed-omnibus-theatre`];
  assert.deepEqual(pickLboIndividualReviewUrls(urls, JC_GLOBE, ALL, { year: 2026 }), []);
  assert.deepEqual(pickLboIndividualReviewUrls([`${LBO}monument-royal-court-upstairs-review`], MONUMENT, ALL, { year: 2026 }), [`${LBO}monument-royal-court-upstairs-review`]);
});
