import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { explicitRatingScore } = require('../../scripts/lib/recovery-explicit-rating.js');

const file = { url: 'https://x.test/review', originalScore: '4/5' };
const row = { showId: 's', url: file.url, scoreSource: 'originalScore-priority0', assignedScore: 80 };

test('BRO-10117: a review the rebuild scored from its star rating counts as scored', () => {
  assert.equal(explicitRatingScore(file, 's', [row]), 80);
});

test('it does not vouch for a file the rebuild did not score from that rating', () => {
  assert.equal(explicitRatingScore(file, 's', []), null);
  assert.equal(explicitRatingScore(file, 'other', [row]), null);
  // Deliberately exact: a row under another URL may be another article, so it stays a failure.
  assert.equal(explicitRatingScore(file, 's', [{ ...row, url: 'https://x.test/other' }]), null);
  assert.equal(explicitRatingScore({ url: file.url }, 's', [row]), null);
  assert.equal(explicitRatingScore(file, 's', [{ ...row, scoreSource: 'llm' }]), null);
  assert.equal(explicitRatingScore(file, 's', [{ ...row, assignedScore: null }]), null);
});

test('the recovery check calls it in the scoring step', () => {
  assert.match(readFileSync(new URL('../../scripts/verify-review-recovery.js', import.meta.url), 'utf8'), /explicitRatingScore\(data, showId, publishedReviews\)/);
});
