import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { blockedSubmissionRejectKind, rejectEmailText } = require('./submission-decision.js');
const { isBlockedReviewUrl } = require('./domain-filters.js');

test('blocked social hosts get a clear social-post rejection', () => {
  for (const url of ['https://www.instagram.com/p/example/', 'https://mobile.twitter.com/user/status/123', 'https://www.facebook.com/post/123']) {
    assert.equal(isBlockedReviewUrl(url), true);
    assert.equal(blockedSubmissionRejectKind(url), 'social-post');
  }
  const text = rejectEmailText('social-post', 'https://www.instagram.com/p/example/');
  assert.match(text, /cannot automatically verify or archive/i);
  assert.match(text, /reviewer or publication/i);
  assert.match(text, /Tom\nBroadway Scorecard™$/);
  assert.doesNotMatch(text, /will (?:add|include)/i);
});

test('other blocked pages keep the generic reason and lookalike hosts are not social', () => {
  for (const url of ['https://www.playbill.com/production/example', 'https://instagram.com.example.org/page', 'invalid']) {
    assert.equal(blockedSubmissionRejectKind(url), 'not-a-review-page');
  }
  assert.equal(isBlockedReviewUrl('https://www.instagram.com/p/dfwmeP0keaI/'), false);
});
