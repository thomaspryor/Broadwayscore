import { createRequire } from 'module';
import { test } from 'node:test';
import assert from 'node:assert';
const require = createRequire(import.meta.url);
const { zeroListedFlag } = require('./aggregator-coverage-flags.js');

test('zero listed, many local, no exclusion -> stale-or-wrong-page', () => {
  assert.strictEqual(zeroListedFlag('showScore', { reviewCount: 0 }, 9), 'showScore-zero-critics-listed-stale-or-wrong-page');
});
test('zero only because every listed review is another production -> says so', () => {
  assert.strictEqual(zeroListedFlag('showScore', { reviewCount: 0, previousProductionExcluded: 21 }, 6), 'showScore-lists-only-previous-productions');
});
test('few local reviews or nonzero count -> no flag', () => {
  assert.strictEqual(zeroListedFlag('showScore', { reviewCount: 0 }, 5), null);
  assert.strictEqual(zeroListedFlag('dtli', { reviewCount: 3 }, 20), null);
  assert.strictEqual(zeroListedFlag('dtli', null, 20), null);
});
test('partial exclusion (not every listed critic seen) keeps the stale-or-wrong-page flag', () => {
  assert.strictEqual(zeroListedFlag('showScore', { reviewCount: 0, previousProductionExcluded: 4, previousProductionPartial: true }, 8), 'showScore-zero-critics-listed-stale-or-wrong-page');
});
