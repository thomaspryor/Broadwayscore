// The Heart (Dec 2026): update-show-status title-matched the Broadway transfer's
// TodayTix listing to the Off-Broadway row, which took the Broadway end date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { titleMatchBelongsToOtherRow } = require('../../scripts/lib/show-duplicate-detection.js');

const offBroadway = { id: 'the-heart-off-broadway-2026', title: 'The Heart', status: 'open', category: 'off-broadway', todaytixId: '46809', todaytixUrl: 'https://www.todaytix.com/nyc/shows/46809-the-heart' };
const broadway = { id: 'the-heart-2027', title: 'The Heart', status: 'upcoming', category: 'broadway', todaytixId: '48774', todaytixUrl: 'https://www.todaytix.com/nyc/shows/48774-the-heart' };
const shows = [offBroadway, broadway];

test('a listing held by another row (an upcoming transfer) is refused for a title match', () => {
  assert.equal(titleMatchBelongsToOtherRow(shows, offBroadway, 48774)?.id, 'the-heart-2027');
});

test('the row\'s own listing is accepted', () => {
  assert.equal(titleMatchBelongsToOtherRow(shows, offBroadway, '46809'), null);
});

test('a row with no listing of its own can still be matched by title', () => {
  const bare = { id: 'x-2026', title: 'X', status: 'open' };
  assert.equal(titleMatchBelongsToOtherRow([bare, broadway], bare, '48774'), null);
});

test('a relisting nobody else holds is accepted (TodayTix moves ids)', () => {
  assert.equal(titleMatchBelongsToOtherRow(shows, offBroadway, '50001'), null);
});

test('a listing held only through a ticket link URL is still refused', () => {
  const linked = { id: 'y-2027', title: 'The Heart', status: 'upcoming', ticketLinks: [{ url: 'https://www.todaytix.com/nyc/shows/48774-the-heart' }] };
  assert.equal(titleMatchBelongsToOtherRow([offBroadway, linked], offBroadway, '48774')?.id, 'y-2027');
});

const { liveRowHoldingListing } = require('../../scripts/lib/show-duplicate-detection.js');
const dn2026 = { id: 'death-note-the-musical-off-west-end-2026', title: 'Death Note: The Musical', status: 'closed', todaytixId: '46365' };
const dn2027 = { id: 'death-note-the-musical-off-west-end-2027', title: 'Death Note: The Musical', status: 'upcoming', todaytixId: '46365' };

test('a closed run is not reopened by a listing its return engagement also holds', () => {
  assert.equal(liveRowHoldingListing([dn2026, dn2027], dn2026, 46365)?.id, dn2027.id);
});

test('a closed run that alone holds a live listing can still be reopened', () => {
  assert.equal(liveRowHoldingListing([dn2026], dn2026, '46365'), null);
  assert.equal(liveRowHoldingListing([dn2026, { ...dn2027, status: 'closed' }], dn2026, '46365'), null);
  // A different show on the same number is TodayTix recycling an id, not a newer run: no block.
  assert.equal(liveRowHoldingListing([dn2026, { ...dn2027, id: 'other-show-2027', title: 'Some Other Show' }], dn2026, '46365'), null);
});

const { findTodayTixDateBleed } = require('../../scripts/lib/show-duplicate-detection.js');
test('the audit finds a TodayTix date bled onto a same-title production', () => {
  const bled = { ...offBroadway, market: 'broadway', closingDate: '2027-09-12', closingDateSource: 'TodayTix (NYC (Broadway/OB))' };
  const bw = { ...broadway, market: 'broadway', closingDate: '2027-09-12' };
  assert.deepEqual(findTodayTixDateBleed([bled, bw]), ['the-heart-off-broadway-2026 <- the-heart-2027 (2027-09-12)']);
  assert.deepEqual(findTodayTixDateBleed([{ ...bled, closingDate: '2026-12-13' }, bw]), []);
  // a return engagement on the same listing is not bleed
  assert.deepEqual(findTodayTixDateBleed([{ ...dn2026, market: 'west-end', closingDate: '2026-09-12', closingDateSource: 'TodayTix (London)' }, { ...dn2027, market: 'west-end', closingDate: '2026-09-12' }]), []);
});
