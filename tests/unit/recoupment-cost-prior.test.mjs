// BRO-9398: the cost prior and the scheduled recalibration. A $29M play
// (Stranger Things: The First Shadow, insiders ~$1M/wk) read on a ~$425-510K
// plain-play default. Tests the real modules.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const rm = require('../../scripts/lib/recoupment-model');
const cp = require('../../scripts/lib/cost-prior');
const refit = require('../../scripts/refit-recoupment-calibration');

const play = { id: 'x-play', title: 'A Big Play', type: 'play', openingDate: '2025-04-22', venue: 'Marquis Theatre', status: 'open' };
const calib = { costPrior: { play: { k: 0.373, capRef: 6105000 } } };

describe('cost prior', () => {
  it('raises a big-budget plain play above its type default', () => {
    const comm = { capitalization: 29000000, capitalizationBasis: 'sold' };
    const base = rm.estimateWeeklyNut(play, comm, { eraIndex: true });
    const prior = rm.estimateWeeklyNut(play, comm, { eraIndex: true, costPrior: true });
    assert.strictEqual(rm.classifyShow(play), 'play');
    assert.ok(prior > base * 1.3, `prior ${prior} vs default ${base}`);
    assert.ok(prior <= base * cp.MAX_RATIO + 1);
  });
  it('is live for plays', () => {
    assert.strictEqual(rm.PLAY_LIVE_OPTS.costPrior, true);
    assert.ok(!rm.MUSICAL_LIVE_OPTS.costPrior);
  });
  it('leaves a normal-budget play on its default (only spectacle budgets move)', () => {
    // A lower guess made American Buffalo 2022 read recouped; a higher one moved Network 2018 off.
    for (const cap of [2e6, 6e6, 11e6]) assert.strictEqual(cp.costPriorNut({ category: 'play', defaultNut: 400000, capitalization: cap, calibration: calib }), null, String(cap));
    const big = cp.costPriorNut({ category: 'play', defaultNut: 400000, capitalization: 13e6, calibration: calib });
    assert.ok(big >= 400000 * Math.pow(2, 0.373) - 1, String(big));
  });
  it('leaves musicals, unsourced budgets and reported costs alone', () => {
    assert.strictEqual(cp.costPriorNut({ category: 'musical', defaultNut: 750000, capitalization: 30e6, calibration: calib }), null);
    const comm = { capitalization: 29000000 };
    const cases = [
      [{ ...comm, capitalizationBasis: 'comparables' }, play],
      [{ ...comm, capitalizationBasis: 'maximum' }, play],
      [{ ...comm, weeklyRunningCost: 1000000 }, play],
    ];
    for (const [c, s] of cases) assert.strictEqual(rm.estimateWeeklyNut(s, c, { costPrior: true }), rm.estimateWeeklyNut(s, c, {}));
  });
  it('deflates an older budget to today before comparing it', () => {
    const now = cp.costPriorNut({ category: 'play', defaultNut: 400000, capitalization: 15e6, eraFactor: 1, calibration: calib });
    const old = cp.costPriorNut({ category: 'play', defaultNut: 400000, capitalization: 15e6, eraFactor: 0.6, calibration: calib });
    assert.ok(now > 400000 && old > now, `${old} vs ${now}`);
  });
});

describe('refit guards', () => {
  it('fits a slope that recovers a planted one', () => {
    const rows = Array.from({ length: 20 }, (_, i) => { const cap = 3e6 * (1 + i / 4); return { cost: 400000 * Math.pow(cap / 6e6, 0.4), defaultNut: 400000, capitalization: cap, eraFactor: 1 }; });
    const fit = cp.fitGroup('play', rows);
    assert.ok(Math.abs(fit.k - 0.4) < 0.01, `k ${fit.k}`);
    assert.ok(fit.looMae < fit.defaultMae);
  });
  it('refuses a cost fit that does not beat the plain default', () => {
    const d = refit.decide('play', { k: 0.1, capRef: 6e6, looMae: 0.5, defaultMae: 0.4 }, null, []);
    assert.strictEqual(d.accept, false);
  });
  it('refuses a curve refit that moves the one-year multiple more than 15%', () => {
    const rows = [{ multiple: 6, weeks: 52 }];
    const d = refit.decideCurve('musical', { a: -0.2, b: 0.526, sd: 0.1 }, { a: -0.514, b: 0.526 }, rows);
    assert.strictEqual(d.accept, false);
    assert.match(d.reason, /52-week multiple/);
  });
  it('accepts a small curve refit that predicts new rows as well', () => {
    const cur = { a: -0.514, b: 0.526 };
    const noise = [0.05, -0.04, 0.03, -0.05, 0.02, -0.03];
    const rows = [];
    [10, 30, 52, 80, 120].forEach((w, i) => noise.forEach((e, j) => rows.push({ weeks: w + j, multiple: Math.exp(-0.47 + 0.526 * Math.log(w + j) + e * (i % 2 ? 1 : -1)) })));
    const fit = refit.fitCurve(rows);
    const d = refit.decideCurve('musical', fit, cur, rows);
    assert.strictEqual(d.accept, true, d.reason);
  });
  it('refuses a curve that fits its own rows but not new ones', () => {
    // Two clusters with a wild slope between them: in-sample fine, out-of-sample poor.
    const rows = [...Array.from({ length: 6 }, (_, i) => ({ weeks: 20 + i, multiple: Math.exp(-0.47 + 0.526 * Math.log(20) + (i % 2 ? 0.5 : -0.5)) })),
      ...Array.from({ length: 6 }, (_, i) => ({ weeks: 60 + i, multiple: Math.exp(-0.43 + 0.526 * Math.log(60) + (i % 2 ? 0.5 : -0.5)) }))];
    const fit = refit.fitCurve(rows);
    assert.ok(fit.looSd > fit.sd);
    const d = refit.decideCurve('musical', fit, { a: -0.47, b: 0.526 }, rows);
    assert.strictEqual(d.accept, false, d.reason);
  });
  it('caps total drift from the Dec 2026 fit across many small weekly steps', () => {
    const origin = rm.GROSS_MULTIPLE_FALLBACK.musical;
    const current = { a: origin.a + Math.log(1.25), b: origin.b };
    const fit = { a: current.a + Math.log(1.1), b: origin.b, sd: 0.1, looSd: 0.1 };
    const d = refit.decideCurve('musical', fit, current, [{ weeks: 52, multiple: 5 }]);
    assert.strictEqual(d.accept, false);
    assert.match(d.reason, /Dec 2026/);
  });
  it('the model reads a calibrated curve and falls back on a missing or malformed one', () => {
    const fb = rm.GROSS_MULTIPLE_FALLBACK.musical;
    assert.deepStrictEqual(rm.curveOf({ a: -0.4, b: 0.5, n: 40 }, fb), { a: -0.4, b: 0.5 });
    assert.deepStrictEqual(rm.curveOf(undefined, fb), fb);
    assert.deepStrictEqual(rm.curveOf({ a: 'x', b: 0.5 }, fb), fb);
    const file = cp.loadCalibration() || {};
    assert.deepStrictEqual(rm.GROSS_MULTIPLE.musical, rm.curveOf(file.grossMultiple?.musical, fb));
  });
});
