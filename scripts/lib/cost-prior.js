'use strict';
/**
 * Cost prior (BRO-9398, Dec 2026): a better guess at a show's weekly running
 * cost when none is on file, fitted on the shows that do have one.
 *
 * The type default (estimateWeeklyNut) treats a $29M play like a $5M play,
 * so spectacles and star plays read far too cheap (Stranger Things: default
 * ~$425K/wk, insiders say ~$1M). Capitalization carries that scale, fitted
 * on reported costs with a sourced capitalization (see fitGroup).
 * Constants live in data/recoupment-calibration.json and are refit on a
 * schedule by scripts/refit-recoupment-calibration.js (with a backtest guard).
 */
const fs = require('fs');
const path = require('path');

// bundledDataPath: also right when the Next build bundles this file (BRO-9568).
const CALIBRATION_PATH = require('./bundled-data-path').bundledDataPath(path.join(__dirname, '..', '..', 'data', 'recoupment-calibration.json'), path.join(process.cwd(), 'data', 'recoupment-calibration.json'));
// The prior may raise the type default by at most MAX_RATIO, so a stray
// capitalization (a typo) cannot make a nonsense cost. It never lowers it
// (MIN_RATIO 1): see estimateWeeklyNut for the backtest that set this.
const MAX_RATIO = 2.5;
const MIN_RATIO = 1;
const UNSOURCED_CAP_BASES = ['comparables', 'maximum'];
// Only a budget at least twice the typical play's (in today's dollars) is a
// spectacle signal. Below that the budget says little about the weekly cost:
// raising Network 2018 ($7.8M, a Bryan Cranston run the star rule misses)
// moved its reading at recoupment from 83% to 77% on the timing backtest.
const SPECTACLE_CAP_MULTIPLE = 2;

let cached;
function loadCalibration(file = CALIBRATION_PATH) {
  if (file === CALIBRATION_PATH && cached !== undefined) return cached;
  let out = null;
  try { out = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { out = null; }
  if (file === CALIBRATION_PATH) cached = out;
  return out;
}

function groupOf(category) {
  if (/^musical/.test(category)) return 'musical';
  if (/^play/.test(category)) return 'play';
  return null;
}

/** True when the capitalization is a sourced figure the prior may use. */
function hasSourcedCap(commercial) {
  return !!commercial && commercial.capitalization > 0 && eligibleCapSource(commercial);
}

// Separate eligibility from numerical validity. A bad value from an eligible
// source must fail a refit instead of quietly disappearing from the sample.
function eligibleCapSource(commercial) {
  if (!commercial || typeof commercial !== 'object' || Array.isArray(commercial)) return false;
  if (UNSOURCED_CAP_BASES.includes(commercial.capitalizationBasis)) return false;
  // A Form D offering ceiling with no basis tag still reads as one from its source wording.
  return !require('./public-source-text').isMaximumCapitalization(commercial);
}

/**
 * The prior nut, or null when it does not apply (no fitted group, no sourced
 * capitalization). The type default keeps its level (it is calibrated to
 * recoupment outcomes, and reported costs run about 12% above it because they
 * are all-in figures); capitalization only scales it, relative to the group's
 * typical budget in today's dollars: nut = default x (cap / era / capRef)^k.
 * eraFactor is the show's cost-index deflator (1 for a current show).
 */
function costPriorNut({ category, defaultNut, capitalization, eraFactor = 1, calibration }) {
  const g = groupOf(category);
  const c = calibration && calibration.costPrior && calibration.costPrior[g];
  if (!g || !c || !(capitalization > 0) || !(defaultNut > 0) || !(eraFactor > 0) || !(c.capRef > 0)) return null;
  const capRatio = capitalization / eraFactor / c.capRef;
  if (capRatio < SPECTACLE_CAP_MULTIPLE) return null;
  const ratio = Math.pow(capRatio, c.k);
  if (!Number.isFinite(ratio)) return null;
  return defaultNut * Math.min(Math.max(ratio, MIN_RATIO), MAX_RATIO);
}

// ---- fitting (used by the refit script and tests) ----
const positive = (value) => Number.isFinite(value) && value > 0;
function validRow(row) {
  if (!row || !['play', 'playStar'].includes(row.category) ||
      ![row.cost, row.defaultNut, row.capitalization, row.eraFactor].every(positive)) return false;
  if ('rawDefaultNut' in row && (!positive(row.rawDefaultNut) || Math.round(row.rawDefaultNut) !== row.defaultNut)) return false;
  return positive(row.capitalization / row.eraFactor) && positive(row.cost / row.defaultNut);
}

// Train on the entire group, but score the prediction estimateWeeklyNut would
// use with the reported cost hidden. A missing adjustment is only a valid
// default for an ineligible category or a budget below the live threshold.
function costPriorLogError(group, row, constants) {
  if (group !== 'play' || !validRow(row) || !positive(constants?.capRef) || !Number.isFinite(constants.k)) return NaN;
  const { category, cost, defaultNut, rawDefaultNut = defaultNut, capitalization, eraFactor } = row;
  const capRatio = capitalization / eraFactor / constants.capRef;
  if (!positive(capRatio)) return NaN;
  const predicted = category === 'play' && capRatio >= SPECTACLE_CAP_MULTIPLE
    ? costPriorNut({ category, defaultNut: rawDefaultNut, capitalization, eraFactor, calibration: { costPrior: { [group]: constants } } })
    : defaultNut;
  const dollars = Math.round(predicted);
  if (!positive(dollars) || !positive(cost / dollars)) return NaN;
  return Math.abs(Math.log(cost / dollars));
}

/**
 * Fit one group. rows: [{category, cost, defaultNut, capitalization, eraFactor}].
 * Slope k of ln(cost/default) on ln(cap/era), the intercept dropped (see
 * costPriorNut). Returns the constants plus leave-one-out error of the prior
 * and of the plain default (mean |ln(actual/guess)|, both carrying the same
 * all-in bias), so a refit can refuse one that is not better.
 */
function fitGroup(group, rows) {
  if (group !== 'play' || !Array.isArray(rows) || rows.length < 8 || ![...rows].every(validRow)) return null;
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const budgets = rows.map(r => r.capitalization / r.eraFactor);
  const xs = budgets.map(Math.log);
  const ys = rows.map((r) => Math.log(r.cost / r.defaultNut));
  if (new Set(xs).size < 2) return null;
  function slope(X, Y) {
    // If the only different budget was held out, score its unadjusted
    // default. That fold still counts and cannot learn from its own cost.
    if (new Set(X).size < 2) return 0;
    const mx = mean(X); const my = mean(Y);
    const den = X.reduce((s, x) => s + (x - mx) ** 2, 0);
    if (!positive(den)) return NaN;
    return X.reduce((s, x, i) => s + (x - mx) * (Y[i] - my), 0) / den;
  }
  function reference(values) {
    // The log-space midpoint is the geometric mean. Do not take a lone
    // middle value through exp(log(x)): a half-thousand can round down,
    // changing which plays cross the 2x threshold.
    const sorted = [...values].sort((p, q) => p - q);
    const low = sorted[Math.floor((sorted.length - 1) / 2)];
    const high = sorted[Math.floor(sorted.length / 2)];
    return Math.round((low === high ? low : Math.sqrt(low * high)) / 1000) * 1000;
  }
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const fit = { k: r3(slope(xs, ys)), capRef: reference(budgets) };
  if (!rows.every(row => Number.isFinite(costPriorLogError(group, row, fit)))) return null;
  const loo = rows.map((row, i) => {
    const training = (_, j) => j !== i;
    return costPriorLogError(group, row, {
      k: r3(slope(xs.filter(training), ys.filter(training))),
      capRef: reference(budgets.filter(training)),
    });
  });
  if (!loo.every(Number.isFinite)) return null;
  return { ...fit, n: rows.length, looMae: r3(mean(loo)), defaultMae: r3(mean(ys.map(Math.abs))) };
}

module.exports = { CALIBRATION_PATH, MAX_RATIO, MIN_RATIO, SPECTACLE_CAP_MULTIPLE, loadCalibration, costPriorNut, hasSourcedCap, eligibleCapSource, groupOf, fitGroup, costPriorLogError };
