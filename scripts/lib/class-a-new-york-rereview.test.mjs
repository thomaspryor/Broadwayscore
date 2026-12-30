// BRO-9677: adding a national tour's page made the Broadway re-review of the same weeks look like the
// tour's review, so the rebuild hid it. Texts are shortened to the sentences that matter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeClassAVeto, isNewYorkOwnRunReview, isClassAExempt, shouldReleaseClassALeakFlag, CLASS_A_FLAG_REASON } = require('./cross-market-contamination.js');
const { parseDate } = require('./date-utils.js');

const broadway = { id: 'come-from-away-2017', title: 'Come From Away', category: 'broadway', market: 'broadway', venue: 'Gerald Schoenfeld Theatre', openingDate: '2017-03-12', closingDate: '2022-10-02', status: 'closed' };
const tour = { id: 'come-from-away-tour-2018', title: 'Come From Away', category: 'tour', market: 'tour', venue: 'North American Tour', openingDate: '2018-10-05', closingDate: '2023-05-24' };
const review = { outletId: 'nysr', publishDate: '2018-10-24T23:38:09', fullText: 'Everybody should see this show. Come From Away opened March 12, 2017, at the Gerald Schoenfeld Theatre. Reviewed: October, 2018.' };
const isLeak = (d = {}, show = {}, sib = {}) => {
  const own = { ...broadway, ...show };
  const other = { ...tour, ...sib };
  return makeClassAVeto([own, other], parseDate)({ ...review, ...d }, own);
};

test('a New York re-review of the Broadway run is not the tour\'s review', () => {
  assert.equal(isLeak(), false);
  const v = makeClassAVeto([broadway, tour], parseDate).classify(review, broadway);
  const flagged = { ...review, wrongProduction: true, wrongProductionReason: CLASS_A_FLAG_REASON };
  assert.equal(shouldReleaseClassALeakFlag(flagged, { classA: v.isClassA, computable: v.thisDiff != null }), true, 'an old flag of ours releases itself');
});

test('a house with no Theatre in its name still counts', () => {
  assert.equal(isLeak({ fullText: 'Seen at Studio 54 last week.' }, { venue: 'Studio 54' }), false);
});

test('every other shape stays a leak', () => {
  assert.equal(isLeak({ outletId: 'deseret-news' }), true, 'not a New York outlet');
  assert.equal(isLeak({ fullText: undefined }), true);
  assert.equal(isLeak({ fullText: 'A stirring evening at the Eccles Theater in Salt Lake City.' }), true);
  assert.equal(isLeak({ fullText: `${review.fullText} The national tour has begun.` }), true);
  assert.equal(isLeak({}, { closingDate: '2018-09-01' }), true, 'after the Broadway run ended');
  assert.equal(isLeak({}, { closingDate: null, status: 'closed' }), true, 'an unknown closing date is not an open run');
  assert.equal(isLeak({ fullText: 'Fresh from Broadway, it arrives at the Broadway Theatre.' }, { venue: 'Broadway Theatre' }), true);
  // London reviews of a transfer name the Broadway house all the time.
  assert.equal(isLeak({}, {}, { category: 'west-end', market: 'west-end', venue: 'Phoenix Theatre' }), true);
  const curran = { category: 'regional', market: 'regional', venue: 'Curran Theatre, San Francisco, CA' };
  assert.equal(isLeak({}, {}, curran), false);
  assert.equal(isLeak({ fullText: `${review.fullText} Now it plays San Francisco.` }, {}, curran), true);
  assert.equal(isLeak({}, {}, { ...curran, venue: null }), true, 'a regional run with no known theater cannot be ruled out');
  assert.equal(isNewYorkOwnRunReview(review, broadway, null, parseDate), false);
});

test('the write guards get the same answer when they pass the review', () => {
  const ask = (data) => isClassAExempt(broadway, review.publishDate, parseDate, data && { data, shows: [broadway, tour] });
  assert.equal(ask(review), true);
  assert.equal(ask({ ...review, outletId: 'deseret-news' }), false);
  assert.equal(ask(undefined), false, 'a date alone is never enough');
});
