import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { reviewDropExceedsTolerance, reviewDropTolerance } = require('./baseline-drift.js');

test('BRO-9829 case: 57901 vs 57904 is routine cleanup, not drift', () => {
  assert.equal(reviewDropExceedsTolerance(57901, 57904), false);
});
test('growth and equal counts never trip', () => {
  assert.equal(reviewDropExceedsTolerance(58000, 57904), false);
  assert.equal(reviewDropExceedsTolerance(57904, 57904), false);
});
test('a real loss still trips', () => {
  assert.equal(reviewDropExceedsTolerance(57904 - reviewDropTolerance(57904) - 1, 57904), true);
  assert.equal(reviewDropExceedsTolerance(50000, 57904), true);
});
test('small baselines keep the floor of 10', () => {
  assert.equal(reviewDropTolerance(100), 10);
  assert.equal(reviewDropExceedsTolerance(89, 100), true);
});
test('health-check.js uses the helper for the review drop', () => {
  const hc = readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
  assert.match(hc, /reviewDropExceedsTolerance\(currentReviews, baseline\.totalReviews\)/);
});
