'use strict';
/**
 * Pending recoupment-claim verifier (BRO-9017 item 8). Pure decision: given a pending row, its show, and a
 * classifier verdict from a cited trusted-host page, say whether the row may be stamped so
 * isAutoApplyableClaim lets the daily apply run publish it with no person involved.
 *
 * Why this exists: deep-research and batch rows carry a recouped claim but no `detectedBy`, so the gate
 * always held them as "a person must confirm". Where the cited page is on a trusted publisher and an
 * independent read of that page says the SAME production recouped, with high confidence, the person adds nothing.
 */
const { TRUSTED_RECOUPMENT_HOSTS } = require('./trusted-recoupment-domains');
const { hasRecoupedClaim, cleanNullish } = require('./commercial-apply-gate');

const DETECTED_BY = 'pending-claim-verifier';

function hostnameOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

/** True when the row is a recoupment claim that is not already stamped by an allowlisted detector. */
function needsClaimVerification(row) {
  if (!row || !hasRecoupedClaim(row)) return false;
  if (row.detectedBy === DETECTED_BY) return false;
  return typeof row.recoupedSource === 'string' && /^https?:\/\//i.test(row.recoupedSource);
}

/** Why a row cannot be verified from its cited URL alone, or null when it can be tried. */
function citedUrlProblem(row) {
  const host = hostnameOf(row.recoupedSource);
  if (!host) return 'no cited URL';
  if (!TRUSTED_RECOUPMENT_HOSTS.has(host)) return `cited host ${host} is not a trusted recoupment publisher`;
  return null;
}

/**
 * @param {object} row pending row
 * @param {object} verdict classifyArticle result
 * @returns {{ok:true, stamp:object}|{ok:false, reason:string}}
 */
function decideStamp(row, verdict) {
  const problem = citedUrlProblem(row);
  if (problem) return { ok: false, reason: problem };
  if (!verdict || verdict.recouped !== true) return { ok: false, reason: `page does not say the show recouped (${(verdict && verdict.reason) || 'recouped=false'})` };
  if (verdict.productionMatch !== 'exact') return { ok: false, reason: `production match is ${verdict.productionMatch || 'unknown'}, not exact` };
  if (verdict.confidence !== 'high') return { ok: false, reason: `confidence ${verdict.confidence || 'unknown'}, not high` };
  const date = cleanNullish(verdict.recoupedDate) || cleanNullish(row.recoupedDate);
  if (!date || !/^\d{4}(-\d{2})?$/.test(date)) return { ok: false, reason: 'no clean YYYY or YYYY-MM recoup date on the page or the row' };
  return {
    ok: true,
    stamp: {
      detectedBy: DETECTED_BY,
      confidence: 'high',
      sourceHost: hostnameOf(row.recoupedSource),
      recoupedDate: date,
      evidence: verdict.evidence || row.evidence || null,
      claimVerifiedAt: new Date().toISOString(),
    },
  };
}

module.exports = { DETECTED_BY, needsClaimVerification, citedUrlProblem, decideStamp, hostnameOf };
