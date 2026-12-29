'use strict';
/**
 * gap-terminal.js — the ONE definition of "this review's full text cannot be
 * recovered" (BRO-7171 Stage 4, zero-gap plan terminal state).
 *
 * A terminal review is still scored and published at its excerpt / stub
 * weight: terminal only stops the gap engine and the collector from retrying
 * it, and stops the gap metric from counting it as open. Nothing here drops a
 * review.
 *
 * Record (on the review file, PROTECTED in review-write-guard):
 *   textUnrecoverable: {
 *     reason,          one of TERMINAL_REASONS
 *     decidedAt,       ISO time
 *     decidedBy,       'gap-terminal-auto' | 'owner'
 *     approvedBy,      owner reply quote (required unless the reason is AUTO)
 *     evidence[],      non-empty, human-readable proof lines
 *     urlAtDecision,   the file's url when decided (null for no-url files)
 *     policyVersion,   TERMINAL_POLICY_VERSION
 *   }
 * The record is valid only while the file still carries urlAtDecision; a url
 * change also clears it (url-change-invariant URL_DERIVED_FIELDS). Clearing it
 * by hand needs `textUnrecoverableClearReason` (write-guard breadcrumb).
 *
 * Policy (owner standard: no gaps; recent shows never written off):
 *   - shows opened within 730 days are NEVER terminal, whoever decides;
 *   - AUTO reasons need no approval but need their evidence:
 *       OUTLET_DEFUNCT  the outlet's domain no longer resolves (DNS) AND the
 *                       Wayback Machine has no capture of the review url
 *       NEVER_ONLINE    print-only outlet (registry accessModel 'print')
 *   - every other reason needs the owner's approval (approvedBy).
 */

const TERMINAL_POLICY_VERSION = 1;
const AUTO_REASONS = Object.freeze(['OUTLET_DEFUNCT', 'NEVER_ONLINE']);
const OWNER_REASONS = Object.freeze(['PAYWALL_NO_ACCESS', 'URL_DEAD_NO_ARCHIVE', 'NOT_FINDABLE']);
const TERMINAL_REASONS = Object.freeze([...AUTO_REASONS, ...OWNER_REASONS]);
// BRO-8949: the owner's standing answer for group C (2026-12-03, BRO-8739: "find better sources AND close reviews
// that can't be found"). The nightly applies it (gap-terminal.js --apply-standing) to reviews that are still group C
// under tonight's evidence (groups A and B too since BRO-9365), so closures stop waiting on a per-batch reply (terminal stayed 0 for every night through
// 12-07). BRO-9365: on 2026-12-14 the owner answered "A" (write off older-show reviews where every method
// failed), so the paywalled (A) and dead-link (B) groups are standing too; no owner batch is left to ask.
// Reversible: gap-terminal.js --clear.
// Most write-offs one standing run may make; more means a rule changed, and the run refuses (ship-check).
const STANDING_MAX_PER_RUN = 300;
// BRO-9198: the cap refuses a whole group and the pool only grows, so once over it nothing in that group closes until
// someone inspects it. 2026-12-23 the tried-to-the-end tally (BRO-8949) put group C over 300 and it was refused every
// night after. An inspected spike goes here: bounded by `max` and `until`, so the next one still refuses. Inspected
// 2026-12-29 with the driver's own plan over the full ledger: 317 rows in group C, every one tried on 2 or more
// separate days (median 9), none a protected class, all under route-exhaustion policy v7.
const STANDING_INSPECTED = Object.freeze([
  Object.freeze({ group: 'NOT_FINDABLE', max: 450, until: '2027-01-12T00:00:00Z', why: 'BRO-9198: 317 inspected 2026-12-29 after the BRO-8949 tally' }),
]);
/** The per-run cap of one standing group: the default, raised while an inspected allowance is in date. Pure. */
function standingCapFor(group, { cap = STANDING_MAX_PER_RUN, now = Date.now(), inspected = STANDING_INSPECTED } = {}) {
  return inspected.filter((a) => a.group === group && now < Date.parse(a.until)).reduce((m, a) => Math.max(m, a.max), cap);
}
// BRO-9446: gap classes never written off: the record is our fetch/classifier problem, not proof
// the text is gone. saved_error_page (a subclass) and unregistered outlets are vetoed separately in groupTerminalCandidates.
const PROTECTED_GAP_CLASSES = Object.freeze(['GARBAGE_PAGE', 'NEVER_FETCHED', 'BLOCKED', 'DEFERRED', 'UNCLASSIFIED']);
/** BRO-9365: the owner groups an owner batch still asks about (standing groups are never re-asked). Pure. */
function ownerBatchGroups(groupNames) { return groupNames.filter((g) => !STANDING_APPROVAL.groups.includes(g)); }
/**
 * BRO-9365: which standing groups one run may write. The cap is per group, so a spike in one group (a rule or DNS
 * shift) is refused on its own and never blocks the others. Pure.
 * @param {Record<string, any[]>} ownerGroups group -> qualifying items
 * @param {number|((group:string)=>number)} cap one cap for all, or a cap per group (standingCapFor)
 * @returns {{apply: string[], refused: Array<{group:string, count:number, cap:number}>}}
 */
function standingPlan(ownerGroups, cap) {
  const apply = []; const refused = [];
  for (const g of STANDING_APPROVAL.groups) {
    const n = (ownerGroups[g] || []).length;
    if (!n) continue;
    const max = typeof cap === 'function' ? cap(g) : cap;
    if (!(n <= max)) refused.push({ group: g, count: n, cap: max }); else apply.push(g);
  }
  return { apply, refused };
}
/** One refusal, as gap-terminal.js prints it, and its parser: the nightly puts refusals on its row (BRO-9198). Pure. */
const standingRefusalLine = (letter, r) => `standing approval: group ${letter} has ${r.count} qualifying, over the ${r.cap} per-run cap; refused (a rule or DNS shift? inspect with a dry run, then add a dated STANDING_INSPECTED allowance in scripts/lib/gap-terminal.js)`;
function parseStandingRefusals(text) {
  return [...String(text || '').matchAll(/standing approval: group (\w+) has (\d+) qualifying, over the (\d+) per-run cap; refused/g)]
    .map((m) => ({ group: m[1], count: Number(m[2]), cap: Number(m[3]) }));
}
/** May the standing approval (re)write this review's record? Never after a recorded withdrawal (--clear). Pure. */
function standingMayWrite(review) { return !(review && review.textUnrecoverableClearReason); }

const STANDING_APPROVAL = Object.freeze({
  groups: Object.freeze(['PAYWALL_NO_ACCESS', 'URL_DEAD_NO_ARCHIVE', 'NOT_FINDABLE']),
  approvedBy: 'Owner standing answers 2026-12-03 (BRO-8739): "find better sources AND close reviews that can\'t be found." (group C, BRO-8949) and 2026-12-14 (BRO-9365): "A" = stop trying to recover full text for older-show reviews where every method failed (groups A and B).',
});

/**
 * BRO-7943: PERMANENT_SKIPS (disabled, disabled_recent, no_adapter) are only
 * permanent while the config that produced them holds. A terminal record
 * written under "no adapter for this outlet" / "ARCHIVE off" must stop being
 * valid the moment a flag or adapter changes, or a config fix leaves reviews
 * stuck as terminal. The fingerprint is the part of the route config a skip
 * reason depends on, for this outlet.
 * @param {string|null} outletId
 * @returns {string}
 */
function routeFingerprint(outletId) {
  const { STRATEGY_FLAGS } = require('./gap-strategy-table');
  const { adapterFor, adapterUsable } = require('./browser-outlet-adapters');
  const ad = outletId ? adapterFor(outletId) : null;
  const flags = Object.entries(STRATEGY_FLAGS)
    .filter(([k, f]) => f.enabled && (k === 'BROWSER_SESSION' || PAYWALL_ACCESS_ROUTES.includes(k))) // only routes a record's evidence depends on
    // minShowAgeDays is left out: terminal rows are historic shows, far past any minimum age.
    .map(([k, f]) => `${k}${f.historicOnly ? '@historic' : ''}`)
    .sort().join(',');
  // BRO-8736: owner write-offs now rest on route exhaustion; a policy bump voids them like a flag flip.
  const exh = require('./gap-route-exhaustion').ROUTE_EXHAUSTION_VERSION;
  return `adapter=${ad ? `${ad.name}:${adapterUsable(outletId) ? 'nightly' : 'manual'}` : 'none'};flags=${flags};exhaustion=v${exh}`;
}

/**
 * Is this review's terminal record valid right now? Pure (config reads only).
 * @param {object} review
 * @param {{recency?: 'recent'|'historic'|null}} [ctx] recency from the show dates when known
 * @returns {{valid:boolean, reason:string}}
 */
// BRO-9446: callers without show context (incomplete-reason, outlet-fulltext) still get the run-phase veto:
// look the show up by review.showId. Cached per process; a missing shows file leaves the check to callers.
let SHOWS_BY_ID;
function eligibilityFromShowId(showId) {
  if (!showId) return null;
  if (SHOWS_BY_ID === undefined) {
    try {
      const raw = JSON.parse(require('fs').readFileSync(process.env.SHOWS_JSON_PATH || require('path').join(__dirname, '..', '..', 'data', 'shows.json'), 'utf8'));
      SHOWS_BY_ID = new Map((Array.isArray(raw) ? raw : raw.shows || Object.values(raw)).map((s) => [s.id, s]));
    } catch { SHOWS_BY_ID = null; }
  }
  if (!SHOWS_BY_ID) return null;
  const show = SHOWS_BY_ID.get(showId);
  if (!show) return null; // a show id we do not know: no veto here (classifier and CLI writer still check)
  return require('./show-run-phase').showRunPhase(show).closureEligible;
}

function validateTerminal(review, { recency = null, closureEligible } = {}) {
  if (closureEligible === undefined) closureEligible = eligibilityFromShowId(review && review.showId);
  const t = review && review.textUnrecoverable;
  if (!t || typeof t !== 'object') return { valid: false, reason: 'no_record' };
  if (!TERMINAL_REASONS.includes(t.reason)) return { valid: false, reason: 'unknown_reason' };
  if (!t.decidedAt || !Number.isFinite(Date.parse(t.decidedAt))) return { valid: false, reason: 'no_decided_at' };
  if (!Array.isArray(t.evidence) || !t.evidence.some((e) => typeof e === 'string' && e.trim())) return { valid: false, reason: 'no_evidence' };
  if (t.policyVersion !== TERMINAL_POLICY_VERSION) return { valid: false, reason: 'policy_version' };
  if (!AUTO_REASONS.includes(t.reason) && !(typeof t.approvedBy === 'string' && t.approvedBy.trim())) {
    return { valid: false, reason: 'owner_approval_missing' };
  }
  if ((t.urlAtDecision || null) !== (review.url || null)) return { valid: false, reason: 'url_changed' };
  // Routes changed since the decision (a flag flipped, an adapter added).
  if (t.routeFingerprint) {
    if (t.routeFingerprint !== routeFingerprint(review.outletId)) return { valid: false, reason: 'routes_changed' };
  } else if (t.reason === 'PAYWALL_NO_ACCESS' && require('./browser-outlet-adapters').adapterUsable(review.outletId)
    && !t.evidence.some((e) => /^BROWSER_SESSION/.test(String(e)))) {
    // legacy record, written before this outlet had a browser adapter: the route was never tried
    return { valid: false, reason: 'routes_changed' };
  }
  // BRO-8949: a record that rests on the host's Bright Data skip is void once that skip is lifted (routeFingerprint has no host config).
  if (review.url && t.evidence.some((e) => /^PAID_FETCH: not available \(paid_tier_host_skipped\)/.test(String(e)))
    && require('./scraper').paidTierSkipReason(review.url) !== 'host_skipped') return { valid: false, reason: 'routes_changed' };
  if (recency === 'recent') return { valid: false, reason: 'recent_show' };
  // BRO-9446: a running show, a show closed under 90 days, or unknown/conflicting dates is never terminal
  // (before this, unknown dates passed recency null and an old still-running show counted as historic).
  if (closureEligible === false) return { valid: false, reason: 'not_closure_eligible' };
  return { valid: true, reason: t.reason };
}

/** Build a record (the CLI's only constructor). */
function buildTerminalRecord({ review, reason, evidence, decidedBy, approvedBy = null, nowIso = new Date().toISOString() }) {
  const rec = {
    reason, decidedAt: nowIso, decidedBy, evidence: [...evidence],
    urlAtDecision: (review && review.url) || null, policyVersion: TERMINAL_POLICY_VERSION,
  };
  if (!AUTO_REASONS.includes(reason)) rec.routeFingerprint = routeFingerprint(review && review.outletId); // defunct/print-only outlets do not depend on routes
  if (approvedBy) rec.approvedBy = approvedBy;
  return rec;
}

// No outlet is written off by rule (owner challenge 2026-11-09: 14 Telegraph
// reviews were sent as "subscription cancelled" with zero attempts logged, and
// the cookie session and Bright Data both still returned the full text).
// PAYWALL_NO_ACCESS needs a logged failure on EVERY route that can open a
// paywalled page we hold a url for; BROWSER_SESSION only where the outlet has a
// subscriber adapter. auth_failed is a failure here: the claim is "no access".
const PAYWALL_ACCESS_ROUTES = Object.freeze(['REFETCH_FREE', 'PAID_FETCH', 'ARCHIVE']);
const PAYWALL_CLASSES = new Set(['PAYWALL_PAGE', 'PAYWALL_TRUNCATED']);
const ACCESS_FAILED = new Set(['rejected', 'no_evidence', 'auth_failed']);

// PERMANENT_SKIPS + openDisposition live in a dependency-free module so light readers
// (gap-recovery-nightly planCounts -> morning digest) do not pull in the scraper (BRO-8529).
const { PERMANENT_SKIPS, openDisposition } = require('./gap-open-disposition');

const { liveRows } = require('./gap-recovery-ledger');

/** Evidence lines for the paywall routes, or the routes still untried. Pure. */
function paywallRouteEvidence(tries, routes) {
  const evidence = [];
  const missing = [];
  for (const route of routes) {
    const hit = [...tries].reverse().find((t) => t.strategy === route && ACCESS_FAILED.has(t.outcome));
    if (hit) evidence.push(`${route}: ${hit.outcome} (${hit.reason || '?'}) ${String(hit.ts || '').slice(0, 10)} run ${hit.runId || '?'}`);
    else missing.push(route);
  }
  return { evidence, missing };
}

// Skip reasons where the route would run again after a switch or a credential comes back: never a write-off.
// BRO-8949: paid_tier_host_skipped is host config (gap-open-disposition), not reopenable by a switch or credential; validateTerminal
// voids a record resting on it once the host's Bright Data skip is lifted. no_free_tier stays: it can mean missing cookies (ship-check).
const REOPENABLE_SKIPS = new Set(['adapter_nightly_off', 'no_paid_tier', 'no_free_tier', 'browser_unavailable']);
// Skip reasons that mean the route was actually run until a rule stopped it (not config).
const TRIED_TO_THE_END = new Set(['route_exhausted', 'url_find_exhausted', 'abandoned', 'max_retries_reached', 'collector_abandoned', 'collector_max_retries_reached']);

/**
 * BRO-8736: evidence lines for a row whose every route is spent. Pure.
 * @returns {{tried:boolean, exhausted:Set<string>, reopenable:string[], evidence:string[]}}
 */
function spentRouteEvidence(row, tries, skips) {
  const RE = require('./gap-route-exhaustion');
  const evidence = [];
  const exhausted = new Set();
  const reopenable = [];
  let tried = false;
  for (const k of skips) {
    if (!k || k.strategy === 'ANY') continue;
    const reason = String(k.reason || '');
    if (REOPENABLE_SKIPS.has(reason)) reopenable.push(`${k.strategy}:${reason}`);
    if (!TRIED_TO_THE_END.has(reason)) { evidence.push(`${k.strategy}: not available (${reason})`); continue; }
    tried = true;
    const ex = RE.routeExhaustion(tries, k.strategy, { reviewUrl: row.url || null });
    if (ex.exhausted) {
      exhausted.add(k.strategy);
      evidence.push(ex.tally ? `${k.strategy}: tried to the end (owner rule 2-3 real tries), nothing found` : `${k.strategy}: tried ${ex.clean} times cleanly, nothing found`, ...ex.evidence.map((e) => `  ${e}`));
    } else {
      const last = [...tries].reverse().find((t) => t.strategy === k.strategy);
      evidence.push(`${k.strategy}: given up (${reason})${last ? `, last try ${String(last.ts || '').slice(0, 10)} ${last.outcome} (${last.reason || '?'}) run ${last.runId || '?'}` : ''}`);
    }
  }
  return { tried, exhausted, reopenable, evidence };
}

/**
 * Sort the driver's no-route rows into terminal candidates. Pure.
 * Only HISTORIC rows the driver has nothing left to try are considered; a row
 * goes to a group only when its evidence exists, otherwise it stays open
 * ('no_evidence_yet').
 * @param {Array} planRows   driver dry-run candidates ({reviewKey, gapClass, subclass, recency, strategy, outletId, url})
 * @param {Map<string, Array>} attemptsByKey ledger rows per reviewKey
 * @param {{deadHosts?: Map<string,string>, hostFor?: (row)=>string|null, isRegisteredOutlet?: (id)=>boolean}} [io] DNS results + outlet registry from the caller
 * @returns {{auto: Array<{row, reason, evidence}>, owner: Record<string, Array<{row, evidence}>>, open: Record<string, number>}}
 */
function groupTerminalCandidates(planRows, attemptsByKey, { deadHosts = new Map(), hostFor = () => null, hasAdapter = () => false, isRegisteredOutlet = null } = {}) {
  const auto = [];
  const owner = { PAYWALL_NO_ACCESS: [], URL_DEAD_NO_ARCHIVE: [], NOT_FINDABLE: [] };
  const open = {};
  const bump = (k) => { open[k] = (open[k] || 0) + 1; };
  for (const row of planRows) {
    if (row.closureEligible === false) { bump(`not_closure_eligible:${row.runPhase || 'unknown'}`); continue; } // BRO-9446
    if (row.lowImpact === true) { bump('parked_low_impact'); continue; } // BRO-9446 R5: parked, never converted to terminal
    if (row.recency === 'recent' || row.recency == null) { bump(openDisposition(row).disposition === 'recheck_recent' ? 'recent_recheck_monthly' : 'recent_never_terminal'); continue; }
    if (row.strategy) { bump('route_left_to_try'); continue; }
    // BRO-8949: an outlet the registry does not know is a parse artifact (2026-12-08: bww-roundup rows with outlet
    // "her-voice-is-not-ideally-tuned", critic "For Wit", scored 42). Writing it off would hide junk that still
    // scores; it stays open for the record-quality fix instead.
    if (isRegisteredOutlet && !isRegisteredOutlet(row.outletId)) { bump('no_evidence_yet:unregistered_outlet'); continue; }
    // "Nothing to try right now" is not "nothing left": a cooldown, a missing
    // browser or key, or a record another owner holds keeps the row open.
    const skips = Array.isArray(row.skipped) ? row.skipped : [];
    const owned = skips.find((k) => k.strategy === 'ANY');
    if (owned) { bump(`owned:${owned.reason}`); continue; }
    if (skips.some((k) => !PERMANENT_SKIPS.test(String(k.reason || '')))) { bump('waiting_on_retry'); continue; }
    // A garbage page: the terminal reason would mask scraper_garbage and let
    // the scorer read the garbage text (incomplete-reason.js priority order).
    // BRO-9446: one tested list. NEVER_FETCHED / BLOCKED / DEFERRED / UNCLASSIFIED are operational or unknown states,
    // not exhaustion evidence. URL_WRONG_PAGE may close once URL_FIND has run to the end (its route evidence).
    if (PROTECTED_GAP_CLASSES.includes(row.gapClass)) { bump(`no_evidence_yet:${row.gapClass}`); continue; }
    // Same for a saved not-found page routed as URL_DEAD (text-gap-classify).
    if (row.subclass === 'saved_error_page') { bump('no_evidence_yet:saved_error_page'); continue; }
    // A reopen (url corrected, text changed) resets the evidence (ledger liveRows).
    const tries = liveRows(attemptsByKey.get(row.reviewKey) || []);
    const archiveEmpty = tries.find((t) => t.strategy === 'ARCHIVE' && t.outcome === 'no_evidence' && /archive_empty/.test(t.reason || ''));
    const host = hostFor(row);
    if (host && deadHosts.has(host) && (!row.url || archiveEmpty)) {
      auto.push({ row, reason: 'OUTLET_DEFUNCT', evidence: [
        `dns: ${host} ${deadHosts.get(host)}`,
        row.url ? `wayback: no capture of ${row.url} (ledger ${archiveEmpty.runId || '?'})` : 'no url on file',
      ] });
      continue;
    }
    // BRO-9329: the owner is asked only about reviews a reader sees, or would once scored
    // (text-gap-metric ownerSkip). An off-site exclusion kept open for its text is not theirs to write off.
    if (row.ownerSkip) { bump(row.ownerSkip); continue; }
    if (row.url && PAYWALL_CLASSES.has(row.gapClass)) {
      const routes = hasAdapter(row) ? [...PAYWALL_ACCESS_ROUTES, 'BROWSER_SESSION'] : [...PAYWALL_ACCESS_ROUTES];
      const p = paywallRouteEvidence(tries, routes);
      if (!p.missing.length) { owner.PAYWALL_NO_ACCESS.push({ row, evidence: p.evidence }); continue; }
    }
    if (row.gapClass === 'URL_DEAD' && archiveEmpty) {
      owner.URL_DEAD_NO_ARCHIVE.push({ row, evidence: [`url dead (${row.subclass || 'url_dead'})`, `wayback: no capture (ledger ${archiveEmpty.runId || '?'})`] });
      continue;
    }
    if (row.gapClass === 'NO_URL') {
      const prog = require('./gap-url-find').urlFindProgress(tries);
      if (!prog.missing.length) {
        const urlNote = row.subclass === 'INVENTED_URL' ? 'url on file was invented by the deleted web-search step' : `no url on file (${row.subclass || 'NO_URL'})`;
        owner.NOT_FINDABLE.push({ row, evidence: [urlNote, ...prog.evidence] });
        continue;
      }
    }
    // BRO-8736: every route this row has is spent, and at least one was really tried to the end
    // (K clean attempts, gap-route-exhaustion, or the fetch-lifecycle cap). A dead link whose
    // archive route is exhausted is B; every other class is C.
    const spent = spentRouteEvidence(row, tries, skips);
    // Write-off only when (ship-check): at least one route was tried to the end by the clean-attempt
    // rule (a fetch-lifecycle cap built from errors is not enough on its own), no skipped route could
    // still work after a config/credential fix, and the row is not a paywall (group A owns those).
    if (spent.exhausted.size && !spent.reopenable.length && !PAYWALL_CLASSES.has(row.gapClass)) {
      const ver = `route-exhaustion policy v${require('./gap-route-exhaustion').ROUTE_EXHAUSTION_VERSION}`;
      if (row.gapClass === 'URL_DEAD' && spent.exhausted.has('ARCHIVE')) {
        owner.URL_DEAD_NO_ARCHIVE.push({ row, evidence: [`url dead (${row.subclass || 'url_dead'})`, ...spent.evidence, ver] });
        continue;
      }
      const note = row.url ? `url on file: ${row.url} (${row.gapClass}${row.subclass ? `:${row.subclass}` : ''})` : `no url on file (${row.subclass || row.gapClass})`;
      owner.NOT_FINDABLE.push({ row, evidence: [note, ...spent.evidence, ver] });
      continue;
    }
    bump(`no_evidence_yet:${row.gapClass}`);
  }
  return { auto, owner, open };
}

module.exports = { PROTECTED_GAP_CLASSES, STANDING_APPROVAL, STANDING_MAX_PER_RUN, STANDING_INSPECTED, standingCapFor, standingRefusalLine, parseStandingRefusals, standingMayWrite, ownerBatchGroups, standingPlan, openDisposition, PERMANENT_SKIPS, spentRouteEvidence, routeFingerprint, PAYWALL_ACCESS_ROUTES, paywallRouteEvidence, groupTerminalCandidates, TERMINAL_POLICY_VERSION, AUTO_REASONS, OWNER_REASONS, TERMINAL_REASONS, validateTerminal, buildTerminalRecord };
