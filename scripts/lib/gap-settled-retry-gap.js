/**
 * gap-settled-retry-gap.js — BRO-9487: short fixed retry gaps for older closed shows.
 *
 * Owner decision A (2026-12-16): on a closure-eligible show (closed and settled,
 * show-run-phase.js), a gap route that found nothing is retried after a FIXED gap
 * instead of the exponential backoff (36h doubling, 21-day cap, gap-plan-order.js):
 *   ARCHIVE, REFETCH_FREE                    36h
 *   URL_FIND, PAID_FETCH, BROWSER_SESSION    120h (5 days), incl. the URL_FIND
 *                                            "found but unreadable" cooldown (7d -> 5d)
 * Evidence (attempts.jsonl, card): no retry hit-rate benefit past ~5 days; the old
 * doubling took an older review 4-6 weeks to reach the standing write-off.
 *
 * The first two URL_FIND / PAID_FETCH retries now wait 120h where the doubling gave
 * 36h / 72h: deliberate (owner's "fixed 5 days"; the card's hit rates are higher at
 * 2-5d than under 2d: URL_FIND 1.5% vs 0.7%, PAID_FETCH 6.7% vs 1.3%).
 *
 * No streak bound. Most routes have their own try ceiling: the fetch strategies stop at
 * review-guards.shouldRetryFetch max_retries_reached / abandoned (via
 * gap-recovery-ledger.strategyEligibility); URL_FIND at URL_FIND_MAX_COMPLETE_PASSES or
 * route exhaustion. A URL_FIND row whose passes keep finding a link it cannot read (or
 * never complete) has no ceiling: it retried every 21 days before and every 5 days now.
 * Nightly spend stays capped per run (GAP_URL_FIND_MAX_PER_RUN paid slots, Bright Data
 * budgets): more eligible rows change which rows fill the slots, not how many are bought.
 * (A first draft fell back to doubling after 6 no-gain tries; the dry run showed most
 * waiting settled URL_FIND rows are past 6, so that bound undid the owner's decision.)
 *
 * Running / recent / unsettled shows (closureEligible !== true) keep the backoff.
 * An explicit GAP_BACKOFF_BASE_H (gap-url-find-sweep.js shardEnv sets it) keeps the
 * legacy doubling for every row: the operator's pacing wins. Same truthy-number test
 * as the driver. Kill switch: GAP_SETTLED_FIXED_GAP_DISABLED=1.
 */
'use strict';

const SETTLED_RETRY_GAP_H = Object.freeze({
  ARCHIVE: 36,
  REFETCH_FREE: 36,
  URL_FIND: 120,
  PAID_FETCH: 120,
  BROWSER_SESSION: 120,
});
const SETTLED_UNREADABLE_COOLDOWN_H = 120;

/** Fixed retry gap (hours) for a strategy on a settled show, or null (no fixed gap). */
function settledRetryGapH(strategy) {
  return Object.prototype.hasOwnProperty.call(SETTLED_RETRY_GAP_H, strategy) ? SETTLED_RETRY_GAP_H[strategy] : null;
}

/** The driver's backoff override test (gap-recovery-driver.js): a truthy number. */
function backoffBaseOverride(env = process.env) {
  return Number(env.GAP_BACKOFF_BASE_H) || undefined;
}

/**
 * Retry-gap options for one (row, strategy).
 * @param {{closureEligible?: boolean, strategy: string, env?: object}} o
 * @returns {{fixedGapH: number|null, unreadableCooldownH: number|null, reason: string}}
 */
function retryGapOpts({ closureEligible, strategy, env = process.env } = {}) {
  const none = (reason) => ({ fixedGapH: null, unreadableCooldownH: null, reason });
  if (env.GAP_SETTLED_FIXED_GAP_DISABLED === '1') return none('disabled');
  if (closureEligible !== true) return none('not_closure_eligible');
  if (backoffBaseOverride(env)) return none('backoff_base_override');
  const fixedGapH = settledRetryGapH(strategy);
  if (fixedGapH == null) return none('strategy_not_listed');
  return { fixedGapH, unreadableCooldownH: strategy === 'URL_FIND' ? SETTLED_UNREADABLE_COOLDOWN_H : null, reason: 'settled_fixed_gap' };
}

/**
 * The env strategyEligibility / fetchCooldownOverride read (gap-recovery-ledger.js). On a
 * settled row whose route has a fixed gap, the ledger's per-review fetch cooldown
 * (retryAfter: 30 days for closedOld, review-guards FETCH_COOLDOWN_MS) would hold the row
 * long past 36h / 5 days, so the existing BRO-9259 override (GAP_FETCH_COOLDOWN_OVERRIDE=1:
 * skip the time cooldown, keep max_retries_reached / abandoned) is switched on for it; the
 * fixed gap in backoffGate is then the only time spacing. Every other row: env unchanged.
 */
function fetchCooldownEnv({ closureEligible, strategy, env = process.env } = {}) {
  if (retryGapOpts({ closureEligible, strategy, env }).fixedGapH == null) return env;
  return { ...env, GAP_FETCH_COOLDOWN_OVERRIDE: '1' };
}

module.exports = {
  settledRetryGapH, retryGapOpts, backoffBaseOverride, fetchCooldownEnv,
  SETTLED_RETRY_GAP_H, SETTLED_UNREADABLE_COOLDOWN_H,
};
