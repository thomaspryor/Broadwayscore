import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'fixture-show', title: 'Fixture Show', category: 'broadway', status: 'open' }]));
const { reviewPostsForShow, rivalShows, nytShowsForSlug, WP_SEARCH_SOURCES } = require('../../scripts/lib/outlet-ground-truth');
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

test('a review of a longer-titled show still running is not claimed for a new show with the short title (BRO-9817)', () => {
  const show = { id: 'cinderella-off-west-end-2026', title: 'Cinderella', category: 'off-west-end', openingDate: '2026-12-10' };
  const bourne = { id: 'matthew-bournes-cinderella-off-west-end-2026', title: "Matthew Bourne's Cinderella", category: 'off-west-end', openingDate: '2026-11-12', closingDate: '2027-01-17' };
  const now = Date.parse('2026-12-20');
  const after = '2026-11-19';
  const post = { link: 'https://www.whatsonstage.com/news/matthew-bournes-cinderella-review_1/', title: { rendered: 'Matthew Bourne’s Cinderella review' }, excerpt: { rendered: '' }, date: '2026-12-11' };
  const wos = WP_SEARCH_SOURCES.find(s => s.id === 'whatsonstage');
  const rivals = rivalShows([bourne, show], show, { after, now });
  assert.equal(reviewPostsForShow([post], show, wos, rivals).length, 0, 'opened over 21 days ago and still a rival');
  assert.equal(reviewPostsForShow([post], bourne, wos, rivalShows([bourne, show], bourne, { after, now })).length, 1);
  const own = { ...post, link: 'https://www.whatsonstage.com/news/cinderella-review_2/', title: { rendered: 'Cinderella review' } };
  assert.equal(reviewPostsForShow([own], show, wos, rivals).length, 1);
});

test('rivals are same-market shows that ran inside the search window', () => {
  const show = { id: 'me', title: 'Me', category: 'west-end', openingDate: '2026-12-01' };
  const other = (id, x) => ({ id, title: id, category: 'west-end', openingDate: '2026-10-01', ...x });
  const all = [show, other('running'), other('closed-before', { closingDate: '2026-11-01' }), other('closed-inside', { closingDate: '2026-11-20' }),
    other('not-open-yet', { openingDate: '2027-02-01' }), other('no-date', { openingDate: null }), other('closed-undated', { status: 'closed' }), other('broadway', { category: 'broadway' })];
  const ids = rivalShows(all, show, { after: '2026-11-10T00:00:00Z', now: Date.parse('2026-12-20') }).map(s => s.id);
  assert.deepEqual(ids.sort(), ['closed-inside', 'me', 'running']);
});

test('an NYT slug naming a longer-titled show still running is not claimed for the short title', () => {
  const show = { id: 'cinderella-2026', title: 'Cinderella', category: 'broadway', openingDate: '2026-12-10' };
  const bourne = { id: 'bourne-2026', title: "Matthew Bourne's Cinderella", category: 'off-broadway', openingDate: '2026-11-01' };
  const slug = 'matthew-bournes-cinderella-review.html';
  assert.deepEqual(nytShowsForSlug(slug, [show], () => [show, bourne]), []);
  assert.equal(nytShowsForSlug('cinderella-review.html', [show], () => [show, bourne]).length, 1);
});
