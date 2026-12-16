// BRO-9430: the urlFilter recall audit flags a filter that drops an outlet's own stored reviews.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { urlFilterRecall } = require('./audit-feed-urlfilter-recall.js');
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
