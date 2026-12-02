// BRO-8657: Inter Alia reached its 2026-12-01 Broadway opening with no hero.
// It had a poster and thumbnail since April, so the --missing sweep (which only
// looked at those two) skipped it every Monday and Thursday.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { selectShowsToFetch, needsPreOpeningHero } = require('./image-fetch-selection.js');

const NOW = Date.parse('2026-11-20T12:00:00Z');
const onDisk = (p) => typeof p === 'string' && p.startsWith('/images/');
const pick = (shows) => selectShowsToFetch(shows, { onlyMissing: true, imageOnDisk: onDisk, now: NOW }).shows.map((s) => s.id);
const row = (id, over = {}) => ({
  id, status: 'previews', category: 'broadway', openingDate: '2026-12-01',
  images: { poster: `/images/shows/${id}/poster.webp`, thumbnail: `/images/shows/${id}/thumbnail.webp` }, ...over,
});

test('an upcoming show with poster and thumbnail but no hero is fetched (the Inter Alia case)', () => {
  assert.deepEqual(pick([row('inter-alia-2026')]), ['inter-alia-2026']);
});

test('a show that already has all three images is not', () => {
  assert.deepEqual(pick([row('done', { images: { poster: '/images/a.webp', thumbnail: '/images/b.webp', hero: '/images/c.webp' } })]), []);
});

test('only openings inside the lead window: not one 60 days out, not one that opened last month', () => {
  assert.deepEqual(pick([row('far', { openingDate: '2027-01-19' }), row('past', { status: 'open', openingDate: '2026-10-15' })]), []);
});

test('opening day itself still counts', () => {
  assert.equal(needsPreOpeningHero(row('today', { openingDate: '2026-11-20' }), { imageOnDisk: onDisk, now: NOW }), true);
});

test('closed rows, tours, fringe rows and rows with no opening date are left alone; West End counts', () => {
  assert.deepEqual(pick([
    row('closed', { status: 'closed' }),
    row('tour', { category: 'tour' }),
    row('nodate', { openingDate: null }),
    row('fringe', { category: 'off-broadway' }),
  ]), []);
  assert.deepEqual(pick([row('we', { category: 'west-end' })]), ['we']);
});

test('a hero path with no file on disk still counts as missing', () => {
  assert.equal(needsPreOpeningHero(row('cdn', { images: { poster: '/images/p.webp', thumbnail: '/images/t.webp', hero: 'https://cdn.example/x.jpg' } }), { imageOnDisk: onDisk, now: NOW }), true);
});
