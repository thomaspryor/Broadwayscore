'use strict';

/**
 * cap-comparables-fit.js — the leave-one-out constant fit for the comparables
 * capitalization (BRO-5869, follow-up to BRO-5849 steps 4/5).
 *
 * The fit never looks at outcomes: a candidate set of constants
 * (LIVE_CAP_PARAMS shape) is scored by how close its leave-one-out guess lands
 * to each disclosed capitalization (median |ln(guess/actual)|). Only the
 * winner is then scored on outcomes against ORIGINAL_CAP_PARAMS, and it may
 * become a type's live constants (LIVE_CAP_PARAMS_BY_TYPE) only when it
 * meets ADOPTION_RULE: better on at least 6 of the 8 reported-% shows AND a
 * lower recoupment-timing MAE at the announcement. Each scope's fit is
 * recorded in tests/fixtures/cap-comparables-fit.json, and
 * tests/unit/cap-comparables-fit.test.mjs fails when a type's live constants
 * differ from the original ones without a recorded fit that met the rule.
 */

const { makeLeaveOneOutCapEstimator, isDisclosedCapitalization, disclosedPool, capEstimatorFromPool } = require('./cap-comparables');

/** The constants before any fit (BRO-5849). */
const ORIGINAL_CAP_PARAMS = Object.freeze({ windows: Object.freeze([2, 4]), minSample: 3, quantile: 0.5, growth: 0, splitRevival: true });

/** Adopt only with at least 6 of 8 (the same share of a larger set) reported-% shows improved, plus a lower timing MAE. */
const ADOPTION_RULE = Object.freeze({ minImproved: 6, reportedPctShows: 8 });
const neededImproved = (n) => Math.ceil((ADOPTION_RULE.minImproved / ADOPTION_RULE.reportedPctShows) * n - 1e-9);

/** The grid the fit searches. */
function candidateGrid() {
  const out = [];
  for (const windows of [[1, 3], [2, 4], [3, 5], [2, 6], [1, 2, 4]]) {
    for (const minSample of [3, 4, 5, 7]) {
      for (const quantile of [0.4, 0.5, 0.6]) {
        for (const growth of [0, 0.02, 0.04]) {
          for (const splitRevival of [true, false]) out.push({ windows, minSample, quantile, growth, splitRevival });
        }
      }
    }
  }
  return out;
}

const sameParams = (a, b) => JSON.stringify(normalise(a)) === JSON.stringify(normalise(b));
function normalise(p) {
  return { windows: [...p.windows], minSample: p.minSample, quantile: p.quantile, growth: p.growth, splitRevival: p.splitRevival !== false };
}

/**
 * The records a leave-one-out run holds out: disclosed capitalization, a
 * matching shows.json record (optionally one type).
 * @returns {Array<{ key: string, show: object, comm: object }>}
 */
function heldOutRecords(shows, commercial, { type = null } = {}) {
  const by = {};
  for (const s of shows) { if (s.slug) by[s.slug] = s; if (s.id) by[s.id] = s; }
  const out = [];
  for (const [key, comm] of Object.entries(commercial)) {
    const show = by[key] || by[comm.slug] || by[key.replace(/-\d{4}$/, '')];
    if (!show || !isDisclosedCapitalization(comm)) continue;
    if (type && !String(show.type || '').startsWith(type)) continue;
    out.push({ key, show, comm });
  }
  return out;
}

/** Leave-one-out estimate for one held-out record under params. */
function looEstimate(shows, commercial, rec, params = ORIGINAL_CAP_PARAMS) {
  return makeLeaveOneOutCapEstimator(shows, commercial, rec.comm, params)(rec.show, rec.comm);
}

/** Fit score: median |ln(guess/actual)| over the held-out records (lower is better), and coverage. */
function capFitScore(shows, commercial, records, params, pool = disclosedPool(shows, commercial)) {
  const errs = [];
  for (const rec of records) {
    // Same as looEstimate, without rebuilding the pool per record.
    const est = capEstimatorFromPool(pool.filter((d) => d.comm !== rec.comm), params)(rec.show, rec.comm);
    if (est && est.value > 0) errs.push(Math.abs(Math.log(est.value / rec.comm.capitalization)));
  }
  errs.sort((a, b) => a - b);
  return { n: errs.length, medianAbsLogError: errs.length ? errs[Math.floor(errs.length / 2)] : null };
}

/**
 * The fit: the grid candidate with the lowest median |ln| error, among those
 * that still estimate at least as many records as the original constants (a
 * candidate cannot win by declining the hard cases).
 */
function fitParams(shows, commercial, records, grid = candidateGrid()) {
  const pool = disclosedPool(shows, commercial);
  const live = capFitScore(shows, commercial, records, ORIGINAL_CAP_PARAMS, pool);
  let best = { params: normalise(ORIGINAL_CAP_PARAMS), ...live };
  for (const params of grid) {
    const s = capFitScore(shows, commercial, records, params, pool);
    if (s.n < live.n || s.medianAbsLogError === null) continue;
    if (s.medianAbsLogError < best.medianAbsLogError - 1e-9) best = { params: normalise(params), ...s };
  }
  return { live: { params: normalise(ORIGINAL_CAP_PARAMS), ...live }, best };
}

/**
 * The adoption rule. reportedPct: { slug: error } per side for the reported-%
 * shows; timingMae: recoupment-timing MAE at the announcement per side.
 * @returns {{ adopt: boolean, improved: number, of: number, timingImproved: boolean, reason: string }}
 */
function adoptionDecision({ baseline, candidate }) {
  const slugs = Object.keys(baseline.reportedPct).filter((s) => s in candidate.reportedPct);
  const improved = slugs.filter((s) => candidate.reportedPct[s] < baseline.reportedPct[s] - 1e-9).length;
  const timingImproved = Number.isFinite(candidate.timingMae) && Number.isFinite(baseline.timingMae) && candidate.timingMae < baseline.timingMae - 1e-9;
  const enoughShows = slugs.length >= ADOPTION_RULE.reportedPctShows;
  const need = neededImproved(slugs.length);
  const adopt = enoughShows && improved >= need && timingImproved;
  const reason = !enoughShows ? `only ${slugs.length} reported-% shows scored on both sides (rule needs ${ADOPTION_RULE.reportedPctShows})`
    : improved < need ? `improves ${improved} of ${slugs.length} reported-% shows (rule needs ${need})`
      : !timingImproved ? `timing MAE ${candidate.timingMae} not below ${baseline.timingMae}` : 'meets the rule';
  return { adopt, improved, of: slugs.length, timingImproved, reason };
}

module.exports = { ORIGINAL_CAP_PARAMS, ADOPTION_RULE, candidateGrid, sameParams, normalise, heldOutRecords, looEstimate, capFitScore, fitParams, adoptionDecision };
