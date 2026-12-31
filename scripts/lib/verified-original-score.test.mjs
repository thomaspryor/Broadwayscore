// applyVerifiedOriginalScore: a person's star correction voids verdicts made against the old star.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyVerifiedOriginalScore } = require('./verified-original-score.js');

// Exit the King (Guardian, Clapp): adjudicated against a wrong 4/5, "sided with LLM" (BRO-5942).
const record = () => ({
  outletId: 'guardian', originalScore: '4/5 stars', originalScoreSource: 'llm-gemini', assignedScore: 61,
  adjudicatedScore: 80,
  adjudicationNote: 'Auto-adjudicated (high confidence, sided with LLM): The 4/5 star rating is definitive.',
  adjudicationHistory: [{ timestamp: '2026-10-22T14:38:15.581Z', score: 80, sidedWith: 'LLM' }],
});

test('correcting the star drops an adjudication that sided with the models', () => {
  const d = record();
  assert.equal(applyVerifiedOriginalScore(d, '3/5 stars', 'printed 3/5').ok, true);
  assert.equal(d.adjudicatedScore, null);
  assert.equal(d.adjudicatedScoreInvalidated.score, 80);
  assert.equal(d.originalScore, '3/5 stars');
});

test('clearing the star drops it too', () => {
  const d = record();
  applyVerifiedOriginalScore(d, null, 'not this show\'s rating');
  assert.equal(d.adjudicatedScore, null);
});

test('re-verifying the same star keeps a models-side adjudication', () => {
  const d = { ...record(), originalScore: '3/5 stars' };
  applyVerifiedOriginalScore(d, '3/5 stars', 'checked again');
  assert.equal(d.adjudicatedScore, 80);
});

test('the same star written another way keeps it', () => {
  const d = { ...record(), originalScore: '3/5' };
  applyVerifiedOriginalScore(d, '3/5 stars', 'reformatted');
  assert.equal(d.adjudicatedScore, 80);
});

test('a first star on a record that had none keeps it (no verdict was judged against a star)', () => {
  const d = { ...record(), originalScore: null };
  applyVerifiedOriginalScore(d, '3/5 stars', 'found on the page');
  assert.equal(d.adjudicatedScore, 80);
});

// Dec 31: nine London Pub Theatres reviews got their printed 3.5/5 or 4.5/5 from a plan, and the site kept a score from outside that band.
test('BRO-10359: a star that contradicts the score a model gave without it queues the anchored read', () => {
  const body = 'The company brings warmth to this revival and the direction keeps the evening moving. '.repeat(20);
  const review = (extra) => ({ outletId: 'londonpubtheatres', outlet: 'London Pub Theatres', criticName: 'A Critic', url: 'https://www.londonpubtheatres.com/x',
    fullText: body, contentTier: 'complete', originalScore: null, scoreSource: 'anchored-v6', assignedScore: 57, llmScore: { score: 57 }, ...extra });
  const set = (extra) => { const d = review(extra); assert.equal(applyVerifiedOriginalScore(d, '3.5/5 stars', 'printed 3.5').ok, true); return d; };
  assert.equal(set().needsRescore, true);
  assert.match(set().rescoreReason, /landed after the score/);
  assert.equal(set({ assignedScore: 75, llmScore: { score: 75 } }).needsRescore, undefined); // already inside the band
  assert.equal(set({ humanReviewScore: 57 }).needsRescore, undefined); // a person chose the score
  assert.equal(set({ _locked: true }).needsRescore, undefined);
  assert.equal(set({ adjudicatedScore: 57 }).needsRescore, undefined); // the verdict is what the site shows
  assert.equal(set({ scoreSource: undefined }).needsRescore, true); // a model read with no source label
  // A second correction, after the first relabelled the source.
  const twice = set({ assignedScore: 75, llmScore: { score: 75 } });
  applyVerifiedOriginalScore(twice, '2/5 stars', 'printed 2/5');
  assert.equal(twice.needsRescore, true);
});
