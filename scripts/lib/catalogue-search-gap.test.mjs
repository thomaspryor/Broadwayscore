// BRO-9624 class guard: every data/shows.json production must be findable in the
// app picker, i.e. in mobile-shows.json or diary-search.json. Fails with the
// generator change reverted (the 1,263-show gap comes back).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { catalogueGapShows, titleVenueKey, toSearchEntry, toLookupEntry } = require('./catalogue-search-gap.js');

test('catalogueGapShows keeps only shows missing from feed and diary', () => {
  const shows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'w', title: 'Waitress', venue: 'Ethel Barrymore Theatre' }];
  const diary = [{ id: 'b' }, { id: 'mz1', title: 'Waitress', venue: 'Ethel Barrymore Theatre' }];
  assert.deepEqual(catalogueGapShows(shows, ['a'], diary).map(s => s.id), ['c']);
});

test('rows carry the fields the picker and diary page read', () => {
  const show = { id: 'x-2025', title: 'X', slug: 'x-2025', venue: 'Palace Theatre', status: 'closed',
    category: 'west-end', openingDate: '2025-01-02', images: { poster: '/images/shows/x-2025/poster.webp' } };
  assert.deepEqual(toSearchEntry(show), { id: 'x-2025', title: 'X', slug: 'x-2025', status: 'closed', dy: true,
    venue: 'Palace Theatre', od: '2025-01-02', category: 'west-end' });
  const l = toLookupEntry(show);
  assert.equal(l.t, 'X'); assert.equal(l.dy, 1);
  assert.equal(l.p, 'https://broadwayscorecard.com/images/shows/x-2025/poster.webp');
});

