import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isNoRatingsYetPage, NO_RATINGS_PHRASES } = require('./showscore-no-ratings.js');
const { findShowScoreGaps } = require('./showscore-gap-detector.js');

// Trimmed from the live Jest to Impress page (2026-12-08): zero ratings, sidebar ratings of OTHER shows.
const NEW_PHRASING = `<section class='show-v3-score-it'><h2>Seen it? Score it.</h2><p>Add your review and help the next person decide.</p></section>
<span class='show-v3-more__score'>4.7</span>`;

test('old phrasing is a zero-ratings page', () => {
  assert.equal(isNoRatingsYetPage('<p>Be the first to review</p>', { score: null }), true);
});

test('BRO-8990: "Seen it? Score it." (current live page) is a zero-ratings page', () => {
  assert.equal(isNoRatingsYetPage(NEW_PHRASING, { score: null }), true);
});

test('a page with a rating is never zero-ratings', () => {
  assert.equal(isNoRatingsYetPage(NEW_PHRASING, { score: 88 }), false);
  assert.equal(isNoRatingsYetPage('{"aggregateRating":{}} Be the first to review', {}), false);
});

test('a page where a review count was extracted is never zero-ratings', () => {
  assert.equal(isNoRatingsYetPage(NEW_PHRASING, { score: null, reviewCount: 12 }), false);
});

test('an unrelated page is not zero-ratings', () => {
  assert.equal(isNoRatingsYetPage('<html>nothing</html>', {}), false);
  assert.equal(isNoRatingsYetPage('', undefined), false);
});

test('the marker keeps the gap detector quiet end to end', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const shows = [{ id: 'a', status: 'open', category: 'off-broadway', openingDate: '2026-10-21' }];
  const urls = { a: 'https://www.show-score.com/off-broadway-shows/a' };
  const marked = { a: { sources: {}, showScoreNoRatingsAt: new Date(now - 86400000).toISOString() } };
  assert.equal(findShowScoreGaps(shows, urls, marked, now).length, 0);
  assert.equal(findShowScoreGaps(shows, urls, { a: { sources: {} } }, now).length, 1);
});

test('the scraper decides zero-ratings through the shared helper only', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'scrape-show-score-audience.js'), 'utf8');
  assert.match(src, /isNoRatingsYetPage\(html, data\)/);
  assert.doesNotMatch(src, /\/Be the first to review\/i\.test/);
  assert.ok(NO_RATINGS_PHRASES.length >= 2);
});
