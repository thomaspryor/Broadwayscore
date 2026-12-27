/**
 * BRO-8829 class guard: how often does the weekly census-recall alarm fire when
 * nothing is broken, and does it still catch what is?
 *
 * "Coverage: SERP census recall" was filed five times in 30 days. Each card
 * tuned one threshold against the newest case; nobody measured the alarm. Drawn
 * from 25 real shows (measured 2026-12-25, links reduced to numbers), the old
 * rules warned in 11% of healthy runs, nearly always on one query slot in one
 * 5-show sample. Any change to the detector has to keep both numbers here.
 * Run: node --test scripts/lib/census-recall-false-alarm.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { detectRecallRegression, outranksSameDayEntry, summarizeRun, RECALL_METHOD } = require('./census-recall.js');
const SHOWS = require('./__fixtures__/census-recall/shows-2026-12-25.json');

/** Seeded generator: the same weeks every time. */
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** One weekly run over 5 shows drawn from the pool; arms starting with `broken` find nothing. */
function weeklyRun(rand, week, broken = null) {
  const pool = [...SHOWS];
  const shows = Array.from({ length: 5 }, (_, i) => {
    const s = pool.splice(Math.floor(rand() * pool.length), 1)[0];
    const arms = Object.entries(s.arms).map(([arm, urls]) => ({
      arm, ok: true, raw: 9, urls: broken && arm.startsWith(broken) ? [] : urls.map((n) => `u${i}/${n}`),
    }));
    return {
      showId: `s${i}`, market: s.market, sampleState: 'measured', arms, newFromNaive: [],
      counts: { truth: new Set(arms.flatMap((a) => a.urls)).size, onDisk: s.arms.onDisk.length },
    };
  });
  return summarizeRun({ generatedAt: new Date(Date.UTC(2027, 0, 1 + 7 * week)).toISOString(), naivePages: 2, shows });
}
const alarms = (ledger) => detectRecallRegression(ledger).verdict === 'regressed';

test('healthy weeks: the alarm fires in at most 3% of runs', () => {
  const rand = rng(1);
  let runs = 0; let fired = 0;
  for (let year = 0; year < 200; year++) {
    const ledger = [];
    for (let w = 0; w < 14; w++) {
      ledger.push(weeklyRun(rand, w));
      if (w >= 6) { runs++; if (alarms(ledger)) fired++; }
    }
  }
  assert.ok(fired / runs <= 0.03, `${fired} of ${runs} healthy runs raised the alarm`);
});

for (const [broken, withinRuns] of [['naive', 1], ['scoped', 1], ['onDisk', 1], ['scoped-q0', 4], ['scoped-q1', 4], ['naive-p0', 4]]) {
  test(`${broken} finding nothing is caught within ${withinRuns} run(s), at least 9 times in 10`, () => {
    const rand = rng(1);
    let caught = 0;
    for (let i = 0; i < 100; i++) {
      const ledger = Array.from({ length: 14 }, (_, w) => weeklyRun(rand, w));
      let hit = false;
      for (let k = 0; k < withinRuns; k++) { ledger.push(weeklyRun(rand, 14 + k, broken)); hit = hit || alarms(ledger); }
      if (hit) caught++;
    }
    assert.ok(caught >= 90, `caught ${caught} of 100`);
  });
}

const week = (n, arms, extra = {}) => ({
  date: `2027-0${1 + Math.floor(n / 28)}-${String(1 + (n % 28)).padStart(2, '0')}`, method: RECALL_METHOD, shows: 5, truthUrls: 50,
  families: { scoped: 0.4 }, familyYield: { scoped: 4 }, arms, armYield: {}, combinedRecall: 0.95, ...extra,
});

test('a query slot no sampled show supports is not a dead slot', () => {
  const ledger = Array.from({ length: 6 }, (_, n) => week(n, { 'scoped-q0': 0.3, 'scoped-q2': 0.2 }));
  assert.equal(detectRecallRegression([...ledger, week(6, { 'scoped-q0': 0.3 })]).verdict, 'ok');
  const gone = detectRecallRegression([...ledger, week(6, { 'scoped-q2': 0.2 })]);
  assert.equal(gone.verdict, 'regressed', 'the primary query is asked for every show');
});

test('an optional slot that enough sampled shows support but nobody asked is reported', () => {
  const ledger = Array.from({ length: 6 }, (_, n) => week(n, { 'scoped-q0': 0.3, 'scoped-q1': 0.2 }));
  const next = (able) => detectRecallRegression([...ledger, week(6, { 'scoped-q0': 0.3 }, { slotSupport: { 'scoped-q1': able } })]);
  assert.equal(next(5).regressions[0].rule, 'not-asked');
  assert.equal(next(1).verdict, 'ok');
});

test('summarizeRun counts the shows that could support each optional slot', () => {
  const show = (hasVenue, hasPeople) => ({ showId: 'x', sampleState: 'measured', counts: { truth: 1, onDisk: 0 }, arms: [], supports: { hasVenue, hasPeople } });
  const e = summarizeRun({ generatedAt: '2027-01-04T12:00:00Z', shows: [show(true, true), show(true, false), show(false, false)] });
  assert.deepEqual(e.slotSupport, { 'scoped-q1': 2, 'scoped-q2': 1 });
});

test('a slot that fails every other run is still reported', () => {
  const ledger = Array.from({ length: 8 }, (_, n) => week(n, { 'scoped-q0': 0.4 }));
  const verdicts = [0, 0.4, 0].map((v, k) => { ledger.push(week(8 + k, { 'scoped-q0': v })); return detectRecallRegression(ledger).verdict; });
  assert.deepEqual(verdicts, ['ok', 'ok', 'regressed']);
});

test('three empty runs count only when the slot was asked for enough shows', () => {
  const empty = (n, asked) => week(n, { 'scoped-q1': 0 }, { armQueries: { 'scoped-q1': asked } });
  const ledger = Array.from({ length: 6 }, (_, n) => week(n, { 'scoped-q1': 0.08 }));
  assert.equal(detectRecallRegression([...ledger, empty(6, 5), empty(7, 5), empty(8, 5)]).regressions[0].rule, 'silent-slot');
  assert.equal(detectRecallRegression([...ledger, empty(6, 5), empty(7, 5), empty(8, 1)]).verdict, 'ok');
});

test('runs that could not measure a slot do not make a silent streak', () => {
  const ledger = Array.from({ length: 4 }, (_, n) => week(n, { 'scoped-q1': 0.08 }));
  const zero = (n, extra) => week(n, { 'scoped-q1': 0 }, extra);
  assert.equal(detectRecallRegression([...ledger, zero(4, { unavailableArms: ['scoped-q1'] }), zero(5, { unavailableArms: ['scoped-q1'] }), zero(6)]).verdict, 'ok');
  assert.equal(detectRecallRegression([...ledger, zero(4), zero(5), zero(6)]).verdict, 'regressed');
});

test('runs counted another way, or that could not measure an arm, are no baseline for it', () => {
  const old = Array.from({ length: 6 }, (_, n) => week(n, {}, { method: undefined, families: { scoped: 0.9 }, familyYield: { scoped: 9 } }));
  assert.equal(detectRecallRegression([...old, week(6, {})]).verdict, 'blind');
  const good = Array.from({ length: 4 }, (_, n) => week(n, {}));
  const unmeasured = Array.from({ length: 5 }, (_, n) => week(4 + n, {}, { families: { scoped: null }, familyYield: { scoped: null } }));
  const dead = week(9, {}, { families: { scoped: 0 }, familyYield: { scoped: 0 } });
  assert.equal(detectRecallRegression([...good, ...unmeasured]).verdict !== 'regressed', true, 'null is "not measured", not a collapse');
  assert.equal(detectRecallRegression([...good, ...unmeasured, dead]).verdict, 'regressed', 'the baseline before the gap still stands');
});

test('the provider starting to hide links is not a search regression; a real drop after it is', () => {
  const at = (n, scoped, hidden) => week(n, {}, { families: { scoped }, familyYield: { scoped: scoped * 10 }, hiddenResults: { raw: 100, hidden, matched: 0, unknown: 0 } });
  const ledger = Array.from({ length: 8 }, (_, n) => at(n, 0.5, 1));
  for (let n = 8; n < 14; n++) {
    ledger.push(at(n, 0.2, 60));
    const r = detectRecallRegression(ledger);
    assert.notEqual(r.verdict, 'regressed', r.reason);
    if (n === 8) assert.match(r.reason, /provider now hides most links/);
  }
  ledger.push(at(14, 0, 60));
  assert.equal(detectRecallRegression(ledger).verdict, 'regressed');
});

test('a same-day row counted the current way beats a bigger old-method one', () => {
  const now = week(0, {}, { truthUrls: 34 });
  const old = week(0, {}, { truthUrls: 104, method: undefined });
  assert.equal(outranksSameDayEntry(now, old), true);
  assert.equal(outranksSameDayEntry(old, now), false);
});

test('a regression names how much of the answer came back without a link', () => {
  const ledger = Array.from({ length: 6 }, (_, n) => week(n, {}, { hiddenResults: { raw: 200, hidden: 120, matched: 30, unknown: 9 } }));
  const r = detectRecallRegression([...ledger, week(6, {}, {
    families: { scoped: 0 }, familyYield: { scoped: 0 }, hiddenResults: { raw: 200, hidden: 150, matched: 2, unknown: 9 },
  })]);
  assert.match(r.reason, /150 of 200 results without their address, 2 recognised and 9 reading as reviews we do not hold/);
});
