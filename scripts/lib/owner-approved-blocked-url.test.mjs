import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isBlockedReviewUrl, isBlockedReviewRecord, OWNER_APPROVED_BLOCKED_URLS } = require('./domain-filters.js');

test('the single owner-approved Instagram post is not blocked, in any URL spelling', () => {
  for (const u of [
    'https://www.instagram.com/p/DfwmeP0keaI/',
    'https://instagram.com/p/DfwmeP0keaI',
    'https://www.instagram.com/p/DfwmeP0keaI/?utm_source=ig_web_copy_link',
  ]) {
    assert.equal(isBlockedReviewUrl(u), false, u);
    assert.equal(isBlockedReviewRecord({ url: u }), false, u);
  }
});

test('every other Instagram URL stays blocked (exception is one post, not the domain)', () => {
  for (const u of [
    'https://www.instagram.com/p/OTHERpost123/',
    'https://www.instagram.com/p/DfwmeP0keaIx/',
    'https://www.instagram.com/the.mo.must.go.on/',
    'https://www.instagram.com/reel/DfwmeP0keaI/',
    'https://www.facebook.com/p/DfwmeP0keaI/',
  ]) assert.equal(isBlockedReviewUrl(u), true, u);
});

test('the exception list stays tiny and holds only exact post paths', () => {
  assert.ok(OWNER_APPROVED_BLOCKED_URLS.size <= 3, 'more than a handful of exceptions means this became a policy; use a real mechanism');
  for (const k of OWNER_APPROVED_BLOCKED_URLS) assert.match(k, /^[a-z0-9.-]+\/[^?#]*[^/]$/, k);
});
