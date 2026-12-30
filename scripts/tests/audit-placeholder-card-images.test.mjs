import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isTodayTixPlaceholder, dropPlaceholderSlots, isRejectedImage, refusedSourceReason } = require('../lib/image-source-match');
const { isPlaceholderUrl, archivedUnreferenced } = require('../lib/tour-art');
const { placeholderImages } = require('../audit-placeholder-card-images');

const CARD = 'https://images.ctfassets.net/6pezt69ih962/a/b/46741_poster_480x720.png';
const REAL = 'https://images.ctfassets.net/6pezt69ih962/a/b/C6-MARY-TT-1080x1080__1_.jpg';
const VENUE = 'https://venue.example/uploads/12_hero_1440x580.png';

test('only TodayTix-hosted generator names are placeholders', () => {
  assert.equal(isTodayTixPlaceholder(CARD), true);
  assert.equal(isTodayTixPlaceholder(`${CARD}?fm=webp&q=90`), true);
  assert.equal(isTodayTixPlaceholder(REAL), false);
  assert.equal(isTodayTixPlaceholder(VENUE), false);
  assert.equal(isTodayTixPlaceholder(undefined), false);
});

test('the fetchers refuse the card', () => {
  assert.equal(isRejectedImage({ poster: CARD }, {}), true);
  assert.equal(isRejectedImage({ poster: REAL }, {}), false);
  assert.match(refusedSourceReason({ id: 'x' }, CARD), /placeholder card/);
  assert.equal(isPlaceholderUrl(CARD), true);
});

test('an archived card is not adopted again; a crop-only real source still is', () => {
  const tour = { id: 't', images: {} };
  const sources = { poster: CARD, thumbnailCroppedFrom: VENUE };
  assert.deepEqual(archivedUnreferenced(tour, () => true, sources), ['thumbnail']);
});

test('audit resolves borrowed files to their owner and lists only cards', () => {
  const shows = [
    { id: 't', images: { poster: '/images/shows/t/poster.webp', thumbnail: '/images/shows/p/thumbnail.webp' } },
    { id: 'u', images: { poster: '/images/shows/t/poster.webp' } },
  ];
  const sources = { t: { poster: CARD }, p: { thumbnail: REAL } };
  assert.deepEqual(placeholderImages(shows, sources).map((h) => `${h.id}:${h.format}`), ['t:poster', 'u:poster']);
});

test('a card costs only its own slot, and a cropped card is still audited', () => {
  assert.deepEqual(dropPlaceholderSlots({ poster: CARD, thumbnail: REAL }), { poster: null, thumbnail: REAL });
  const shows = [{ id: 'c', images: { thumbnail: '/images/shows/c/thumbnail.webp' } }];
  assert.equal(placeholderImages(shows, { c: { thumbnailCroppedFrom: CARD } }).length, 1);
});
