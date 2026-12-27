import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { todayTixTitle } = require('../../scripts/lib/todaytix-title');
const { fetchShowsFromTodayTixLondon, mintCandidateId } = require('../../scripts/discover-new-shows.js');

test('TodayTix intake strips run labels before minting IDs', async () => {
  const rows = ['A Summer Play (Summer)', 'A Winter Play (Dec-Jan)', 'Another Play (December 2026 - January 2027)'].map((name, i) => ({
    id: i + 1, name, displayName: name, venue: 'Southwark Playhouse Elephant',
    category: { name: 'Plays' }, subcategories: [{ name: 'Off West End' }],
    startDate: '2026-12-22', endDate: '2027-01-24',
  }));
  const got = await fetchShowsFromTodayTixLondon({
    readPage: async () => ({ data: rows, pagination: { total: rows.length } }),
    readShow: async () => ({ theater: { address: { city: 'London', zip: 'SE11 4RX' } } }),
    verdicts: new Map(),
  });
  assert.deepEqual(got.map(({ title, slug }) => ({ title, slug })), [
    { title: 'A Summer Play', slug: 'a-summer-play' },
    { title: 'A Winter Play', slug: 'a-winter-play' },
    { title: 'Another Play', slug: 'another-play' },
  ]);
  assert.deepEqual(got.map(row => mintCandidateId(row, new Date('2026-01-01T00:00:00Z')).showId), [
    'a-summer-play-off-west-end-2026', 'a-winter-play-off-west-end-2026', 'another-play-off-west-end-2026',
  ]);
});

test('real title parentheses and a bare season are preserved', () => {
  for (const input of ['Hamlet (May)', 'A Show (The Musical)', 'Summer', '(Summer)']) {
    assert.equal(todayTixTitle(input), input);
  }
});
