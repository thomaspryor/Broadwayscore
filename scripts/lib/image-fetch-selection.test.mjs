// BRO-8657: Inter Alia reached its 2026-12-01 Broadway opening with no hero.
// It had a poster and thumbnail since April, so the --missing sweep (which only
// looked at those two) skipped it every Monday and Thursday.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { selectShowsToFetch, needsPreOpeningHero, restrictToHero } = require('./image-fetch-selection.js');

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

test('BRO-8657 review: opening night in New York (after UTC midnight) still counts; two days later does not', () => {
  const r = row('night', { openingDate: '2026-12-01' });
  assert.equal(needsPreOpeningHero(r, { imageOnDisk: onDisk, now: Date.parse('2026-12-02T03:00:00Z') }), true);
  assert.equal(needsPreOpeningHero(r, { imageOnDisk: onDisk, now: Date.parse('2026-12-03T00:00:01Z') }), false);
});

test('BRO-8657 review: a row picked only for its hero keeps its poster and thumbnail; the hero is taken', () => {
  const show = { id: 'h', images: { poster: '/images/p.webp', thumbnail: '/images/t.webp' } };
  const res = selectShowsToFetch([{ ...row('h'), ...show, status: 'previews' }], { onlyMissing: true, imageOnDisk: onDisk, now: NOW });
  assert.deepEqual([...res.heroOnly], ['h']);
  const discarded = [];
  const images = { poster: 'https://new/p.jpg', thumbnail: 'https://new/t.jpg', hero: 'https://new/h.jpg', _staged: {}, _fileSources: { poster: 'x', thumbnail: 'y', hero: 'z' } };
  restrictToHero(show, images, { discard: (st, f) => { discarded.push(f); return true; } });
  assert.equal(images.poster, '/images/p.webp');
  assert.equal(images.thumbnail, '/images/t.webp');
  assert.equal(images.hero, 'https://new/h.jpg');
  assert.deepEqual(discarded, ['poster', 'thumbnail']);
  assert.deepEqual(images._fileSources, { hero: 'z' });
  // a row missing its poster is a full fetch, not hero-only
  const full = selectShowsToFetch([{ ...row('f'), images: { thumbnail: '/images/t.webp' } }], { onlyMissing: true, imageOnDisk: onDisk, now: NOW });
  assert.deepEqual([...full.heroOnly], []);
});
