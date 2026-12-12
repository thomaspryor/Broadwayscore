// BRO-9209: which Off-Off-Broadway shows the /off-broadway list shows by default, behind the
// Off-Off-Bway pill, or never; and which closed ones the archive ships for the pill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { oobListingTier, keepClosedOobInArchive } = require('../../scripts/lib/oob-listing-tier.js');
const { oobListingTier: reExported } = require('../../scripts/lib/off-off-broadway.js');

test('regular Off-Broadway shows are never gated by the pill', () => {
  assert.equal(oobListingTier({ offOffBroadway: false, hasCriticScore: false, reviewCount: 0, hasAudienceScore: false }), 'default');
  assert.equal(oobListingTier({}), 'default');
});

test('Off-Off-Broadway with a critic score is listed by default', () => {
  assert.equal(oobListingTier({ offOffBroadway: true, hasCriticScore: true, reviewCount: 3 }), 'default');
});

test('Off-Off-Broadway with 1-2 reviews or only an audience grade waits for the pill', () => {
  assert.equal(oobListingTier({ offOffBroadway: true, hasCriticScore: false, reviewCount: 1, hasAudienceScore: false }), 'toggle');
  assert.equal(oobListingTier({ offOffBroadway: true, hasCriticScore: false, reviewCount: 2, hasAudienceScore: false }), 'toggle');
  assert.equal(oobListingTier({ offOffBroadway: true, hasCriticScore: false, reviewCount: 0, hasAudienceScore: true }), 'toggle');
});

test('Off-Off-Broadway with neither is never listed', () => {
  assert.equal(oobListingTier({ offOffBroadway: true, hasCriticScore: false, reviewCount: 0, hasAudienceScore: false }), 'hidden');
});

test('archive keeps only Off-Off-Broadway toggle-tier shows short of the minimum', () => {
  assert.equal(keepClosedOobInArchive({ offOffBroadway: true, reviewCount: 1, hasAudienceScore: false }), true);
  assert.equal(keepClosedOobInArchive({ offOffBroadway: true, reviewCount: 0, hasAudienceScore: true }), true);
  assert.equal(keepClosedOobInArchive({ offOffBroadway: true, reviewCount: 0, hasAudienceScore: false }), false);
  // A regular Off-Broadway show with 1 review must not slip into the closed list (first draft did, 205 shows).
  assert.equal(keepClosedOobInArchive({ offOffBroadway: false, reviewCount: 1, hasAudienceScore: true }), false);
});

test('off-off-broadway.js re-exports the same rule', () => {
  assert.equal(reExported, oobListingTier);
});

test('closed archive keeps a scored show short of 5 reviews, and drops an unscored regular one', async () => {
  const { keepClosedInObArchive } = (await import('node:module')).createRequire(import.meta.url)('../../scripts/lib/oob-listing-tier');
  assert.equal(keepClosedInObArchive({ hasCriticScore: true, offOffBroadway: false, reviewCount: 4, hasAudienceScore: false }), true);
  assert.equal(keepClosedInObArchive({ hasCriticScore: false, offOffBroadway: false, reviewCount: 3, hasAudienceScore: true }), false);
  assert.equal(keepClosedInObArchive({ hasCriticScore: false, offOffBroadway: true, reviewCount: 1, hasAudienceScore: false }), true);
});
