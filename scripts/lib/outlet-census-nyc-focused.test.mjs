// BRO-9648: New York-only outlets file a market-less, unmatched review as a catalog gap (it was not-review),
// so a small off-off show with two reviews reaches the weekly catalogue-gap step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const census = require('./outlet-census.js');
const { SOURCES } = require('./outlet-census-sources.js');

const ctx = { shows: [], nycIds: new Set(), corpus: census.buildCorpusIndex([]), outletShowUrls: census.buildOutletShowIndex([]), nycVenues: census.nycVenuePhrases([]) };
const item = (over) => ({ outletId: 'theater-scene', sourceSaysReview: true, url: 'https://theaterscene.com/reviews/x/', headline: 'The Bald Soprano', publishDate: '2026-12-10', ...over });

test('nycFocused review with no market word is a catalog gap', () => {
  const r = census.bucketItem(item({ nycFocused: true }), ctx);
  assert.equal(r.bucket, 'catalog-gap');
});
test('an inferred gap carries its reason', () => {
  assert.equal(census.bucketItem(item({ nycFocused: true }), ctx).classifyReason, 'nyc-focused-outlet-inferred');
});
test('the same item from a multi-market outlet stays not-review', () => {
  assert.equal(census.bucketItem(item({ nycFocused: false }), ctx).bucket, 'not-review');
});
test('an other-market word still wins over nycFocused', () => {
  assert.equal(census.bucketItem(item({ nycFocused: true, headline: 'The Bald Soprano at Chicago Theatre Works' }), ctx).bucket, 'not-review');
});
test('requireNycSignal outlets never use the flag', () => {
  assert.equal(census.bucketItem(item({ nycFocused: true, requireNycSignal: true }), ctx).bucket, 'not-review');
});
test('the flag is set on the New York-only sources and tvandcity is read', () => {
  for (const id of ['theater-scene', 'off-off-online', 'front-row-center', 'tvandcity']) assert.equal(SOURCES[id].nycFocused, true, id);
  assert.deepEqual(SOURCES.tvandcity.categories, [14694]);
  assert.deepEqual(SOURCES.tvandcity.corpusOutletIds, ['tv-and-city']);
});
test('the census CLI passes the flag onto each item', async () => {
  const fs = await import('node:fs');
  const text = fs.readFileSync(new URL('../outlet-census.js', import.meta.url), 'utf8');
  assert.match(text, /nycFocused: !!src\.nycFocused/);
});
test('a market-bearing headline is a gap by its own signal, without the inferred reason', () => {
  const r = census.bucketItem(item({ nycFocused: true, headline: 'The Bald Soprano off-Broadway' }), ctx);
  assert.equal(r.bucket, 'catalog-gap');
  assert.notEqual(r.classifyReason, 'nyc-focused-outlet-inferred');
});
test('the flag is ignored for the London census', () => {
  const r = census.bucketItem(item({ nycFocused: true }), { ...ctx, market: 'london' });
  assert.notEqual(r.classifyReason, 'nyc-focused-outlet-inferred');
  assert.notEqual(r.bucket, 'catalog-gap');
});
