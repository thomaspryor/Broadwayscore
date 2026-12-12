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
// Fields the claim path would copy into commercial.json besides the recoupment claim itself.
const FIGURE_FIELDS = ['designation', 'capitalization', 'capitalizationSource', 'capitalizationBasis', 'weeklyRunningCost', 'weeklyRunningCostSource', 'costMethodology', 'notes', 'sources', 'isEstimate'];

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
  // The date must come from the cited page itself, never from the research row (review: an unsupported row date
  // would publish as fact). The classifier answers YYYY-MM-DD or YYYY-MM; keep YYYY-MM.
  const pageDate = cleanNullish(verdict.recoupedDate);
  const m = pageDate && String(pageDate).match(/^(\d{4})(?:-(\d{2}))?(?:-\d{2})?$/);
  if (!m) return { ok: false, reason: 'the cited page gives no clean recoup date' };
  const date = m[2] ? `${m[1]}-${m[2]}` : m[1];
  // A row that already names a date must agree with the page on the year (review: 2024 claim, 2019 page).
  const rowYear = row.recoupedDate && String(row.recoupedDate).match(/^(\d{4})/);
  if (rowYear && rowYear[1] !== m[1]) return { ok: false, reason: `page date ${date} disagrees with the row's ${row.recoupedDate}` };
  // Only the recoupment claim is vouched for. Every other figure on the row (designation, capitalization, cost,
  // notes, sources) was not read from this page, so it is set aside under heldFigures and never published by
  // the claim path (review: a verified claim must not carry unverified figures into commercial.json).
  const heldFigures = {};
  for (const f of FIGURE_FIELDS) if (row[f] !== undefined) heldFigures[f] = row[f];
  return {
    ok: true,
    removeFields: Object.keys(heldFigures),
    stamp: {
      heldFigures: Object.keys(heldFigures).length ? heldFigures : undefined,
      detectedBy: DETECTED_BY,
      confidence: 'high',
      sourceHost: hostnameOf(row.recoupedSource),
      recoupedDate: date,
      evidence: verdict.evidence || row.evidence || null,
      claimVerifiedAt: new Date().toISOString(),
    },
  };
}

module.exports = { FIGURE_FIELDS, DETECTED_BY, needsClaimVerification, citedUrlProblem, decideStamp, hostnameOf };
