import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { digestPrediction, predictionExplanation } = require('./opening-digest-predictions.js');

test('only important, non-excluded shows get cohort predictions', () => {
  let calls = 0;
  const predict = () => { calls++; return { expected: 9, p25: 4, p75: 15 }; };
  assert.equal(digestPrediction(false, false, predict).expected, null);
  assert.equal(digestPrediction(true, true, predict).expected, null);
  assert.equal(calls, 0);
  assert.equal(digestPrediction(true, false, predict).expected, 9);
  assert.equal(calls, 1);
});

test('the explanation states both the importance and waiting qualifications', () => {
  assert.match(predictionExplanation, /important shows/i);
  assert.match(predictionExplanation, /waiting/i);
  assert.match(predictionExplanation, /50%/);
  assert.match(predictionExplanation, /3 days/);
});
