// BRO-10200: three reviews with nothing to judge went live at an invented 65 (2026-12-28).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { whyNotScoreable, modelScoreOnFile } = require('../../scripts/lib/adjudication-scoreable.js');
const src = fs.readFileSync(new URL('../../scripts/adjudicate-review-queue.js', import.meta.url), 'utf8');

// Shape of the three live rows: no text, no quote, no rating, no model score, three low-confidence tries.
const empty = { fullText: null, dtliExcerpt: null, originalScore: null, contentTier: 'stub', adjudicationAttempts: 3 };
const venueRow = { reason: 'venue-url-mismatch', llmScore: null };

test('a venue question is never answered with a score, with or without text', () => {
  assert.match(whyNotScoreable(venueRow, empty), /venue/);
  assert.match(whyNotScoreable(venueRow, { ...empty, fullText: 'A full review. '.repeat(50) }), /venue/);
});

test('nothing on file to judge means no score, whatever queued it', () => {
  assert.match(whyNotScoreable({ reason: 'originalScore-llm-conflict' }, empty), /no text/);
  assert.match(whyNotScoreable({ reason: 'borderline-rave' }, null), /no text/);
});

test('a real scoring question still goes through', () => {
  const r = { reason: 'originalScore-llm-conflict', llmScore: null };
  assert.equal(whyNotScoreable(r, { ...empty, llmScore: { score: 72 } }), null, 'a model score can still be kept');
  assert.equal(whyNotScoreable(r, { ...empty, aggregatorStars: '2/5' }), null);
  assert.equal(whyNotScoreable(r, { ...empty, fullText: 'A full review.' }), null);
  assert.equal(whyNotScoreable(r, { ...empty, dtliExcerpt: 'A quote.' }), null);
  assert.equal(whyNotScoreable(r, { ...empty, originalScore: '4/5' }), null);
});

test('auto-accept keeps a score a model gave, and never a default', () => {
  assert.equal(modelScoreOnFile({ llmScore: { score: 81 } }), 81);
  for (const d of [empty, null, {}, { llmScore: {} }, { llmScore: { score: NaN } }, { llmScore: { score: 0 } }]) {
    assert.equal(modelScoreOnFile(d), null);
  }
  // A queue entry still holding a score the file no longer has is not a basis either.
  assert.match(whyNotScoreable({ reason: 'originalScore-llm-conflict', llmScore: 70 }, empty), /no text/);
});

test('the adjudicator asks both questions before it writes a score', () => {
  const gate = src.indexOf('whyNotScoreable(review, sourceData)');
  assert.ok(gate > 0 && gate < src.indexOf('sourceData.adjudicatedScore = '), 'gate runs before any score is written');
  assert.match(src, /const llmScore = modelScoreOnFile\(sourceData\);\s*if \(llmScore === null\)/);
  assert.doesNotMatch(src, /llmScore\b[^\n]*\|\|\s*\d+/, 'no numeric default for a missing model score');
});
