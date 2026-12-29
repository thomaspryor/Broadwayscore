import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { webOnlyPages } = createRequire(import.meta.url)('./web-only-pages.js');

test('every page the app feed leaves out is listed once, and nothing the feed has', () => {
  const inFeed = { id: 'hamilton-2015', slug: 'hamilton-2015', title: 'Hamilton', category: 'broadway' };
  const tour = { id: 'clue-tour-2024', slug: 'clue-tour', title: 'Clue', venue: 'North American Tour', category: 'tour', openingDate: '2024-02-20' };
  const old = { id: 'cats-1982', slug: 'cats-1982', title: 'Cats', category: 'broadway' };
  assert.deepEqual(webOnlyPages([inFeed, tour, old], [inFeed]), [
    { id: 'clue-tour-2024', s: 'clue-tour', t: 'Clue', v: 'North American Tour', c: 'tour', od: '2024-02-20' },
    { id: 'cats-1982', t: 'Cats' },
  ]);
});
