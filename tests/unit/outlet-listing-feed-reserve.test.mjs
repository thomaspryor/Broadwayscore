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
scraper.fetchPage = async (url) => { paidCalls.push(url); return { content: FEED, source: 'stub' }; };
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
