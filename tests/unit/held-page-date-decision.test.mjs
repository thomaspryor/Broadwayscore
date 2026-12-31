import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveGuardReviewDate } = require('../../scripts/lib/backfill-publish-date');
const show = { openingDate: '2026-10-01' };
const day = value => value?.toISOString().slice(0, 10) ?? null;

test('an undated review sends its held page date to the production guard', () => {
  assert.equal(day(resolveGuardReviewDate({ pageDateCandidate: '2025-08-09', pageDateCandidateSource: 'html-direct' }, show)), '2025-08-09');
});
test('does not use untrusted, invalid, future or conflicting held dates', () => {
  for (const review of [
    { pageDateCandidate: '2025-08-09', pageDateCandidateSource: 'llm-scoring' },
    { pageDateCandidate: '2025-02-30', pageDateCandidateSource: 'html-direct' },
    { pageDateCandidate: '2999-01-01', pageDateCandidateSource: 'html-direct' },
    { pageDateCandidate: '2025-08-09', pageDateCandidateSource: 'html-direct', publishDate: '2026-10-02' },
    { pageDateCandidate: '2025-08-09', pageDateCandidateSource: 'html-direct', _urlChangedClear: {} },
  ]) {
    assert.notEqual(day(resolveGuardReviewDate(review, show)), '2025-08-09');
  }
});

test('the corroboration decision uses the held date for plausibility', () => {
  const { rebuildPreWindowHold } = require('../../scripts/lib/date-guard-hold');
  const review = { pageDateCandidate: '2025-01-01', pageDateCandidateSource: 'html-direct', contentVerification: { isValid: true, confidence: 'high', wrongProduction: false } };
  assert.equal(rebuildPreWindowHold({ review, show }).hold, false);
});

test('a candidate covered by a prior run reaches the same decision', () => {
  const { evaluatePreWindowInclusion } = require('../../scripts/lib/date-guard');
  const priorRuns = [{ openingDate: '2025-07-01', closingDate: '2025-09-01' }];
  const date = resolveGuardReviewDate({ pageDateCandidate: '2025-08-09', pageDateCandidateSource: 'html-direct' }, { ...show, priorRuns });
  assert.equal(evaluatePreWindowInclusion({ pubDate: date, showEarliest: new Date(show.openingDate), isFlexCategory: true, priorRuns }).reason, 'prior-run window');
});

test('a later held date is not sent to the pre-opening guard', () => {
  assert.equal(resolveGuardReviewDate({ pageDateCandidate: '2026-11-01', pageDateCandidateSource: 'html-direct' }, show), null);
});

test('rolling and multi-show pages cannot supply an individual review date', () => {
  const base = { pageDateCandidate: '2019-02-25', pageDateCandidateSource: 'html-direct', contentVerification: { isValid: true, confidence: 'high', wrongProduction: false } };
  const opening = { openingDate: '2026-11-20' };
  for (const review of [
    { ...base, url: 'https://maratapp.org/theater-raves/' },
    { ...base, isCombinedReview: true },
    { ...base, isMultiShowReview: true },
  ]) assert.equal(resolveGuardReviewDate(review, opening), null);
});
