// BRO-7758 second pass: the class guard for "BSC Daily: outlet-heartbeat red
// flags" cards filed for SELECTIVE outlets (BRO-9235: THR/latimes on Broadway,
// 52d silent vs a 45d threshold built from their old review-everything era).
// Frozen synthetic fixture, no live data.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildCadenceReport, missesNeededForCoverage } = require('./outlet-cadence.js');
const { getActionableOutletRows, updateHeartbeatState, isCoverageExplained, isQuietRow, baselineKeysToWrite } = require('./outlet-heartbeat-state.js');

const outlets = { nytimes: { tier: 1 }, selective: { tier: 2 }, broken: { tier: 2 }, legacy: { tier: 2 } };
const marketOf = () => 'broadway';
const D = 86400000;
const day = (base, n) => new Date(Date.parse(base) + n * D).toISOString().slice(0, 10);

// 40 Broadway openings, one every 9 days from 2025-12-01 to ~2026-12-01.
const openings = Array.from({ length: 40 }, (_, i) => ({ showId: `show-${i}`, date: day('2025-12-01', i * 9) }));
const nyt = openings.map((o) => ({ outletId: 'nytimes', showId: o.showId, publishDate: o.date, assignedScore: 70 }));
// Old review-everything era: daily reviews in 2015 give a ~1d lifetime median gap -> 45d floor threshold.
const era = (outletId) => Array.from({ length: 30 }, (_, i) => ({
  outletId, showId: `old-${i}`, publishDate: day('2015-01-01', i), assignedScore: 70,
}));
const reviewsOf = (outletId, idx) => idx.map((i) => ({
  outletId, showId: openings[i].showId, publishDate: openings[i].date, assignedScore: 70,
}));

// selective: reviews 1 in 10 openings, last one at opening 28; 11 missed since (~99d silent).
// broken: reviewed EVERY opening through 33, then stopped (6 missed, ~54d silent).
const reviews = [
  ...nyt,
  ...era('selective'), ...reviewsOf('selective', [0, 9, 18, 28]),
  ...era('broken'), ...reviewsOf('broken', Array.from({ length: 34 }, (_, i) => i)),
  ...era('legacy'),
];
const report = buildCadenceReport(reviews, outlets, { marketOf, nowMs: Date.parse('2026-12-14') });
const row = (id) => report.find((r) => r.outletId === id);
const redState = (rows) => Object.fromEntries(rows.filter((r) => r.status === 'red').map((r) => [`${r.outletId}::${r.market}`, { redStreak: 3 }]));

describe('selective-coverage gate (BRO-7758)', () => {
  test('missesNeededForCoverage: high coverage alerts fast, low coverage needs many misses', () => {
    assert.equal(missesNeededForCoverage(0.9), 2);
    assert.equal(missesNeededForCoverage(0.1), 44);
    assert.equal(missesNeededForCoverage(0), null);
  });

  test('both live outlets are calendar-red (the old rule alone would alert on both)', () => {
    assert.equal(row('selective').status, 'red');
    assert.equal(row('broken').status, 'red');
  });

  test('selective outlet between reviews is coverage-explained and NOT actionable', () => {
    const r = row('selective');
    assert.ok(r.coverageRate > 0.1 && r.coverageRate < 0.2, `p=${r.coverageRate}`);
    assert.ok(r.missedOpenings < r.missesNeeded, `${r.missedOpenings} < ${r.missesNeeded}`);
    assert.equal(isCoverageExplained(r), true);
  });

  test('high-coverage outlet that stopped (extractor break) STILL alerts', () => {
    const r = row('broken');
    assert.ok(r.coverageRate > 0.8);
    assert.equal(isCoverageExplained(r), false);
    const { actionable } = getActionableOutletRows(report, redState(report), new Set());
    assert.deepEqual(actionable.map((a) => a.outletId), ['broken']);
  });

  test('long-dead outlet: no measurable coverage, quiet only via the dormant rule', () => {
    const r = row('legacy');
    assert.equal(r.coverageRate, null);
    assert.equal(isCoverageExplained(r), false);
    assert.equal(isQuietRow(r), true);
  });

  test('an outage never clears itself: p is anchored at the last review, not diluted by the silence', () => {
    // Mid-coverage outlet (every 3rd opening) stops after opening 9; judged ~280 days later.
    const mid = [...nyt, ...era('mid'), ...reviewsOf('mid', [0, 3, 6, 9])];
    const at = (n) => buildCadenceReport(mid, { ...outlets, mid: { tier: 2 } }, { marketOf, nowMs: Date.parse('2026-12-14') })
      .find((r) => r.outletId === 'mid');
    const r = at();
    assert.equal(r.status, 'red');
    assert.ok(r.coverageRate > 0.3, `p stays at pre-outage rate, got ${r.coverageRate}`);
    assert.equal(isCoverageExplained(r), false, `${r.missedOpenings} missed vs ${r.missesNeeded} needed`);
  });

  test('baselineKeysToWrite keeps an existing ack for a now-quiet pair, adds actionable, never adds unacked quiet', () => {
    const state = redState(report);
    const keys = baselineKeysToWrite(report, state, new Set(['selective::broadway']));
    assert.deepEqual(keys.sort(), ['broken::broadway', 'selective::broadway']);
    assert.deepEqual(baselineKeysToWrite(report, state, new Set()), ['broken::broadway']);
  });

  test('updateHeartbeatState: selective pair fires no ACTION, broken pair does', () => {
    const prev = redState(report);
    for (const k of Object.keys(prev)) prev[k] = { redStreak: 1 };
    const { newlyActionable } = updateHeartbeatState(prev, report, '2026-12-14');
    assert.deepEqual(newlyActionable.map((a) => a.outletId), ['broken']);
  });

  test('rows written before the coverage fields existed keep alerting (no silent suppression)', () => {
    assert.equal(isCoverageExplained({ status: 'red', silentDays: 60, thresholdDays: 45 }), false);
  });
});
