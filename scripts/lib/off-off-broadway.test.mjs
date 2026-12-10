import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { offOffBroadwayFor, OFF_OFF_BROADWAY_SEAT_LIMIT } = require('./off-off-broadway.js');
const venueInfo = require('../../data/venue-info.json').venues;
const shows = (require('../../data/shows.json').shows);

const V = {
  'off-broadway/tiny': { fields: { capacity: 45 } },
  'off-broadway/edge-99': { fields: { capacity: 99 } },
  'off-broadway/edge-100': { fields: { capacity: 100 } },
  'off-broadway/big': { fields: { capacity: 499 } },
  'off-broadway/unknown': { fields: {} },
  'london/tiny-london': { fields: { capacity: 45 } },
};
const ob = (venue) => ({ category: 'off-broadway', venue });

test('limit is 100 seats: 99 gets the label, 100 does not', () => {
  assert.equal(OFF_OFF_BROADWAY_SEAT_LIMIT, 100);
  assert.deepEqual(offOffBroadwayFor(ob('Tiny'), V), { seats: 45 });
  assert.deepEqual(offOffBroadwayFor(ob('Edge 99'), V), { seats: 99 });
  assert.equal(offOffBroadwayFor(ob('Edge 100'), V), null);
  assert.equal(offOffBroadwayFor(ob('Big'), V), null);
});

test('no verified capacity, no venue, or a placeholder venue means no label', () => {
  assert.equal(offOffBroadwayFor(ob('Unknown'), V), null);
  assert.equal(offOffBroadwayFor(ob('Never Researched'), V), null);
  assert.equal(offOffBroadwayFor(ob(null), V), null);
  assert.equal(offOffBroadwayFor(ob('_unplaced'), V), null);
  assert.equal(offOffBroadwayFor(ob('Tiny'), {}), null);
  assert.equal(offOffBroadwayFor(ob('Tiny'), undefined), null);
});

test('only Off-Broadway shows are labelled (never Broadway, West End, regional)', () => {
  for (const category of ['broadway', 'west-end', 'off-west-end', 'regional', 'tour', undefined]) {
    assert.equal(offOffBroadwayFor({ category, venue: 'Tiny' }, V), null, String(category));
  }
});

test('real data: East Village Basement (45 seats, venue page max occupancy) is labelled', () => {
  const evb = shows.filter((s) => s.venue === 'East Village Basement');
  assert.ok(evb.length >= 1);
  for (const s of evb) assert.deepEqual(offOffBroadwayFor(s, venueInfo), { seats: 45 });
});

test('real data: every labelled show sits in a venue with a verified capacity under 100', () => {
  const labelled = shows.filter((s) => offOffBroadwayFor(s, venueInfo));
  assert.ok(labelled.length > 50, `expected dozens of labelled shows, got ${labelled.length}`);
  for (const s of labelled) assert.equal(s.category, 'off-broadway');
  // Broadway houses never carry the label.
  assert.equal(shows.filter((s) => s.category === 'broadway' && offOffBroadwayFor(s, venueInfo)).length, 0);
});
