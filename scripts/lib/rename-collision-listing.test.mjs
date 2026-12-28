import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isRenameCollisionPair } = require('./syndication-pairs.js');
const { isDuplicateOfUrlMismatch } = require('./duplicate-of-url-mismatch.js');

const base = { outletId: 'talkinbroadway', criticName: 'Howard Miller', fullText: 'A review of this production and its cast. '.repeat(20) };
const review = { ...base, url: 'https://www.talkinbroadway.com/page/world/Galileo.html', duplicateReason: 'criticName-override-collided-at-rename' };
const listing = { ...base, url: 'https://www.talkinbroadway.com/page/world/index.html' };

test('a listing target cannot hide its review permalink', () => {
  assert.equal(isRenameCollisionPair(review, listing), false);
  assert.equal(isDuplicateOfUrlMismatch(review, listing), true);
  assert.equal(isRenameCollisionPair(review, { ...listing, listingPageUrlManualClear: true }), true);
  assert.equal(isRenameCollisionPair(review, { ...listing, url: 'https://www.talkinbroadway.com/page/world/other.html' }), true);
});
