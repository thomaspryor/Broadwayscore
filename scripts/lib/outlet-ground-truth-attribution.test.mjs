import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'fixture-show', title: 'Fixture Show', category: 'broadway', status: 'open' }]));
const { reviewPostsForShow, WP_SEARCH_SOURCES } = require('./outlet-ground-truth.js');
const source = WP_SEARCH_SOURCES.find(s => s.id === 'theatermania');
const show = { id: 'king-lear', title: 'King Lear' };
const post = (title, excerpt) => ({ link: 'https://www.theatermania.com/news/review-example_1/', title: { rendered: title }, excerpt: { rendered: excerpt } });

test('ground truth does not treat excerpt tags or passing mentions as the reviewed show', () => {
  assert.equal(reviewPostsForShow([post('Review: Anon', 'Anne Washburn’s play at MCC. | King Lear, MCC Theater')], show, source).length, 0);
  assert.equal(reviewPostsForShow([post('Review: Hamlet', 'A comparison to King Lear')], show, source).length, 0);
  assert.equal(reviewPostsForShow([post('Review: King Lear at the Public', 'A Shakespeare revival')], show, source).length, 1);
});
