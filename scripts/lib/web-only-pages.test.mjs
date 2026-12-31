import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { webOnlyPages } = createRequire(import.meta.url)('./web-only-pages.js');

test('every page the app feed leaves out is listed once, and nothing the feed has', () => {
  const inFeed = { id: 'hamilton-2015', slug: 'hamilton-2015', title: 'Hamilton', category: 'broadway' };
  const tour = { id: 'clue-tour-2024', slug: 'clue-tour', title: 'Clue', venue: 'North American Tour', category: 'tour', openingDate: '2024-02-20', images: { poster: 'https://example.com/clue.webp', thumbnail: null } };
  const old = { id: 'cats-1982', slug: 'cats-1982', title: 'Cats', category: 'broadway' };
  assert.deepEqual(webOnlyPages([inFeed, tour, old], [inFeed]), [
    { id: 'clue-tour-2024', s: 'clue-tour', t: 'Clue', v: 'North American Tour', c: 'tour', od: '2024-02-20', i: 'https://example.com/clue.webp' },
    { id: 'cats-1982', t: 'Cats' },
  ]);
});

// A reader's tour visits said "Image coming soon" for a show we have a picture of (Dec 31 2026).
test('a page with only a thumbnail sends that, and a page with no picture sends nothing', () => {
  const [a, b] = webOnlyPages([{ id: 'a', title: 'A', images: { poster: null, thumbnail: 'https://example.com/t.webp' } }, { id: 'b', title: 'B', images: {} }], []);
  assert.equal(a.i, 'https://example.com/t.webp');
  assert.equal('i' in b, false);
});
