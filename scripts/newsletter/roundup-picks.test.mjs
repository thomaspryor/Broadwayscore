// roundup-picks.test.mjs — BRO-9681 (owner, 2026-12-20): the Dec 20 Broadway
// roundup led with Wild Rose (60, 16 reviews) over A View from the Bridge
// (86, 22) because AVFTB opened Sunday Dec 13, hours after the Dec 13 email,
// and only Mon-Sun openings could lead. Penelope (3 reviews in the Dec 13
// email, then 4 more including the NYT) was left out entirely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeOpeningCoverageEnd, freshReviewReturn, isWeekNewsOpening, FRESH_RETURN_MIN } from './grace-window.mjs';

const WEEK = ['2026-12-14', '2026-12-20'];

test('a Sunday opening too late for last week\'s email is this week\'s news', () => {
  assert.equal(isWeekNewsOpening('2026-12-13', ...WEEK, false), true);  // A View from the Bridge
  assert.equal(isWeekNewsOpening('2026-12-12', ...WEEK, false), true);  // Saturday too
  assert.equal(isWeekNewsOpening('2026-12-14', ...WEEK, false), true);  // Wild Rose, in week
});

test('an opening last week\'s email covered, or an earlier weekday, is not', () => {
  assert.equal(isWeekNewsOpening('2026-12-13', ...WEEK, true), false);
  assert.equal(isWeekNewsOpening('2026-12-09', ...WEEK, false), false); // Balkan Erotic Epic: Wednesday
  assert.equal(isWeekNewsOpening(null, ...WEEK, false), false);
});

const penelope = [
  { date: '2026-12-11', outlet: 'Culture Sauce', tier: 3 },
  { date: '2026-12-13', outlet: 'New York Stage Review', tier: 2 },
  { date: '2026-12-13', outlet: 'Times Square Chronicles', tier: 3 },
  { date: '2026-12-14', outlet: "Talkin' Broadway", tier: 3 },
  { date: '2026-12-15', outlet: 'New York Theatre Guide', tier: 3 },
  { date: '2026-12-15', outlet: 'The New York Times', tier: 1 },
  { date: '2026-12-15', outlet: 'TheaterMania', tier: 2 },
];

test('Penelope returns: 4 new reviews after 3, including the NYT', () => {
  assert.deepEqual(freshReviewReturn(penelope, '2026-12-13'), { newCount: 4, oldCount: 3, tier1Outlets: ['The New York Times'] });
});

test('a few new reviews on a widely covered show do not bring it back, even a Tier 1', () => {
  const hole = [...Array(12)].map(() => ({ date: '2026-12-10', outlet: 'x', tier: 3 }))
    .concat([{ date: '2026-12-15', outlet: 'The New Yorker', tier: 1 }, ...[1, 2, 3].map(() => ({ date: '2026-12-16', outlet: 'y', tier: 3 }))]);
  assert.equal(freshReviewReturn(hole, '2026-12-13'), null);
});

test('fewer than the minimum new reviews, or never covered, is no return', () => {
  assert.equal(freshReviewReturn(penelope.slice(0, 3 + FRESH_RETURN_MIN - 1), '2026-12-13'), null);
  assert.equal(freshReviewReturn(penelope, null), null);
});

test('coverage end is the covering issue\'s week end, and null for a pre-opening mention', () => {
  const end = makeOpeningCoverageEnd([{ weekStart: '2026-12-07', featuredShowIds: ['penelope', 'wild-rose'] }], '2026-11-28');
  assert.equal(end({ id: 'penelope', openingDate: '2026-12-11' }), '2026-12-13');
  assert.equal(end({ id: 'wild-rose', openingDate: '2026-12-14' }), null); // Coming Up mention only
  assert.equal(end({ id: 'nobody', openingDate: '2026-12-11' }), null);
});

test('undated reviews count as old, and nothing after the current week counts', () => {
  const undated = [{ date: null, outlet: 'u', tier: 3 }, { date: null, outlet: 'v', tier: 3 }];
  // 3 old dated + 2 undated = 5 old; 4 new is not a doubling
  assert.equal(freshReviewReturn([...penelope, ...undated], '2026-12-13'), null);
  // rebuilding the Dec 14 week on Dec 30 ignores a Dec 25 review
  const later = [...penelope, { date: '2026-12-25', outlet: 'late', tier: 1 }];
  assert.deepEqual(freshReviewReturn(later, '2026-12-13', '2026-12-20').newCount, 4);
});
