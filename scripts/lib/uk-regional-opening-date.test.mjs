import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { reconcileOpeningDate, earliestReviewDate, lateSeededDate } = require('./uk-regional-opening-date.js');
const { isUnconfirmedDateSource } = require('./date-source-confidence.js');

const show = (over) => ({ openingDate: '2024-04-28', openingDateSource: 'guardian-review', category: 'regional', ...over });

test('moves a review-seeded date to the earliest review', () => {
  const d = reconcileOpeningDate(show(), ['2024-04-28', '2024-04-19', '2024-04-22']);
  assert.deepEqual([d.action, d.openingDate, d.openingDateSource, d.gapDays], ['move', '2024-04-19', 'first-review-date', 9]);
});
test('same-day or later reviews change nothing', () => {
  assert.equal(reconcileOpeningDate(show(), ['2024-04-28', '2024-05-02']).action, 'none');
});
test('month-only and null dates are ignored', () => {
  assert.equal(earliestReviewDate(['2025-03', null, undefined, '2025-03-04']), '2025-03-04');
  assert.equal(reconcileOpeningDate(show(), ['2024-04', null]).action, 'none');
});
test('census-review is treated like guardian-review', () => {
  assert.equal(reconcileOpeningDate(show({ openingDateSource: 'census-review' }), ['2024-04-27']).action, 'move');
});
test('a trusted source is reported, never moved', () => {
  const d = reconcileOpeningDate(show({ openingDateSource: 'manual' }), ['2024-04-27']);
  assert.equal(d.action, 'manual');
});
test('a gap over 14 days is reported, never moved', () => {
  const d = reconcileOpeningDate(show(), ['2024-04-01']);
  assert.equal(d.action, 'manual');
});
test('the new source stays overwritable by press-night sources', () => {
  for (const s of ['first-review-date', 'census-review', 'guardian-review']) assert.equal(isUnconfirmedDateSource({ category: 'regional', openingDateSource: s }), true);
});

test('BRO-7895: BroadwayWorld regional review seeds are reconciled with two early reviews', () => {
  const { regionalReconcileOptions } = require('./uk-regional-opening-date');
  const bww = show({ category: 'regional', discoverySource: 'bww-local-reviews', openingDateSource: 'bww-first-review', localOnly: true });
  const options = regionalReconcileOptions(bww, false, true);
  assert.deepEqual(options, { minReviews: 2, wideGapDays: 90 });
  assert.equal(reconcileOpeningDate(bww, ['2024-04-19', '2024-04-20'], options).openingDate, '2024-04-20');
  assert.equal(reconcileOpeningDate(bww, ['2024-04-19'], options).action, 'none');
  assert.equal(regionalReconcileOptions({ ...bww, humanCorrectedOpeningDate: true }, false, true), null);
  assert.equal(regionalReconcileOptions({ ...bww, category: 'broadway' }, false, true), null);
  assert.equal(isUnconfirmedDateSource(bww), true);
  const { distinctOutletDates } = require('./uk-regional-opening-date');
  const dates = distinctOutletDates([{ outletId: 'one', publishDate: '2024-04-19' }, { outletId: 'one', publishDate: '2024-04-20' }]);
  assert.equal(reconcileOpeningDate(bww, dates, options).action, 'none');
});

// BRO-7895 class guard (case BRO-9324): the reconcile refused gaps over 14 days while the
// health row flags up to 90, so a late BroadwayWorld seed with a real earlier press cluster
// always became a card. frozen-marriott-regional-2026: stored 2026-12-02 (bww-first-review),
// outlets 2026-11-12 x3 and 2026-11-18.
test('BRO-7895: a local seed weeks after a real press cluster is moved, not left for a person', () => {
  const { regionalReconcileOptions, distinctOutletDates } = require('./uk-regional-opening-date');
  const frozen = show({ openingDate: '2026-12-02', openingDateSource: 'bww-first-review', discoverySource: 'bww-local-reviews', localOnly: true });
  const dates = distinctOutletDates([
    { outletId: 'around-the-town-chicago', publishDate: '2026-11-12' },
    { outletId: 'buzznews', publishDate: '2026-11-12' },
    { outletId: 'picksinsix', publishDate: '2026-11-12' },
    { outletId: 'chicagoonstage', publishDate: '2026-11-18' },
    { outletId: 'broadwayworld', publishDate: '2026-12-02' },
  ]);
  const d = reconcileOpeningDate(frozen, dates, { ...regionalReconcileOptions(frozen, false, true), outletDates: dates });
  assert.deepEqual([d.action, d.openingDate, d.gapDays], ['move', '2026-11-12', 20]);
});
test('BRO-7895: a wide gap without a 3-outlet cluster, or past 90 days, still goes to a person', () => {
  const { regionalReconcileOptions } = require('./uk-regional-opening-date');
  const seed = show({ openingDate: '2026-12-02', openingDateSource: 'bww-first-review', discoverySource: 'bww-local-reviews', localOnly: true });
  const opts = regionalReconcileOptions(seed, false, true);
  const run = (dates) => reconcileOpeningDate(seed, dates, { ...opts, outletDates: dates }).action;
  assert.equal(run(['2026-11-10', '2026-11-12', '2026-12-02']), 'manual', 'two outlets are not a cluster');
  assert.equal(run(['2026-11-10', '2026-11-12', '2026-11-25', '2026-12-02']), 'manual', 'third outlet outside 7 days');
  assert.equal(run(['2026-08-01', '2026-08-02', '2026-08-03']), 'manual', 'past 90 days is another run');
  // Same-outlet duplicates passed as rows do not make a cluster.
  assert.equal(reconcileOpeningDate(seed, ['2026-11-12', '2026-11-12', '2026-11-12'], { ...opts, outletDates: ['2026-11-12'] }).action, 'manual');
  // UK single-review path keeps the 14-day cap.
  assert.equal(reconcileOpeningDate(show(), ['2024-04-01', '2024-04-01', '2024-04-02']).action, 'manual');
});
test('BRO-7895: a returning run (priorRuns) keeps the 14-day cap', () => {
  const { regionalReconcileOptions } = require('./uk-regional-opening-date');
  const seed = show({ openingDate: '2026-12-02', openingDateSource: 'bww-first-review', discoverySource: 'bww-local-reviews', localOnly: true, priorRuns: [{ openingDate: '2026-11-01' }] });
  const dates = ['2026-11-12', '2026-11-12', '2026-11-13'];
  assert.equal(reconcileOpeningDate(seed, dates, { ...regionalReconcileOptions(seed, false, true), outletDates: dates }).action, 'manual');
});

test('BRO-10365: a review released today waits for the daily move; one live for days makes the date late', () => {
  const { liveSince } = require('./opening-date-contradiction.js');
  const now = Date.parse('2026-12-30T23:52:00Z');
  const aladdin = show({ openingDate: '2024-12-07', openingDateSource: 'first-review-date' });
  // Collected in October, hidden, released on Dec 30, hours before the check ran.
  const released = { publishDate: '2024-12-04', firstSeenAt: '2026-10-29T19:22:10Z', approvedFixes: [{ field: 'wrongProduction', at: '2026-12-30T12:16:17Z' }] };
  const old = { publishDate: '2024-12-07', firstSeenAt: '2026-10-29T19:22:10Z' };
  assert.equal(lateSeededDate(aladdin, [old, released], liveSince, now), 'waiting');
  assert.equal(lateSeededDate(aladdin, [old, released], liveSince, now + 3 * 864e5), 'late');
  assert.equal(lateSeededDate(aladdin, [old, { publishDate: '2024-12-04' }], liveSince, now), 'late', 'no timestamp counts as old');
  assert.equal(lateSeededDate(aladdin, [old, { ...released, publishDate: '2024-11-01' }], liveSince, now), 'late', 'over 14 days early: the job never moves it');
  assert.equal(lateSeededDate(aladdin, [old], liveSince, now), 'none');
  assert.equal(lateSeededDate({ ...aladdin, openingDateSource: 'manual' }, [released], liveSince, now), 'none');
});
