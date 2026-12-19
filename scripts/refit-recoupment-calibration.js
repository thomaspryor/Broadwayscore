#!/usr/bin/env node
'use strict';
/**
 * Refit the recoupment model's data-fitted constants from the current data
 * (BRO-9398). Tom (Dec 15 2026): "As new data comes in it needs to
 * automatically help calibrate our model."
 *
 * It refits two things:
 *  1. The gross-multiple curve (lib/recoupment-model.js GROSS_MULTIPLE): at
 *     the week a show recouped, cumulative gross / capitalization against
 *     weeks played, on every reported recoupment the timing backtest scores.
 *     Each new recoupment adds a row.
 *  2. The cost prior (lib/cost-prior.js): how a sourced capitalization scales
 *     the guessed weekly cost, on every show with a reported weekly cost.
 *
 * Guard: a group's new fit is written only when its leave-one-out error beats
 * the plain type default and is no more than 10% worse than the fit on file
 * scored on the SAME rows (so one bad new figure cannot swing the model). The
 * scheduled run then runs the recoupment timing backtest against main with
 * --strict and throws the refit away if any group got worse.
 *
 * Usage: node scripts/refit-recoupment-calibration.js [--write] [--json]
 * Output is aggregate only (n, error, constants): commercial.json is private.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('./lib/cost-prior');
const rm = require('./lib/recoupment-model');

const args = process.argv.slice(2);
if (require('./lib/cli-help').hasHelpFlag(args)) { console.log('Usage: node scripts/refit-recoupment-calibration.js [--write] [--json]'); process.exit(0); }
const WRITE = args.includes('--write');
const DATA = path.join(__dirname, '..', 'data');
const dataFile = (f) => (fs.existsSync(path.join(DATA, f)) ? path.join(DATA, f) : path.join(os.homedir(), 'broadway-scorecard-data', f));
const load = (f) => JSON.parse(fs.readFileSync(dataFile(f), 'utf8'));
const MAX_WORSE = 1.10;
const { REPORTED_COST_METHODOLOGIES } = require('./lib/waltz-cost-gap-fill');
const FIT_COST_METHODOLOGIES = new Set([...REPORTED_COST_METHODOLOGIES, 'industry-estimate']);

/** Rows for the cost prior fit, by group. Exported for tests. */
function costPriorRows(shows, commercial) {
  const by = {};
  for (const s of shows) {
    if (s.id) by[s.id] = s;
    if (s.slug && (!by[s.slug] || (s.openingDate || '') > (by[s.slug].openingDate || ''))) by[s.slug] = s;
  }
  const out = { musical: [], play: [] };
  for (const [key, c] of Object.entries(commercial)) {
    // Reported or industry figures only: an AI-research cost (deep-research)
    // or a Reddit estimate is a guess, and a guess must not steer other shows.
    if (!(c.weeklyRunningCost > 0) || !FIT_COST_METHODOLOGIES.has(c.costMethodology) || !cp.hasSourcedCap(c)) continue;
    const show = by[key] || by[c.slug] || by[key.replace(/-\d{4}$/, '')];
    if (!show || show.type === 'special') continue;
    // All plays, star plays included: how cost scales with budget is a
    // property of plays at large (8 plain plays alone are too few to fit).
    const group = cp.groupOf(rm.classifyShow(show));
    if (!group) continue;
    // The default the live model would use with no cost on file, prior off.
    const noCost = { ...c, weeklyRunningCost: null, costHistory: undefined };
    const defaultNut = rm.estimateWeeklyNut(show, noCost, group === 'play' ? { eraIndex: true } : {});
    if (!(defaultNut > 0)) continue;
    out[group].push({ cost: c.weeklyRunningCost, defaultNut, capitalization: c.capitalization, eraFactor: rm.eraDeflator(show.openingDate, { eraIndex: true }) });
  }
  return out;
}

function looMaeOf(constants, rows) {
  if (!constants) return null;
  const errs = rows.map((r) => Math.abs(Math.log(r.cost / cp.costPriorNut({ category: 'musical', defaultNut: r.defaultNut, capitalization: r.capitalization, eraFactor: r.eraFactor, calibration: { costPrior: { musical: constants } } }))));
  return errs.reduce((s, v) => s + v, 0) / errs.length;
}

/**
 * (multiple, weeks) at each reported recoupment, by group, read from the live
 * model's own gross-multiple anchor at the end of the announcement window.
 */
function grossMultipleRows(shows, commercial, lookup) {
  const { timingTruth, modelAt, hideRecoupment, historyCoverage } = require('./lib/recoupment-timing');
  const { MIN_COVERAGE } = require('./lib/recoupment-timing-report');
  const guard = require('./lib/model-display-guard');
  const libs = require('./lib/recoupment-timing-report').libsFrom(path.join(__dirname, 'lib'));
  const by = {};
  for (const s of shows) { if (s.slug) by[s.slug] = s; if (s.id) by[s.id] = s; }
  const out = { musical: [], play: [] };
  for (const [key, raw] of Object.entries(commercial)) {
    if (raw.recouped !== true) continue;
    const show = by[key] || by[raw.slug] || by[key.replace(/-\d{4}$/, '')];
    if (!show) continue;
    const t = timingTruth(raw, show);
    if (!t || t.truthClass !== 'reported') continue;
    const cp0 = t.checkpoints.find((c) => c.label === 'at-recoup');
    if (!cp0) continue;
    const group = cp.groupOf(rm.classifyShow(show));
    if (!group) continue;
    // The timing backtest's own eligibility: no grosses from an earlier
    // production under the same key, and at least 75% of played weeks on file.
    const cov = historyCoverage(lookup.getWeeklyData(show.slug || show.id, show.id), show, cp0.to);
    const played = guard.playedWeeks(show, new Date(cp0.to));
    if (cov.before > 0 || !(played > 0) || cov.own / played < MIN_COVERAGE) continue;
    const { result } = modelAt(libs, show, hideRecoupment(raw), lookup, cp0.to);
    const g = result && result.grossMultipleAnchor;
    if (!g || !(g.multiple > 0) || !(g.weeks > 0)) continue;
    out[group].push({ multiple: g.multiple, weeks: g.weeks });
  }
  return out;
}

function olsCurve(rows) {
  const xs = rows.map((r) => Math.log(r.weeks)); const ys = rows.map((r) => Math.log(r.multiple));
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const mx = mean(xs); const my = mean(ys);
  const b = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  return { a: my - b * mx, b };
}
function fitCurve(rows) {
  if (rows.length < 12) return null;
  const { a, b } = olsCurve(rows);
  // Out of sample: each row scored by the curve fit without it. An in-sample
  // sd can never lose to another curve on the same rows, so it guards nothing.
  const loo = rows.map((r, i) => { const c = olsCurve(rows.filter((_, j) => j !== i)); return Math.log(r.multiple) - (c.a + c.b * Math.log(r.weeks)); });
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return { a: r3(a), b: r3(b), n: rows.length, sd: r3(curveSd({ a, b }, rows)), looSd: r3(Math.sqrt(loo.reduce((s, v) => s + v * v, 0) / loo.length)) };
}
function curveSd(c, rows) {
  const res = rows.map((r) => Math.log(r.multiple) - (c.a + c.b * Math.log(r.weeks)));
  return Math.sqrt(res.reduce((s, v) => s + v * v, 0) / res.length);
}
const at52 = (c) => c.a + c.b * Math.log(52);
// A refit may move the curve's value at a year of play by at most 15% from
// the curve on file, and at most 30% from the Dec 2026 fit (the model's
// fallback constants), so weekly steps cannot compound into a runaway.
const MAX_CURVE_SHIFT = 0.15;
const MAX_TOTAL_SHIFT = 0.30;
function decideCurve(group, fit, current, rows, origin = rm.GROSS_MULTIPLE_FALLBACK?.[group]) {
  if (!fit) return { group, accept: false, reason: `too few recoupments (${rows.length})` };
  if (!current) return { group, accept: true, reason: `first fit, sd ${fit.sd}` };
  const shift = Math.abs(at52(fit) - at52(current));
  if (shift > Math.log(1 + MAX_CURVE_SHIFT)) return { group, accept: false, reason: `moves the 52-week multiple by ${Math.round(100 * (Math.exp(shift) - 1))}% (limit ${100 * MAX_CURVE_SHIFT}%)` };
  if (origin && Math.abs(at52(fit) - at52(origin)) > Math.log(1 + MAX_TOTAL_SHIFT)) return { group, accept: false, reason: `would move the 52-week multiple over ${100 * MAX_TOTAL_SHIFT}% from the Dec 2026 fit` };
  if (shift < Math.log(1.01)) return { group, accept: false, reason: `under 1% change at 52 weeks` };
  const onFile = curveSd(current, rows);
  if (fit.looSd > onFile * 1.05) return { group, accept: false, reason: `out-of-sample sd ${fit.looSd} is over 5% worse than the curve on file (${onFile.toFixed(3)})` };
  return { group, accept: true, reason: `out-of-sample sd ${fit.looSd} vs ${onFile.toFixed(3)} on file, 52-week multiple ${Math.exp(at52(fit)).toFixed(2)}x` };
}

/** Decide, per group, whether the new fit replaces the one on file. */
function decide(group, fit, current, rows) {
  if (!fit) return { group, accept: false, reason: `too few rows (${rows.length})` };
  if (!(fit.looMae < fit.defaultMae)) return { group, accept: false, reason: `leave-one-out ${fit.looMae} does not beat the type default ${fit.defaultMae}` };
  // The fit on file scored in-sample on today's rows: a lenient bar for the
  // old constants, so a new fit that is not clearly worse goes through.
  const onFile = looMaeOf(current, rows);
  if (onFile != null && fit.looMae > onFile * MAX_WORSE) return { group, accept: false, reason: `leave-one-out ${fit.looMae} is over 10% worse than the fit on file (${onFile.toFixed(3)})` };
  return { group, accept: true, reason: `leave-one-out ${fit.looMae} vs type default ${fit.defaultMae}${onFile != null ? `, on file ${onFile.toFixed(3)}` : ''}` };
}

function main() {
  const shows = Object.values(load('shows.json').shows);
  const commercial = load('commercial.json').shows;
  const current = cp.loadCalibration() || {};
  const next = { ...current, costPrior: { ...(current.costPrior || {}) }, grossMultiple: { ...(current.grossMultiple || {}) } };
  const decisions = [];
  const { makeGrossesLookup } = require('./lib/grosses-lookup');
  const lookup = makeGrossesLookup(load('grosses.json'), load('grosses-history.json'));
  const gmRows = grossMultipleRows(shows, commercial, lookup);
  for (const group of ['musical', 'play']) {
    // The curve on file is what the model runs on today (calibrated or fallback).
    const onFile = current.grossMultiple?.[group] || rm.GROSS_MULTIPLE[group];
    const fit = fitCurve(gmRows[group]);
    const d = decideCurve(group, fit, onFile, gmRows[group]);
    decisions.push({ kind: 'gross multiple', ...d, n: gmRows[group].length, fit });
    if (d.accept) next.grossMultiple[group] = fit;
  }
  const rows = costPriorRows(shows, commercial);
  // Plays only: the model applies the prior to plain plays (see estimateWeeklyNut).
  for (const group of ['play']) {
    const fit = cp.fitGroup(group, rows[group]);
    const d = decide(group, fit, current.costPrior && current.costPrior[group], rows[group]);
    decisions.push({ kind: 'cost prior', ...d, n: rows[group].length, fit });
    if (d.accept) next.costPrior[group] = fit;
  }
  const strip = (o) => JSON.stringify({ costPrior: o.costPrior || {}, grossMultiple: o.grossMultiple || {} });
  const changed = strip(next) !== strip(current);
  if (changed) next.fittedAt = new Date().toISOString().slice(0, 10);
  if (args.includes('--json')) console.log(JSON.stringify({ decisions, changed }, null, 2));
  else for (const d of decisions) console.log(`${d.kind} ${d.group}: n=${d.n} ${d.accept ? 'ACCEPT' : 'KEEP'} (${d.reason})`);
  if (WRITE && changed) {
    fs.writeFileSync(cp.CALIBRATION_PATH, JSON.stringify(next, null, 2) + '\n');
    console.log(`wrote ${path.relative(process.cwd(), cp.CALIBRATION_PATH)}`);
  } else if (!changed) console.log('no change');
}

if (require.main === module) main();
module.exports = { costPriorRows, decide, looMaeOf, grossMultipleRows, fitCurve, decideCurve, curveSd, MAX_CURVE_SHIFT, MAX_TOTAL_SHIFT };
