// BRO-5869: a held-out capitalization must never train its own estimate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeLeaveOneOutCapEstimator, liveCapParams, percentile } = require('../../scripts/lib/cap-comparables');
// The pool [10, 20, 30] at the musical live quantile (BRO-5869 fit), whatever the held-out figure.
// Pinned to 0.6 on purpose: dropping the musical override must fail here (BRO-5869 review).
const EXPECTED = Math.round(percentile([10, 20, 30], 0.6));
assert.equal(liveCapParams('musical').quantile, 0.6);
assert.equal(liveCapParams('play').quantile, 0.5);

test('leave-one-out estimates ignore the held-out record and exclude nonprofit capital', () => {
  const shows = ['a', 'b', 'c', 'held', 'nonprofit'].map((slug) => ({
    slug, openingDate: '2022-10-01', type: 'musical', isRevival: false,
  }));
  const commercial = {
    a: { capitalization: 10 }, b: { capitalization: 20 }, c: { capitalization: 30 },
    held: { capitalization: 1000 }, nonprofit: { capitalization: 500, nonprofitOrg: 'charity' },
  };
  const estimate = () => makeLeaveOneOutCapEstimator(shows, commercial, commercial.held)(shows[3], commercial.held);
  assert.equal(estimate().value, EXPECTED);
  commercial.held.capitalization = 1;
  assert.equal(estimate().value, EXPECTED);
  assert.equal(estimate().n, 3);
});
