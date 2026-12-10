import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { offOffBroadwayFor, OFF_OFF_BROADWAY_SEAT_LIMIT } = require('./off-off-broadway.js');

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

test('BRO-9121: a room entry beats the venue-level number in both directions', () => {
  const rooms = {
    'tiny-studio': { capacity: 60 },       // small room in an unlabelled complex
    'big-room': { capacity: 120 },         // large room in a venue whose page says 99
  };
  const venues = { ...V, 'off-broadway/tiny-studio': { fields: {} }, 'off-broadway/big-room': { fields: { capacity: 99 } } };
  assert.deepEqual(offOffBroadwayFor(ob('Tiny Studio'), venues, rooms), { seats: 60 });
  assert.equal(offOffBroadwayFor(ob('Big Room'), venues, rooms), null);
  assert.deepEqual(offOffBroadwayFor(ob('Big Room'), venues), { seats: 99 });
  assert.deepEqual(offOffBroadwayFor(ob('Tiny'), V, rooms), { seats: 45 }); // no room entry: venue number still applies
});

test('BRO-9121: a room of 100+ seats returns null even when the venue page says under 100; bad room numbers fall back to the venue', () => {
  const venues = { 'off-broadway/complex': { fields: { capacity: 60 } } };
  assert.equal(offOffBroadwayFor(ob('Complex'), venues, { complex: { capacity: 100 } }), null);
  assert.deepEqual(offOffBroadwayFor(ob('Complex'), venues, { complex: { capacity: 99 } }), { seats: 99 });
});

test('BRO-9121: bad room numbers (0, negative, NaN, string) fall back to the venue; a room keyed on the folded name applies to any spelling', () => {
  const venues = { 'off-broadway/complex': { fields: { capacity: 60 } } };
  for (const bad of [0, -5, NaN, '80']) {
    assert.deepEqual(offOffBroadwayFor(ob('Complex'), venues, { complex: { capacity: bad } }), { seats: 60 }, String(bad));
  }
  assert.deepEqual(offOffBroadwayFor(ob('Complex  '), { 'off-broadway/complex': { fields: { capacity: 150 } } }, { complex: { capacity: 70 } }), { seats: 70 });
});

test('BRO-9121: a room keyed on the folded page name covers every spelling that folds to it', () => {
  const rooms = { 'theatre-five-theatre-row': { capacity: 90 } };
  const venues = { 'off-broadway/theatre-five-theatre-row': { fields: { capacity: 199 } } };
  for (const v of ['Theatre Five at Theatre Row', 'Theatre Row, Theatre 5', 'Theatre Row (Theatre 5)']) {
    assert.deepEqual(offOffBroadwayFor(ob(v), venues, rooms), { seats: 90 }, v);
  }
});
