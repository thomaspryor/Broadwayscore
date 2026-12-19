import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isPerennialClosingOverlap } = require('./show-date-integrity.js');
const { laterAnnouncedRunEnd } = require('./run-end-from-text.js');

const cases = [
  { id: 'carol-2025', title: 'A Christmas Carol', market: 'regional', city: 'chicago-il', openingDate: '2025-11-23', closingDate: '2026-12-31', sibling: '2026-11-23' },
  { id: 'life-2023', title: "It's A Wonderful Life Live in Chicago", market: 'regional', city: 'chicago-il', openingDate: '2023-12-10', closingDate: '2026-12-27', sibling: '2026-11-26' },
];
for (const show of cases) test(`rejects a later season listing for ${show.id}`, () => {
  const sibling = { ...show, id: `${show.id}-new`, openingDate: show.sibling };
  const listing = { date: show.closingDate, url: 'https://example.com/listing' };
  assert.equal(isPerennialClosingOverlap(show, listing.date, [show, sibling]), true);
  assert.equal(isPerennialClosingOverlap(sibling, listing.date, [show, sibling]), false);
  assert.equal(isPerennialClosingOverlap(show, listing.date, [show, { ...sibling, market: 'west-end' }]), false);
  assert.equal(isPerennialClosingOverlap(show, listing.date, [show, { ...sibling, city: 'other' }]), false);
  assert.equal(isPerennialClosingOverlap({ ...show, venue: 'Oil Lamp' }, listing.date, [{ ...sibling, venue: 'Citadel' }]), false);
  assert.equal(isPerennialClosingOverlap(show, listing.date, [show, { ...sibling, openingDate: '2027-01-01' }]), false);
  assert.equal(isPerennialClosingOverlap(show, 'invalid', [show, sibling]), false);
  assert.equal(laterAnnouncedRunEnd({ opening: show.openingDate, closing: null }, { texts: [], listing: isPerennialClosingOverlap(show, listing.date, [show, sibling]) ? null : listing }), null);
});
test('300-day boundary and a long run without a newer sibling remain eligible', () => {
  const show = { id: 'old', title: 'Example', market: 'regional', openingDate: '2026-01-01' };
  const sib = { ...show, id: 'new', openingDate: '2026-10-01' };
  assert.equal(isPerennialClosingOverlap(show, '2026-10-28', [show, sib]), false);
  assert.equal(isPerennialClosingOverlap(show, '2026-10-29', [show, sib]), true);
  assert.equal(isPerennialClosingOverlap(show, '2027-01-01', [show]), false);
});
