'use strict';
/** Dependency-free on purpose: required by the morning digest via gap-recovery-nightly (BRO-8529). */

// Driver skip reasons that do not expire: a strategy turned off on measured
// yield, no url / no adapter for it, a stored url that names another show, or
// every url-finding method already run. Anything else (cooldown,
// browser_unavailable, no_serp_key, url_find_cooldown, ...) is waiting.
// adapter_nightly_off (BRO-8529) is a config switch like `disabled`: permanent until the
// adapter's flag flips, and routeFingerprint (adapter=name:manual) voids a record when it does.
// route_exhausted (BRO-8736, gap-route-exhaustion): tried K times cleanly on a historic show;
// a ROUTE_EXHAUSTION `since` bump re-opens it for one more pass.
// BRO-8736: the route-spent reasons below never expire on their own either, and were read as
// "waiting" here while gap-recovery-nightly kept its own separate list (EXHAUSTED_REASONS), so
// 1,000+ historic gaps sat "waiting on retry" forever:
//   abandoned / max_retries_reached (+ collector_*)  the fetch-lifecycle cap; only a reopen resets it
//   superseded_at_url / lost_loop_at_url              another writer's text stands at this url
//   subscriber_read_wrong_page                        a logged-in read proved the stored url is another page
//   free_copy_not_longer                              paid fetch would read the copy the free route already read
// no_paid_tier is NOT here: it is what a missing Bright Data token looks like (scraper.paidTierAvailable), a
// credential outage, not a spent route (ship-check). BRO-8949 (2026-12-23): paid_tier_host_skipped (token present,
// the host's domain config skips Bright Data) and no_free_tier (the host's config leaves no free tier; gap-strategy-table
// REFETCH_SPENT already reads it as spent) are settings, not timers: 267 historic reviews sat "waiting" on them forever.
// Complete-text proofs (identical_refetch_complete, corroborated_complete, subscriber_read_complete)
// are NOT here: gap-close-corroborated closes those, they must never reach the owner as unfindable.
const ROUTE_SPENT_SKIPS = Object.freeze(['abandoned', 'max_retries_reached', 'collector_abandoned', 'collector_max_retries_reached', 'superseded_at_url', 'lost_loop_at_url', 'subscriber_read_wrong_page', 'free_copy_not_longer', 'route_exhausted', 'no_free_tier', 'paid_tier_host_skipped']);
const PERMANENT_SKIPS = new RegExp(`^(?:disabled|disabled_recent|no_url|no_adapter|adapter_nightly_off|url_names_other_(?:show|venue)|url_find_exhausted|${ROUTE_SPENT_SKIPS.join('|')})$`);

/**
 * BRO-8529: the ONE answer to "is this open gap actionable?", shared by the nightly
 * counts (gap-recovery-nightly planCounts) and the backlog report. Pure.
 * A row is PARKED only when nothing can be tried and nothing is merely waiting:
 *   probably_complete  FALSE_TRUNCATION_SUSPECT (the stored text reads whole; a classifier fix, not a fetch)
 *   excluded           wrongShow/wrongProduction record (counted apart since BRO-7942)
 *   adapter_off        only a subscriber adapter switched off for the nightly is left
 *   recheck_recent     recent show, every route permanently spent (Plan A: never terminal; re-planned nightly)
 *   given_up_historic  historic show, every route permanently spent (closed nightly by the standing write-off once A/B/C evidence holds, BRO-9365)
 * Everything else is open: `actionable` (a strategy tonight), `waiting` (cooldown/backoff/
 * gate), `unrouted` (no strategy and no skip at all: an unknown class, never hidden).
 * @param {{strategy?:string|null, gapClass?:string, recency?:string|null, skipped?:Array<{strategy:string, reason:string}>}} row
 * @returns {{parked:boolean, disposition:string}}
 */
function openDisposition(row) {
  const r = row || {};
  const skips = Array.isArray(r.skipped) ? r.skipped : [];
  if (skips.some((k) => k.strategy === 'ANY' && k.reason === 'excluded_record')) return { parked: true, disposition: 'excluded' };
  // BRO-9446 R5 (owner A, 2026-12-16): the canonical scorer shows recovering this show's gaps cannot change its
  // displayed score (gap-low-impact.js). Derived each night, never stored: the planner drops the strategy.
  if (r.lowImpact === true) return { parked: true, disposition: 'parked_low_impact' };
  if (r.strategy) return { parked: false, disposition: 'actionable' }; // a scheduled route is never shown as parked
  if (r.gapClass === 'FALSE_TRUNCATION_SUSPECT') return { parked: true, disposition: 'probably_complete' };
  if (!skips.length) return { parked: false, disposition: 'unrouted' };
  // subscriber_outlet_paid_blind is not a timer: paid fetch is skipped because the login adapter is the route,
  // so with the adapter off and everything else spent the row is adapter_off, not waiting (ship-check).
  // Kept out of PERMANENT_SKIPS so terminal marking is unchanged.
  // route_exhausted_recheck (BRO-8736): a recent show's spent route, re-tried monthly; it is the
  // recheck_recent state, not a short wait.
  const blocking = (k) => !PERMANENT_SKIPS.test(String(k.reason || '')) && k.reason !== 'subscriber_outlet_paid_blind' && k.reason !== 'route_exhausted_recheck';
  if (skips.some(blocking)) return { parked: false, disposition: 'waiting' };
  if (skips.some((k) => k.reason === 'adapter_nightly_off')) return { parked: true, disposition: 'adapter_off' };
  // BRO-9446: an old show still running (or closed <90d, or unknown dates) is never written off, so it is
  // rechecked like a recent show, not offered for a write-off.
  return { parked: true, disposition: r.recency === 'historic' && r.closureEligible !== false ? 'given_up_historic' : 'recheck_recent' };
}

openDisposition.PARKED = new Set(['excluded', 'probably_complete', 'adapter_off', 'recheck_recent', 'given_up_historic', 'parked_low_impact']);

/**
 * BRO-9446 R6: the ONE owner-facing split of open gaps, read by the nightly row (gap-recovery-nightly
 * planCounts -> renderDigestLine) and the backlog page (gap-backlog-report summarize), so the two never
 * disagree. Pure.
 *   beingWorked  a route is left (tonight, or after a retry timer: `waiting` is the timer part)
 *   recheckRecent / awaitingOwner  every route spent (recent show: rechecked monthly; older: closed on evidence)
 *   parkedLowImpact  score cannot change (owner A 2026-12-16)
 *   parkedOther  probably complete, excluded record, adapter switched off
 * @param {Iterable<string|null|undefined>} dispositions  openDisposition(row).disposition per open gap (null = unknown, counted as being worked)
 */
function ownerSplit(dispositions) {
  const o = { open: 0, beingWorked: 0, waiting: 0, recheckRecent: 0, awaitingOwner: 0, parkedLowImpact: 0, parkedOther: 0 };
  for (const d of dispositions || []) {
    o.open++;
    if (d === 'recheck_recent') o.recheckRecent++;
    else if (d === 'given_up_historic') o.awaitingOwner++;
    else if (d === 'parked_low_impact') o.parkedLowImpact++;
    else if (d && openDisposition.PARKED.has(d)) o.parkedOther++;
    else { o.beingWorked++; if (d === 'waiting') o.waiting++; }
  }
  return o;
}

module.exports = { PERMANENT_SKIPS, ROUTE_SPENT_SKIPS, openDisposition, ownerSplit };
