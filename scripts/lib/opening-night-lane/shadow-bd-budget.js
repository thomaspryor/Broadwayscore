/**
 * Per-run Bright Data cap for the opening-night lane SHADOW (BRO-7285, Option B).
 *
 * The shadow polls aggregator pages every 2 min for 300 min. It is a non-exempt (bulk) caller, so it spends the same
 * daily web_unlocker2 pool the live poller needs, and the daily breaker tripped on 10 of 14 days (units 1761-2683 vs
 * ceiling 1750). brightdata-caps already enforces a per-run budget for bulk callers (BD_REQ_BUDGET, 0 = unlimited);
 * the shadow never set one. This gives it a default and leaves an explicit operator value alone. The ceiling, the
 * opening-night poller and the live lane are untouched.
 */
'use strict';

const DEFAULT_SHADOW_BD_BUDGET = 200;

/** Value to use for BD_REQ_BUDGET in the shadow process: the operator's positive value, else the default. */
function resolveShadowBdBudget(env = process.env) {
  const n = parseInt(env.BD_REQ_BUDGET, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SHADOW_BD_BUDGET;
}

/** Set BD_REQ_BUDGET on env (default process.env) and return the applied value. */
function applyShadowBdBudget(env = process.env) {
  const v = resolveShadowBdBudget(env);
  env.BD_REQ_BUDGET = String(v);
  return v;
}

module.exports = { DEFAULT_SHADOW_BD_BUDGET, resolveShadowBdBudget, applyShadowBdBudget };
