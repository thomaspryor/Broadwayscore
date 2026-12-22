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
