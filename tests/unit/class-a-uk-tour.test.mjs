// UK tours are stored as category regional, so the wrong-production guard treated a late tour stop's review as
// another production's when a US run of the same title opened that month (Legally Blonde in Brighton, Dec 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isUkTourStopReview, classifyClassAContamination, makeClassAVeto, shouldFlagClassALeak, shouldReleaseClassALeakFlag, CLASS_A_FLAG_REASON } = require('../../scripts/lib/cross-market-contamination.js');

const tour = { id: 'legally-blonde-uk-tour-regional-2026', category: 'regional', market: 'regional', venue: 'Curve, Leicester (UK and Ireland Tour)', openingDate: '2026-02-07', closingDate: '2027-01-02' };

const parse = v => (v ? new Date(v) : null);

test('a review inside a UK tour\'s own dates is a tour stop, one from before it opened is not', () => {
  assert.equal(classifyClassAContamination(new Date('2026-12-24'), new Date(tour.openingDate), [new Date('2027-01-19')]).isClassA, true);
  assert.equal(isUkTourStopReview('2026-12-24', tour, parse), true);
  // Dear England: the 2023 London reviews filed on the 2025 tour page are real leaks.
  assert.equal(isUkTourStopReview('2023-06-20', { ...tour, openingDate: '2025-09-15', closingDate: '2026-03-14' }, parse), false);
  assert.equal(isUkTourStopReview('2026-12-24', { ...tour, closingDate: null }, parse), false);
  assert.equal(isUkTourStopReview('2026-12-24', { ...tour, venue: 'Curve, Leicester' }, parse), false);
  assert.equal(isUkTourStopReview('2026-12-24', { ...tour, category: 'west-end' }, parse), false);
});

test('every place that applies the class-A date rule asks the tour question too', () => {
  for (const f of ['scripts/audit-review-contamination.js', 'scripts/lib/review-write-guard.js', 'scripts/lib/cross-market-contamination.js']) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    const asks = src.match(/isUkTourStopReview\(/g) || [];
    assert.ok(asks.length >= (f.endsWith('write-guard.js') ? 2 : 1), f);
  }
});

test('the rebuild never flags the Brighton review, and releases the flag it already wrote', () => {
  const us = { id: 'legally-blonde-tour-2027', category: 'tour', market: 'tour', venue: 'North American Tour', title: 'Legally Blonde', openingDate: '2027-01-19' };
  const show = { ...tour, title: 'Legally Blonde' };
  const review = { publishDate: '2026-12-24', wrongProduction: true, wrongProductionReason: CLASS_A_FLAG_REASON };
  const ca = makeClassAVeto([show, us], parse).classify(review, show);
  assert.equal(shouldFlagClassALeak({ publishDate: '2026-12-24' }, { classA: ca.isClassA }), false);
  const computable = Number.isFinite(ca.thisDiff) && Number.isFinite(ca.sibDiff);
  assert.equal(shouldReleaseClassALeakFlag(review, { classA: ca.isClassA, computable }), true);
  const resident = { ...show, venue: 'Curve, Leicester' };
  assert.equal(makeClassAVeto([resident, us], parse).classify(review, resident).isClassA, true);
});
