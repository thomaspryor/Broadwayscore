// LIVE-DATA-LANE: checks upcoming categories in private data/shows.json against the current West End venue list.
// BRO-10220: observe the stored catalog without healing it first, so an unpersisted repair cannot pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isWestEndVenue } = require('../../scripts/lib/venue-classification.js');

test('no upcoming show at a listed West End venue is filed as Off-West End', t => {
  const { shows } = JSON.parse(fs.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(shows) && shows.length > 0, 'requires a nonempty shows.json catalog');
  const mismatches = shows
    .filter(show => show.status === 'upcoming' && show.category === 'off-west-end' && isWestEndVenue(show.venue))
    .map(({ id, venue }) => ({ id, venue }));
  t.diagnostic(`${shows.length} catalog rows checked; ${mismatches.length} upcoming West End category mismatches`);
  assert.deepEqual(mismatches, [], 'persist London category corrections while preserving existing IDs and slugs');
});
