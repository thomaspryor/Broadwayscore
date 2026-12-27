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
  const current = { k: 1, capRef: 6e6 };
  const normal = { category: 'play', cost: 500000, defaultNut: 500000, capitalization: 9e6, eraFactor: 1 };
  const big = { ...normal, capitalization: 15e6, cost: 1250000 };
  it('uses a finite incumbent error and rejects a regression even when it beats the default', () => {
    const rows = Array.from({ length: 10 }, (_, i) => {
      const row = i < 8 ? normal : big;
      return { ...row, cost: row.cost * Math.exp(0.262) };
    });
    const fit = cp.fitGroup('play', rows);
    assert.ok(fit.defaultMae > 0.340);
    const worse = refit.decide('play', { ...fit, looMae: 0.340 }, current, rows);
    assert.strictEqual(worse.accept, false, worse.reason);
    assert.match(worse.reason, /10% worse/);
    assert.ok(Math.abs(refit.looMaeOf(current, rows) - 0.262) < 1e-10);
    assert.ok(refit.decide('play', { ...fit, looMae: 0.259 }, current, rows).accept);
  });
  it('applies the live threshold to each held-out play, including at the minimum sample size', () => {
    const small = { ...normal, capitalization: 6e6 };
    const rows = [...Array(6).fill(small), { ...normal, cost: 750000 }, big];
    const fit = cp.fitGroup('play', rows);
    assert.strictEqual(fit.looMae, 0.051); // Only the 1.5x play misses, by ln(1.5) / 8.
    assert.ok(refit.decide('play', fit, null, rows).accept, 'a valid first fit is still possible');
    assert.strictEqual(refit.looMaeOf(current, [{ ...normal, eraFactor: 0.75, cost: 1000000 }]), 0);
    // When only the held-out play has a different budget, its own cost cannot teach the slope.
    const isolated = cp.fitGroup('play', [...Array(7).fill(small), big]);
    assert.strictEqual(isolated.looMae, isolated.defaultMae);
    const stars = [...rows.slice(0, -1), { ...big, category: 'playStar' }];
    const starFit = cp.fitGroup('play', stars);
    assert.strictEqual(starFit.k, fit.k);
    assert.strictEqual(starFit.looMae, starFit.defaultMae);
    assert.strictEqual(refit.looMaeOf(current, [stars.at(-1)]), Math.log(2.5));
  });
  it('retains star plays in training and keeps musicals on their own default', () => {
    const star = { ...play, id: 'star', closingDate: '2025-07-01' };
    const musical = { ...play, id: 'musical', type: 'musical' };
    const data = { weeklyRunningCost: big.cost, costMethodology: 'industry-estimate', capitalization: big.capitalization };
    const rows = refit.costPriorRows([play, star, musical], { [play.id]: data, star: data, musical: data });
    assert.deepStrictEqual(rows.play.map(r => r.category), ['play', 'playStar']);
    assert.deepStrictEqual(rows.musical, []);
    assert.strictEqual(cp.fitGroup('musical', Array(8).fill({ ...normal, category: 'musical' })), null);
    assert.strictEqual(refit.looMaeOf(current, rows.play, 'musical'), null);
    assert.strictEqual(rows.play[0].defaultNut, rm.estimateWeeklyNut(play, {}, { eraIndex: true }));
    assert.strictEqual(rows.play[1].defaultNut, rm.estimateWeeklyNut(star, {}, { eraIndex: true }));
  });
  it('rounds only after multiplying and always counts an ineligible star at its default', () => {
    const row = { ...normal, capitalization: 12e6, rawDefaultNut: 499999.6, cost: 999999 };
    assert.strictEqual(refit.looMaeOf(current, [row]), 0);
    assert.strictEqual(refit.looMaeOf(current, [{ ...row, capitalization: 11999999 }]), Math.log(row.cost / row.defaultNut));
    assert.strictEqual(refit.looMaeOf(current, [{ ...row, category: 'playStar' }]), Math.log(row.cost / row.defaultNut));
    assert.strictEqual(refit.looMaeOf(current, [{ ...row, rawDefaultNut: 500000.9 }]), null);
  });
  it('rounds an exact half-thousand up before testing the held-out threshold', () => {
    const rows = [4000000, 5000000, 5500000, 6000500, 6500000, 7000000, 8000000, 12000000]
      .map(capitalization => ({ ...normal, capitalization, defaultNut: 425000, cost: Math.round(425000 * capitalization / 6000000) }));
    const fit = cp.fitGroup('play', rows);
    assert.equal(fit.looMae, fit.defaultMae);
    assert.equal(refit.decide('play', fit, current, rows).accept, false);
    assert.equal(cp.fitGroup('play', [...rows, rows[0]]).capRef, 6001000);
    assert.equal(cp.fitGroup('play', [...rows, rows[0], rows[3]]).capRef, 6001000);
  });
  it('distinguishes unreported or excluded costs from malformed sourced measurements', () => {
    const report = { weeklyRunningCost: 500000, costMethodology: 'industry-estimate', capitalization: 9e6 };
    const selected = changes => refit.costPriorRows([play], { [play.id]: { ...report, ...changes } }).play;
    for (const field of ['weeklyRunningCost', 'capitalization']) {
      const missing = { ...report };
      delete missing[field];
      assert.equal(refit.costPriorRows([play], { [play.id]: missing }).play.length, 0);
    }
    for (const changes of [{ weeklyRunningCost: null }, { capitalization: null }, { costMethodology: 'deep-research' },
      { capitalizationBasis: 'comparables', weeklyRunningCost: NaN }, { capitalizationBasis: 'maximum', capitalization: -5 }]) {
      assert.equal(selected(changes).length, 0);
    }
    const rows = [...Array(7).fill(normal), big];
    assert.ok(cp.fitGroup('play', rows));
    for (const changes of [{ capitalization: undefined }, { weeklyRunningCost: undefined },
      { weeklyRunningCost: '500000' }, { weeklyRunningCost: -5 }, { weeklyRunningCost: 0 },
      { capitalization: -5 }, { capitalization: '9000000' }, { capitalization: Infinity }]) {
      assert.equal(selected(changes).length, 1);
      assert.equal(cp.fitGroup('play', rows.concat(selected(changes))), null);
    }
  });
  it('rejects malformed records before cost row selection even outside the CLI', () => {
    for (const invalid of [null, [], 7, 'bad']) {
      assert.throws(() => refit.costPriorRows([play], { [play.id]: invalid }), /Invalid show or commercial record/);
      assert.throws(() => refit.costPriorRows([invalid], {}), /Invalid show or commercial record/);
      assert.equal(cp.eligibleCapSource(invalid), false);
    }
  });
  it('rejects a singular fit, zero-rounded reference and non-play or invalid training rows', () => {
    assert.equal(cp.fitGroup('play', Array(10).fill(normal)), null);
    const tiny = Array.from({ length: 8 }, (_, i) => ({ ...normal, capitalization: 400 + i }));
    assert.equal(cp.fitGroup('play', tiny), null);
    for (const change of [{ category: undefined }, { category: 'musical' }, { category: 'play-other' }, { rawDefaultNut: NaN },
      { category: 'special' }, { eraFactor: Number.MIN_VALUE }, { cost: Number.MIN_VALUE }]) {
      assert.equal(cp.fitGroup('play', [...Array(7).fill(normal), { ...big, ...change }]), null);
    }
  });
  it('refuses corrupt on-file values even when a first fit would be eligible', () => {
    const rows = [...Array(7).fill(normal), big];
    const fit = { ...current, looMae: 0, defaultMae: 0.1 };
    assert.ok(refit.decide('play', fit, undefined, rows).accept);
    assert.ok(refit.validCalibration({ costPrior: {}, grossMultiple: {} }));
    const empty = { costPrior: {}, grossMultiple: {} };
    for (const incomplete of [{}, { costPrior: {} }, { grossMultiple: {} }]) {
      assert.equal(refit.validCalibration(incomplete), false);
    }
    for (const value of [null, false, [], { costPrior: null }, { costPrior: { play: null } }, { fittedAt: 11 },
      { costPrior: JSON.parse('{"__proto__":{}}') }, { costPrior: Object.create({ play: current }) },
      { grossMultiple: Object.create({ musical: { a: 1, b: 0 } }) },
      { futureVersion: 2 }, { costPrior: { play: { ...current, extra: Infinity } } },
      { costPrior: { play: { ...current, k: null } } }, { grossMultiple: { play: { a: NaN, b: 2 } } },
      { costPrior: { play: { ...current, n: 0 } } }, { costPrior: { play: { ...current, looMae: null } } }]) {
      assert.equal(refit.validCalibration(value && typeof value === 'object' && !Array.isArray(value)
        ? { ...empty, ...value } : value), false);
    }
    for (const incumbent of [{}, { ...current, capRef: 0 }, { ...current, k: 1000 }, false]) {
      assert.equal(refit.looMaeOf(incumbent, rows), null);
      const d = refit.decide('play', fit, incumbent, rows);
      assert.equal(d.accept, false);
      assert.match(d.reason, /on file/);
    }
  });
  it('rejects missing, nonfinite or invalid inputs instead of silently using a default', () => {
    const rows = [...Array(7).fill(normal), big];
    const fit = { ...current, looMae: 0, defaultMae: 0.1 };
    for (const change of [{ cost: null }, { cost: Infinity }, { defaultNut: 0 }, { capitalization: NaN }, { eraFactor: undefined }]) {
      const invalid = [{ ...normal, ...change }, ...rows.slice(1)];
      assert.strictEqual(refit.decide('play', fit, current, invalid).accept, false);
      assert.strictEqual(refit.decide('play', cp.fitGroup('play', invalid), null, invalid).accept, false);
    }
    for (const change of [{ capRef: 0 }, { k: NaN }, { k: 1000 }]) {
      assert.strictEqual(refit.decide('play', fit, { ...current, ...change }, rows).accept, false);
      assert.strictEqual(refit.decide('play', { ...fit, ...change }, current, rows).accept, false);
    }
    for (const change of [{ looMae: null }, { looMae: -1 }, { looMae: NaN }, { defaultMae: Infinity }]) {
      assert.strictEqual(refit.decide('play', { ...fit, ...change }, current, rows).accept, false);
    }
    assert.strictEqual(refit.decide('play', fit, current, []).accept, false);
  });
  it('fits a slope that recovers a planted one', () => {
    // Include one budget above twice the held-out median so the prior can improve on the default.
    const rows = Array.from({ length: 20 }, (_, i) => {
      const cap = i === 19 ? 24e6 : 3e6 * (1 + i / 4);
      return { category: 'play', cost: 400000 * Math.pow(cap / 6e6, 0.4), defaultNut: 400000, capitalization: cap, eraFactor: 1 };
    });
    const fit = cp.fitGroup('play', rows);
    assert.ok(Math.abs(fit.k - 0.4) < 0.01, `k ${fit.k}`);
    assert.ok(fit.looMae < fit.defaultMae);
  });
  it('refuses a cost fit that does not beat the plain default', () => {
    const d = refit.decide('play', { k: 0.1, capRef: 6e6, looMae: 0.5, defaultMae: 0.4 }, null, Array(8).fill(big));
    assert.strictEqual(d.accept, false);
    assert.match(d.reason, /does not beat/);
  });
  it('refuses a curve refit that moves the one-year multiple more than 15%', () => {
    const rows = [{ multiple: 6, weeks: 52 }];
    const d = refit.decideCurve('musical', { a: -0.2, b: 0.526, sd: 0.1, looSd: 0.1 }, { a: -0.514, b: 0.526 }, rows);
    assert.strictEqual(d.accept, false);
    assert.match(d.reason, /52-week multiple/);
  });
  it('refuses a degenerate fit before a first or subsequent calibration can write nulls', () => {
    const rows = Array(12).fill({ weeks: 1, multiple: 2 });
    const fit = refit.fitCurve(rows);
    for (const current of [null, { a: 1, b: 1 }]) {
      assert.strictEqual(refit.decideCurve('play', fit, current, rows).accept, false);
    }
  });
  it('checks every curve fold and accepts a real zero error', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ weeks: i + 1, multiple: 1 }));
    assert.equal(refit.fitCurve(rows).looSd, 0);
    const singularFold = [...Array(11).fill(rows[3]), rows[4]];
    assert.equal(refit.fitCurve(singularFold), null);
    for (const field of ['multiple', 'weeks']) {
      for (const value of [null, -1, '20', 0, Infinity, NaN]) {
        assert.equal(refit.fitCurve([...rows, { ...rows[0], [field]: value }]), null);
      }
    }
    assert.equal(refit.fitCurve([...rows, null]), null);
    assert.equal(refit.fitCurve(rows.concat(Array(1))), null);
    const overflow = { a: 720, b: 0, sd: 0, looSd: 0 };
    assert.equal(refit.decideCurve('play', overflow, null, rows).accept, false);
  });
  it('does not accept a nonfinite prediction, uncertainty or reference curve', () => {
    const rows = [{ weeks: 52, multiple: 2 }];
    const good = { a: 0, b: 0.2, sd: 0.2, looSd: 0.2 };
    for (const key of ['a', 'b', 'sd', 'looSd']) {
      for (const value of [NaN, Infinity, null]) {
        assert.strictEqual(refit.decideCurve('play', { ...good, [key]: value }, null, rows).accept, false);
      }
    }
    assert.strictEqual(refit.decideCurve('play', good, { a: NaN, b: 0.2 }, rows, good).accept, false);
    assert.strictEqual(refit.decideCurve('play', good, { a: 0.05, b: 0.2 }, rows, { a: null, b: 0.2 }).accept, false);
    assert.strictEqual(refit.decideCurve('play', good, null, rows).accept, true);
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
