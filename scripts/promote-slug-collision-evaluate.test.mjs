// LIVE-DATA-LANE: evaluateCandidates reads the core retired-show-ids registry, which is untracked core data.
// BRO-8432: drive the real WE evaluateCandidates with a candidate whose year-less slug
// is already used by a catalogued row (different year). The new row must take its id as slug.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { WEST_END_VENUES } = require('./lib/venue-classification');
const we = require('./promote-we-aggregator-candidates.js');

test('WE promoter: slug clash with a catalogued row gives the new row its year-scoped id as slug', async () => {
  const venue = [...WEST_END_VENUES][0];
  const now = new Date();
  const published = new Date(now.getTime() - 2 * 86400000).toISOString();
  const year = published.slice(0, 4);
  const slug = 'zz-slug-clash-probe-west-end';
  const existing = { id: `${slug}-${Number(year) - 1}`, slug, title: 'ZZ Slug Clash Probe', venue, category: 'west-end' };
  const cand = { title: 'ZZ Slug Clash Probe', slug: 'zz-slug-clash-probe', venue, category: 'west-end', source: 'lbo-sitemap',
    sourceUrl: 'https://example.invalid/x', articlePublishedAt: published, discoveredAt: now.toISOString() };
  const r = await we.evaluateCandidates([cand], { existingCandidates: [], existingIds: new Set([existing.id]), allShows: [existing],
    venueVocabulary: undefined, limit: 5, logEntry: () => {} });
  assert.equal(r.promoted.length, 1, JSON.stringify(r.skipped.map((s) => s.reason)));
  assert.equal(r.promoted[0].entry.id, `${slug}-${year}`);
  assert.equal(r.promoted[0].entry.slug, r.promoted[0].entry.id);
});
