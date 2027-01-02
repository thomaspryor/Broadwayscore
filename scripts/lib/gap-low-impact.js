'use strict';
/**
 * BRO-9446 R5 (owner answer A, 2026-12-16): an older CLOSED show's open text gaps stop
 * being chased when recovering their full text cannot change the score the site shows.
 *
 * No second formula: the bound is computed by the canonical scorer
 * (compute-critic-score.js via slim-critic-score.js, the same call that writes the slim
 * file's `cs`) on copies of the show's published reviews with the gap reviews' scores
 * and contentTier overridden. Recovery turns a gap review's contentTier to 'complete'
 * (confidence weight -> 1.0) and moves its score by up to D points (default: the full 0-100 range;
 * the R4 backtest's max observed drift was 59). Every combination of
 * {not recovered, recovered at score-D, recovered at score+D} per gap is bounded by
 * the extremes: for the maximum each gap is either unchanged or at +D, for the minimum
 * unchanged or at -D (the average is monotone in each score once weights are fixed),
 * so the 2^n subsets per side are enumerated exactly. A show parks only when the
 * rounded score is the same at both extremes as now.
 *
 * Parked only when ALL hold (anything else stays open):
 *   - the show is closureEligible (closed and settled: show-run-phase.js)
 *   - the gap's class is not protected (PROTECTED_GAP_CLASSES + URL_WRONG_PAGE)
 *   - the rows passed are EVERY open gap of the show (the caller refuses a filtered or sharded plan)
 *   - no gap has an Unknown byline (recovery could change the review's identity)
 *   - every open gap on the show matches a SCORED published review (a gap with no
 *     published match could ADD a review if recovered, so the show's gaps all stay open)
 *   - the show has a computed score, and at most MAX_GAPS_EXACT gaps (exact enumeration)
 * Derived every night from current data, never persisted: a new review, a score change
 * or a reopened show changes the answer the next night (reversible by construction).
 * On by default; GAP_LOW_IMPACT=0 turns it off.
 */
const { computeSlimCriticScore } = require('./slim-critic-score');
const { reviewIdentityKey } = require('./dedup-by-critic');
const { PROTECTED_GAP_CLASSES } = require('./gap-terminal');

// R4 backtest (2026-12-16, 1,508 recovered reviews re-scored after recovery):
// |drift| p50 3, p95 16, p99 28, max 59. The settled plan took D = max observed (59); the ship-check
// (Codex) pointed out a historical maximum is not a guarantee, so the bound is the full legal range:
// a recovered review may land anywhere in 0-100. At 59 the dry run already parked nothing, so this costs
// nothing today and makes "cannot change" categorical.
const OBSERVED_MAX_DRIFT = 59;
const DRIFT_BOUND = 100;
const MAX_GAPS_EXACT = 12;
const PARK_PROTECTED_CLASSES = Object.freeze([...PROTECTED_GAP_CLASSES, 'URL_WRONG_PAGE']);

// On since 2026-12-16 (owner A; dry-run count 0 reported on BRO-9446 first). Kill switch: GAP_LOW_IMPACT=0.
function enabled(env = process.env) { return env.GAP_LOW_IMPACT !== '0'; }

const clamp = (x) => Math.max(0, Math.min(100, x));

/** The score the show displays, from the canonical scorer; null when none. */
function displayedScore(show, reviews, outletRegistry) {
  const r = computeSlimCriticScore(show, reviews, outletRegistry);
  return r.scoreResult ? r.scoreResult.s : null;
}

/**
 * Extremes of the show's score over every recovery outcome of `gapIdx` (indexes into reviews).
 * @returns {{base:number|null, min:number|null, max:number|null}}
 */
function scoreBounds(show, reviews, gapIdx, outletRegistry, D = DRIFT_BOUND) {
  const base = displayedScore(show, reviews, outletRegistry);
  if (base == null || !gapIdx.length) return { base, min: base, max: base };
  if (gapIdx.length > MAX_GAPS_EXACT) return { base, min: null, max: null };
  let min = Infinity;
  let max = -Infinity;
  const n = gapIdx.length;
  for (let mask = 1; mask < (1 << n); mask++) {
    for (const dir of [-1, 1]) {
      const copy = reviews.slice();
      for (let j = 0; j < n; j++) {
        if (!(mask & (1 << j))) continue;
        const r = reviews[gapIdx[j]];
        copy[gapIdx[j]] = { ...r, contentTier: 'complete', assignedScore: clamp(r.assignedScore + dir * D) };
      }
      const s = displayedScore(show, copy, outletRegistry);
      if (s == null) return { base, min: null, max: null };
      if (s < min) min = s;
      if (s > max) max = s;
    }
  }
  return { base, min: Math.min(min, base), max: Math.max(max, base) };
}

/**
 * @param {Array<{reviewKey:string, showId:string, gapClass:string, closureEligible?:boolean, outletId?:string, outlet?:string, criticName?:string}>} rows  open gap rows
 * @param {{shows: Map<string, object>, reviewsByShow: Map<string, object[]>|Object, outletRegistry: object, D?: number}} ctx
 * @returns {{keys: Set<string>, byShow: Map<string, {parked:boolean, reason:string, base?:number|null, min?:number|null, max?:number|null}>}}
 */
function lowImpactKeys(rows, { shows, reviewsByShow, outletRegistry, D = DRIFT_BOUND }) {
  const byShowRows = new Map();
  for (const r of rows || []) {
    if (!byShowRows.has(r.showId)) byShowRows.set(r.showId, []);
    byShowRows.get(r.showId).push(r);
  }
  const getReviews = (id) => (reviewsByShow instanceof Map ? reviewsByShow.get(id) : reviewsByShow[id]) || [];
  const keys = new Set();
  const byShow = new Map();
  for (const [showId, gaps] of byShowRows) {
    const verdict = (parked, reason, extra = {}) => byShow.set(showId, { parked, reason, ...extra });
    const show = shows.get(showId);
    if (!show) { verdict(false, 'no_show'); continue; }
    if (gaps.some((g) => g.closureEligible !== true)) { verdict(false, 'not_closure_eligible'); continue; }
    // Protected gaps never park, but they count in the bound (they may be recovered too).
    if (gaps.every((g) => PARK_PROTECTED_CLASSES.includes(g.gapClass))) { verdict(false, 'protected_class'); continue; }
    const reviews = getReviews(showId);
    // Every published entry under the gap's critic identity (the scorer dedups them, keeping one).
    const idx = new Map();
    reviews.forEach((r, i) => { const k = reviewIdentityKey(r); if (!idx.has(k)) idx.set(k, []); idx.get(k).push(i); });
    const gapIdx = [];
    let unmatched = false;
    // A recovered text can fill in an "Unknown" byline, which changes the review's identity (dedup, outlet
    // share): outside what the bound models, so such a show stays open (ship-check).
    if (gaps.some((g) => !g.criticName || /^unknown$/i.test(String(g.criticName).trim()))) { verdict(false, 'unknown_byline'); continue; }
    for (const g of gaps) {
      const is = idx.get(reviewIdentityKey({ outletId: g.outletId, outlet: g.outlet, criticName: g.criticName })) || [];
      if (!is.length || is.some((i) => typeof reviews[i].assignedScore !== 'number')) { unmatched = true; break; }
      gapIdx.push(...is);
    }
    if (unmatched) { verdict(false, 'unmatched_gap'); continue; }
    const uniq = [...new Set(gapIdx)];
    const b = scoreBounds(show, reviews, uniq, outletRegistry, D);
    if (b.base == null) { verdict(false, 'no_score', b); continue; }
    if (b.min == null) { verdict(false, 'too_many_gaps', b); continue; }
    const r0 = Math.round(b.base);
    const parked = Math.round(b.min) === r0 && Math.round(b.max) === r0;
    verdict(parked, parked ? 'score_cannot_change' : 'score_could_change', b);
    if (parked) for (const g of gaps) if (!PARK_PROTECTED_CLASSES.includes(g.gapClass)) keys.add(g.reviewKey);
  }
  return { keys, byShow };
}

/**
 * Park the low-impact rows of a driver plan in place: lowImpact stamped, strategy and reselect dropped
 * (the execution gate: the live loop only runs rows with a strategy). Every other row gets lowImpact false.
 * @returns {number} rows parked
 */
function stampRows(rows, ctx) {
  const { keys } = lowImpactKeys(rows, ctx);
  for (const c of rows) {
    c.lowImpact = keys.has(c.reviewKey);
    if (c.lowImpact) { c.strategy = null; c.reselect = null; }
  }
  return keys.size;
}

/** Why a driver plan holds only part of the open gaps (so no show's bound is complete), or null. */
function planFilterReason(opts = {}) {
  if (opts.outlets) return 'outlets';
  if (opts.show) return 'show';
  if (opts.reviews) return 'review';
  if (opts.classes) return 'classes';
  if (opts.recentOnly) return 'recent-only';
  if (opts.historicOnly) return 'historic-only';
  if (opts.shard) return 'shard';
  return null;
}

module.exports = { planFilterReason, stampRows, OBSERVED_MAX_DRIFT, DRIFT_BOUND, MAX_GAPS_EXACT, PARK_PROTECTED_CLASSES, enabled, displayedScore, scoreBounds, lowImpactKeys };
