import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isReviewedVenueAuditExemption } = require('../../scripts/lib/venue-audit-exemptions.js');

test('reviewed exemption is restricted to the verified Stratford production', () => {
  const show = { id: 'the-merry-wives-of-windsor-royal-shakespeare-regional-2024', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', openingDate: '2024-06-13', category: 'regional' };
  assert.equal(isReviewedVenueAuditExemption(show), true);
  for (const changed of [{ id: 'another-show' }, { venue: 'Old Globe' }, { openingDate: '2023-08-03' }, { category: 'broadway' }]) {
    assert.equal(isReviewedVenueAuditExemption({ ...show, ...changed }), false);
  }
});
