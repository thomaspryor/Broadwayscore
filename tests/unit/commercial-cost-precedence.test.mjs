import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildCommercialEntry } = require('../../scripts/lib/commercial-apply-gate');
const { waltzCostPatch } = require('../../scripts/lib/waltz-cost-gap-fill');

// RULE21: protect both the number and its provenance across every pending apply mode.
test('lower-precedence research never replaces a reported weekly cost or its labels', () => {
  for (const method of ['producer-confirmed', 'trade-reported', 'sec-filing']) {
    const existing = { designation: 'TBD', weeklyRunningCost: 900000, costMethodology: method,
      weeklyRunningCostSource: 'The Korea Times (Apr 30, 2024)', weeklyRunningCostBasis: 'running',
      isEstimate: { capitalization: true, weeklyRunningCost: false } };
    for (const options of [{}, { mergeExisting: true }, { isClaimAutoApply: true }]) {
      for (const incoming of ['reddit-standard', 'deep-research', 'industry-estimate']) {
        const result = buildCommercialEntry({ weeklyRunningCost: 1100000, costMethodology: incoming }, existing, options);
        for (const key of ['weeklyRunningCost', 'weeklyRunningCostSource', 'costMethodology', 'weeklyRunningCostBasis']) {
          assert.equal(result[key], existing[key], `${method}/${incoming}/${key}`);
        }
        assert.equal(result.isEstimate.weeklyRunningCost, false);
      }
    }
  }
});

test('Waltz patch only writes the separately attributed analyst cost, even called directly', () => {
  for (const method of ['producer-confirmed', 'trade-reported', 'industry-estimate', 'reddit-standard', undefined]) {
    const existing = { weeklyRunningCost: 900000, costMethodology: method };
    const patch = waltzCostPatch(existing, { cost: 1100000, postTitle: 'Grosses', postDate: '2026-12-01' });
    assert.equal(patch.analystWeeklyCost, 1100000);
    for (const key of ['weeklyRunningCost', 'costMethodology', 'weeklyRunningCostSource', 'isEstimate']) {
      assert.equal(Object.hasOwn(patch, key), false, key);
    }
  }
});


test('a cited estimate still cannot replace a producer-confirmed cost', () => {
  const existing = { weeklyRunningCost: 900000, costMethodology: 'producer-confirmed', weeklyRunningCostSource: 'Producer interview' };
  const entry = { weeklyRunningCost: 1100000, costMethodology: 'industry-estimate', isEstimate: { weeklyRunningCost: true } };
  const evidence = { weeklyRunningCost: { found: true, quote: 'Estimated weekly costs of $1.1 million', source: { type: 'trade', url: 'https://variety.com/article' } } };
  assert.equal(buildCommercialEntry(entry, existing, { mergeExisting: true, figureEvidence: evidence }).weeklyRunningCost, 900000);
  const reported = buildCommercialEntry({ ...entry, costMethodology: 'trade-reported', isEstimate: { weeklyRunningCost: false } }, existing, { mergeExisting: true, figureEvidence: evidence });
  assert.equal(reported.weeklyRunningCost, 1100000);
});
