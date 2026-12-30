import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isStaleCvPromotedNonReview } = require('../../scripts/lib/review-guards');
const { contentHash } = require('../../scripts/lib/content-verifier');

const fullText = 'The improvised musical is hugely entertaining and the cast are superb. '.repeat(20);
const stale = (over = {}, cv = {}) => ({
  isNonReview: true,
  rejectionReason: 'not_a_review',
  isNonReviewReason: 'CV-promoted (not a review): reads as a preview',
  contentVerificationPromoted: 'rebuild: promoted from contentVerification (llm, high)',
  fullText,
  textFetchedAt: '2026-12-28T07:00:00Z',
  contentVerification: {
    isValid: true, wrongArticle: false, wrongProduction: false, isFilmTv: false,
    confidence: 'high', articleType: 'review', articleTypeConfidence: 'high',
    verifiedAt: '2026-12-28T07:00:01Z', contentHash: contentHash(fullText), ...cv,
  },
  ...over,
});

test('a newer clean re-check clears a CV-promoted not-a-review flag', () => {
  assert.equal(isStaleCvPromotedNonReview(stale()), true);
  assert.equal(isStaleCvPromotedNonReview(stale({ isNonReview: false })), true, 'leftover rejectionReason only');
});

test('a human wrong-production clear does not block the heal', () => {
  assert.equal(isStaleCvPromotedNonReview(stale({ humanReviewedWrongProduction: true, wrongProductionManualClear: true })), true);
});

test('manual, ensemble and other-guard rejections stay', () => {
  for (const over of [
    { isNonReviewReason: 'manual (not a review): forum thread' },
    { isNonReviewReason: undefined },
    { manualReviewedBy: 'owner' },
    { nonReviewClassifiedBy: 'gemini' },
    { rejectedBy: 'manual-review' },
    { nonReviewMethod: 'manual-verified' },
    { needsRefetch: true },
    { manualNonReviewSet: true },
    { _locked: true },
    { rejectedAt: '2026-12-01T00:00:00Z' },
    { rejectionReason: 'wrong_show' },
    { wrongShow: true },
    { wrongProduction: true },
    { isRoundupArticle: true },
  ]) assert.equal(isStaleCvPromotedNonReview(stale(over)), false, JSON.stringify(over));
});

test('a weak, refused or outdated re-check does not clear', () => {
  for (const cv of [
    { confidence: 'medium' }, { articleTypeConfidence: 'medium' }, { articleType: 'preview' },
    { wrongArticle: true }, { isValid: false }, { clearRefusal: 'roundup' },
    { contentHash: 'other' }, { wrongArticle: undefined }, { wrongProduction: undefined }, { contentHash: undefined }, { verifiedAt: '2026-12-27T00:00:00Z' },
  ]) assert.equal(isStaleCvPromotedNonReview(stale({}, cv)), false, JSON.stringify(cv));
});

test('rebuild applies the heal and every promotion retracts the marker', () => {
  const src = readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /if \(isStaleCvPromotedNonReview\(data\)\)/);
  assert.equal(src.match(/\.isNonReview = true;/g).length, src.match(/nonReviewSelfHealed = null;/g).length);
});
