// BRO-8348: Time Out London files big West End press-night reviews as news articles
// (/london/news/<slug>-review-<date>), which never reach the reviews index the poller read.
// One Day – The Musical (opened 2026-12-11) and The Lives of Others (2026-10-29) were both
// found days later by audit-aggregator-gap. Replay: the poller reads every configured page,
// and the One Day hub tile (real markup, trimmed) must come out matched to the show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Fixture shows.json: the poller reads it on load, and a bot data commit must not turn this test red.
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const poller = require('../../scripts/outlet-listing-poller.js');
const { findMatchingShows } = require('../../scripts/lib/outlet-listing-helpers.js');

const PAD = 'x'.repeat(600);
// Real tiles from https://www.timeout.com/london/theatre (fetched 2026-12-21), data-layer attrs dropped.
const HUB = `<html><body>${PAD}
<a href="/london/news/one-day-musical-garrick-theatre-review-2026-121126" class="_titleLinkContainer_73sgq_48" target="_self" rel="" data-testid="tile-link_testID"><h3 class="_h3_c6c0h_1" data-testid="tile-title_testID">Review: ‘One Day: The Musical’ at the Garrick Theatre</h3></a>
<a href="/london/theatre/cirque-alice-review"><h3>Cirque Alice</h3></a>
<a href="/london/theatre/a-z-west-end-theatre-shows-on-now-in-london"><h3>West End shows on now</h3></a>
<a href="http://www.timeout.com/london/theatre/london-theatre-reviews">More theatre reviews</a>
</body></html>`;
// The reviews index lists only /london/theatre/<show>-review pages: no news-form review.
const INDEX = `<html><body>${PAD}<a href="/london/theatre/cirque-alice-review"><h3>Cirque Alice</h3></a></body></html>`;

const ONE_DAY = { id: 'one-day-the-musical-west-end-2026', title: 'One Day – The Musical', slug: 'one-day-the-musical-west-end', category: 'west-end', market: 'west-end', status: 'open', venue: 'Garrick Theatre', type: 'musical', openingDate: '2026-12-11', previewsStartDate: '2026-11-17', closingDate: '2027-03-14' };

async function quiet(fn) { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } }

// The production orchestrator (fetchViaListingConfig), with only the network read swapped for the fixtures.
async function readAllPages(sc, pages = { [sc.url]: INDEX, 'https://www.timeout.com/london/theatre': HUB }) {
  const listingFetch = (o, url, filter, plain, opts) => poller.fetchViaListingHtml(o, url, filter, plain, { ...opts, plainFetch: async () => pages[url] || INDEX });
  return quiet(() => poller.fetchViaListingConfig('timeout-london', sc, { listingFetch }));
}

test('timeout-london reads a page that links the news-form press-night reviews (One Day replay)', async () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const items = await readAllPages(sc);
  const oneDay = items.filter((i) => /\/london\/news\/one-day-musical-garrick-theatre-review-2026-121126$/.test(i.url));
  assert.equal(oneDay.length, 1, `One Day news review not read by any configured page: ${JSON.stringify(items.map((i) => i.url))}`);
  const m = findMatchingShows(oneDay[0].headline, new URL(oneDay[0].url).pathname, [ONE_DAY], '', { nowMs: Date.parse('2026-12-11T23:00:00Z') });
  assert.deepEqual(m.map((x) => (x.show || x).id), [ONE_DAY.id]);
});

test('timeout-london hub keeps only news-form reviews; the index keeps every link it had before', async () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const items = await readAllPages(sc);
  const urls = items.map((i) => i.url);
  assert.ok(urls.some((u) => /cirque-alice-review$/.test(u)), 'index review kept');
  assert.ok(!urls.some((u) => /a-z-west-end-theatre-shows|london-theatre-reviews$/.test(u)), `hub guide links must be dropped: ${urls}`);
  assert.equal(new Set(urls).size, urls.length, 'no duplicate items');
  const re = poller.TIMEOUT_LONDON_NEWS_REVIEW_URL_FILTER;
  for (const u of [
    'https://www.timeout.com/london/news/one-day-musical-garrick-theatre-review-2026-121126',
    'https://www.timeout.com/london/news/the-lives-of-others-review-keira-knightley-stars-in-a-west-end-adaptation-of-the-east-german-thriller-110326',
    'https://www.timeout.com/london/news/one-day-musical-garrick-theatre-review-2026-121126/',
    'https://www.timeout.com/london/news/one-day-musical-garrick-theatre-review-2026-121126?utm_source=x',
  ]) assert.ok(re.test(u), u);
  for (const u of [
    'https://www.timeout.com/london/theatre/hamilton-tickets-and-review',
    'https://www.timeout.com/london/theatre/london-theatre-reviews',
    'https://www.timeout.com/london/news/london-theatre-reviews-roundup',
    'https://www.timeout.com/london/news/review-roundup-the-lives-of-others-110326',
    'https://www.timeout.com/newyork/news/broadway-review-something-120126',
  ]) assert.ok(!re.test(u), u);
});

test('a failing hub read does not lose the index results', async () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const warn = console.warn; console.warn = () => {};
  try {
    const listingFetch = async (o, url, filter, plain, opts) => {
      if (url !== sc.url) throw new Error('HTTP 403');
      return poller.fetchViaListingHtml(o, url, filter, plain, { ...opts, plainFetch: async () => INDEX });
    };
    const items = await quiet(() => poller.fetchViaListingConfig('timeout-london', sc, { listingFetch }));
    assert.ok(items.some((i) => /cirque-alice-review$/.test(i.url)));
  } finally { console.warn = warn; }
});

// Every past first-pass miss of this outlet, by the page that links it. Synthetic tiles around the real urls and headlines.
const PAST_CASES = [
  ['hub', '/london/news/the-lives-of-others-review-keira-knightley-stars-in-a-west-end-adaptation-of-the-east-german-thriller-110326', 'Review: ‘The Lives of Others’'],
  ['hub', '/london/news/one-day-musical-garrick-theatre-review-2026-121126', 'Review: ‘One Day: The Musical’ at the Garrick Theatre'],
  ['hub', '/london/news/review-the-afronauts-at-the-royal-court-theatre-112426', 'Review: ‘The Afronauts’ at the Royal Court Theatre'],
  ['hub', '/london/news/persona-starring-cate-blanchett-at-the-national-theatre-090226', 'Review: ‘Electra/Persona’ starring Cate Blanchett at the National Theatre'],
  ['index', '/london/theatre/the-bridge-4-review', 'The Bridge'],
  ['index', '/london/theatre/nine-night-1-review', 'Nine Night'],
  ['index', '/london/theatre/cinderella-59-review', 'Cinderella'],
  ['index', '/london/theatre/robin-hood-and-the-merry-mandem-review', 'Robin Hood and the Merry Mandem'],
  ['index', '/london/theatre/fly-you-fools-review', 'Fly, You Fools!'],
  ['index', '/london/theatre/global-majority-review', 'Global Majority'],
];
const tilePage = (cases) => `<html><body>${PAD}${cases.map(([, path, h]) => `<a href="${path}"><h3>${h}</h3></a>`).join('')}</body></html>`;

test('BRO-8348 replay: every past missed review a listing page links is read', async () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const news = [['hub', '/london/news/best-theatre-shows-2026-121826', 'The 10 best London theatre shows of 2026'], ['hub', '/london/theatre/a-guide', 'Review: a hub tile that is not news']];
  const items = await readAllPages(sc, {
    [sc.url]: tilePage(PAST_CASES.filter(([from]) => from === 'index')),
    'https://www.timeout.com/london/theatre': tilePage([...PAST_CASES.filter(([from]) => from === 'hub'), ...news]),
  });
  assert.deepEqual(items.map((i) => new URL(i.url).pathname).sort(), PAST_CASES.map(([, path]) => path).sort());
});

const BOURNE = { id: 'matthew-bournes-cinderella-off-west-end-2026', title: "Matthew Bourne's Cinderella", category: 'off-west-end', status: 'open', venue: "Sadler's Wells", openingDate: '2026-12-08', previewsStartDate: '2026-12-01', closingDate: '2027-01-23' };
const NY_SHOW = { id: 'x-broadway-2026', title: 'Some Broadway Show', category: 'broadway', status: 'open', venue: 'Lyric', openingDate: '2026-12-08' };
const DANCE = 'https://www.timeout.com/london/dance/matthew-bournes-cinderella-review-1';
const NOW = Date.parse('2026-12-12T11:00:00Z');

async function daily({ hits, win = false, listing = [] }) {
  const queries = [];
  const serp = async (q) => { queries.push(q); return hits(q); };
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const items = await quiet(() => poller.fetchViaListingConfigWithSerp('timeout-london', sc, 'timeout.com', new Date(NOW - 7 * 864e5), {}, win, [BOURNE, NY_SHOW], serp, NOW, async () => listing));
  return { items, queries };
}

test('BRO-8348 replay: Matthew Bourne\'s Cinderella (/london/dance/) is found by the daily per-show search, past a ticket page', async () => {
  const { items, queries } = await daily({ hits: (q) => (/ review$/.test(q)
    ? [{ url: DANCE, title: "Matthew Bourne's Cinderella, Sadler's Wells review - Time Out" }]
    : [{ url: 'https://www.timeout.com/london/dance/matthew-bournes-cinderella-tickets', title: "Matthew Bourne's Cinderella tickets" },
      { url: 'https://www.timeout.com/film/matthew-bournes-cinderella-review', title: "Matthew Bourne's Cinderella" },
      { url: 'https://www.timeout.com/newyork/theater/matthew-bournes-cinderella-review', title: "Matthew Bourne's Cinderella" }]) });
  assert.deepEqual(items.map((i) => i.url), [DANCE]);
  assert.ok(queries.some((q) => / review$/.test(q)), 'a page that is no review must not stop the phrasings');
  assert.ok(!queries.some((q) => q.includes(NY_SHOW.title)), 'only London shows are searched');
  assert.equal(items[0].dateUntrusted, true, 'a search hit goes through the page check');
  assert.equal(items[0].publishDate, null);
  assert.deepEqual((await daily({ win: true, hits: () => { throw new Error('searched'); } })).items, [], 'no search in opening-window runs');
});

test('an earlier run\'s review or an evergreen tickets page does not end the search', async () => {
  const OLD = 'https://www.timeout.com/london/dance/matthew-bournes-cinderella-review';
  const title = "Matthew Bourne's Cinderella review - Time Out";
  const { items, queries } = await daily({ hits: (q) => (/Sadler/.test(q) ? [{ url: DANCE, title }]
    : [{ url: OLD, title }, { url: 'https://www.timeout.com/london/theatre/matthew-bournes-cinderella-tickets-and-review', title }]) });
  assert.deepEqual(items.map((i) => i.url), [OLD, DANCE]);
  assert.equal(queries.length, 2);
});

test('a full slate of openings still gives every show the "review" query, inside the run cap', async () => {
  const { PER_SHOW_SERP_QUERY_MAX, PER_SHOW_SERP_MAX } = require('../../scripts/lib/outlet-listing-helpers.js');
  const shows = Array.from({ length: PER_SHOW_SERP_MAX }, (_, i) => ({ ...BOURNE, id: `s${i}`, title: `Opening Number ${i} Show` }));
  const queries = [];
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  await quiet(() => poller.fetchViaListingConfigWithSerp('timeout-london', sc, 'timeout.com', new Date(NOW), {}, false, shows, async (q) => { queries.push(q); return []; }, NOW, async () => []));
  for (const s of shows) assert.ok(queries.includes(`site:timeout.com "${s.title}" review`), s.title);
  assert.ok(queries.length <= PER_SHOW_SERP_QUERY_MAX, String(queries.length));
});

test('a press-night piece with no "review" in its url is kept from search by its headline', async () => {
  const url = 'https://www.timeout.com/london/news/matthew-bourne-at-sadlers-wells-121126';
  const get = async (title) => (await daily({ hits: () => [{ url, title }] })).items.length;
  assert.equal(await get("Review: 'Matthew Bourne's Cinderella' at Sadler's Wells"), 1);
  assert.equal(await get("Matthew Bourne's Cinderella is coming back"), 0);
});

test('a search hit files only when its page confirms the show, dated inside the run', async () => {
  const { decideFiling } = require('../../scripts/lib/outlet-item-filing.js');
  const outletCfg = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const { items: [item] } = await daily({ hits: () => [{ url: DANCE, title: "Matthew Bourne's Cinderella, Sadler's Wells review - Time Out" }] });
  const page = (day) => `<html><head><script type="application/ld+json">{"@type":"Review","datePublished":"${day}T00:00:00Z"}</script></head><body><h1>Matthew Bourne's Cinderella</h1><p>At Sadler's Wells. ${'Words about it. '.repeat(200)}</p></body></html>`;
  const run = (day) => decideFiling(item, { outletId: 'timeout-london', outletCfg, feedPool: [BOURNE], liveShows: [BOURNE], allShows: [BOURNE], now: NOW, log: () => {},
    confirm: (u, c, o) => quiet(() => poller.confirmOnPage(u, c, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => page(day) })) });
  const now = await run('2026-12-11');
  assert.deepEqual([now.matchedShows.map((s) => s.id), now.stubDate], [[BOURNE.id], '2026-12-11']);
  assert.deepEqual((await run('2017-12-19')).matchedShows, [], 'the 2017 run\'s review stays out');
});

test('an outlet without perShowSerpRules keeps the search behaviour it had', async () => {
  const sc = { strategy: 'listing-html', perShowSerp: true, urlFilter: /-review-/ };
  const serp = async () => [{ url: 'https://theartsdesk.com/dance/some-broadway-show-review-x', title: 'Some Broadway Show review' }];
  const items = await quiet(() => poller.fetchViaListingConfigWithSerp('artsdesk', sc, 'theartsdesk.com', new Date(NOW), {}, false, [NY_SHOW], serp, NOW, async () => []));
  assert.equal(items.length, 1);
  assert.ok(!('dateUntrusted' in items[0]));
});
