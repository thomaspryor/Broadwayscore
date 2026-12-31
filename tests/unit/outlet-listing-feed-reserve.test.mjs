// BRO-8742: the first pass kept missing New York Notebook (Rope 11-04, Ms. Blakk for President 11-09,
// Inter Alia 12-02). Its Substack feed blocks the CI runner, so it needs one paid retry, and in the
// opening-window run the shared paid cap (max_paid=8) was already spent by bigger outlets read first:
// outlet-feed-health recorded "paid fetch budget exhausted". A known-blocked feed now holds a reserved slot.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));

// Stub the paid fetcher before the poller destructures it at load.
const scraper = require('../../scripts/lib/scraper.js');
const paidCalls = [];
const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>New York Notebook</title>
<item><title>Review: Inter Alia</title><link>https://newyorknotebook.substack.com/p/review-inter-alia</link>
<pubDate>Tue, 02 Dec 2026 23:00:00 GMT</pubDate><description>Rosamund Pike in Inter Alia</description></item>
</channel></rss>`;
const realFetchPage = scraper.fetchPage;
after(() => { scraper.fetchPage = realFetchPage; });
const FEED_OVERRIDE = { body: null };
scraper.fetchPage = async (url) => { paidCalls.push(url); return { content: FEED_OVERRIDE.body || FEED, source: 'stub' }; };
const poller = require('../../scripts/outlet-listing-poller.js');
const { createPaidBudget } = require('../../scripts/lib/outlet-opening-window.js');

// The window run's health snapshot as written 2026-12-11 (data/audit/outlet-feed-health.json).
const HEALTH = { outlets: {
  'new-york-notebook': { strategy: 'rss', directBlocked: true, error: 'paid fetch budget exhausted' },
  stagebuddy: { strategy: 'rss', directBlocked: true, error: 'paid fetch budget exhausted' },
  rolandcat: { strategy: 'rss', directBlocked: true },
  nytimes: { strategy: 'rss', directBlocked: false },
} };
// A port nothing listens on: the direct read fails at once, like the 403 the CI runner gets.
const CFG = { strategy: 'rss', url: 'http://127.0.0.1:1/feed' };
const CUTOFF = new Date('2026-11-25T00:00:00Z');
const spentBudget = () => { const b = createPaidBudget(8); for (let i = 0; i < 8; i++) b.attempt(); return b; };

test('Inter Alia: NYN feed is read through its reserved slot after the shared cap is spent', async () => {
  const runOutlets = ['nytimes', 'vulture', 'stagebuddy', 'rolandcat', 'new-york-notebook'];
  const b = poller.withFeedReserve(spentBudget(), poller.reservedFeedOutlets(runOutlets, HEALTH));
  poller._setPaidBudgetForTest(b);
  paidCalls.length = 0;
  const items = await poller.fetchViaRss('new-york-notebook', CFG, CUTOFF, { health: {} });
  assert.equal(paidCalls.length, 1);
  assert.ok(items.some(i => /inter-alia/.test(i.url)), 'the Inter Alia review is in the first-pass read');
  assert.equal(b.reserveUsed, 1);
  assert.equal(b.used, 8, 'the reserved slot does not count against the shared cap');
});

test('reserve is one slot per outlet, only for outlets in the run, pinned first', () => {
  const ids = poller.reservedFeedOutlets(['rolandcat', 'new-york-notebook', 'nytimes', 'front-row-center'], HEALTH);
  assert.deepEqual(ids, ['new-york-notebook', 'front-row-center', 'rolandcat']);
  const three = { outlets: { a: { strategy: 'rss', directBlocked: true }, b: { strategy: 'rss', directBlocked: true }, c: { strategy: 'rss', directBlocked: true } } };
  assert.deepEqual(poller.reservedFeedOutlets(['a', 'b', 'c'], three, { pinned: [], maxPaid: 2 }), ['a', 'b'], 'never more reserved slots than max_paid');
  assert.deepEqual(poller.reservedFeedOutlets(['new-york-notebook'], HEALTH, { maxPaid: 0 }), [], '--max-paid 0 stays a no-spend run');
  const b = poller.withFeedReserve(spentBudget(), ['new-york-notebook']);
  assert.equal(b.attempt('new-york-notebook'), true);
  assert.equal(b.attempt('new-york-notebook'), false, 'a second paid fetch for the same outlet hits the shared cap');
  assert.equal(b.attempt('nytimes'), false, 'an unreserved outlet cannot use the reserve');
  assert.equal(b.attempt(), false);
});

test('an outlet without a reserved slot still stops at the shared cap', async () => {
  poller._setPaidBudgetForTest(poller.withFeedReserve(spentBudget(), []));
  paidCalls.length = 0;
  await assert.rejects(poller.fetchViaRss('new-york-notebook', CFG, CUTOFF, {}), /paid fetch budget exhausted/);
  assert.equal(paidCalls.length, 0);
});

// BRO-8035: a blocked runner IP makes all three SiteGround WordPress sites answer HTTP 202 at once. On 2026-12-26..30
// the 9 blocked full runs read openingnight 0 times and times-square-chronicles 2 times: the shared cap was spent.
test('a bot-checked WordPress outlet is read through its own slot after the shared cap is spent', async () => {
  const wp = ['londontheatre1', 'openingnight', 'times-square-chronicles'];
  const blockedRss = Object.fromEntries('abcdefgh'.split('').map((id) => [id, { strategy: 'rss', directBlocked: true }]));
  const run = [...Object.keys(blockedRss), ...wp];
  const ids = poller.reservedFeedOutlets(run, { outlets: blockedRss }, { maxPaid: 8 });
  assert.deepEqual(ids, run, 'the WordPress slots never push a blocked rss feed out');
  assert.deepEqual(poller.reservedFeedOutlets(run, { outlets: blockedRss }, { maxPaid: 0 }), [], 'free tick spends nothing');
  assert.equal(poller.reservedFeedOutlets(wp, {}, { maxPaid: 1 }).length, 1, 'a small --max-paid dispatch keeps a small reserve');
  poller._setPaidBudgetForTest(poller.withFeedReserve(spentBudget(), ids));
  const POSTS = JSON.stringify([{ link: 'https://www.londontheatre1.com/reviews/a-dickens-of-a-christmas-park-theatre/', date: '2026-12-19T13:29:39', date_gmt: '2026-12-19T13:29:39', title: { rendered: 'A Dickens of a Christmas | Park Theatre' } }]);
  FEED_OVERRIDE.body = POSTS;
  try {
    for (const id of wp) {
      const items = await poller.fetchViaWpApi(id, { apiBase: 'http://127.0.0.1:1/posts', params: 'per_page=50' }, CUTOFF);
      assert.equal(items.length, 1, `${id} is read`);
    }
    await assert.rejects(poller.fetchViaWpApi('nysr', { apiBase: 'http://127.0.0.1:1/posts', params: 'per_page=50' }, CUTOFF), /paid fetch budget exhausted/);
  } finally { FEED_OVERRIDE.body = null; }
});

// BRO-10359: nyunews.com's feed came back every day from a browser tier as <pre>-wrapped escaped text. The poller paid
// for it, called it "an unexpected page" and put the outlet in the morning digest as a failing feed.
test('a feed returned in the browser text view is read, a real block page is still refused', async () => {
  const esc = FEED.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const { unwrapBrowserText } = require('../../scripts/lib/browser-wrapped-text.js');
  const read = () => { poller._setPaidBudgetForTest(createPaidBudget(8)); return poller.fetchViaRss('washington-square-news', CFG, CUTOFF); };
  try {
    FEED_OVERRIDE.body = `<html><head><meta name="color-scheme" content="light dark"></head><body><pre style="word-wrap: break-word;">${esc}</pre></body></html>`;
    assert.equal(unwrapBrowserText(FEED_OVERRIDE.body), FEED);
    assert.deepEqual((await read()).map((i) => i.url), ['https://newyorknotebook.substack.com/p/review-inter-alia']);
    FEED_OVERRIDE.body = '<html><head><title>Just a moment...</title></head><body><h1>Checking</h1></body></html>';
    await assert.rejects(read(), /unexpected page/);
    // An article that merely contains a <pre> block is left alone.
    const article = '<html><body><p>Text</p><pre>&lt;rss&gt;</pre></body></html>';
    assert.equal(unwrapBrowserText(article), article);
  } finally { FEED_OVERRIDE.body = null; }
});
