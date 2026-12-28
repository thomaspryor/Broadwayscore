// BRO-7435: Theater Scene publishes reviews on theaterscene.net (/plays|musicals/...) AND theaterscene.com
// (/reviews/<slug>/). The first pass read only .net with a /plays|musicals/ filter, so Parcel from America and
// 2:22 - A Ghost Story (both .com only) were found later by audit-aggregator-gap. Real URLs from reviews on disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// No live shows.json: the poller reads it at require time (BRO-8107 fixture guard).
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const poller = require('../../scripts/outlet-listing-poller.js');
const { laneFeeds } = require('../../scripts/lib/opening-night-lane/lane-sources.js');
const { hostSignalsReview } = require('../../scripts/lib/opening-night-lane/discovery.js');

const URLS = {
  'the-morbs-off-broadway-2026': 'https://www.theaterscene.net/plays/offbway-plays/the-morbs/victor-gluck/',
  'parcel-from-america-off-broadway-2026': 'https://theaterscene.com/reviews/parcel-from-america/',
  'tristan-and-yseult-off-broadway-2026': 'https://www.theaterscene.net/plays/offbway-plays/tristan-and-yseult/tony-marinelli/',
  '222-a-ghost-story-off-broadway-2026': 'https://theaterscene.com/reviews/222-a-ghost-story/',
};

test('daily poller theater-scene config accepts every known review URL shape', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['theater-scene'];
  for (const [id, u] of Object.entries(URLS)) assert.ok(c.urlFilter.test(u), `${id}: filtered out ${u}`);
});

test('daily poller reads the theaterscene.com feed', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['theater-scene'];
  assert.ok(poller.configFeedUrls(c).some((u) => /theaterscene\.com\/feed/.test(u)));
});

test('opening-night lane polls both Theater Scene feeds', () => {
  const urls = laneFeeds({ id: 'x', title: 'X', category: 'off-broadway' }).filter((f) => f.outletId === 'theater-scene').map((f) => f.url);
  assert.ok(urls.some((u) => /theaterscene\.net/.test(u)) && urls.some((u) => /theaterscene\.com/.test(u)), urls.join(','));
});

test('lane treats a theaterscene.com show-titled page as a review without a review word', () => {
  assert.ok(hostSignalsReview(URLS['parcel-from-america-off-broadway-2026'], 'Parcel from America', 'Parcel from America'));
  assert.ok(hostSignalsReview(URLS['222-a-ghost-story-off-broadway-2026'], '2:22 - A Ghost Story', '2:22 - A Ghost Story'));
});

test('a dead .net feed does not hide the .com feed; all feeds dead still throws', async () => {
  const cfg = { strategy: 'rss', url: 'http://127.0.0.1:1/dead-feed', extraUrls: ['http://127.0.0.1:1/dead-2'], reviewsOnly: true };
  await assert.rejects(poller.fetchViaRss('x', cfg, new Date(0), { proxyRetry: false }));
});

// theaterscene.org (cousin, same class): reviews under /YYYY/MM/<slug>/, headlined with the show title alone, next to
// news and obituaries. Rope, The Unbelievers and Aftermath were found only by the aggregator-gap audit.
const ORG = {
  'rope-off-broadway-2026': 'https://theaterscene.org/2026/11/rope/',
  'the-unbelievers-off-broadway-2026': 'https://theaterscene.org/2026/11/the-unbelievers/',
  'aftermath-off-broadway-2026': 'https://theaterscene.org/2026/10/aftermath/',
};
const orgEntry = () => poller.OUTLET_STRATEGY_CONFIG['theater-scene'].extraUrls.find((e) => typeof e === 'object' && /theaterscene\.org/.test(e.url));

test('daily poller reads theaterscene.org with its own date-path filter, not reviewsOnly (the feed mixes news in)', () => {
  const e = orgEntry();
  assert.ok(e, 'theaterscene.org feed is in extraUrls');
  const { cfg } = poller.extraFeedConfig(poller.OUTLET_STRATEGY_CONFIG['theater-scene'], e);
  assert.equal(cfg.reviewsOnly, false);
  for (const [id, u] of Object.entries(ORG)) assert.ok(cfg.urlFilter.test(u), `${id}: filtered out ${u}`);
  assert.ok(!cfg.urlFilter.test('https://theaterscene.org/category/news/'), 'index pages are not items');
});

test('fetchViaRss tags .org items so the matcher does not treat them as a review-only feed', async () => {
  const http = await import('node:http');
  const item = (u, t) => `<item><title>${t}</title><link>${u}</link><pubDate>${new Date().toUTCString()}</pubDate></item>`;
  const feeds = {
    '/net': `<?xml version="1.0"?><rss><channel><title>n</title>${item('https://www.theaterscene.net/plays/offbway-plays/x/y/', 'X')}</channel></rss>`,
    '/com': `<?xml version="1.0"?><rss><channel><title>c</title>${item(URLS['parcel-from-america-off-broadway-2026'], 'Parcel from America')}</channel></rss>`,
    '/org': `<?xml version="1.0"?><rss><channel><title>o</title>${item(ORG['rope-off-broadway-2026'], 'Rope')}</channel></rss>`,
  };
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'application/rss+xml'); r.end(feeds[q.url] || ''); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const real = poller.OUTLET_STRATEGY_CONFIG['theater-scene'];
    const cfg = { ...real, url: `${base}/net`, extraUrls: [`${base}/com`, { ...orgEntry(), url: `${base}/org` }] };
    const health = {};
    const items = await poller.fetchViaRss('theater-scene', cfg, new Date(0), { proxyRetry: false, health });
    const by = Object.fromEntries(items.map((i) => [i.url, i]));
    assert.ok(by[ORG['rope-off-broadway-2026']], 'the .org review is read');
    assert.equal(by[ORG['rope-off-broadway-2026']].notReviewsOnly, true);
    assert.ok(!by[URLS['parcel-from-america-off-broadway-2026']].notReviewsOnly, '.com stays review-only');
    assert.equal(health.filteredCount, 3, 'health counts each feed under its own filter');
  } finally { srv.close(); }
});

test('opening-night lane polls the .org feed as titledReviews (a show-title headline is the review signal)', () => {
  const f = laneFeeds({ id: 'x', title: 'X', category: 'off-broadway' }).find((x) => /theaterscene\.org/.test(x.url));
  assert.ok(f && f.outletId === 'theater-scene' && f.titledReviews, JSON.stringify(f));
});

test('.org filter keeps a dated post with a tracking query string', () => {
  const { cfg } = poller.extraFeedConfig(poller.OUTLET_STRATEGY_CONFIG['theater-scene'], orgEntry());
  assert.ok(cfg.urlFilter.test('https://theaterscene.org/2026/11/rope/?utm_source=rss'));
  assert.ok(!cfg.urlFilter.test('https://theaterscene.org/2026/11/rope/feed/'), 'a sub-path is not the post');
});

test('class guard: a .org (notReviewsOnly) match must read as a review before it is filed', async () => {
  const { itemReadsAsReview } = require('../../scripts/lib/outlet-listing-helpers.js');
  const show = { id: 'wicked', title: 'Wicked' };
  assert.ok(itemReadsAsReview({ url: 'https://theaterscene.org/2026/11/wicked/', headline: 'Wicked' }, show), 'a bare-title headline is the review');
  assert.ok(!itemReadsAsReview({ url: 'https://theaterscene.org/2026/11/a-star-of-wicked-dies/', headline: 'A Star of Wicked Dies at 61' }, show), 'news naming the show is not');
  const src = require('node:fs').readFileSync(new URL('../../scripts/lib/outlet-item-filing.js', import.meta.url), 'utf8');
  assert.match(src, /const titleLed = fromFeed && \(!!outletCfg\.titleLedReviews \|\| !!notReviewsOnly\);\s*\n\s*if \(titleLed\) \{\s*\n\s*feedMatched = feedMatched\.filter\(show => itemReadsAsReview/);
});

test('a dead extra feed is named in the feed health record', async () => {
  const health = {};
  const cfg = { strategy: 'rss', url: 'http://127.0.0.1:1/dead-feed', extraUrls: ['http://127.0.0.1:1/dead-2'], reviewsOnly: true };
  await assert.rejects(poller.fetchViaRss('x', cfg, new Date(0), { proxyRetry: false, health }));
  assert.equal(health.feedErrors.length, 2);
});
