// BRO-10462: theatrely's sitemap lags (Webflow full publish only), so the census also reads the listing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseListing, enumerateHtmlListing } = require('./outlet-census-html-listing.js');
const { SOURCES } = require('./outlet-census-sources.js');
const { mergeCompositeParts, isIncompleteEnumeration } = require('./outlet-census.js');

const listing = SOURCES.theatrely.parts.find((p) => p.kind === 'html-listing');
const card = (slug, title, date) => `<div role="listitem"><a href="/post/${slug}"></a><a href="/category/reviews">Reviews</a>
  <a href="/post/${slug}"><h2>${title}</h2></a><p class="post-summary">x</p><div><p>By</p><p>on</p><p>${date}</p></div></div>`;

test('theatrely census reads the review listing as well as the sitemap', () => {
  assert.equal(listing.url, 'https://www.theatrely.com/category/reviews');
  assert.equal(SOURCES.theatrely.parts[0].kind, 'sitemap', 'sitemap dates win; the listing only adds URLs it lacks');
});

test('a card yields an absolute URL, headline and date', () => {
  assert.deepEqual(parseListing(card('a-review', 'A Review', 'July 23, 2026'), listing), [
    { url: 'https://www.theatrely.com/post/a-review', headline: 'A Review', lastmod: '2026-07-23' },
  ]);
});

test('a mass-republish day is not taken as a publish date', () => {
  const html = Array.from({ length: 12 }, (_, i) => card(`old-${i}`, 'Old', 'April 8, 2026')).join('') + card('new', 'New', 'July 30, 2026');
  const items = parseListing(html, listing);
  assert.equal(items.length, 13);
  assert.ok(items.slice(0, 12).every((i) => i.lastmod === null));
  assert.equal(items[12].lastmod, '2026-07-30');
});

test('a blocked, thrown or empty listing marks the run incomplete and keeps the sitemap items', async () => {
  for (const fetchUrl of [async () => ({ status: 503, body: '' }), async () => { throw new Error('timeout'); }, async () => ({ status: 200, body: '<html></html>' })]) {
    const got = await enumerateHtmlListing(listing, fetchUrl);
    const merged = mergeCompositeParts([
      { part: { kind: 'sitemap' }, got: { items: [{ url: 'https://www.theatrely.com/post/x' }], notes: [] } },
      { part: { kind: 'html-listing' }, got },
    ]);
    assert.equal(merged.items.length, 1);
    assert.equal(merged.primaryFailed, false);
    assert.ok(isIncompleteEnumeration(merged.notes), merged.notes.join());
  }
});
