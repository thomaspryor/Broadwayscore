// BRO-5869: a fitted comparables constant goes live only with a recorded
// leave-one-out fit that met the adoption rule (>= 6 of 8 reported-% shows
// improved on the guessed cap, plus a lower recoupment-timing MAE).
// Re-run and re-record: node scripts/backtest-cap-comparables.js --fit [--type=musical] --record
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const cc = require('../../scripts/lib/cap-comparables');
const fit = require('../../scripts/lib/cap-comparables-fit');
const RECORD = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cap-comparables-fit.json'), 'utf8'));

const sides = (live, cand, tLive, tCand) => ({
  baseline: { reportedPct: Object.fromEntries(live.map((v, i) => [i, v])), timingMae: tLive },
  candidate: { reportedPct: Object.fromEntries(cand.map((v, i) => [i, v])), timingMae: tCand },
});

describe('adoptionDecision', () => {
  const base = [10, 10, 10, 10, 10, 10, 10, 10];
  it('adopts at 6 of 8 improved with a lower timing MAE', () => {
    assert.equal(fit.adoptionDecision(sides(base, [9, 9, 9, 9, 9, 9, 11, 11], 20, 19)).adopt, true);
  });
  it('refuses 5 of 8, a tie counting as not improved', () => {
    assert.equal(fit.adoptionDecision(sides(base, [9, 9, 9, 9, 9, 10, 11, 11], 20, 19)).adopt, false);
  });
  it('refuses 8 of 8 without a lower timing MAE', () => {
    assert.equal(fit.adoptionDecision(sides(base, base.map((v) => v - 1), 20, 20)).adopt, false);
    assert.equal(fit.adoptionDecision(sides(base, base.map((v) => v - 1), null, 10)).adopt, false);
  });
  it('refuses fewer than 8 reported-% shows, and keeps the 3/4 share for a larger set', () => {
    assert.equal(fit.adoptionDecision(sides(base.slice(0, 7), base.slice(0, 7).map((v) => v - 1), 20, 19)).adopt, false);
    const twelve = Array(12).fill(10);
    assert.equal(fit.adoptionDecision(sides(twelve, [...Array(8).fill(9), ...Array(4).fill(11)], 20, 19)).adopt, false);
    assert.equal(fit.adoptionDecision(sides(twelve, [...Array(9).fill(9), ...Array(3).fill(11)], 20, 19)).adopt, true);
  });
});

/** A scope's live constants may differ from the original only with a recorded fit that met the rule. */
function assertAdoptedByRecord(scope, liveParams) {
  if (fit.sameParams(liveParams, fit.ORIGINAL_CAP_PARAMS)) return;
  const rec = RECORD[scope];
  assert.ok(rec, `${scope}: live constants differ from the original but tests/fixtures/cap-comparables-fit.json has no "${scope}" fit`);
  assert.ok(fit.sameParams(rec.candidate.params, liveParams), `${scope}: live constants ${JSON.stringify(fit.normalise(liveParams))} are not the recorded fit's candidate ${JSON.stringify(rec.candidate.params)}`);
  assert.ok(fit.sameParams(rec.live.params, fit.ORIGINAL_CAP_PARAMS), `${scope}: the recorded fit was not scored against the original constants`);
  const recomputed = fit.adoptionDecision(sides(rec.reportedPct.map((r) => r.live), rec.reportedPct.map((r) => r.candidate), rec.live.timingAtRecoupMae, rec.candidate.timingAtRecoupMae));
  assert.equal(recomputed.adopt, true, `${scope}: the recorded fit does not meet the adoption rule (${recomputed.reason})`);
  assert.equal(rec.decision.adopt, true);
}

describe('live comparables constants', () => {
  it('the default constants are the original ones unless an "all" fit met the rule', () => {
    assertAdoptedByRecord('all', cc.LIVE_CAP_PARAMS);
  });
  it('every per-type override has a recorded fit for that type that met the rule', () => {
    for (const [type, params] of Object.entries(cc.LIVE_CAP_PARAMS_BY_TYPE)) assertAdoptedByRecord(type, params);
  });
  it('liveCapParams applies an override to its type only', () => {
    for (const type of Object.keys(cc.LIVE_CAP_PARAMS_BY_TYPE)) assert.equal(cc.liveCapParams(type), cc.LIVE_CAP_PARAMS_BY_TYPE[type]);
    assert.equal(cc.liveCapParams('play'), cc.LIVE_CAP_PARAMS);
    assert.equal(cc.liveCapParams(''), cc.LIVE_CAP_PARAMS);
  });
  it('a fit that did not meet the rule is not live', () => {
    for (const [scope, rec] of Object.entries(RECORD)) {
      if (rec.decision.adopt) continue;
      const live = scope === 'all' ? cc.LIVE_CAP_PARAMS : cc.liveCapParams(scope);
      if (!fit.sameParams(rec.candidate.params, fit.ORIGINAL_CAP_PARAMS)) assert.ok(!fit.sameParams(live, rec.candidate.params), `${scope}: a rejected candidate is live`);
    }
  });
  it('the season totals keep the plain median (estimateCapitalization ignores per-type overrides)', () => {
    const d = (year, capitalization) => ({ year, type: 'musical', isRevival: false, capitalization });
    assert.equal(cc.estimateCapitalization([d(2022, 10), d(2022, 20), d(2022, 30), d(2022, 40)], 2022, 'musical', false), 25);
  });
});
