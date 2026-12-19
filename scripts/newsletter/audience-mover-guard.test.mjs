import { test } from 'node:test';
import assert from 'node:assert/strict';
import { implausibleAudienceEntry, unexplainedAudienceSwing } from './audience-mover-guard.mjs';

// Real 2026-12-07 audience-history entry for Now You See Me Live.
const NYSM_DEC7 = { combinedScore: 16.83, sources: { showScore: { score: 4.4, reviewCount: 405 }, mezzanine: { score: 62, reviewCount: 102 }, broadwayCom: { score: 88, reviewCount: 6 } } };
const NYSM_NOW = { combinedScore: 82.91, sources: { showScore: { score: 88, reviewCount: 414 }, mezzanine: { score: 63, reviewCount: 109 }, broadwayCom: { score: 90, reviewCount: 9 } } };

test('a star-scale Show Score value in the baseline is refused', () => {
  assert.match(implausibleAudienceEntry(NYSM_DEC7), /showScore/);
  assert.equal(implausibleAudienceEntry(NYSM_NOW), null);
});

test('a suppressed source does not count, so it cannot hide a real move', () => {
  assert.equal(implausibleAudienceEntry({ sources: { showScore: { score: 4.4, reviewCount: 405, suppressed: true } } }), null);
});

test('an empty or zero-review source is not treated as corrupt', () => {
  assert.equal(implausibleAudienceEntry({ sources: { showScore: { score: 0, reviewCount: 0 }, reddit: null } }), null);
  assert.equal(implausibleAudienceEntry({}), null);
});

test('F to B+ on 2% more reviews is an unexplained swing; a real flip is not', () => {
  assert.ok(unexplainedAudienceSwing({ beforeScore: 16.83, afterScore: 82.91, beforeReviews: 513, afterReviews: 532 }));
  assert.equal(unexplainedAudienceSwing({ beforeScore: 76, afterScore: 79, beforeReviews: 300, afterReviews: 330 }), null);
  assert.equal(unexplainedAudienceSwing({ beforeScore: 60, afterScore: 82, beforeReviews: 40, afterReviews: 80 }), null);
});
