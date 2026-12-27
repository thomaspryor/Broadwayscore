// BRO-9780. The card read these two rows as one duplicated production. They are two
// shows the venue runs side by side (family and adults-only), so both rows stay; the
// real fault was adults-only reviews filed under the family row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { findAdultsVariantMismatch } = require('../../scripts/lib/adults-variant-guard.js');

const FAMILY = 'dick-whittington-and-his-cat-off-west-end-2026';
const ADULTS = 'dick-whittington-adults-only-off-west-end-2026';
const family = { id: FAMILY, title: 'Dick Whittington And His Cat' };
const adults = { id: ADULTS, title: 'Dick Whittington: Adults Only', distinctFrom: [FAMILY] };
const shows = [family, adults];

test('adults-only URLs filed under the family row are routed to the adults row', () => {
  for (const url of [
    'https://www.londonbornandbred.co.uk/post/review-of-dick-whittington-and-his-cat-adults-only-at-the-king-s-head',
    'https://example.com/reviews/dick-whittington-adults-pantomime',
    'https://playstosee.com/reviews/dick-whittington-and-his-cat-adult-version/?utm_source=rss',
    'https://www.westendbestfriend.co.uk/news/review-dick-whittington-and-his-cat-adults-only-kings-head-theatre',
  ]) assert.equal(findAdultsVariantMismatch(url, family, shows)?.routeTo, ADULTS, url);
});

test('family URLs, the adults row itself and unlinked shows are left alone', () => {
  const familyUrl = 'https://www.westendbestfriend.co.uk/news/review-dick-whittington-and-his-cat-family-kings-head-theatre';
  const adultUrl = 'https://example.com/reviews/dick-whittington-adults-only';
  assert.equal(findAdultsVariantMismatch(familyUrl, family, shows), null);
  assert.equal(findAdultsVariantMismatch(adultUrl, adults, shows), null);
  assert.equal(findAdultsVariantMismatch(adultUrl, family, [family, { ...adults, distinctFrom: [] }]), null);
});

test('the shared review writer calls the guard', () => {
  const src = fs.readFileSync(require.resolve('../../scripts/lib/review-file-writer.js'), 'utf8');
  assert.match(src, /findAdultsVariantMismatch\(input\.url/);
});
