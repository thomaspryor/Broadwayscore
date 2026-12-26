'use strict';
/**
 * BRO-8741 (owner decision, Option A): a typed `scan_infeasible` result for a Wayback prefix scan that is too heavy
 * for the archive to ever answer. Pure (no IO).
 *
 * Some prefix + regex scans (a large undated section with the title only in the regex) 504 on every try: CDX walks
 * the whole prefix range before the filter applies, and the archive's ~60s cutoff ends the walk. Paginating
 * (showNumPages) does not narrow the walk, so retrying is pointless. Before this, such a query was parked as
 * 'failed' by the slow lane and the review's Wayback search stayed open forever ("partial" / pending), so the
 * outlet never counted as searched.
 *
 * Rule: a prefix scan is `scan_infeasible` for a review ONLY when
 *   (1) its last HEAVY_SCAN_TRIES solo tries (a real request, not a shared-backoff / proxy outage) BOTH answered
 *       HTTP 504, and
 *   (2) at least one sibling prefix query of the same review answered (the archive was up and answering us).
 * Anything else is an open failure, never an answer: siblings failed too (an outage), or only one try 504'd
 * (could be the random 504 a tiny query also draws), or the failure was not a 504.
 * The verdict is explicit: the method status is SCAN_INFEASIBLE and the scans are listed in the ledger row
 * (detail.waybackQueue.scanInfeasible / scanInfeasibleTargets), so it is never a silent pass.
 */
const SCAN_INFEASIBLE = 'scan_infeasible';
const HEAVY_SCAN_TRIES = 2;

/** Is this lane failure the scan itself being too heavy (HTTP 504 from a real request)? Pure. */
function isHeavyScanFailure(e) {
  if (!e || e.rateLimited) return false; // a shared backoff / proxy outage says nothing about the query
  return e.status === 504 || /^HTTP 504\b/.test(String(e.message || ''));
}

/** The query's run of consecutive 504 tries after this failure (any other failure resets it). Pure. */
function nextHeavyRun(prev, e) {
  return isHeavyScanFailure(e) ? (Number(prev) || 0) + 1 : 0;
}

/**
 * Classify one prefix scan of a review. Pure.
 * @param {{answered?: boolean, heavy504?: number, siblingsAnswered?: boolean}} o
 *   answered: the scan itself answered (any try); heavy504: consecutive trailing 504 tries; siblingsAnswered: another
 *   prefix query of the same review answered.
 * @returns {'answered'|'scan_infeasible'|'error'}
 */
function classifyPrefixScan({ answered = false, heavy504 = 0, siblingsAnswered = false } = {}) {
  if (answered) return 'answered';
  if ((Number(heavy504) || 0) >= HEAVY_SCAN_TRIES && siblingsAnswered) return SCAN_INFEASIBLE;
  return 'error';
}

/**
 * Does a Wayback breakdown (ledger detail.waybackQueue) prove the method finished with only infeasible scans left
 * (nothing queued, parked, refused or over the cap)? Pure. gap-route-exhaustion counts SCAN_INFEASIBLE as searched
 * only when this holds.
 */
function onlyScanInfeasibleLeft(wq) {
  return !!wq && Number(wq.scanInfeasible) > 0 && !wq.queued && !wq.parked && !wq.refused && !wq.overCap;
}

module.exports = { SCAN_INFEASIBLE, HEAVY_SCAN_TRIES, isHeavyScanFailure, nextHeavyRun, classifyPrefixScan, onlyScanInfeasibleLeft };
