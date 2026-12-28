// BRO-10115: google.com is a blocked reference host, but google.com/hostednews/ was where the AP, AFP and others published
// their own copy. The block hid five scored AP Broadway reviews; the pages are gone, so the review counts without a link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isBlockedReviewUrl } = require('../../scripts/lib/domain-filters.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const { publishedUrl } = require('../../scripts/lib/review-url-dead.js');
const { isAggregatorPageUrl } = require('../../scripts/lib/review-slot-guards.js');

const AP = 'https://www.google.com/hostednews/ap/article/ALeqM5gRuqi4htnnCPD0wgmC3WFDiiuxOAD9ESHPUO0';

test('a wire article hosted by Google is a review source, not a blocked page', () => {
  for (const url of [AP, `${AP}?docId=D9IR4UN80`, 'http://www.google.com/hostednews/canadianpress/article/ALeqM5x',
    'https://www.google.com/hostednews/afp/article/ALeqM5y', 'https://www.google.com/hostednews/ukpress/article/ALeqM5z']) {
    assert.equal(isBlockedReviewUrl(url), false, url);
    assert.equal(isAggregatorPageUrl(url), false, url);
  }
  const rec = { showId: 'lend-me-a-tenor-2010', outletId: 'ap', criticName: 'Michael Kuchwara', url: AP, assignedScore: 78, dtliExcerpt: 'A farce.' };
  assert.notEqual(explainExclusion(rec), 'blockedReviewUrl');
});

test('every other google page stays blocked', () => {
  for (const url of ['https://www.google.com/search?q=fences+review', 'https://www.google.com/', 'https://www.google.com/hostednews/',
    'https://news.google.com/hostednews/ap/article/x',
    'https://www.google.com/hostednews/somebody/article/x', 'https://www.google.com/hostednews/ap/article/x/comments', 'https://sites.google.com/view/a-play', 'https://www.google.com/maps/place/hostednews/ap/article/x']) {
    assert.equal(isBlockedReviewUrl(url), true, url);
  }
});

test('the retired page is never published as the link, its own or inherited', () => {
  assert.equal(publishedUrl({ url: AP }, null), null);
  assert.equal(publishedUrl({ url: null }, AP), null);
  assert.equal(publishedUrl({ url: AP }, 'https://apnews.com/live'), 'https://apnews.com/live');
  assert.equal(publishedUrl({ url: 'https://apnews.com/x' }, null), 'https://apnews.com/x');
});
