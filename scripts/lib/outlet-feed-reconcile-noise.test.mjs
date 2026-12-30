import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { reconcileFeedItems } = require('./outlet-feed-reconcile.js');
const london = { id: 'london', title: 'A Christmas Carol', category: 'west-end', market: 'west-end', venue: 'The Old Vic', openingDate: '2026-11-24', status: 'open' };
const us = { id: 'us', title: 'A Christmas Carol', category: 'regional', market: 'regional', venue: 'Goodman Theatre', openingDate: '2026-11-24', status: 'open' };
const choir = { id: 'choir', title: 'The Choir of Man', category: 'off-west-end', market: 'west-end', venue: 'Arts Theatre', openingDate: '2026-11-24', status: 'open' };
const shows = [london, us, choir];
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(shows));
require('./show-names').setPressNameShows(shows);
const run = (item) => reconcileFeedItems({ activeShows: shows, targetShows: shows, items: [item], nowMs: Date.parse('2026-12-01'), windowDays: 60 }).gaps;
test('a named London house does not create a US gap', () => {
  const gaps = run({ url: 'https://example.org/carol', headline: 'A Christmas Carol, Old Vic review - a Christmas show', publishDate: '2026-11-25' });
  assert.ok(gaps.some(g => g.showId === 'london'));
  assert.ok(!gaps.some(g => g.showId === 'us'));
});
test('a post-show Q&A announcement is not a review gap', () => {
  const gaps = run({ url: 'https://example.org/choir', headline: 'The Choir of Man announces post-show Q&A', publishDate: '2026-11-25' });
  assert.equal(gaps.length, 0);
});
test('a legitimate review and an unnamed production remain eligible', () => {
  assert.ok(run({ url: 'https://example.org/choir-review', headline: 'Review: The Choir of Man', publishDate: '2026-11-25' }).some(g => g.showId === 'choir'));
  assert.ok(run({ url: 'https://example.org/carol-review', headline: 'A Christmas Carol review', publishDate: '2026-11-25' }).some(g => g.showId === 'us'));
});
