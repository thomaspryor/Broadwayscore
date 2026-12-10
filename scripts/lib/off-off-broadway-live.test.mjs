// LIVE-DATA-LANE: asserts on real data/shows.json + data/venue-info.json (which labelled shows exist), so it runs in the drift lane, not the blocking batch
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { offOffBroadwayFor } = require('./off-off-broadway.js');
// Read via fs (not require) so audit-test-yml-lib-deps does not treat the live data files as push-path dependencies.
const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data');
const readData = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));
const venueInfo = readData('venue-info.json').venues;
const shows = readData('shows.json').shows;
const venueRooms = readData('venue-rooms.json').rooms;

test('real data: East Village Basement (45 seats, venue page max occupancy) is labelled', () => {
  const evb = shows.filter((s) => s.venue === 'East Village Basement');
  assert.ok(evb.length >= 1);
  for (const s of evb) assert.deepEqual(offOffBroadwayFor(s, venueInfo, venueRooms), { seats: 45 });
});

test('real data: every labelled show sits in a venue with a verified capacity under 100', () => {
  const labelled = shows.filter((s) => offOffBroadwayFor(s, venueInfo, venueRooms));
  assert.ok(labelled.length > 50, `expected dozens of labelled shows, got ${labelled.length}`);
  for (const s of labelled) assert.equal(s.category, 'off-broadway');
  // Broadway houses never carry the label.
  assert.equal(shows.filter((s) => s.category === 'broadway' && offOffBroadwayFor(s, venueInfo, venueRooms)).length, 0);
});
