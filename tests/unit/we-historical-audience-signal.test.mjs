// BRO-9879: London runs hundreds of people logged (Grease 2023, Kiss Me, Kate 2024) had no page, because only a WOS
// review title or an Olivier nomination counted as proof, and The Other Palace was not a venue in scope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildCandidates } = require('../../scripts/discover-historical-shows-we.js');
const { audienceSignal, isWeHistoricalVenue, historicalCategoryForVenue, venueFamily } = require('../../scripts/lib/we-historical-corroboration.js');

const listing = { title: 'Grease', venue: 'Dominion Theatre', previewsStartDate: null, openingDate: '2023-06-02', closingDate: '2023-10-28', genres: ['musical'], url: 'https://x/l' };
const diary = (extra = {}) => ({ title: 'Grease', venue: 'Dominion Theatre', city: 'London', openingDate: '2023-06-02', audienceRatingsCount: 912, ...extra });
const build = (diaryShows) => buildCandidates({ season: '2022-2023', today: '2026-12-24', shows: [], oliviers: [], reviews: [], listings: [listing], diaryShows }).candidates[0];

test('a well-logged London run is promotable with no WOS review or Olivier nomination', () => {
  assert.deepEqual(build([diary()]).signals, ['audience-912']);
  assert.equal(build([diary()]).decision.promotable, true);
  assert.equal(build([]).decision.promotable, false);
});

test('few ratings, another year, another venue or another city prove nothing', () => {
  for (const d of [diary({ audienceRatingsCount: 49 }), diary({ openingDate: '2022-05-03' }), diary({ venue: 'Savoy Theatre' }), diary({ city: 'Leeds' }), diary({ openingDate: null })]) {
    assert.equal(audienceSignal(listing, [d]), null, JSON.stringify(d));
  }
});

test('Off-West-End musical houses are in scope as off-west-end', () => {
  for (const v of ['The Other Palace', 'The Other Palace - Main Theatre', 'Charing Cross Theatre', 'The Turbine Theatre', "Regent's Park Open Air Theatre", "Open Air Theatre, Regent's Park", "Sadler's Wells Theatre", 'Peacock Theatre']) {
    assert.equal(isWeHistoricalVenue(v), true, v);
    assert.equal(historicalCategoryForVenue(v), 'off-west-end', v);
  }
  assert.equal(isWeHistoricalVenue('New Wimbledon Theatre'), false);
});

test('the two catalogues name some theatres differently', () => {
  const pairs = [["Regent's Park Open Air Theatre", 'Open Air Theatre'], ['Barbican Theatre', 'Barbican Centre'], ['The Arts at Marble Arch', 'Arts Theatre']];
  for (const [theirs, ours] of pairs) assert.equal(audienceSignal({ ...listing, venue: ours }, [diary({ venue: theirs })]), 'audience-912', ours);
  assert.equal(audienceSignal({ ...listing, venue: 'Park Theatre' }, [diary({ venue: 'Marble Arch Theatre' })]), null);
});

test('a renamed theatre is still the same building, so existing shows are not proposed again', () => {
  assert.equal(venueFamily('Tom Stoppard Theatre'), venueFamily("Duke of York's Theatre"));
  assert.notEqual(venueFamily('Tom Stoppard Theatre'), venueFamily('Harold Pinter Theatre'));
});
