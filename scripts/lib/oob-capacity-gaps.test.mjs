// BRO-9303: small Off-Broadway venues with no confirmed seat count must surface as gaps, not silently lose the Off-Off-Broadway label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { oobCapacityGaps } = require('./oob-capacity-gaps.js');
const { offOffBroadwayFor } = require('./off-off-broadway.js');

const shows = [
  { category: 'off-broadway', venue: 'JACK' },
  { category: 'off-broadway', venue: 'JACK' },
  { category: 'off-broadway', venue: 'Big House' },
  { category: 'off-broadway', venue: 'East Village Basement' },
  { category: 'broadway', venue: 'Tiny Room' },
];
const venues = { 'off-broadway/east-village-basement': { fields: { capacity: 45 } } };
const disputes = {
  'off-broadway/jack': { disagreements: [{ field: 'capacity', gemini: null, openai: 50 }] },
  'off-broadway/big-house': { disagreements: [{ field: 'capacity', gemini: 300, openai: null }] },
  'off-broadway/tiny-room': { disagreements: [{ field: 'capacity', gemini: 40, openai: null }] },
};

test('a venue a model put under 100 seats, with no confirmed count, is a gap', () => {
  const gaps = oobCapacityGaps(shows, venues, {}, disputes);
  assert.deepEqual(gaps.map((g) => [g.venue, g.shows]), [['JACK', 2]]);
});

test('a venue-rooms entry closes the gap and gives the label', () => {
  const rooms = { jack: { capacity: 74 } };
  assert.deepEqual(oobCapacityGaps(shows, venues, rooms, disputes), []);
  assert.deepEqual(offOffBroadwayFor(shows[0], venues, rooms), { seats: 74 });
});

test('confirmed small venues are labeled, not gaps; big or Broadway venues are neither', () => {
  assert.deepEqual(offOffBroadwayFor(shows[3], venues, {}), { seats: 45 });
  const keys = oobCapacityGaps(shows, venues, {}, disputes).map((g) => g.key);
  assert.ok(!keys.includes('off-broadway/big-house') && !keys.includes('off-broadway/tiny-room'));
});
