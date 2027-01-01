// BRO-9430: every WhatsOnStage review the first pass lost between 2026-10-29 and 2026-12-18, replayed through each step
// that can lose one: the feed read (page cache), the address filter, the filing decision, and the grader's count.
// Headlines, addresses and post times are the site's own (wp-json, 2027-01-01). Show rows are shows.json as it stood when
// the review went up, so the placeholder opening dates, the missing press night and the "announced" row are the real ones.
// Run: node --test scripts/lib/outlet-listing-whatsonstage-cases.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const row = (id, title, venue, status, previewsStartDate, openingDate, closingDate, category = 'off-west-end') =>
  ({ id, title, venue, status, previewsStartDate, openingDate, closingDate, category, market: 'west-end', cast: [], creativeTeam: [] });
// found: when the sweep filed it. miss: still a first-pass miss by the grader's rule (found 3 h or more after posting).
const CASES = [
  { show: row('the-lives-of-others-west-end-2026', 'The Lives of Others', 'Adelphi Theatre', 'open', '2026-10-14', '2026-10-29', '2027-01-09', 'west-end'),
    headline: 'The Lives of Others review – Keira Knightley, Luke Thompson and Stephen Dillane bring the surveillance thriller to the stage',
    slug: 'the-lives-of-others-review-keira-knightley-luke-thompson-and-stephen-dillane-bring-the-surveillance-thriller-to-the-stage_1736290', posted: '2026-11-01T23:57:00Z', found: '2026-11-02T11:57:27Z', miss: 1 },
  { show: row('ceilidh-the-musical-off-west-end-2026', 'Ceilidh The Musical', 'Shoreditch Town Hall', 'open', '2026-10-22', '2026-10-22', '2026-11-13'), opened: '2026-10-29',
    headline: 'Ceilidh the Musical at Shoreditch Town Hall and on tour – review', slug: 'ceilidh-the-musical-at-shoreditch-town-hall-and-on-tour-review_1736207', posted: '2026-10-30T09:57:41Z', found: '2026-10-30T13:57:19Z', miss: 1 },
  { show: row('speculations-off-west-end-2026', 'Speculations', 'Marylebone Theatre', 'announced', null, null, '2027-01-17'), opened: '2026-11-04',
    headline: 'Speculations at Marylebone Theatre – review', slug: 'speculations-at-marylebone-theatre-review_1736394', posted: '2026-11-05T09:18:57Z', found: '2026-11-06T16:57:00Z', miss: 1 },
  { show: row('nine-night-off-west-end-2026', 'Nine Night', 'Kiln Theatre', 'open', '2026-11-12', '2026-11-12', '2027-01-09'), opened: '2026-11-20',
    headline: 'Nine Night revival at the Kiln Theatre – review', slug: 'nine-night-revival-at-the-kiln-theatre-review_1737927', posted: '2026-11-23T14:23:37Z', found: '2026-11-23T17:15:08Z', miss: 0 },
  { show: row('cinderella-lyric-hammersmith-off-west-end-2026', 'Cinderella', 'Lyric Hammersmith Theatre', 'open', '2026-11-14', '2026-11-21', '2027-01-03'),
    headline: 'Cinderella pantomime at Lyric Hammersmith Theatre – review', slug: 'cinderella-pantomime-at-lyric-hammersmith-theatre-review_1738043', posted: '2026-11-23T16:58:59Z', found: '2026-11-23T17:16:12Z', miss: 0 },
  { show: row('the-afronauts-west-end-2026', 'The Afronauts', 'Royal Court', 'open', '2026-11-14', '2026-11-23', '2026-12-19', 'west-end'),
    headline: 'The Afronauts at the Royal Court – review', slug: 'the-afronauts-at-the-royal-court-review_1738037', posted: '2026-11-24T09:57:14Z', found: '2026-11-24T13:30:48Z', miss: 1 },
  { show: row('club-nvrlnd-off-west-end-2026', 'Club NVRLND', 'The Vaults Theatre', 'open', '2026-11-14', '2026-11-14', '2027-03-28'), opened: '2026-11-26',
    headline: 'Club NVRLND immersive nightclub musical at the Vaults – review', slug: 'club-nvrlnd-immersive-nightclub-musical-at-the-vaults-review_1738447', posted: '2026-11-30T10:19:12Z', found: '2026-11-30T11:23:49Z', miss: 0 },
  { show: row('robin-hood-and-the-merry-mandem-off-west-end-2026', 'Robin Hood and the Merry Mandem', 'Theatre Royal Stratford East', 'open', '2026-11-21', '2026-11-21', '2027-01-02'), opened: '2026-11-27',
    headline: 'Robin Hood and the Merry Mandem pantomime at Stratford East – review', slug: 'robin-hood-and-the-merry-mandem-pantomime-at-stratford-east-review_1738457', posted: '2026-11-30T10:52:56Z', found: '2026-11-30T11:22:45Z', miss: 0 },
  { show: row('global-majority-off-west-end-2026', 'Global Majority', 'Bush Theatre', 'open', '2026-11-25', '2026-11-25', '2027-01-16'), opened: '2026-12-03',
    headline: 'Global Majority at Bush Theatre – review', slug: 'global-majority-at-bush-theatre-review_1738881', posted: '2026-12-04T12:03:35Z', found: '2026-12-04T13:02:35Z', miss: 0 },
  { show: row('one-day-the-musical-west-end-2026', 'One Day – The Musical', 'Garrick Theatre', 'open', '2026-11-17', null, '2027-03-14', 'west-end'), opened: '2026-12-11',
    headline: 'One Day musical review – more of an amiable West End fling than a lasting romance', slug: 'one-day-musical-review-more-of-an-amiable-west-end-fling-than-a-lasting-romance_1739399', posted: '2026-12-11T00:58:00Z', found: '2026-12-12T16:52:42Z', miss: 1 },
];
const HOUR = 3600e3;
// Finished in August, still "open" with no closing date when Speculations was reviewed at the same house.
const SMILE = row('the-smile-of-her-off-west-end-2026', 'The Smile Of Her', 'Marylebone Theatre', 'open', '2026-07-10', '2026-07-16', null);
const urlOf = (c) => `https://www.whatsonstage.com/news/${c.slug}/`;

process.on('exit', require('./shows-json-fixture.js').useShowsFixture(CASES.map((c) => c.show)));
require('./show-names').setPressNameShows([]);
const ow = require('./outlet-opening-window.js');
const og = require('./opening-grade.js');
const { decideFiling } = require('./outlet-item-filing.js');
const { cacheAgeUnknown, cacheBustUrl } = require('./cdn-staleness.js');
const { WP_SEARCH_SOURCES, reviewPostsForShow } = require('./outlet-ground-truth.js');
const poller = require('../outlet-listing-poller.js');
const { parseRssFeed } = require('./outlet-listing-helpers.js');
const cfg = poller.OUTLET_STRATEGY_CONFIG.whatsonstage;

// The real page prints its post time, which the undated Speculations row needs.
const RELATED = '<div class="related"><a href="#">The Smile of Her at Marylebone Theatre – review</a></div>'; // every page links the house's other reviews
const page = (c) => `<html><head><title>${c.headline}</title><meta property="article:published_time" content="${c.posted.replace('Z', '+00:00')}" /></head><body><h1>${c.headline}</h1><div class="news-content"><p>${c.show.title} at ${c.show.venue} is reviewed here. ${'The company plays it with real conviction. '.repeat(30)}</p></div>${RELATED}</body></html>`;

/** The poller's own steps for one feed item: address filter, then the filing decision. */
async function filedTo(c, win) {
  const now = Date.parse(c.posted) + HOUR;
  const items = poller.applyRssFilters([{ url: urlOf(c), headline: c.headline, publishDate: c.posted.slice(0, 10), description: '' }], cfg);
  if (!items.length) return 'dropped by the address filter';
  const allShows = [...CASES.map((x) => x.show), SMILE];
  const liveShows = allShows.filter((s) => s.status === 'open' || s.status === 'previews');
  const activeShows = win ? ow.selectWindowShows(allShows, now) : liveShows;
  const { matchedShows } = await decideFiling(items[0], {
    outletId: 'whatsonstage', outletCfg: cfg, win, activeShows, feedPool: activeShows, lateShows: win ? ow.selectLateWindowShows(allShows, now) : [],
    liveShows, announcedShows: allShows.filter((s) => s.status === 'announced'), allShows, now, log: () => {},
    confirm: (url, candidates, { lateOnly, ...o }) => poller.confirmOnPage(url, candidates,
      { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => page(c) }),
  });
  return matchedShows.map((s) => s.id);
}

for (const c of CASES) {
  for (const win of [true, false]) {
    test(`${c.show.title}: the ${win ? 'opening-window' : 'daily'} run files WhatsOnStage's review`, async () => {
      assert.deepEqual(await filedTo(c, win), [c.show.id]);
    });
  }
}

test("Speculations: only its own headline clears the other show at its house", () => {
  const { pageConfirmsShow, pageText } = require('./outlet-listing-helpers.js');
  const c = CASES.find((x) => x.show.id.startsWith('speculations'));
  const says = (headline, rival = SMILE) => pageConfirmsShow(pageText(page(c)), c.show, { nowMs: Date.parse(c.posted), otherShows: [rival], headline });
  assert.equal(says(c.headline), true);
  assert.equal(says(''), false, 'no headline: two shows of one house on the page');
  assert.equal(says('The Smile of Her at Marylebone Theatre – review'), false, "the other show's review");
  assert.equal(says('Speculations at Hampstead Theatre – review'), false, 'another house');
  assert.equal(says(c.headline, { ...SMILE, title: 'Speculations' }), false, 'an earlier run of the same title there');
});

test('the hourly check behind the first pass keeps every one of them too (it had its own copy of the old filter)', () => {
  const source = WP_SEARCH_SOURCES.find((s) => s.id === 'whatsonstage');
  for (const c of CASES) {
    const post = { link: urlOf(c), date: c.posted.slice(0, 19), title: { rendered: c.headline }, excerpt: { rendered: '' } };
    assert.equal(reviewPostsForShow([post], { ...c.show, status: 'open' }, source).length, 1, c.show.id);
  }
  const news = { link: 'https://www.whatsonstage.com/news/one-day-musical-see-footage-from-the-west-end-premiere_1739481/', date: '2026-12-11T10:00:00', title: { rendered: 'One Day musical – see footage from the West End premiere' } };
  assert.equal(reviewPostsForShow([news], CASES.at(-1).show, source).length, 0);
});

// Nine Night, 2026-11-23 15:14Z: the feed copy the page cache gave us was from before 13:50Z.
const item = (c) => `<item><title>${c.headline}</title><link>${urlOf(c)}</link><pubDate>${new Date(c.posted).toUTCString()}</pubDate></item>`;
const feed = (...cs) => `<?xml version="1.0"?><rss version="2.0"><channel><title>WhatsOnStage</title>${cs.map(item).join('')}</channel></rss>`;
const nine = CASES.find((c) => c.show.id.startsWith('nine-night'));
const older = CASES.find((c) => c.show.id.startsWith('speculations'));
const WOS_HEADERS = { 'x-cache': 'HIT', 'cf-cache-status': 'DYNAMIC', 'cache-control': 'max-age=300, must-revalidate' }; // as served 2027-01-01
const FEED_URL = 'https://www.whatsonstage.com/news/feed/';

test('Nine Night: a feed copy of unknown age is read again past the page cache', async () => {
  const urls = [];
  const fetcher = async (u) => { urls.push(u); return new URL(u).searchParams.has('bsc_fresh') ? { body: feed(nine, older), headers: { 'x-cache': 'MISS' } } : { body: feed(older), headers: WOS_HEADERS }; };
  const body = await poller.fetchFreshFeed(FEED_URL, 1000, { fetcher, isExpected: (b) => b.includes('<rss'), now: 42 });
  assert.ok(parseRssFeed(body, new Date(0)).some((i) => i.url === urlOf(nine)), 'the new review is in the feed we use');
  assert.deepEqual(urls, [FEED_URL, 'https://www.whatsonstage.com/news/feed/?bsc_fresh=42']);
});

test('the real feed read goes past the page cache (wired into fetchViaRss)', async () => {
  const https = require('https');
  const { EventEmitter } = require('events');
  const realGet = https.get;
  https.get = (o, cb) => {
    const busted = /bsc_fresh=/.test(o.path);
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: busted ? { 'x-cache': 'MISS' } : WOS_HEADERS, resume() {} });
    setImmediate(() => { cb(res); res.emit('data', Buffer.from(/paged=2/.test(o.path) ? feed(older) : busted ? feed(nine, older) : feed(older))); res.emit('end'); });
    return Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
  };
  try {
    const items = await poller.fetchViaRss('whatsonstage', cfg, new Date('2026-11-16'), { proxyRetry: false });
    assert.ok(items.some((i) => i.url === urlOf(nine)));
  } finally { https.get = realGet; }
});

test('a cached copy is kept when the second read fails or is no feed, and a fresh answer is read once', async () => {
  for (const second of [async () => { throw new Error('HTTP 503'); }, async () => ({ body: '<html>Just a moment</html>', headers: {} })]) {
    let n = 0;
    const fetcher = (u) => (n++ ? second(u) : Promise.resolve({ body: feed(older), headers: WOS_HEADERS }));
    assert.equal(await poller.fetchFreshFeed(FEED_URL, 1000, { fetcher, isExpected: (b) => b.includes('<rss') }), feed(older));
  }
  let reads = 0;
  await poller.fetchFreshFeed(FEED_URL, 1000, { fetcher: async () => { reads++; return { body: feed(older), headers: { 'x-cache': 'MISS' } }; } });
  assert.equal(reads, 1);
  assert.equal(cacheAgeUnknown({ 'x-cache': 'HIT', age: '40' }), false, 'a copy that states its age');
  assert.equal(cacheAgeUnknown({ 'cf-cache-status': 'HIT', age: '140711' }), false, 'Squarespace: old copy, dropped when a post goes up');
  assert.equal(cacheAgeUnknown(undefined), false);
  assert.equal(cacheBustUrl('https://x.com/feed/?format=rss', 7), 'https://x.com/feed/?format=rss&bsc_fresh=7');
  assert.equal(cacheBustUrl('https://www.whatsonstage.com/news/feed/?paged=2', 7), null, 'its deep page plus a parameter redirects to itself forever');
});

/** First-pass misses the grader counts when the sweep added this file. */
function misses(c, file = {}) {
  const at = new Date(Date.parse(c.found) + 5 * 60e3).toISOString();
  const path = `${c.show.id}/whatsonstage--x.json`;
  return og.firstPassMisses([og.gradeOpening({
    show: { ...c.show, status: 'open', openingDate: c.opened || c.show.openingDate },
    files: [{ _file: path, outletId: 'whatsonstage', url: urlOf(c), publishDate: c.posted.slice(0, 10), pagePublishedAt: c.posted, firstSeenAt: c.found, contentTier: 'complete', fullText: 'A thoughtful and well acted evening at the theatre. '.repeat(30), ...file }],
    commits: [{ sha: '76557237aa', at, author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com', subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [path], added: [path], deleted: [] }],
    firstPassOutlets: new Set(['whatsonstage']), nowMs: Date.parse(at) + 14 * 24 * HOUR,
  })]).length;
}

test('the grader counts the five found hours late, not the five the hourly check beat the first pass to', () => {
  for (const c of CASES) assert.equal(misses(c), c.miss, c.show.id);
});

test("Bill Bailey: a November review of the tour, filed in December and rejected, is not a lost review", () => {
  const c = { show: row('bill-bailey-vaudevillean-off-west-end-2026', 'Bill Bailey: Vaudevillean', 'Theatre Royal Haymarket', 'open', '2026-12-16', '2026-12-16', '2027-02-06'),
    slug: 'bill-bailey-vaudevillean-review-a-jack-of-all-trades-and-a-master-of-fun_1736401', posted: '2026-11-06T12:52:10Z', found: '2026-12-17T06:46:52Z' };
  assert.equal(misses(c, { contentTier: 'invalid', wrongProduction: true }), 0);
  assert.equal(misses(c), 1, 'a live review would count');
});
