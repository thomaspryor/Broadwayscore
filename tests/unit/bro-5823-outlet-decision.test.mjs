import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const registry = require('../../data/outlet-registry.json');
const { normalizeOutlet, getOutletDisplayName } = require('../../scripts/lib/review-normalization.js');

test('Guide For Geek Moms has a reviewed identity for existing reviews', () => {
  const outlet = registry.outlets.guide4moms;
  assert.ok(outlet, 'guide4moms must remain registered');
  assert.equal(outlet.displayName, 'Guide For Geek Moms');
  assert.equal(outlet.displayNameReviewed, true);
  assert.equal(outlet.tier, 4);
  assert.equal(normalizeOutlet('guide4moms'), 'guide4moms');
  assert.equal(getOutletDisplayName('guide4moms'), 'Guide For Geek Moms');
});
