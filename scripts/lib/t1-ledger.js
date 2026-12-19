'use strict';

/**
 * t1-ledger.js — pure state machine + merge for the T1 coverage ledger
 * (data/audit/t1-coverage-ledger.json). SINGLE WRITER: audit-aggregator-gap.yml
 * only; commit-on-change (serialize is deterministic so unchanged data → byte-
 * identical output → no commit). See sprint-plan-t1-retrieval.md S2-T3.
 *
 * A cell is one (showId, outletId) the census expects but we do not have scored.
 * States:
 *   IN_FLIGHT          — missing, but the clock (max(openingDate, showCreatedAt),
 *                        refined by publishDate provenance in S2-T6) is <24h old:
 *                        reviews are still legitimately arriving.
 *   GAP                — missing ≥24h. Carries firstSeenAt (when we first logged
 *                        the gap) so age is derivable; the SLA burn-down list.
 *   NO_REVIEW_EXPECTED — registry evidence says the outlet does not review this
 *                        market (coverageExpectation:'none' / reviewsTheater:false).
 *   SUPPRESSED         — censused but unfetchable from CI (WSJ / New Yorker): stays
 *                        visible, never dispatchable, never counted as an SLA miss.
 *   CIRCUIT_OPEN       — (B2) would be a GAP, but lib/outlet-circuit-breaker.js has
 *                        tripped for this outlet: retrieval is systemically failing
 *                        across shows, so re-dispatching burns quota for nothing.
 *                        Same disposition as SUPPRESSED (visible, blocks `complete`,
 *                        never dispatchable) but LEARNED from ledger evidence rather
 *                        than hardcoded, and self-healing via the half-open probe.
 * Present-and-scored cells are NOT recorded (absence = covered).
 *
 * B2 (v2 reconciler plan) asked for richer semantics on top of that set —
 * "live / excluded(enum reason) / unactionable (CI_UNFETCHABLE, outlet-skips-show)
 * / in-flight (attempt count, backoff, SLA clock)". That lives in
 * classifyCellDetailed() below, which maps each state to a stable
 * {disposition, reason} pair plus the SLA clock and retry-eligibility. The plain
 * string-returning classifyCell() is UNCHANGED for its existing callers.
 */

const GRACE_HOURS = 24;

// Cell states, grouped by what the pipeline may DO with them (the B2 semantics).
// `actionable` is the only group dispatch/ACTION-email may act on; `waiting` is
// legitimately still arriving; `unactionable` is visible-but-hopeless — it blocks
// `complete` and counts against coverage %, but must never drive a fetch.
const CELL_DISPOSITION = {
  GAP: 'actionable',
  IN_FLIGHT: 'waiting',
  SUPPRESSED: 'unactionable',
  CIRCUIT_OPEN: 'unactionable',
  NO_REVIEW_EXPECTED: 'excluded',
};

// Human-readable reason per state — the "excluded(enum reason)" the plan asks for.
const CELL_REASON = {
  GAP: 'sla-breach',
  IN_FLIGHT: 'within-grace',
  SUPPRESSED: 'ci-unfetchable',
  CIRCUIT_OPEN: 'outlet-circuit-open',
  NO_REVIEW_EXPECTED: 'outlet-skips-market',
};

/** Is this state something the pipeline may spend a fetch/dispatch on? */
function isActionableState(state) {
  return CELL_DISPOSITION[state] === 'actionable';
}

/**
 * Tier gate for dispatch/severity/ledger decisions: only registered T1/T2
 * outlets count. Registry tiers are always numeric (1–4); an unregistered or
 * phantom outletId (undefined tier) is excluded, so census junk (e.g.
 * "buy-tickets-directly-from-the-theatre") can't drive dispatch or SLA cells.
 * Full censusMissing stays informational in the audit output — this predicate
 * scopes only what ACTS (dispatch triggers, major severity, ledger cells).
 * @param {object} outlets  outlet-registry map
 * @param {string} outletId
 * @returns {boolean}
 */
function isDispatchTierOutlet(outlets, outletId) {
  const t = outlets && outlets[outletId] && outlets[outletId].tier;
  return typeof t === 'number' && t <= 2;
}

/**
 * Canonical identity for an outlet id in dispatch/coverage decisions (BRO-2486).
 * review-census.js's censusVerdict treats 'timeout' and 'timeout-london' as one
 * logical outlet, so anything that COUNTS outlets (severity, breaker lookups,
 * the scoreboard denominator) must fold the '-london' spelling onto its base id.
 * Only folds when the base id is itself registered: 'south-london' or
 * 'visit-london' have no base outlet and stay as they are.
 * @param {object} outlets  outlet-registry map
 * @param {string} outletId
 * @returns {string}
 */
function canonicalTierId(outlets, outletId) {
  if (typeof outletId !== 'string' || !outletId.endsWith('-london')) return outletId;
  const base = outletId.slice(0, -'-london'.length);
  return outlets && outlets[base] ? base : outletId;
}

/**
 * Group outlet ids by canonicalTierId, keeping first-seen order (BRO-2486).
 * @param {object} outlets  outlet-registry map
 * @param {string[]} ids
 * @returns {Map<string, string[]>} canonical id -> the raw spellings present
 */
function groupByCanonicalTierId(outlets, ids) {
  const groups = new Map();
  for (const id of ids) {
    const canon = canonicalTierId(outlets, id);
    if (!groups.has(canon)) groups.set(canon, []);
    groups.get(canon).push(id);
  }
  return groups;
}

/**
 * Classify a single missing (show, outlet) cell. Pure.
 * @param {object} c
 *   { noReviewExpected:boolean, suppressed:boolean, clockAgeHours:number|null,
 *     circuitOpen?:boolean }
 *   circuitOpen (B2) is OPTIONAL: omitted → pre-B2 behavior, byte-for-byte.
 * @returns {'IN_FLIGHT'|'GAP'|'NO_REVIEW_EXPECTED'|'SUPPRESSED'|'CIRCUIT_OPEN'}
 */
function classifyCell(c) {
  if (c.noReviewExpected) return 'NO_REVIEW_EXPECTED';
  if (c.suppressed) return 'SUPPRESSED';
  // No measurable clock (missing/suspect date → S2-T6 unmeasurable) means we can't
  // claim the 24h grace has elapsed; treat as IN_FLIGHT so it never counts against
  // the SLA until a real clock exists.
  if (c.clockAgeHours == null) return 'IN_FLIGHT';
  if (c.clockAgeHours < GRACE_HOURS) return 'IN_FLIGHT';
  // Grace is spent, so this WOULD be a GAP. The breaker only ever converts a GAP
  // — never an IN_FLIGHT cell — because a brand-new show's outlet still has a real
  // chance of ingesting normally (the roundup may cite a fetchable URL), and
  // suppressing it during grace would hide the one window where a fix is cheap.
  if (c.circuitOpen) return 'CIRCUIT_OPEN';
  return 'GAP';
}

/**
 * The B2 rich form: same decision as classifyCell plus the semantics the v2 plan
 * asked for. Callers that need to branch on "may I act on this?" should read
 * `.actionable` rather than string-matching a growing state list.
 *
 * @param {object} c  same input as classifyCell, plus optional
 *   { attempts:number, nextEligibleAt:string|null } from the outlet breaker
 * @returns {{state, disposition, reason, actionable:boolean, slaClockHours:number|null,
 *            attempts:number, nextEligibleAt:string|null}}
 */
function classifyCellDetailed(c) {
  const state = classifyCell(c);
  return {
    state,
    disposition: CELL_DISPOSITION[state],
    reason: CELL_REASON[state],
    actionable: isActionableState(state),
    // The SLA clock keeps running even for unactionable cells — "NYT has been
    // missing 400h and we've stopped trying" is the honest report, and the
    // scoreboard needs the age to rank it.
    slaClockHours: c.clockAgeHours == null ? null : Math.round(c.clockAgeHours),
    attempts: Number.isFinite(c.attempts) ? c.attempts : 0,
    nextEligibleAt: c.nextEligibleAt || null,
  };
}

/**
 * Tier-scope a show's census-missing outlets into the dispatch/severity decision.
 * Pulled out of audit-opening-night-coverage.js's main() (adversarial ship-check
 * finding, BRO-89): `censusMissing` (the hard, roundup-named bucket) can contain
 * any number of T3 blogs or completely unregistered/phantom outletIds (a
 * mis-normalized critic name — see review-census.js's normalizeOutlet), and
 * counting those toward `dispatchable`/`severity` is exactly the dispatch-storm
 * bug: a show with 3 unscored T3 blogs and zero real T1/T2 gaps would re-fire a
 * FULL gather every run. Only registered T1/T2 outlets (isDispatchTierOutlet)
 * may drive a fetch or escalate severity; a phantom outletId (undefined tier)
 * is silently excluded, never thrown on — outlets[outletId] is a plain object
 * lookup that returns undefined for an unregistered id.
 * @param {object} p
 *   { censusMissing:string[], outlets:object, censusExtractorBroken?:boolean,
 *     isTripped:(outletId:string)=>boolean }
 *   isTripped is REQUIRED (not defaulted to "never tripped"): a caller wiring
 *   in a real breaker who forgets this argument would silently re-enable
 *   dispatch for every circuit-open outlet — exactly the storm B2 exists to
 *   prevent (adversarial ship-check finding, BRO-89). Tests without a breaker
 *   pass `() => false` explicitly.
 * @returns {{censusMissingT12:string[], circuitOpenIds:string[],
 *            censusMissingActionable:string[], dispatchable:boolean,
 *            severity:'major'|'minor'}}
 */
function computeDispatchDecision({ censusMissing, outlets, censusExtractorBroken = false, isTripped }) {
  // Enforce the contract the JSDoc above argues for. Without this the omission
  // is invisible on every show with zero T1/T2 census gaps (the filter callback
  // never runs) and throws `isTripped is not a function` only on the first show
  // that HAS one -- an uncaught throw inside main()'s per-show loop, so the
  // audit dies mid-run and the opening-night gap alert never fires, on exactly
  // the run where it mattered. Fail at the call, not at the first real gap.
  if (typeof isTripped !== 'function') {
    throw new TypeError('computeDispatchDecision: isTripped is required (pass () => false when there is no breaker)');
  }
  // Alias pairs ('timeout' + 'timeout-london') act as ONE outlet (BRO-2486).
  // censusMissingT12 / circuitOpenIds keep every raw spelling (they feed the
  // alert text, which derives the T3 list as censusMissing minus T12), but the
  // breaker check and the actionable list work per canonical group: a breaker
  // open on any spelling THIS SHOW is missing suppresses the group, and the
  // group counts once toward the >=3 major threshold, represented by its
  // first-seen spelling. Only present spellings are asked: 'timeout' is Time
  // Out New York, so its breaker must not pause a lone Time Out London miss
  // (BRO-5261 retro-review).
  const censusMissingT12 = censusMissing.filter((id) => isDispatchTierOutlet(outlets, id));
  const groups = groupByCanonicalTierId(outlets, censusMissingT12);
  const circuitOpenIds = [];
  const censusMissingActionable = [];
  for (const ids of groups.values()) {
    if (ids.some((id) => isTripped(id))) circuitOpenIds.push(...ids);
    else censusMissingActionable.push(ids[0]);
  }
  const dispatchable = censusMissingActionable.length > 0;
  const severity = (censusMissingActionable.length >= 3 || censusExtractorBroken) ? 'major' : 'minor';
  return { censusMissingT12, circuitOpenIds, censusMissingActionable, dispatchable, severity };
}

/**
 * BRO-2487: re-check dispatchable gaps against a breaker read just before dispatch.
 * An outlet counts as tripped when EITHER the snapshot or the fresh breaker has it
 * open, so a fresher-but-looser read can never re-open dispatch. Only gaps carrying
 * a raw `censusMissing` list are re-judged; anything else (floor breaches) passes.
 *
 * @returns {{kept:Array<object>, dropped:Array<{showId:string, circuitOpenIds:string[]}>}}
 */
function refilterDispatchable(gaps, outlets, isTrippedNow) {
  const kept = [];
  const dropped = [];
  for (const g of gaps) {
    if (!g || !Array.isArray(g.censusMissing)) { kept.push(g); continue; }
    const d = computeDispatchDecision({ censusMissing: g.censusMissing, outlets, isTripped: isTrippedNow });
    if (d.dispatchable) kept.push(g);
    else dropped.push({ showId: g.showId, circuitOpenIds: d.circuitOpenIds });
  }
  return { kept, dropped };
}

/**
 * Merge freshly-observed cells with the prior ledger, preserving each gap's
 * immutable firstSeenAt so consecutive runs on unchanged data produce identical
 * output. New cells get firstSeenAt = nowIso; cells no longer present are dropped.
 *
 * @param {object} prev   previous ledger object (or {})
 * @param {Array<object>} freshShows
 *   [{ showId, title, market, openingDate, cells:[{ outletId, state, url }] }]
 * @param {string} nowIso ISO timestamp for NEW cells only
 * @returns {object} ledger { shows: { [showId]: { ...meta, cells: { [outletId]: {state, firstSeenAt, url} } } } }
 */
function mergeLedger(prev, freshShows, nowIso) {
  const prevShows = (prev && prev.shows) || {};
  const out = {};
  for (const s of freshShows) {
    if (!s.cells || s.cells.length === 0) continue;
    const prevCells = (prevShows[s.showId] && prevShows[s.showId].cells) || {};
    const cells = {};
    for (const cell of s.cells) {
      const was = prevCells[cell.outletId];
      cells[cell.outletId] = {
        state: cell.state,
        // firstSeenAt is the gap's birth: preserved across runs, set once.
        firstSeenAt: (was && was.firstSeenAt) || nowIso,
        ...(cell.url ? { url: cell.url } : {}),
      };
    }
    out[s.showId] = {
      title: s.title,
      market: s.market,
      openingDate: s.openingDate || null,
      cells,
    };
  }
  return { shows: out };
}

// Recursively sort object keys so JSON.stringify is byte-stable regardless of
// insertion order (the commit-on-change contract). Arrays keep their order.
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

/** Deterministic serialization — identical input → identical bytes. */
function serializeLedger(ledger) {
  return JSON.stringify(sortDeep(ledger), null, 2) + '\n';
}

module.exports = {
  classifyCell, classifyCellDetailed, isActionableState,
  mergeLedger, serializeLedger, isDispatchTierOutlet, computeDispatchDecision, refilterDispatchable, canonicalTierId, groupByCanonicalTierId,
  GRACE_HOURS, CELL_DISPOSITION, CELL_REASON,
};
