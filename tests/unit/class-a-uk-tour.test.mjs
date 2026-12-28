// UK tours are stored as category regional, so the wrong-production guard treated a late tour stop's review as
// another production's when a US run of the same title opened that month (Legally Blonde in Brighton, Dec 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isClassAExempt, isUkTourStopReview, classifyClassAContamination, makeClassAVeto, shouldFlagClassALeak, shouldReleaseClassALeakFlag, CLASS_A_FLAG_REASON } = require('../../scripts/lib/cross-market-contamination.js');

const tour = { id: 'legally-blonde-uk-tour-regional-2026', category: 'regional', market: 'regional', venue: 'Curve, Leicester (UK and Ireland Tour)', openingDate: '2026-02-07', closingDate: '2027-01-02' };

const parse = v => (v ? new Date(v) : null);

test('a review inside a UK tour\'s own dates is a tour stop, one from before it opened is not', () => {
  assert.equal(classifyClassAContamination(new Date('2026-12-24'), new Date(tour.openingDate), [new Date('2027-01-19')]).isClassA, true);
  assert.equal(isUkTourStopReview('2026-12-24', tour, parse), true);
  assert.equal(isUkTourStopReview('2027-01-02T12:00:00Z', tour, parse), true);
  assert.equal(isUkTourStopReview('2027-01-03', tour, parse), false);
  // Dear England: the 2023 London reviews filed on the 2025 tour page are real leaks.
  assert.equal(isUkTourStopReview('2023-06-20', { ...tour, openingDate: '2025-09-15', closingDate: '2026-03-14' }, parse), false);
  assert.equal(isUkTourStopReview('2026-12-24', { ...tour, closingDate: null }, parse), false);
  assert.equal(isUkTourStopReview('2026-12-24', { ...tour, venue: 'Curve, Leicester' }, parse), false);
  assert.equal(isUkTourStopReview('2026-12-24', { ...tour, category: 'west-end' }, parse), false);
});

test('every script that runs the class-A date rule asks the exemption question', () => {
  const dir = new URL('../../scripts/', import.meta.url);
  const callers = readdirSync(dir, { recursive: true }).filter(f => /\.(js|mjs|cjs)$/.test(f) && !/\.test\./.test(f))
    .filter(f => /classifyClassAContamination\((?!pubDate, showOpening, siblingOpenings\))/.test(readFileSync(new URL(f, dir), 'utf8').replace(/^\s*(\*|\/\/).*$/gm, '')));
  assert.ok(callers.length >= 5, callers.join());
  for (const f of callers) assert.match(readFileSync(new URL(f, dir), 'utf8'), /(?<!function )(isClassAExempt|isUkTourStopReview)\(/, f);
});

test('the exemption covers US tours, UK tours in their dates, and nothing else', () => {
  assert.equal(isClassAExempt({ category: 'tour', market: 'tour' }, '2026-12-24', parse), true);
  assert.equal(isClassAExempt(tour, '2026-12-24', parse), true);
  assert.equal(isClassAExempt(tour, '2025-06-01', parse), false);
  assert.equal(isClassAExempt({ category: 'west-end', market: 'west-end', venue: 'Old Vic' }, '2026-12-24', parse), false);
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

test('the write guard leaves the Brighton review alone and still stamps one from before the tour', () => {
  const guard = require('../../scripts/lib/review-write-guard.js');
  const us = { id: 'legally-blonde-tour-2027', category: 'tour', market: 'tour', title: 'Legally Blonde', openingDate: '2027-01-19' };
  const london = { id: 'legally-blonde-west-end-2010', category: 'west-end', market: 'west-end', title: 'Legally Blonde', openingDate: '2010-01-13' };
  guard._setShowsCacheForTest(new Map([{ ...tour, title: 'Legally Blonde' }, us, london].map(s => [s.id, s])));
  try {
    const path = `/tmp/none/${tour.id}/x--y.json`;
    const flag = d => guard.flagSiblingEraDateOnPersist(path, null, { publishDate: d, url: 'https://example.com/r' }).flagged;
    assert.equal(flag('2026-12-24'), false);
    assert.equal(flag('2010-01-14'), true);
    const moved = guard.flagSiblingEraDateOnPersist(path, { publishDate: '2026-12-24' }, { publishDate: '2010-01-14' });
    assert.equal(moved.flagged, true, 'an exempt earlier date is not "already contaminated"');
  } finally { guard._setShowsCacheForTest(null); }
});
