// BRO-10462: theatrely's sitemap lags (Webflow full publish only), so the census also reads the listing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseListing, withListing } = require('./outlet-census-html-listing.js');
const { SOURCES } = require('./outlet-census-sources.js');
const { censusSourceFor } = require('./outlet-listing-census.js');
const { isIncompleteEnumeration } = require('./outlet-census.js');

const src = SOURCES.theatrely;
const card = (slug, title) => `<div role="listitem"><a href="/post/${slug}"></a><a href="/category/reviews">Reviews</a>
  <a href="/post/${slug}"><h2>${title}</h2></a><div><p>By</p><p>on</p><p>April 8, 2026</p></div></div>`;
const OLD = 'https://www.theatrely.com/post/old';
const sitemap = { items: [{ url: OLD, lastmod: '2026-01-02' }], notes: [] };

test('the poller can still read theatrely from its census source', () => {
  assert.ok(censusSourceFor('theatrely'));
});

test('the listing adds URLs the sitemap lacks, undated and marked as reviews; sitemap entries win', async () => {
  const body = card('old', 'Old') + card('an-astonishing-new-spring-awakening', 'An Astonishing New SPRING AWAKENING') + card('review-refresher', 'Refresh');
  const got = await withListing(src, Promise.resolve(sitemap), async () => ({ status: 200, body }));
  assert.deepEqual(got.items.map((i) => i.url), [OLD, 'https://www.theatrely.com/post/an-astonishing-new-spring-awakening']);
  assert.equal(got.items[0].lastmod, '2026-01-02');
  assert.equal(got.items[1].lastmod, undefined);
  assert.equal(got.items[1].publishDate, undefined);
  assert.equal(got.items[1].partSaysReview, true);
});

test('the printed date (the author\'s join date) is never read', () => {
  assert.deepEqual(parseListing(card('a-review', 'A Review'), src.listing), [{ url: 'https://www.theatrely.com/post/a-review', headline: 'A Review' }]);
});

test('a blocked, thrown or empty listing marks the run incomplete and keeps the sitemap items', async () => {
  for (const fetchUrl of [async () => ({ status: 503, body: '' }), async () => { throw new Error('timeout'); }, async () => ({ status: 200, body: '<html></html>' })]) {
    const got = await withListing(src, Promise.resolve(sitemap), fetchUrl);
    assert.equal(got.items.length, 1);
    assert.equal(got.primaryFailed, false);
    assert.ok(isIncompleteEnumeration(got.notes), got.notes.join());
  }
});
