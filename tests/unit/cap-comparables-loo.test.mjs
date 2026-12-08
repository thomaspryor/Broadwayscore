// BRO-5869: a held-out capitalization must never train its own estimate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeLeaveOneOutCapEstimator } = require('../../scripts/lib/cap-comparables');

test('leave-one-out estimates ignore the held-out record and exclude nonprofit capital', () => {
  const shows = ['a', 'b', 'c', 'held', 'nonprofit'].map((slug) => ({
    slug, openingDate: '2022-10-01', type: 'musical', isRevival: false,
  }));
  const commercial = {
    a: { capitalization: 10 }, b: { capitalization: 20 }, c: { capitalization: 30 },
    held: { capitalization: 1000 }, nonprofit: { capitalization: 500, nonprofitOrg: 'charity' },
  };
  const estimate = () => makeLeaveOneOutCapEstimator(shows, commercial, commercial.held)(shows[3], commercial.held);
  assert.equal(estimate().value, 20);
  commercial.held.capitalization = 1;
  assert.equal(estimate().value, 20);
  assert.equal(estimate().n, 3);
});
