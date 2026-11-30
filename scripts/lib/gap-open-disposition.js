'use strict';
/** Dependency-free on purpose: required by the morning digest via gap-recovery-nightly (BRO-8529). */

// Driver skip reasons that do not expire: a strategy turned off on measured
// yield, no url / no adapter for it, a stored url that names another show, or
// every url-finding method already run. Anything else (cooldown,
// browser_unavailable, no_serp_key, url_find_cooldown, ...) is waiting.
// adapter_nightly_off (BRO-8529) is a config switch like `disabled`: permanent until the
// adapter's flag flips, and routeFingerprint (adapter=name:manual) voids a record when it does.
const PERMANENT_SKIPS = /^(?:disabled|disabled_recent|no_url|no_adapter|adapter_nightly_off|url_names_other_(?:show|venue)|url_find_exhausted)$/;

/**
 * BRO-8529: the ONE answer to "is this open gap actionable?", shared by the nightly
 * counts (gap-recovery-nightly planCounts) and the backlog report. Pure.
 * A row is PARKED only when nothing can be tried and nothing is merely waiting:
 *   probably_complete  FALSE_TRUNCATION_SUSPECT (the stored text reads whole; a classifier fix, not a fetch)
 *   excluded           wrongShow/wrongProduction record (counted apart since BRO-7942)
 *   adapter_off        only a subscriber adapter switched off for the nightly is left
 *   recheck_recent     recent show, every route permanently spent (Plan A: never terminal; re-planned nightly)
 *   given_up_historic  historic show, every route permanently spent (owner terminal batch material)
 * Everything else is open: `actionable` (a strategy tonight), `waiting` (cooldown/backoff/
 * gate), `unrouted` (no strategy and no skip at all: an unknown class, never hidden).
 * @param {{strategy?:string|null, gapClass?:string, recency?:string|null, skipped?:Array<{strategy:string, reason:string}>}} row
 * @returns {{parked:boolean, disposition:string}}
 */
function openDisposition(row) {
  const r = row || {};
  const skips = Array.isArray(r.skipped) ? r.skipped : [];
  if (skips.some((k) => k.strategy === 'ANY' && k.reason === 'excluded_record')) return { parked: true, disposition: 'excluded' };
  if (r.strategy) return { parked: false, disposition: 'actionable' }; // a scheduled route is never shown as parked
  if (r.gapClass === 'FALSE_TRUNCATION_SUSPECT') return { parked: true, disposition: 'probably_complete' };
  if (!skips.length) return { parked: false, disposition: 'unrouted' };
  // subscriber_outlet_paid_blind is not a timer: paid fetch is skipped because the login adapter is the route,
  // so with the adapter off and everything else spent the row is adapter_off, not waiting (ship-check).
  // Kept out of PERMANENT_SKIPS so terminal marking is unchanged.
  const blocking = (k) => !PERMANENT_SKIPS.test(String(k.reason || '')) && k.reason !== 'subscriber_outlet_paid_blind';
  if (skips.some(blocking)) return { parked: false, disposition: 'waiting' };
  if (skips.some((k) => k.reason === 'adapter_nightly_off')) return { parked: true, disposition: 'adapter_off' };
  return { parked: true, disposition: r.recency === 'historic' ? 'given_up_historic' : 'recheck_recent' };
}

openDisposition.PARKED = new Set(['excluded', 'probably_complete', 'adapter_off', 'recheck_recent', 'given_up_historic']);

module.exports = { PERMANENT_SKIPS, openDisposition };
