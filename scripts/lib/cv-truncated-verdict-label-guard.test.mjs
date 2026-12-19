// BRO-8954 (class: CV "not a review" verdict on truncated text, 3 cards in 30 days: BRO-7331/8135/8581).
// Promotion is guarded (BRO-8581); this guards the other half: a label already written from cut-off
// text must be demoted once a confident ensemble score exists. Real predicates only (CLAUDE.md 15).
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isNonReviewDemotedByFreshCV, cvVerdictInputTruncated } = require('./review-guards.js');

const body = 'The performances are superb and the staging is thrilling. '.repeat(40);
function labelled(cv = {}, extra = {}) {
  return {
    outletId: 'theatermania', url: 'https://www.theatermania.com/x', showId: 's',
    fullText: body, contentTier: 'complete', isNonReview: true,
    isNonReviewReason: 'CV-promoted (not a review): news item',
    llmScore: { score: 80, confidence: 'high' }, ensembleData: {}, llmMetadata: { scoredAt: '2026-11-05T00:00:00Z' },
    contentVerification: { isValid: true, wrongArticle: true, wrongProduction: false, articleType: 'news',
      articleTypeConfidence: 'high', confidence: 'high', verifiedAt: '2026-11-01T00:00:00Z', ...cv },
    ...extra,
  };
}

test('truncated-input verdict (stamp, tier, or verifier wording) + confident score: label demoted', () => {
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncated: true })), true);
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncatedFetch: true })), true);
  assert.equal(isNonReviewDemotedByFreshCV(labelled({}, { contentTier: 'truncated' })), true);
});

test('same verdict on a complete body keeps the label', () => {
  assert.equal(isNonReviewDemotedByFreshCV(labelled()), false);
});

test('truncated verdict without a confident score keeps the label (nothing corroborates)', () => {
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncated: true }, { llmScore: undefined })), false);
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncated: true }, { llmScore: { score: 80, confidence: 'low' } })), false);
});

test('wrong-production verdict is a different family and is not lifted', () => {
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncated: true, wrongProduction: true })), false);
});

test('mid-word heuristic does not count for demotion (stampsOnly)', () => {
  const d = labelled({}, { fullText: body + 'and then the' });
  assert.equal(cvVerdictInputTruncated(d.contentVerification, d), true);
  assert.equal(cvVerdictInputTruncated(d.contentVerification, d, { stampsOnly: true }), false);
  assert.equal(isNonReviewDemotedByFreshCV(d), false);
});

test('never-scored truncated label: released for scoring only (scorer skips flagged files)', () => {
  const d = labelled({ truncated: true }, { llmScore: undefined, contentTier: 'truncated' });
  assert.equal(isNonReviewDemotedByFreshCV(d), false);
  assert.equal(isNonReviewDemotedByFreshCV(d, { forScoring: true }), true);
  const stub = labelled({ truncated: true }, { llmScore: undefined, contentTier: 'stub' });
  assert.equal(isNonReviewDemotedByFreshCV(stub, { forScoring: true }), false);
  const complete = labelled({}, { llmScore: undefined });
  assert.equal(isNonReviewDemotedByFreshCV(complete, { forScoring: true }), false);
});

test('non-CV-promoted provenance and non-wrongArticle verdicts are untouched', () => {
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncated: true }, { isNonReviewReason: 'classifier: roundup' })), false);
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ truncated: true, wrongArticle: false })), false);
});

test('stale score (older than the verdict) is not corroboration; verifier wording alone and stub tier do not count', () => {
  const stale = labelled({ truncated: true }, { llmMetadata: { scoredAt: '2026-10-01T00:00:00Z' } });
  assert.equal(isNonReviewDemotedByFreshCV(stale), false);
  assert.equal(isNonReviewDemotedByFreshCV(labelled({ reasoning: 'news item about the abrupt closing; paywalled interview' })), false);
  assert.equal(isNonReviewDemotedByFreshCV(labelled({}, { contentTier: 'stub' })), false);
});

test('stamped verdict on a complete-tier never-scored file is released for scoring', () => {
  const d = labelled({ truncated: true }, { llmScore: undefined, ensembleData: undefined, contentTier: 'complete' });
  assert.equal(isNonReviewDemotedByFreshCV(d, { forScoring: true }), true);
});
