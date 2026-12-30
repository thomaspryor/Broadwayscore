// LIVE-DATA-LANE: BRO-10258 checks that 12 cinema screenings have actually left the private live catalog.
// This acceptance check must stay red until the approved retirements are applied.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const cinemaIds = new Set([
  'a-hard-days-night-off-west-end-2026',
  'prick-up-your-ears-off-west-end-2026',
  'michael-off-west-end-2026',
  'rockers-off-west-end-2026',
  'everybody-to-kenmure-street-off-west-end-2026',
  'the-last-vikings-off-west-end-2026',
  'ish-off-west-end-2026',
  'babymother-3-off-west-end-2026',
  'giant-the-play-off-west-end-2026',
  'the-invite-off-west-end-2026',
  'the-odyssey-off-west-end-2026',
  'babylon-off-west-end-2026',
]);

test('Kiln cinema screenings are absent from the live catalog', (t) => {
  const data = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  const shows = Array.isArray(data) ? data : data.shows;
  assert.ok(Array.isArray(shows) && shows.length > 0, 'A populated core-data catalog is required');
  // Closed rows still belong to the catalog. Changing a status is not retirement.
  const remaining = shows.filter(show => cinemaIds.has(show.id)).map(show => show.id);
  t.diagnostic(`BRO-10258: ${remaining.length} of ${cinemaIds.size} cinema rows remain in shows.json`);
  assert.deepEqual(remaining, [], 'Retire these cinema rows through an approved fix; do not hide them by status');
});
