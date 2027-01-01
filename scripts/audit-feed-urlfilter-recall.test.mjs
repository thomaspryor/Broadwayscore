// BRO-9430: the urlFilter recall audit flags a filter that drops an outlet's own stored reviews.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { urlFilterRecall, unauditedOutlets } = require('./audit-feed-urlfilter-recall.js');
const poller = require('./outlet-listing-poller.js');

const stored = [
  { outletId: 'whatsonstage', publishDate: '2026-12-11', url: 'https://www.whatsonstage.com/news/one-day-musical-review-more-of-an-amiable-west-end-fling-than-a-lasting-romance_1739399/' },
  { outletId: 'whatsonstage', publishDate: '2026-11-01', url: 'https://www.whatsonstage.com/news/the-lives-of-others-review-keira-knightley-luke-thompson-and-stephen-dillane-bring-the-surveillance-thriller-to-the-stage_1736290/' },
  { outletId: 'whatsonstage', publishDate: '2026-11-24', url: 'https://www.whatsonstage.com/news/the-afronauts-at-the-royal-court-review_1738037/' },
  { outletId: 'whatsonstage', publishDate: '2020-01-01', url: 'https://www.whatsonstage.com/news/old_1/' },
  { outletId: 'no-config', publishDate: '2026-12-01', url: 'https://example.com/x' },
];

test('the old WhatsOnStage filter is flagged on the shows the first pass missed', () => {
  const [row] = urlFilterRecall({ whatsonstage: { urlFilter: /-review_\d+/ } }, stored, { since: '2026-10-01' });
  assert.equal(row.total, 3);
  assert.equal(row.kept, 1);
  assert.equal(row.missed.length, 2);
});

test('the live WhatsOnStage config keeps every stored review', () => {
  const rows = urlFilterRecall({ whatsonstage: poller.OUTLET_STRATEGY_CONFIG.whatsonstage }, stored, { since: '2026-10-01' });
  assert.deepEqual(rows.map((r) => [r.outletId, r.kept, r.total, r.missed.length]), [['whatsonstage', 3, 3, 0]]);
});

test('outlets without a urlFilter or without stored reviews are left out; lowest recall sorts first', () => {
  const rows = urlFilterRecall({
    a: { urlFilter: /keep/ }, b: { urlFilter: /keep/ }, c: {}, d: { urlFilter: /x/ },
  }, [
    { outletId: 'a', url: 'https://a/keep', publishDate: '2026-12-01' },
    { outletId: 'b', url: 'https://b/drop', publishDate: '2026-12-01' },
    { outletId: 'c', url: 'https://c/x', publishDate: '2026-12-01' },
  ]);
  assert.deepEqual(rows.map((r) => r.outletId), ['b', 'a']);
});

test('an extraUrls override or sitemap filter that keeps the URL counts as kept; an unfiltered extra source skips the outlet', () => {
  const r = [{ outletId: 'ts', url: 'https://ts.org/2026/10/aftermath/', publishDate: '2026-12-01' }];
  assert.equal(urlFilterRecall({ ts: { urlFilter: /plays/, extraUrls: [{ url: 'x', urlFilter: /\.org\/\d{4}\// }] } }, r)[0].missed.length, 0);
  assert.equal(urlFilterRecall({ ts: { urlFilter: /plays/, sitemapUrlFilter: /aftermath/ } }, r)[0].missed.length, 0);
  assert.equal(urlFilterRecall({ ts: { urlFilter: /plays/ } }, r)[0].missed.length, 1);
  assert.deepEqual(urlFilterRecall({ ts: { urlFilter: /plays/, extraUrls: [{ url: 'x', urlFilter: null }] } }, r), []);
});

// BRO-9436: the live configs keep the real reviews the first pass dropped.
test('vulture keeps freeform /article/ slugs; timeout keeps /newyork/news/ reviews and reads /newyork/theater; cititour keeps /NYC_Broadway/ show pages', () => {
  const C = poller.OUTLET_STRATEGY_CONFIG;
  const V = ['review-spring-awakening-revived-theater-studio-seaview', 'review-a-view-from-the-bridge-can-still-knock-you-cold', 'the-verge-needs-to-be-much-weirder-than-this'].map((s) => `https://www.vulture.com/article/${s}.html`);
  const T = ['waiting-for-lefty', 'the-unbelievers', 'now-you-see-me-live'].map((s) => `https://www.timeout.com/newyork/news/broadway-review-${s}-111826`);
  const K = ['Spring-Awakening/1421', 'Waiting-for-Lefty/1408', 'Kilgallen/1417'].map((s) => `https://cititour.com/NYC_Broadway/${s}`);
  const reviews = [['vulture', V], ['timeout', T], ['cititour', K]].flatMap(([outletId, us]) => us.map((url) => ({ outletId, url, publishDate: '2026-12-01' })));
  const rows = urlFilterRecall({ vulture: C.vulture, timeout: C.timeout, cititour: C.cititour }, reviews, { since: '2026-10-01' });
  assert.deepEqual(rows.map((r) => [r.outletId, r.missed.length]).sort(), [['cititour', 0], ['timeout', 0], ['vulture', 0]]);
  assert.ok(C.timeout.extraUrls.some((e) => (e.url || e) === 'https://www.timeout.com/newyork/theater'), 'timeout must read the page that links /newyork/news/ reviews');
  assert.ok(C.vulture.pageConfirmAll && C.cititour.pageConfirmAll, 'widened filters need the page check');
  assert.ok(!poller.VULTURE_ARTICLE_URL_FILTER.test('https://www.vulture.com/tag/theater.html'));
  for (const s of ['tina-benko-elektra-actor-interview', 'backstage-with-the-spring-awakening-revival-cast', 'wicked-recap']) assert.ok(!poller.VULTURE_ARTICLE_URL_FILTER.test(`https://www.vulture.com/article/${s}.html`), s);
});

// BRO-8348 cousin: the Standard's sitemap filter dropped its opera and comedy sections.
test('standard is audited and keeps opera and comedy reviews', () => {
  const urls = ['theatre/martin-guerre-at-the-old-vic-b1301716', 'opera/un-ballo-in-maschera-review-b1307216', 'comedy/bill-bailey-review-b1309393'].map((u) => `https://www.standard.co.uk/culture/${u}.html`);
  const [row] = urlFilterRecall({ standard: poller.OUTLET_STRATEGY_CONFIG.standard }, urls.map((url) => ({ outletId: 'standard', url, publishDate: '2026-12-01' })));
  assert.deepEqual([row.kept, row.missed], [3, []]);
  assert.ok(!poller.STANDARD_REVIEW_URL_FILTER.test('https://www.standard.co.uk/culture/film/x-review-b1.html'));
  // "preview" contains "review": a preview piece is not a review (BRO-8348).
  assert.ok(!poller.STANDARD_REVIEW_URL_FILTER.test('https://www.standard.co.uk/culture/dance/matthew-bournes-cinderella-preview-b1300000.html'));
  assert.ok(poller.STANDARD_REVIEW_URL_FILTER.test('https://www.standard.co.uk/culture/dance/matthew-bournes-cinderella-review-b1300000.html'));
});

// BRO-8348: Time Out London has no main urlFilter, so this audit skipped it without a word while its other pages were lost.
test('timeout-london is audited: the 2026-12-09 config is flagged on the forms it lost, the live one keeps them', () => {
  const T = 'https://www.timeout.com/london/';
  const urls = ['theatre/cinderella-59-review', 'dance/matthew-bournes-cinderella-review-1', 'comedy/now-you-see-me-live-review', 'news/one-day-musical-garrick-theatre-review-2026-121126',
    'news/review-the-afronauts-at-the-royal-court-theatre-112426', 'news/persona-starring-cate-blanchett-at-the-national-theatre-090226'];
  const reviews = urls.map((u) => ({ outletId: 'timeout-london', url: T + u, publishDate: '2026-12-01' }));
  const live = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  const old = { strategy: 'listing-html', mainPageCovers: live.mainPageCovers, extraUrls: [{ url: T + 'theatre', urlFilter: /\/london\/news\/[^/?#]+-review-[^/?#]+\/?(?:[?#].*)?$/ }] };
  assert.equal(urlFilterRecall({ 'timeout-london': old }, reviews)[0].missed.length, 4);
  const [row] = urlFilterRecall({ 'timeout-london': live }, reviews);
  assert.deepEqual([row.kept, row.missed, row.headlineOnly], [5, [], [T + urls[5]]]);
  // Without mainPageCovers it cannot be judged, and the audit names it.
  const bare = { 'timeout-london': { ...old, mainPageCovers: undefined } };
  assert.deepEqual(urlFilterRecall(bare, reviews), []);
  assert.deepEqual(unauditedOutlets(bare, reviews), ['timeout-london']);
  assert.deepEqual(unauditedOutlets({ 'timeout-london': live }, reviews), []);
});

test('BRO-8348: the backup search keeps only Standard review addresses', () => {
  assert.equal(poller.serpHitAllowed('standard', 'https://www.standard.co.uk/showbiz/dawn-french-jennifer-saunders-cinderella-london-palladium-reviews-b1310442.html'), false);
  assert.equal(poller.serpHitAllowed('standard', 'https://www.standard.co.uk/culture/theatre/cinderella-london-palladium-review-b1310000.html'), true);
  assert.equal(poller.serpHitAllowed('thestage', 'https://www.thestage.co.uk/reviews/x'), true);
});

test('BRO-9429: an outlet filtered by headline label stays audited, and a label-only url is reported as headline-decided', () => {
  const require9429 = createRequire(import.meta.url);
  const { urlFilterRecall: recall } = require9429('./audit-feed-urlfilter-recall.js');
  const rows = recall({
    amny: { strategy: 'rss', titleOrUrlFilter: /^review \||\/review-/i },
    artsdesk: { strategy: 'listing-html', urlFilter: /-review-/, orHeadline: { url: /\/theatre\//, headline: /, .+ - / }, extraUrls: ['https://x.test/dance'] },
  }, [
    { outletId: 'amny', url: 'https://a.test/review-x/', publishDate: '2026-12-01' },
    { outletId: 'amny', url: 'https://a.test/seven-guitars/', publishDate: '2026-12-01' },
    { outletId: 'artsdesk', url: 'https://x.test/theatre/end-world-barbican', publishDate: '2026-12-01' },
    { outletId: 'artsdesk', url: 'https://x.test/film/y', publishDate: '2026-12-01' },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r.outletId, r]));
  assert.deepEqual([by.amny.kept, by.amny.missed, by.amny.headlineOnly], [1, [], ['https://a.test/seven-guitars/']]);
  assert.deepEqual([by.artsdesk.missed, by.artsdesk.headlineOnly], [['https://x.test/film/y'], ['https://x.test/theatre/end-world-barbican']]);
});
