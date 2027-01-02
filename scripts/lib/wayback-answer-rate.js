'use strict';
/**
 * BRO-8827: how often WAYBACK_CDX answered, counted from URL_FIND ledger rows (one row per review). Pure.
 * answered = the index gave a verdict for the review. Waiting on the slow lane (pending_index), a refused or blocked
 * route and an error are NOT answers, nor is a
 * scan that only ever 504'd, nor a hit whose other queries are still pending or failed (detail.methodsOpen); a method that never ran (found by an earlier method, no outlet host) is not
 * in the denominator.
 */
const ANSWERED = new Set(['found', 'found_unreadable', 'found_refused_live', 'no_candidates', 'candidates_refused', 'more_candidates']);
const NOT_RUN = new Set(['not_applicable']);

/** @param {Array<{detail:{methods:object}}>} rows @returns {{applicable:number, answered:number, rate:number|null, byStatus:object}} */
function waybackAnswerRate(rows) {
  const out = { applicable: 0, answered: 0, rate: null, byStatus: {} };
  for (const r of rows || []) {
    const st = r && r.detail && r.detail.methods && r.detail.methods.WAYBACK_CDX;
    if (!st || NOT_RUN.has(st)) continue;
    out.byStatus[st] = (out.byStatus[st] || 0) + 1;
    out.applicable++;
    const open = (r.detail.methodsOpen && r.detail.methodsOpen.WAYBACK_CDX) || [];
    if (ANSWERED.has(st) && !open.some((o) => o === 'pending_index' || o === 'query_error')) out.answered++;
  }
  if (out.applicable) out.rate = out.answered / out.applicable;
  return out;
}

module.exports = { waybackAnswerRate, ANSWERED };
