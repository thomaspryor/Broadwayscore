// BRO-10331: a tour page's hand-entered copy of a stop's review follows the rating the outlet printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeManualEntries, typedHandRow } = require('../../scripts/lib/manual-entry-merge.js');

const norm = (u) => (u ? u.replace(/\/$/, '') : null);
const URL = 'https://chicago.suntimes.com/theater/2025/10/17/paranormal-activity-review';
const showById = {
  tour: { id: 'tour', title: 'Paranormal Activity' },
  stop: { id: 'stop', title: 'Paranormal Activity' },
  other: { id: 'other', title: 'Hamlet' },
};
const hand = (over = {}) => ({ showId: 'tour', outletId: 'chicago-sun-times', outlet: 'Chicago Sun-Times', criticName: 'Steven Oxman',
  assignedScore: 80, scoreSource: 'human-review', bucket: 'Positive', url: URL, pullQuote: 'quote', manualEntry: true, ...over });
const pipeline = (over = {}) => ({ showId: 'stop', outletId: 'chicago-sun-times', outlet: 'Chicago Sun-Times', criticName: 'Steven Oxman',
  assignedScore: 100, scoreSource: 'originalScore-priority0', bucket: 'Rave', thumb: 'Up', originalRating: '4/4 stars', url: URL, ...over });
const merge = (h, p, opts = { showById }) => {
  const reviews = [p];
  mergeManualEntries(reviews, [h], norm, opts);
  return reviews.find((r) => r.manualEntry === true);
};

test('the tour copy takes the printed rating shown on the stop page, and keeps its own row', () => {
  const row = merge(hand(), pipeline());
  assert.equal(row.assignedScore, 100);
  assert.equal(row.bucket, 'Rave');
  assert.equal(row.originalRating, '4/4 stars');
  assert.equal(row.showId, 'tour');
  assert.equal(row.pullQuote, 'quote');
});

test('a second rebuild over the corrected row changes nothing', () => {
  const once = merge(hand(), pipeline());
  assert.deepEqual(merge(once, pipeline()), once);
});

test('the copy follows a later change on the stop page, and goes back to the typed score when the rating is withdrawn', () => {
  const once = merge(hand({ verdict: 'negative' }), pipeline());
  assert.equal(once.verdict, undefined, 'an old verdict must not outlive the score it came with');
  assert.equal(merge(once, pipeline({ assignedScore: 95 })).assignedScore, 95);
  assert.deepEqual(merge(once, pipeline({ originalRating: null })), hand({ verdict: 'negative' }));
});

test('a row that borrowed a score is judged by its typed score once its own show has the review', () => {
  const reviews = [pipeline({ showId: 'tour' })];
  const { held } = mergeManualEntries(reviews, [merge(hand(), pipeline())], norm, { showById });
  assert.deepEqual(held, [hand()]);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].assignedScore, 100);
});

test('a corrected row re-entered with a reason keeps the new score', () => {
  assert.deepEqual(typedHandRow(merge(hand(), pipeline())), hand(), 'what manual-review-direct.js writes over: no borrowed rating');
  const reentered = { ...merge(hand(), pipeline()), assignedScore: 88, manualEntryReason: 'owner read the print edition' };
  const row = merge(reentered, pipeline());
  assert.equal(row.assignedScore, 88);
  assert.equal(row.handScore, undefined);
});

test('the order of the hand rows does not matter', () => {
  const stop = hand({ showId: 'stop', assignedScore: 75, manualEntryReason: 'owner read the print edition' });
  const scores = [[hand(), stop], [stop, hand()]].map((rows) => {
    const reviews = [pipeline()];
    mergeManualEntries(reviews, rows, norm, { showById });
    return reviews.map((r) => `${r.showId} ${r.assignedScore}`).sort();
  });
  assert.deepEqual(scores[0], scores[1]);
  assert.deepEqual(scores[0], ['stop 75', 'tour 80']);
});

test('another critic on the same page, or an address that cannot be compared: the hand score stays', () => {
  assert.equal(merge(hand({ criticName: 'Other Person' }), pipeline()).assignedScore, 80);
  const reviews = [pipeline({ url: 'x' })];
  mergeManualEntries(reviews, [hand({ url: 'y' })], () => null, { showById });
  assert.equal(reviews.find((r) => r.manualEntry).assignedScore, 80);
});

test('a hand score inside the printed band stays', () => {
  assert.equal(merge(hand({ assignedScore: 95 }), pipeline()).assignedScore, 95);
});

test('a hand score with a recorded reason stays', () => {
  assert.equal(merge(hand({ manualEntryReason: 'owner read the print edition' }), pipeline()).assignedScore, 80);
});

test('no printed rating, another article, or another show in the same column: the hand score stays', () => {
  assert.equal(merge(hand(), pipeline({ originalRating: null })).assignedScore, 80);
  assert.equal(merge(hand(), pipeline({ url: `${URL}-second-look` })).assignedScore, 80);
  assert.equal(merge(hand(), pipeline({ showId: 'other' })).assignedScore, 80);
  assert.equal(merge(hand(), pipeline(), {}).assignedScore, 80);
});
