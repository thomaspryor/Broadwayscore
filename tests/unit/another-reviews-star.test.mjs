// BRO-10066: two ways another review's star was stored as this review's.
//  1. Evening Standard text ends in a "Latest theatre reviews" list of OTHER shows with their stars.
//  2. A url searched for later can be the sister paper's review, by another critic.
// Review wording is filler; the list items and page shapes copy the real pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractScore, stripRelatedReviewItems } = require('../../scripts/lib/score-extractors.js');
const { findPublishedStarInText, findPublishedStarInPage } = require('../../scripts/lib/published-star-capture.js');
const { pageIsAnotherCriticsReview, pageAuthors } = require('../../scripts/lib/page-critic-mismatch.js');
const { evaluateReview } = require('../../scripts/lib/star-score-mismatch.js');

const PROSE = 'The cast is lively and the staging is clever, though the second act drags in places. '.repeat(6);
const GALLERY = "Latest theatre reviews 1/3 Company ★★★★★ 'Nothing short of a triumph' Read our review "
  + "2/3 I and You ★★★★ ‘Potent play about faith’ Read our review\n\n3/3 The Wild Duck\n\n★★★ 'Wry, dry humour'\nRead our review";

test('a "latest reviews" list gives this review no star', () => {
  assert.equal(extractScore('', `${PROSE}${GALLERY}`, 'standard', 'White Teeth'), null);
  assert.equal(findPublishedStarInText({ outletId: 'standard', fullText: `${PROSE}${GALLERY}` }, { show: { title: 'White Teeth' } }), null);
});

test('the review\'s own star is still read next to the list', () => {
  assert.equal(extractScore('', `${PROSE} ★★★ ${PROSE}${GALLERY}`, 'standard', 'White Teeth').originalScore, '3/5 stars');
  assert.equal(extractScore('', `${PROSE} ★★★☆☆ Until May 3.`, 'standard', 'White Teeth').originalScore, '3/5 stars');
});

test('the older venue-only list is stripped, a single verdict line before a link is not', () => {
  const list = '★★★★, Apollo Theatre Read our review of Dear Lupin\n\n★★, Greenwich Theatre Read our review of Tommy\n\n★★★ Arts Theatre, until May 2Read our review of Orson\'s Shadow';
  assert.equal(stripRelatedReviewItems(list).includes('★'), false);
  const own = `${PROSE} ★★ Donmar Warehouse. Read our review of Macbeth`;
  assert.equal(stripRelatedReviewItems(own), own);
});

const SHOW = { title: 'The Kite Runner' };
const NORMAN = 'Civil war and cultural repression make a cheery night out, it is not. The transition from page to stage does the novel few favours and Kite Runner fans may sigh. '.repeat(4);
const ARDITTI = 'The Kite Runner book gave way to mugs and shirts. Matthew Spangler has admirably condensed an epic with beautifully measured staging and impeccable acting throughout. '.repeat(4);
const page = (author, body, rating = 5) => `<html><head><title>Theatre reviews: The Kite Runner</title><script type="application/ld+json">
{"@type":"Review","author":[{"@type":"Person","name":"${author}"}],"reviewRating":{"@type":"Rating","bestRating":5,"ratingValue":${rating}}}</script></head>
<body><h1>The Kite Runner</h1><article><p>${body}</p></article></body></html>`;
const norman = (over = {}) => ({
  outletId: 'express-uk', criticName: 'Neil Norman', fullText: NORMAN, contentTier: 'complete',
  url: 'https://www.express.co.uk/entertainment/theatre/753825/Theatre-reviews-The-Kite-Runner', ...over,
});

test('the sister paper\'s review by another critic gives no star', () => {
  const html = page('Michael Arditti', ARDITTI);
  assert.equal(pageIsAnotherCriticsReview(norman(), html), true);
  assert.equal(findPublishedStarInPage(norman(), html, { show: SHOW }), null);
});

test('the critic\'s own page still gives its star', () => {
  assert.equal(findPublishedStarInPage(norman(), page('Neil Norman', NORMAN, 3), { show: SHOW })?.originalScore, '3/5 stars');
  // Own page, but the stored print text was cut or garbled: the byline is enough.
  assert.equal(pageIsAnotherCriticsReview(norman(), page('Neil Norman', ARDITTI)), false);
});

test('no refusal without a named other person, or when the stored text is the page\'s text', () => {
  assert.equal(pageIsAnotherCriticsReview(norman(), page('Daily Express newspaper', ARDITTI)), false);
  assert.equal(pageIsAnotherCriticsReview(norman(), page('Culture Staff', ARDITTI)), false);
  assert.equal(pageIsAnotherCriticsReview(norman({ criticName: 'Unknown' }), page('Michael Arditti', ARDITTI)), false);
  assert.equal(pageIsAnotherCriticsReview(norman({ criticName: 'MichaelArditti' }), page('Michael Arditti', ARDITTI)), false);
  assert.equal(pageIsAnotherCriticsReview(norman({ fullText: ARDITTI }), page('Michael Arditti', ARDITTI)), false);
  assert.deepEqual(pageAuthors(page('Michael Arditti', '')), ['Michael Arditti']);
});

test('a star read by hand on the outlet\'s page is not reported as a misread; a scraped one still is', () => {
  const r = { originalScore: '5/5 stars', originalScoreNormalized: 100, llmScore: { score: 50 }, assignedScore: 50 };
  assert.equal(evaluateReview({ ...r, originalScoreSource: 'manual-verified' }), null);
  assert.equal(evaluateReview({ ...r, originalScoreSource: 'json-ld' })?.worstGap, 50);
});

test('a fix plan can replace an old bare-number rating with a printed star, and other type changes stay refused', () => {
  const { completeActions } = require('../../scripts/new-fix-plan.js');
  const run = (field) => completeActions([{ type: 'review-field-edit', file: 'show/x.json', field, newValue: '4/5 stars' }],
    { loadData: () => ({}), readReview: () => ({ [field]: 100 }) }).problems;
  assert.deepEqual(run('originalScore'), []);
  assert.match(run('assignedScore')[0], /would change from number to string/);
});
