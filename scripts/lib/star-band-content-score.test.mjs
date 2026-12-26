// LIVE-DATA-LANE: rebuild-helpers loads show data at require time, so this scoring class guard runs in the corpus-drift lane (BRO-9354)
// BRO-9343: a /5 star rating sets a BAND; the score inside it comes from the review's content,
// never stars/5*100. Fails with the P0.5 content-score branch reverted (flat 40 / originalScore-priority0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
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

// ---- BRO-9354: the sibling paths ----
const NYP_OPENER = 'By Johnny Oleksinski\n\nPublished: April 20, 2026\n\n★★★☆☆\n\n';
const NYP_BODY = 'The curtain rises on a set that evokes a quiet riot of cream and velvet, and the writing has moments of real grace while the direction finds rhythm where the script stumbles. '.repeat(6);
const inline = (over = {}) => ({
  outletId: 'nypost', outlet: 'New York Post', fullText: NYP_OPENER + NYP_BODY, _showCategory: 'broadway',
  llmScore: { score: 64, confidence: 'medium' }, ensembleData: { needsReview: false }, ...over,
});

test('P0.75 inline recovery: 3/5 recovered from the text ships the in-band content score, not flat 60', () => {
  assert.deepEqual(getBestScore(inline()), { score: 64, source: 'starBand-content-score' });
});

test('P0.75 inline recovery: no content score keeps the flat recovered value', () => {
  assert.deepEqual(getBestScore(inline({ llmScore: undefined, ensembleData: undefined })), { score: 60, source: 'originalScore-inline-recovery' });
});

test('P0.75 inline recovery: content score far outside the band keeps flat (conflict)', () => {
  const r = getBestScore(inline({ llmScore: { score: 62, confidence: 'medium' }, ensembleData: { needsReview: true } }));
  assert.equal(r.source, 'originalScore-inline-recovery');
});

const showscore = (over = {}) => ({
  originalScore: '4/5', source: 'show-score', _showCategory: 'west-end',
  llmScore: { score: 76, confidence: 'low' }, ensembleData: { needsReview: false }, ...over,
});

test('P3b showscore-downgraded: a low-confidence in-band content score beats flat 80', () => {
  assert.deepEqual(getBestScore(showscore()), { score: 76, source: 'starBand-content-score' });
});

test('P3b showscore-downgraded: no ensemble content score keeps the flat star value', () => {
  assert.deepEqual(getBestScore(showscore({ llmScore: undefined, ensembleData: undefined })), { score: 80, source: 'originalScore-showscore-downgraded' });
  assert.deepEqual(getBestScore(showscore({ ensembleData: undefined })), { score: 80, source: 'originalScore-showscore-downgraded' });
});

test('P5.7 aggregatorStars-fallback is never reached while an ensemble content score exists (P1/P4 take it first)', () => {
  const base = { outletId: 'guardian', aggregatorStars: '2/5', scoreConfidence: 'low', fullText: FULL, ensembleData: { needsReview: false } };
  for (const llmScore of [{ score: 44, confidence: 'low' }, { score: 44, confidence: 'high' }]) {
    assert.notEqual(getBestScore({ ...base, llmScore }).source, 'aggregatorStars-fallback');
  }
  assert.equal(getBestScore({ ...base, ensembleData: { needsReview: true }, llmScore: { score: 44, confidence: 'high' } }).source, 'llmScore-review');
});

const cleared = (over = {}) => ({
  outletId: 'timeout', scoreSource: 'llm-v6', originalScore: null, previousOriginalScore: '3/5 stars', originalScoreSource: 'unicode-stars',
  originalScoreCleared: true, originalScoreClearedReason: 'extraction-no-evidence-in-text (tier 1.5, was 3/5)',
  originalScoreNormalized: 60, llmScore: { score: 66, confidence: 'low' }, ensembleData: { needsReview: false }, fullText: FULL, ...over,
});

test('tier-1.5 recovered star with an llm-v6 verdict: in-band v6 score beats flat 60 even when P1 would refuse it', () => {
  assert.deepEqual(getBestScore(cleared()), { score: 66, source: 'starBand-content-score' });
});

test('tier-1.5 recovered star without a v6 content score keeps the flat star value', () => {
  assert.equal(getBestScore(cleared({ ensembleData: undefined })).score, 60);
});

test('P0.75 inline recovery stays strict: a low-confidence LLM keeps the flat recovered value', () => {
  assert.equal(getBestScore(inline({ llmScore: { score: 64, confidence: 'low' } })).source, 'originalScore-inline-recovery');
});

test('P3b with needsReview and a low-confidence LLM takes the lenient in-band path', () => {
  assert.deepEqual(getBestScore(showscore({ ensembleData: { needsReview: true } })), { score: 76, source: 'starBand-content-score' });
});

test('lenient paths still refuse a wrong-article read or text recovered from another URL (flat star value ships)', () => {
  const flagged = getBestScore(showscore({ contentVerification: { wrongArticle: true, verifiedAt: '2026-01-01T00:00:00Z' } }));
  assert.equal(flagged.source, 'originalScore-showscore-downgraded');
  const recovered = getBestScore(showscore({ fullTextRecoveredFrom: 'https://example.com/other' }));
  assert.equal(recovered.source, 'originalScore-showscore-downgraded');
  const v6 = getBestScore(cleared({ fullTextRecoveredFrom: 'https://example.com/other' }));
  assert.equal(v6.score === 66 && v6.source === 'starBand-content-score', false);
});
