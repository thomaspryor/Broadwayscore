// LIVE-DATA-LANE: evaluateCandidates reads the core retired-show-ids registry, which is untracked core data.
// BRO-8432: drive the real OWE evaluateCandidates with a venue-page-confirmed candidate whose
// year-less slug is already used by a catalogued row of another year. The new row must be
// promoted with its year-scoped id as slug (not held, not pruned, no duplicate slug).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { normalizeTitle } = require('./lib/title-match');
const owe = require('./promote-owe-venue-candidates.js');

test('OWE promoter: slug clash promotes the new row with its id as slug', async () => {
  const venue = 'Probe Playhouse';
  const title = 'Zzq Slug Clash Probe';
  const listingPages = [{ name: venue, category: 'off-west-end', url: 'https://example.invalid/whats-on' }];
  const venueListings = new Map([[venue, { error: null, titles: new Set([normalizeTitle(title)]) }]]);
  const probe = await owe.evaluateCandidates([{ title, venue, category: 'off-west-end', source: 'venue-page:probe' }], {
    existingCandidates: [], existingIds: new Set(), allShows: [], venueVocabulary: undefined,
    venueListings, listingPages, datedConfigs: [], retiredEntries: [], logEntry: () => {},
  });
  assert.equal(probe.promoted.length, 1, JSON.stringify([...probe.held, ...probe.pruned].map((x) => x.reason)));
  const first = probe.promoted[0].entry;

  // Same title, a different year's row already holds the slug.
  const clash = { id: `${first.slug}-1999`, slug: first.slug, title, venue, category: 'off-west-end' };
  const r = await owe.evaluateCandidates([{ title, venue, category: 'off-west-end', source: 'venue-page:probe' }], {
    existingCandidates: [], existingIds: new Set([clash.id]), allShows: [clash], venueVocabulary: undefined,
    venueListings, listingPages, datedConfigs: [], retiredEntries: [], logEntry: () => {},
  });
  assert.equal(r.promoted.length, 1, JSON.stringify([...r.held, ...r.pruned].map((x) => x.reason)));
  assert.equal(r.promoted[0].entry.slug, r.promoted[0].entry.id);
  assert.notEqual(r.promoted[0].entry.slug, clash.slug);
});
