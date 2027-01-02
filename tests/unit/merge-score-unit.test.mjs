// BRO-10533: two jobs saving at once must never leave a new score's stamp beside an old cleared score.
// Shapes copied from the real incident (my-fair-lady-2018, Washington Post, Jan 2 2027); texts are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { mergeReviewJson } = require('../../scripts/lib/review-json-three-way-merge.js');
const { carryNewerScoring } = require('../../scripts/lib/scoring-recency.js');

const NOV = '2026-11-03T22:06:27.669Z';
const CLEARED = '2027-01-02T09:06:34.553Z';
const SCORED = '2027-01-02T09:27:24.082Z';
const LATER = '2027-01-02T09:40:00.000Z';
const URL_ = 'https://example.com/review';
const base = () => ({ url: URL_, fullText: 'x'.repeat(1497), contentTier: 'complete', assignedScore: 88, scoreSource: 'llm-v6', llmScore: { score: 88 }, llmMetadata: { scoredAt: NOV }, ensembleData: { a: 88 } });
const cleared = (at = CLEARED) => {
  const d = { ...base(), assignedScore: null, scoreSource: null, needsRescore: true, rescoreReason: 'text', rescoreFlaggedAt: at, staleTextVerdictScoreParked: true, staleTextVerdictScoreParkedAt: at };
  delete d.llmScore; delete d.ensembleData;
  return d;
};
const scored = (at = SCORED, score = 91) => ({ ...base(), assignedScore: score, llmScore: { score }, ensembleData: { a: score }, llmMetadata: { scoredAt: at }, rescoreCompletedAt: at });
const merge = (b, up, wf, tie) => mergeReviewJson(b, up, wf, { tie }).merged;
const whole = (d, score, at) => {
  assert.equal(d.assignedScore, score);
  assert.equal(d.llmScore && d.llmScore.score, score);
  assert.equal(d.llmMetadata.scoredAt, at);
};

for (const tie of ['workflow', 'upstream']) {
  test(`incident: the fresh score survives a stale cleared copy, either side (${tie} wins ties)`, () => {
    for (const nulls of [false, true]) {
      const stale = { ...cleared(), contentTier: 'truncated' };
      if (nulls) Object.assign(stale, { llmScore: null, llmMetadata: null, ensembleData: null });
      for (const out of [merge(base(), scored(), stale, tie), merge(base(), stale, scored(), tie)]) {
        whole(out, 91, SCORED);
        assert.equal(out.needsRescore, undefined);
        assert.equal(out.staleTextVerdictScoreParked, undefined);
        assert.equal(out.contentTier, 'truncated'); // the other side's own change is kept
      }
    }
  });

  test(`a clear made after the score stays a clear (${tie})`, () => {
    for (const out of [merge(base(), scored(), cleared(LATER), tie), merge(base(), cleared(LATER), scored(), tie)]) {
      assert.equal(out.assignedScore, null);
      assert.equal(out.llmScore, undefined);
      assert.equal(out.needsRescore, true);
      assert.equal(out.llmMetadata.scoredAt, NOV);
    }
  });

  test(`two fresh scores: the later one wins whole (${tie})`, () => {
    for (const out of [merge(base(), scored(SCORED, 91), scored(LATER, 70), tie), merge(base(), scored(LATER, 70), scored(SCORED, 91), tie)]) whole(out, 70, LATER);
  });

  test(`a side that only raised a flag keeps the new score and its flag (${tie})`, () => {
    const flagged = { ...base(), needsRescore: true, rescoreFlaggedAt: LATER };
    for (const out of [merge(base(), scored(), flagged, tie), merge(base(), flagged, scored(), tie)]) {
      whole(out, 91, SCORED);
      assert.equal(out.needsRescore, true);
    }
  });

  test(`a star found before a score that never saw it keeps its requeue (${tie})`, () => {
    const star = { ...base(), originalScore: '4/5', originalScoreNormalized: 80, assignedScore: 80, scoreSource: 'originalScore', needsRescore: true, rescoreReason: 'late-rating', rescoreFlaggedAt: CLEARED };
    for (const out of [merge(base(), scored(), star, tie), merge(base(), star, scored(), tie)]) {
      assert.equal(out.originalScore, '4/5');
      assert.equal(out.needsRescore, true);
      assert.equal(out.rescoreFlaggedAt, CLEARED);
    }
  });
}

test('an untimed clear cannot be ordered: the file winner decides, and the unit stays whole', () => {
  const untimed = { ...base(), llmScore: null, llmMetadata: null, ensembleData: null, assignedScore: null, scoreSource: null };
  const kept = merge(base(), scored(), untimed, 'workflow');
  assert.equal(kept.assignedScore, null);
  assert.equal(kept.llmMetadata, null);
  assert.equal(carryNewerScoring(kept, scored()).changed, false);
  whole(merge(base(), scored(), untimed, 'upstream'), 91, SCORED);
});

test('a newer score on a different body is kept and queued again', () => {
  const longer = { ...cleared(), fullText: 'y'.repeat(4000) };
  const out = merge(base(), scored(), longer, 'workflow');
  whole(out, 91, SCORED);
  assert.equal(out.fullText.length, 4000);
  assert.equal(out.needsRescore, true);
  assert.equal(out.rescoreCompletedAt, undefined);
});

test('the score follows the article address the merge kept', () => {
  const moved = { ...scored(SCORED, 60), url: 'https://other.example.org/another-article', fullText: 'z'.repeat(5000) };
  const out = merge(base(), moved, { ...scored(LATER, 91), url: 'https://third.example.net/story' }, 'workflow');
  assert.equal(out.url, moved.url);
  whole(out, 60, SCORED);
});
