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
 * Bound (second opinion): the fixed gap holds for the first FIXED_GAP_MAX_STREAK
 * consecutive no-gain tries. Past that the row falls back to the legacy doubling
 * (which is at its 21-day cap by then), so a route that never produces clean
 * passes (BROWSER_SESSION is not tracked by route exhaustion; refused PAID_FETCH)
 * does not retry every 5 days forever. Paid spend per try is unchanged.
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
const FIXED_GAP_MAX_STREAK = 6;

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

module.exports = {
  settledRetryGapH, retryGapOpts, backoffBaseOverride,
  SETTLED_RETRY_GAP_H, SETTLED_UNREADABLE_COOLDOWN_H, FIXED_GAP_MAX_STREAK,
};
