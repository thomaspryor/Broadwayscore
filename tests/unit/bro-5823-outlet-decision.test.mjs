// LIVE-DATA-LANE: asserts the live outlet-registry decision for BRO-5823, so it must run against current data in check-corpus-drift.yml
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const registry = require('../../data/outlet-registry.json');
const { normalizeOutlet, getOutletDisplayName } = require('../../scripts/lib/review-normalization.js');

for (const [id, name, domain] of [
  ['guide4moms', 'Guide For Geek Moms', 'guide4moms.com'],
  ['themommyavenger', 'The Mommy Avenger', 'themommyavenger.com'],
]) {
  test(`${name} has a reviewed identity for existing reviews`, () => {
    const outlet = registry.outlets[id];
    assert.ok(outlet, `${id} must remain registered`);
    assert.equal(outlet.displayName, name);
    assert.equal(outlet.displayNameReviewed, true);
    assert.ok(outlet.displayNameEvidence);
    assert.equal(outlet.domain, domain);
    assert.equal(outlet.tier, 4);
    assert.equal(normalizeOutlet(id), id);
    assert.equal(normalizeOutlet(name), id);
    assert.equal(getOutletDisplayName(id), name);
  });
}
