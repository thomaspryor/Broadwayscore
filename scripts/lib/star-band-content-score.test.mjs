// BRO-9343: a /5 star rating sets a BAND; the score inside it comes from the review's content,
// never stars/5*100. Fails with the P0.5 content-score branch reverted (flat 40 / originalScore-priority0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { getBestScore } = require('./rebuild-helpers.js');
const { displayedOriginalRating } = require('./displayed-original-rating.js');

const FULL = 'x'.repeat(400);
const rec = (over = {}) => ({
  outletId: 'guardian', originalScore: '2/5 stars', originalScoreNormalized: 40, scoreSource: 'guardian-api',
  fullText: FULL, llmScore: { score: 44, confidence: 'medium' }, ensembleData: { needsReview: false }, ...over,
});

test('2/5 with ensemble LLM 44 ships 44, not flat 40', () => {
  assert.deepEqual(getBestScore(rec()), { score: 44, source: 'starBand-content-score' });
});

test('every star level ships the in-band content score', () => {
  for (const [stars, llm, flat] of [['1/5', 12, 20], ['3/5', 62, 60], ['4/5', 78, 80], ['5/5', 97, 100]]) {
    const r = getBestScore(rec({ originalScore: `${stars} stars`, originalScoreNormalized: flat, llmScore: { score: llm, confidence: 'high' } }));
    assert.deepEqual(r, { score: llm, source: 'starBand-content-score' }, stars);
  }
});

test('LLM slightly outside the band is clamped to it', () => {
  assert.equal(getBestScore(rec({ llmScore: { score: 53, confidence: 'high' } })).score, 50);
});

test('LLM far outside the band (conflict) keeps the flat star value', () => {
  assert.deepEqual(getBestScore(rec({ llmScore: { score: 80, confidence: 'high' } })), { score: 40, source: 'originalScore-priority0' });
});

test('no usable content score keeps the flat value', () => {
  const flat = { score: 40, source: 'originalScore-priority0' };
  assert.deepEqual(getBestScore(rec({ llmScore: undefined })), flat);
  assert.deepEqual(getBestScore(rec({ llmScore: { score: 44, confidence: 'low' } })), flat);
  assert.deepEqual(getBestScore(rec({ ensembleData: undefined })), flat);
  assert.deepEqual(getBestScore(rec({ ensembleData: { needsReview: true } })), flat);
  assert.deepEqual(getBestScore(rec({ fullText: '' })), flat);
});

test('relayed aggregatorStars gets the relay label and displays the relayed rating', () => {
  const d = rec({ originalScore: undefined, originalScoreNormalized: undefined, scoreSource: undefined, aggregatorStars: '2/5' });
  const r = getBestScore(d);
  assert.deepEqual(r, { score: 44, source: 'starBand-content-score-relay' });
  assert.equal(displayedOriginalRating(r.source, d), '2/5');
  assert.equal(displayedOriginalRating('starBand-content-score', rec()), '2/5 stars');
});
