import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ticketTableShow, boxOfficeTableRow } from '../../src/lib/ticket-table-show.ts';

const identity = { id: 'play-2026', slug: 'play', title: 'A “Play” & Co.', status: 'previews' };
const officialUrl = 'https://example.org/play';
const venue = 'Example Theatre';
const score = { score: 84, reviewCount: 30 };
const full = Object.freeze({
  ...identity, officialUrl, venue, synopsis: 'private test marker',
  criticScore: Object.freeze({ ...score, reviews: [{ unused: true }], breakdown: {} }),
  images: { thumbnail: 'thumb', poster: 'poster', hero: 'hero', cast: ['unused'] },
});

test('preserves click identity, scores and only the link fallbacks each table uses', () => {
  const core = { ...identity, criticScore: score };
  for (const [kind, wanted] of [
    ['lottery', core],
    ['rush', { ...core, officialUrl }],
    ['standing-room', { ...core, officialUrl, venue }],
  ]) {
    const actual = ticketTableShow(full, kind);
    assert.deepEqual(actual, wanted);
    assert.notEqual(actual.criticScore, full.criticScore);
  }
  assert.equal(full.criticScore.reviews.length, 1);
});

test('does not conflate absent scores, pending scores and zeroes', () => {
  for (const criticScore of [null, undefined, { score: null, reviewCount: 0 }, { score: 0, reviewCount: 2 }]) {
    assert.deepEqual(ticketTableShow({ ...identity, criticScore }, 'standing-room'), {
      ...identity, criticScore, officialUrl: undefined, venue: undefined,
    });
  }
});

test('never reads extra fields, even when the server adds more details', () => {
  const fail = () => assert.fail('read unused field');
  const criticScore = { ...score, get reviews() { return fail(); } };
  const show = { ...identity, criticScore, get newData() { return fail(); }, get venue() { return fail(); } };
  assert.deepEqual(ticketTableShow(show, 'rush'), { ...identity, criticScore: score, officialUrl: undefined });
  assert.deepEqual(ticketTableShow({ ...identity, criticScore, get officialUrl() { return fail(); } }, 'lottery'),
    { ...identity, criticScore: score });
});

test('box office preserves each image fallback and passes the same gross data through', () => {
  const { slug, title, status } = identity;
  for (const images of [undefined, null, {}, { poster: 'p' }, { thumbnail: 't' }, { hero: 'h' }, full.images]) {
    for (const grosses of [null, undefined, { thisWeek: { gross: 0 }, allTime: { gross: 12345 } }]) {
      const row = boxOfficeTableRow({ show: { ...full, images }, grosses });
      assert.equal(row.grosses, grosses);
      assert.deepEqual(row.show, { slug, title, status, images: images && {
        poster: images.poster, thumbnail: images.thumbnail, hero: images.hero,
      } });
      if (images) assert.notEqual(row.show.images, images);
    }
  }
});

test('a bigger review collection changes neither the ticket payload nor the box office row', () => {
  const large = { ...full, criticScore: { ...score, reviews: Array(1000).fill('marker') } };
  for (const project of [
    show => ticketTableShow(show, 'lottery'), show => ticketTableShow(show, 'rush'),
    show => ticketTableShow(show, 'standing-room'), show => boxOfficeTableRow({ show }),
  ]) {
    const json = JSON.stringify(project(large));
    assert.equal(json, JSON.stringify(project(full)));
    assert.doesNotMatch(json, /marker|"(reviews|breakdown|synopsis)":/);
    assert.ok(Buffer.byteLength(json) < Buffer.byteLength(JSON.stringify(large)) / 20);
  }
});
