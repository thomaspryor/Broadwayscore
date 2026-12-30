// BRO-10220: fixture-only guard for the existing London category writer and build repair.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { settledLondonCategory } = require('../../scripts/lib/london-category.js');
const { healShows } = require('../../scripts/lib/heal-shows.js');

const upcoming = (venue, extra = {}) => ({
  id: 'example-off-west-end-2027', slug: 'example-off-west-end', title: 'Example',
  category: 'off-west-end', market: 'west-end', status: 'upcoming',
  openingDate: null, venue, images: {}, ...extra,
});

for (const venue of ['Apollo Theatre, Shaftesbury Avenue', 'Judi Dench Theatre']) {
  test(`the stored category repair promotes an upcoming show at ${venue}`, () => {
    const show = upcoming(venue);
    const before = structuredClone(show);
    assert.equal(settledLondonCategory(show).category, 'west-end');
    assert.deepEqual(show, before, 'the decision must not rewrite identity or other fields');
  });
}

test('the build repair changes only category and retains existing Off-West End URLs', () => {
  const before = [
    upcoming('Apollo Theatre, Shaftesbury Avenue'),
    upcoming('Judi Dench Theatre', { id: 'another-off-west-end-2027', slug: 'another-off-west-end', title: 'Another' }),
    upcoming('Donmar Warehouse', { id: 'third-off-west-end-2027', slug: 'third-off-west-end', title: 'Third' }),
  ];
  const data = { shows: structuredClone(before) };
  const ctx = { today: '2026-12-30', imagesPresent: false, imageExists: () => false, imageSources: {}, reviewCountByShow: {} };
  const result = healShows(data, ctx);
  assert.equal(result.counts.categoryFixed, 2);
  assert.deepEqual(data.shows, [
    { ...before[0], category: 'west-end' },
    { ...before[1], category: 'west-end' },
    before[2],
  ]);
  assert.equal(healShows(data, ctx).changed, false, 'rechecking a corrected catalog is idempotent');
});

test('the stored repair leaves unrelated categories and unknown venues alone', () => {
  for (const show of [
    upcoming('Donmar Warehouse'),
    upcoming('TBA'),
    upcoming(undefined),
    upcoming('Apollo Theatre', { category: 'broadway' }),
    upcoming('Judi Dench Theatre', { category: 'regional' }),
    upcoming('Judi Dench Theatre', { category: 'west-end' }),
  ]) {
    assert.deepEqual(settledLondonCategory(show), { category: show.category, reason: null });
  }
});
