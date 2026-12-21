// BRO-9364: New York Theater weekly digests ("Stageworthy News of the Week",
// "Week in New York Theater") are round-ups of the critic's own capsules, never
// one show's review. mergeReviews swapped Jonathan Mandell's A View from the
// Bridge review url onto the Dec 14 2026 digest and wiped the real text; the
// digest was then scored 84. Same swap on In the Heights (Nov 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isRoundupUrl } = require('./review-guards.js');
const { classifyReviewUrl } = require('./non-review-url-patterns.js');
const { mergeReviews } = require('./review-normalization.js');
const { isRoundupPageAsReview } = require('./review-guards.js');

const DIGESTS = [
  'https://newyorktheater.me/2026/12/14/stageworthy-news-of-the-week-59/',
  'https://newyorktheater.me/2026/10/13/stageworthy-news-34/',
  'https://newyorktheater.me/2026/12/14/stageworthy-news-of-the-week-59-2/',
  'https://newyorktheater.me/2024/03/25/broadway-openings-the-roommate-stageworthy-week-in-reviews/',
  'https://newyorktheater.me/2026/11/02/patrick-stewart-broadway-star-in-the-heights-and-rent-return-stageworthy-news-of-the-week/',
  'https://newyorktheater.me/2018/05/29/hair-live-broadways-summer-surprises-in-memoriam-2018-week-in-new-york-theater/',
  'https://newyorktheater.me/2015/09/29/theater-artists-get-awards-hamiltunes-spring-awakening-the-week-in-new-york-theater/',
];
const REVIEWS = [
  'https://newyorktheater.me/2026/12/13/a-view-of-the-bridge-review-at-la-mama/',
  'https://newyorktheater.me/2026/10/30/in-the-heights-at-new-york-city-center/',
  'https://newyorktheater.me/2015/09/27/spring-awakening-on-broadway-review-photographs-videos/',
  // Observer/Guardian weekly columns are first-party multi-show reviews: keep them.
  'https://www.theguardian.com/stage/2024/dec/22/the-week-in-theatre-the-tempest-theatre-royal-drury-lane-jamie-lloyd-sigourney-weaver-review',
];

test('isRoundupUrl: New York Theater weekly digests are round-ups, its reviews are not', () => {
  for (const u of DIGESTS) {
    assert.equal(isRoundupUrl(u).isRoundup, true, `digest should be a round-up: ${u}`);
    assert.equal(classifyReviewUrl(u).ok, false, `classifier must reject digest: ${u}`);
  }
  for (const u of REVIEWS) {
    assert.equal(isRoundupUrl(u).isRoundup, false, `review must not be a round-up: ${u}`);
  }
});

test('mergeReviews: refuses swapping a dedicated review url onto a weekly digest (A View from the Bridge replay)', () => {
  const OWN = REVIEWS[0];
  const file = {
    outletId: 'nyt-theater', criticName: 'Jonathan Mandell', url: OWN,
    fullText: 'Among the great satisfactions of this A View from the Bridge is the chance to see Sam Rockwell. '.repeat(20),
    assignedScore: 72,
  };
  const ctx = { showId: 'a-view-from-the-bridge-off-broadway-2026', script: 'test', show: { title: 'A View from the Bridge' } };
  const merged = mergeReviews({ ...file }, { url: DIGESTS[0], fullText: 'Some electrifying live theater opened in New York this past week. A View from the Bridge ...', publishDate: '2026-12-14' }, {}, ctx);
  assert.equal(merged.url, OWN);
  assert.equal(merged.fullText, file.fullText);
  assert.equal(merged.assignedScore, 72);
  assert.equal(merged.urlUpdatedFrom, undefined);
});

test('isRoundupPageAsReview: a digest filed as the outlet\'s own review is excluded at inclusion', () => {
  assert.equal(isRoundupPageAsReview({ outletId: 'nyt-theater', url: DIGESTS[0] }), true);
  assert.equal(isRoundupPageAsReview({ outletId: 'nyt-theater', url: REVIEWS[0] }), false);
});
