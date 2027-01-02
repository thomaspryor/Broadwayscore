// LIVE-DATA-LANE: reads data/reviews.json (core data), so a bot data commit must not turn main red.
// BRO-10423: five ReviewsGate reviews the first BRO-8610 pass missed, past the poller's 7-day lookback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SHOWS = [
  'high-school-musical-off-west-end-2026',
  'the-turn-of-the-screw-off-west-end-2026',
  'anything-goes-regional-2026',
  'all-male-as-you-like-it-regional-2026',
  'fire-fire-off-west-end-2026',
];

test('BRO-10423: each of the five shows has a ReviewsGate review', () => {
  const raw = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../data/reviews.json', import.meta.url)), 'utf8'));
  const reviews = raw.reviews || raw;
  const missing = SHOWS.filter(id => !reviews.some(r => r.showId === id && r.outletId === 'reviewsgate'));
  assert.deepEqual(missing, []);
});
