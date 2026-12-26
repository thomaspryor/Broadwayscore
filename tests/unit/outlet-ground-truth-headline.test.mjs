import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'fixture-show', title: 'Fixture Show', category: 'broadway', status: 'open' }]));
const { reviewPostsForShow, WP_SEARCH_SOURCES } = require('../../scripts/lib/outlet-ground-truth');
const source = WP_SEARCH_SOURCES.find(s => s.id === 'theatermania');
const post = (title, excerpt) => ({ link: 'https://www.theatermania.com/news/review-example_1/', title: { rendered: title }, excerpt: { rendered: excerpt }, date: '2026-11-30' });

test('WordPress review subjects must appear in the headline, not only the excerpt', () => {
  const item = post('Review: In A Kidman Carol, Cate Blanchett Learns the True Meaning of Awards Season', 'Kevin Zak’s gay cinephile spin on Dickens opens at New World Stages.');
  assert.equal(reviewPostsForShow([item], { title: 'Kevin' }, source).length, 0);
  assert.equal(reviewPostsForShow([item], { title: 'A Kidman Carol' }, source).length, 1);
  assert.equal(reviewPostsForShow([post('Review: Kevin', 'A new play')], { title: 'Kevin' }, source).length, 1);
});

test('a short headline title can still use an excerpt as credit context', () => {
  const show = { title: 'Fish', openingDate: '2026-11-30', creativeTeam: [{ name: 'Melis Aker', role: 'writer' }] };
  assert.equal(reviewPostsForShow([post('Review: Fish', 'Melis Aker writes the new play')], show, source).length, 1);
});

test('the link still names the show when the headline only has the possessive or the star', () => {
  const p = { ...post('Review: Kimberly Akimbo’s New Cast', 'x'), link: 'https://www.theatermania.com/news/review-kimberly-akimbo-new-cast_1/' };
  assert.equal(reviewPostsForShow([p], { title: 'Kimberly Akimbo' }, source).length, 1);
});
