// BRO-9519: FT reviews were missed at opening (Jumpers, 2026-12-08) though the per-show SERP (BRO-8034)
// ran. FT publishes free theatre and dance RSS feeds whose headlines name the show, so the poller reads
// them, and keeps the per-show SERP beside the feed for pieces the feed lacks (opera has no feed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Point data/shows.json at a temp fixture so this test never reads live data (blocking batch).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const helpers = require('./outlet-listing-helpers.js');
const poller = require('../outlet-listing-poller.js');

const shows = [
  { id: 'jumpers-off-west-end-2026', title: 'Jumpers', openingDate: '2026-11-25', category: 'off-west-end', market: 'west-end', venue: 'Hampstead Theatre' },
  { id: 'a-masked-ball-english-national-opera-west-end-2026', title: 'A Masked Ball - English National Opera', openingDate: '2026-11-30', category: 'west-end', market: 'west-end' },
];
const NOW = Date.parse('2026-12-09');
const JUMPERS = 'https://www.ft.com/content/21fc9297-ce8e-4b2a-8f09-b12bd422db62?syn-25a6b1a6=1';
// Shape of the live feed (2026-12-17): CDATA titles, opaque /content/<uuid> links, a non-review stream item.
const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title><![CDATA[Theatre]]></title>
<item><title><![CDATA[Jumpers — moral philosophy meets a troupe of acrobats in Tom Stoppard revival]]></title>
<link>${JUMPERS}</link><pubDate>Tue, 08 Dec 2026 11:00:00 GMT</pubDate></item>
<item><title><![CDATA[James Graham on why we need Writers’ Block]]></title>
<link>https://www.ft.com/content/f27d8e29-11fb-40b7-937c-4ed893c36cd1</link><pubDate>Sat, 05 Dec 2026 11:00:00 GMT</pubDate></item>
</channel></rss>`;

test('financialtimes reads the free theatre and dance feeds and keeps the per-show SERP', () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG.financialtimes;
  assert.equal(sc.strategy, 'rss');
  assert.match(sc.url, /ft\.com\/theatre\?format=rss/);
  assert.ok(sc.extraUrls.some(u => /ft\.com\/dance\?format=rss/.test(String(u.url || u))));
  assert.equal(sc.perShowSerp, true);
});

test('the feed item for Jumpers matches the Jumpers show by headline', () => {
  const items = poller.applyRssFilters(helpers.parseRssFeed(FEED, new Date('2026-11-01')), poller.OUTLET_STRATEGY_CONFIG.financialtimes);
  const jumpers = items.find(i => i.url.includes('21fc9297'));
  assert.ok(jumpers, 'Jumpers item kept by the filters');
  const m = helpers.findMatchingShows(jumpers.headline || jumpers.title, new URL(jumpers.url).pathname, shows, '', { publishDate: '2026-12-08', nowMs: NOW });
  assert.deepEqual(m.map(x => x.id), ['jumpers-off-west-end-2026']);
});

test('feed plus per-show SERP: SERP-only items are merged, feed items kept', async () => {
  const OPERA = 'https://www.ft.com/content/0000aaaa-0000-0000-0000-000000000001';
  const serp = async (q) => q.includes('A Masked Ball') ? [{ url: OPERA, title: 'A Masked Ball, English National Opera — review' }] : [];
  const feed = [{ url: JUMPERS, headline: 'Jumpers — moral philosophy meets a troupe of acrobats' }];
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, false, shows, serp, NOW, async () => feed.map(x => ({ ...x })));
  assert.deepEqual(items.map(i => i.url).sort(), [OPERA, JUMPERS].sort());
});

test('opening-window mode reads the feed only: no paid SERP', async () => {
  let calls = 0;
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, true, shows, async () => { calls++; return []; }, NOW, async () => [{ url: JUMPERS, headline: 'Jumpers' }]);
  assert.equal(calls, 0);
  assert.equal(items.length, 1);
});

test('a dead feed still yields per-show SERP results', async () => {
  const OPERA = 'https://www.ft.com/content/0000aaaa-0000-0000-0000-000000000001';
  const serp = async (q) => q.includes('A Masked Ball') ? [{ url: OPERA, title: 'A Masked Ball, English National Opera — review' }] : [];
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, false, shows, serp, NOW, async () => { throw new Error('feed down'); });
  assert.deepEqual(items.map(i => i.url), [OPERA]);
});

test('FT feed mixes features in: a match must read as a review (titleLedReviews)', () => {
  assert.equal(poller.OUTLET_STRATEGY_CONFIG.financialtimes.titleLedReviews, true);
  const jumpers = shows[0];
  // FT's review headline leads with the title and an em dash.
  assert.equal(helpers.itemReadsAsReview({ headline: 'Jumpers — moral philosophy meets a troupe of acrobats in Tom Stoppard revival', url: JUMPERS }, jumpers), true);
  // A feature or interview that names the show is not a review.
  assert.equal(helpers.itemReadsAsReview({ headline: 'Why Tom Stoppard’s Jumpers still matters, by its director', url: 'https://www.ft.com/content/0000bbbb-0000-0000-0000-000000000002' }, jumpers), false);
  assert.equal(helpers.itemReadsAsReview({ headline: 'Michael Caine, actor, 1933-2026', url: 'https://www.ft.com/content/0000cccc-0000-0000-0000-000000000003' }, jumpers), false);
});
