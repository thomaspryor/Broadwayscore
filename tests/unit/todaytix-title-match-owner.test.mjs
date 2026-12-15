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
