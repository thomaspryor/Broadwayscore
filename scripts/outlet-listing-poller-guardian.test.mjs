/**
 * BRO-9419 class guard: the first pass kept missing Guardian reviews.
 *  - No reader used the one feed that holds every stage review (GUARDIAN_REVIEWS_FEED); replayed on every past case below.
 *  - Spring Awakening (Guardian US review, 2026-12-14) is in the Guardian's theatre/musicals/off-broadway/US-culture
 *    feeds, never in /stage/rss, so the poller never saw it.
 *  - Matthew Bourne's Cinderella: headline "Matthew Bourne's sumptuous Cinderella", slug "matthew-bourne-cinderella",
 *    so the stored title never matched; the item filed to the plain Cinderella shows instead.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // tests pass their own shows; never the live data/shows.json
const poller = require('./outlet-listing-poller.js');
const { findMatchingShows } = require('./lib/outlet-listing-helpers');
const { decideFiling } = require('./lib/outlet-item-filing');
const ow = require('./lib/outlet-opening-window');
const { LANE_FEEDS, laneFeeds, GUARDIAN_REVIEWS_FEED } = require('./lib/opening-night-lane/lane-sources');
const { extractGuardianRssReviewUrls } = require('./lib/site-search-discovery');

test('guardian reads the section feeds that carry US reviews, not just /stage/rss', () => {
  const urls = poller.configFeedUrls(poller.OUTLET_STRATEGY_CONFIG.guardian);
  for (const u of ['https://www.theguardian.com/stage/rss', 'https://www.theguardian.com/stage/theatre/rss',
    'https://www.theguardian.com/stage/musicals/rss', 'https://www.theguardian.com/stage/off-broadway/rss',
    'https://www.theguardian.com/us/culture/rss']) assert.ok(urls.includes(u), u);
});

test('the US culture feed keeps stage articles and drops film/TV', () => {
  const cfg = poller.OUTLET_STRATEGY_CONFIG.guardian;
  const entry = cfg.extraUrls.find((e) => typeof e === 'object' && /us\/culture/.test(e.url));
  const { cfg: eff } = poller.extraFeedConfig(cfg, entry);
  const items = [
    { headline: 'Spring Awakening review', url: 'https://www.theguardian.com/stage/2026/dec/14/spring-awakening-review' },
    { headline: 'A film', url: 'https://www.theguardian.com/film/2026/dec/14/some-film-review' },
  ];
  assert.deepEqual(poller.applyRssFilters(items, eff).map((i) => i.url), [items[0].url]);
});

const show = (id, title) => ({ id, title, status: 'open', category: 'off-west-end', openingDate: '2026-12-08', previewsStartDate: '2026-12-01' });
const pool = [show('cinderella-west-end-2026', 'Cinderella'), show('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella")];

test("Guardian's Bourne Cinderella review files to Bourne's show only", () => {
  const ids = findMatchingShows('Matthew Bourne’s sumptuous Cinderella has Blitz spirit, Hollywood glamour and a foot fetish',
    '/stage/2026/dec/11/matthew-bourne-cinderella-blitz-hollywood-glamour-foot-fetish-sadlers-wells-london', pool, '', { publishDate: '2026-12-11' }).map((s) => s.id);
  assert.deepEqual(ids, ['matthew-bournes-cinderella-off-west-end-2026']);
});

test('a plain Cinderella review still matches the plain show', () => {
  const ids = findMatchingShows('Cinderella review: panto joy', '/stage/2026/dec/05/cinderella-review', pool, '', { publishDate: '2026-12-05' }).map((s) => s.id);
  assert.deepEqual(ids, ['cinderella-west-end-2026']);
});

test('contractions are not possessives: prose never matches "It\'s a Wonderful Life"', () => {
  const wl = [show('its-a-wonderful-life-2026', "It's a Wonderful Life")];
  assert.deepEqual(findMatchingShows('Why we call it a wonderful life', '/stage/2026/dec/05/call-it-a-wonderful-life', wl, '', { publishDate: '2026-12-05' }), []);
});

test('possessive-free form is slug-only: a headline alone does not match', () => {
  const ids = findMatchingShows('Matthew Bourne Cinderella review', '/stage/2026/dec/11/dance-review', pool.slice(1), '', { publishDate: '2026-12-11' });
  assert.deepEqual(ids, []);
});

test('extra guardian feeds never spend paid fetches and keep to stage articles', () => {
  for (const e of poller.OUTLET_STRATEGY_CONFIG.guardian.extraUrls) {
    assert.equal(e.noPaid, true);
    // The weekly "entertainment guide" (/culture/2026/dec/19/..., tagged stage/theatre) matched Anything Goes.
    assert.equal(e.urlFilter.test('https://www.theguardian.com/culture/2026/dec/19/going-out-staying-in-entertainment-guide-week-ahead-anything-goes'), false, e.url);
  }
});

// Every past Guardian case in data/audit/opening-grades.json firstPassMisses that has a Guardian review, with the
// article's real headline, date and topic tags (its page's keywordIds), read 2026-12-31.
const CASES = [
  { id: 'the-lives-of-others-west-end-2026', title: 'The Lives of Others', category: 'west-end', opened: '2026-10-29', date: '2026-11-02',
    path: '/stage/2026/nov/02/the-lives-of-others-review-keira-knightley-brings-star-power-to-robert-ickes-stasi-drama',
    headline: 'The Lives of Others review – Keira Knightley brings star power to Robert Icke’s Stasi drama', tags: ['stage/theatre', 'stage/stage', 'stage/westend', 'tone/reviews'] },
  { id: 'cloud-9-west-end-2026', title: 'Cloud 9', category: 'west-end', opened: '2026-11-10', date: '2026-11-11',
    path: '/stage/2026/nov/11/cloud-9-review-national-theatre-london-caryl-churchill',
    headline: 'Caryl Churchill’s magnificent Cloud 9 reaches for the skies – the National Theatre has done it proud', tags: ['stage/theatre', 'stage/stage', 'tone/reviews'] },
  { id: 'global-majority-off-west-end-2026', title: 'Global Majority', category: 'off-west-end', opened: '2026-12-03', date: '2026-12-06',
    path: '/stage/2026/dec/06/global-majority-bush-theatre-london',
    headline: 'Political thriller Global Majority is wild, weird and leaves you well and truly foxed', tags: ['stage/theatre', 'stage/stage', 'tone/reviews'] },
  { id: 'matthew-bournes-cinderella-off-west-end-2026', title: "Matthew Bourne's Cinderella", category: 'off-west-end', opened: '2026-12-08', date: '2026-12-11',
    path: '/stage/2026/dec/11/matthew-bourne-cinderella-blitz-hollywood-glamour-foot-fetish-sadlers-wells-london',
    headline: 'Matthew Bourne’s sumptuous Cinderella has Blitz spirit, Hollywood glamour and a foot fetish', tags: ['stage/stage', 'stage/christmas-shows', 'stage/dance', 'tone/reviews'] },
  { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', category: 'off-broadway', opened: '2026-12-13', date: '2026-12-14',
    path: '/stage/2026/dec/14/spring-awakening-review',
    headline: 'Spring Awakening review – beloved musical reawakens for an underpowered revival', tags: ['stage/musicals', 'stage/off-broadway', 'stage/stage', 'stage/theatre', 'tone/reviews'] },
];
// A Guardian tag feed ("/stage/dance/rss", "/stage/stage+tone/reviews/rss") carries an article that has all its tags.
// /stage/rss and /us/culture/rss are hand-picked fronts: no tag puts an article in them, so they guarantee nothing.
const FRONTS = new Set(['stage', 'us/culture']);
const feedGuarantees = (url, tags) => {
  const p = new URL(url).pathname.replace(/^\/|\/rss$/g, '');
  return !FRONTS.has(p) && p.split('+').every((t) => tags.includes(t));
};

test('BRO-9419: every past case is in a feed that must carry it, for each first-pass reader', () => {
  for (const c of CASES) {
    const lane = laneFeeds({ id: c.id, title: c.title, category: c.category, openingDate: c.opened }).filter((f) => f.outletId === 'guardian');
    assert.ok(poller.configFeedUrls(poller.OUTLET_STRATEGY_CONFIG.guardian).some((u) => feedGuarantees(u, c.tags)), `listing poller: ${c.id}`);
    // The paid retry of a blocked read covers only the primary feed.
    assert.ok(feedGuarantees(poller.OUTLET_STRATEGY_CONFIG.guardian.url, c.tags), `primary feed: ${c.id}`);
    assert.ok(lane.some((f) => f.reviewsOnly && feedGuarantees(f.url, c.tags)), `opening-night lane: ${c.id}`);
  }
});

test('BRO-9419: every past case files to its own show, daily and in the opening window', async () => {
  const shows = [...CASES.map((c) => ({ id: c.id, title: c.title, category: c.category, status: 'open', openingDate: c.opened, previewsStartDate: c.opened })), pool[0]];
  for (const c of CASES) {
    const now = Date.parse(`${c.date}T18:00:00Z`);
    for (const win of [false, true]) {
      const activeShows = win ? ow.selectWindowShows(shows, now) : shows;
      const { matchedShows } = await decideFiling({ url: `https://www.theguardian.com${c.path}`, headline: c.headline, publishDate: c.date, description: '' }, {
        outletId: 'guardian', outletCfg: poller.OUTLET_STRATEGY_CONFIG.guardian, win, activeShows, feedPool: activeShows, liveShows: shows, allShows: shows, now, log: () => {},
        // West End days 4-7 are page-checked (BRO-9201); the candidate is what this test judges, the page is the poller's job.
        confirm: async (_u, candidates) => candidates.map((x) => x.show) });
      assert.deepEqual(matchedShows.map((s) => s.id), [c.id], `${c.id} (${win ? 'window' : 'daily'})`);
    }
  }
});

test('BRO-9419: the site search keeps reviews-feed links whose slug never says "review"', () => {
  const xml = CASES.map((c) => `<link>https://www.theguardian.com${c.path}</link>`).join('') + '<link>https://www.theguardian.com/stage</link>';
  assert.equal(extractGuardianRssReviewUrls(xml, { reviewsOnly: true }).length, CASES.length);
  assert.match(GUARDIAN_REVIEWS_FEED, /\/stage\/stage\+tone\/reviews\/rss$/);
});

test('BRO-9419: laneFeeds passes on every flag a LANE_FEEDS entry sets (reviewsOnly was dropped)', () => {
  const given = ['broadway', 'off-broadway', 'west-end', 'off-west-end'].flatMap((category) => laneFeeds({ id: 'x', title: 'X', category }));
  for (const f of LANE_FEEDS.filter((x) => x.reviewsOnly)) {
    const got = given.filter((g) => g.url === f.url);
    assert.ok(got.length && got.every((g) => g.reviewsOnly === true), f.url);
  }
});
