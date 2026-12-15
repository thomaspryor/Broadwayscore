// BRO-9384: an ensemble 'not_a_review' rejection must not count as evidence a show opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isEvidenceOfOpening } = require('./stale-announced-audit.js');
const { explainExclusion } = require('./review-guards.js');

const base = { showId: 'x', outletId: 'times-uk', publishDate: '2026-12-03', contentTier: 'complete', fullText: 'x', isFullReview: true };

test('not_a_review ensemble rejection is not evidence of opening', () => {
  const d = { ...base, rejectedAt: '2026-12-08T22:30:21Z', rejectedBy: 'ensemble-scoreability-check', rejectionReason: 'not_a_review', rejectionAgreeCount: 2 };
  assert.equal(isEvidenceOfOpening(d, explainExclusion, { id: 'x' }), false);
});

test('ordinary collected review still counts as evidence', () => {
  assert.equal(isEvidenceOfOpening({ ...base }, explainExclusion, { id: 'x' }), true);
});
