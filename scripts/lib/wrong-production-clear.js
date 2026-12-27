/**
 * Shared helper for scripts that clear a false-positive wrongProduction/wrongShow flag.
 *
 * Clearing only the top-level wrongProduction/wrongShow fields is not enough:
 * rebuild-all-reviews.js's CV pre-pass reads the embedded contentVerification
 * sub-object DIRECTLY and re-promotes contentVerification.wrongProduction back
 * to the top-level field on the next rebuild, silently undoing the recovery.
 * Found live via card #632 (Les Mis Arena Concert Spectacular: a rebuild between
 * recovery and the fix re-flagged 2 just-recovered reviews from the stale
 * sub-object). Reference: verify-existing-reviews.js's recover path (fixed in
 * commit 13790c5f190), extracted here so every other clearing script gets the
 * same fix instead of re-diverging.
 *
 * wrongProductionOverride (not humanReviewedWrongProduction) is the convention
 * for script-driven clears — humanReviewedWrongProduction is reserved for an
 * actual human review decision (ingest-manual-review.js). It is honored by
 * shouldSkipWrongProductionAudit() (review-guards.js) and everything built on
 * it (isIncludableForRebuild's invalid-tier gate, cross-show-URL flagging).
 * It is NOT checked by every wrongProduction-adjacent guard in the codebase —
 * e.g. rebuild-all-reviews.js's multiProdDirectorGuard checks only
 * humanReviewedWrongProduction, so a director-name text match can still
 * exclude a recovered file via a different code path (Codex adversarial
 * review, 2026-07-30). That guard predates this helper and is out of scope
 * here; a recovered file passing through it produces `skippedDirectorMismatch`
 * rather than silent wrong scoring, so it fails visibly rather than silently.
 *
 * opts.wrongShowOnly: several callers (audit-review-url-clusters.js,
 * clear-stale-wrong-show-flags.js, flag-combined-reviews.js,
 * reverify-promoted-reviews.js) only ever verify wrongShow — they never assert
 * "not wrong production" and must not grant it. The default (full) mode stamps
 * wrongProductionOverride, a blanket exemption from every wrongProduction guard
 * (manual-review-fields.js:57-62 warns automated callers must never grant this
 * casually — it re-admitted prior-production/cross-market contamination,
 * 2026-06-21, 335 reviews). wrongShowOnly:true instead leaves wrongProduction
 * and contentVerification.wrongProduction untouched (so a genuinely stale
 * wrongProduction can still be independently re-promoted by rebuild) and
 * stamps wrongShowOverride, the narrower, already-established convention
 * (flag-combined-reviews.js) checked by the same guards via an OR alongside
 * wrongProductionOverride (review-guards.js:1015/1017).
 *
 * Known scope tradeoff (Codex adversarial review, 2026-07-30): wrongShowOnly
 * STILL forces contentVerification.{isValid,wrongArticle,isFilmTv} to their
 * "valid" values, even though a caller's wrongShow-only evidence (e.g. a venue
 * match or a URL that legitimately co-occurs across show dirs) doesn't
 * technically prove the content isn't ALSO a film/TV review or a wrong
 * article for unrelated reasons. This is unavoidable, not an oversight:
 * rebuild-all-reviews.js's CV pre-pass promotes wrongShow=true from EITHER
 * cv.wrongArticle===true OR cv.isFilmTv===true (rebuild-all-reviews.js
 * ~line 2134), so leaving either field stale would silently undo the
 * recovery on the very next rebuild — the exact bug this helper exists to
 * fix. wrongProduction itself (the field the 2026-06-21 contamination
 * incident was about) is NOT touched in this mode; only the two fields that
 * directly gate wrongShow re-promotion are corrected.
 */

const { WRONG_PRODUCTION_PROVENANCE_FIELDS } = require('./wrongproduction-provenance');
const { classifyContentTier } = require('./content-quality');
const { canChangeApprovedField, canRecoverReview } = require('./approved-fix-writer-guards');

/**
 * BRO-9093: why a clear must not happen, or null when it may. A human-approved
 * wrongShow/wrongProduction fix bound to this very content (or a `_locked`
 * record) is not an automated writer's to undo (BRO-9073: the 2026-12-06 sweep
 * cleared an approved wrongProduction). wrongShowOnly callers never touch
 * wrongProduction, so only a held wrongShow approval blocks them.
 * Callers MUST check this BEFORE any side effect of their own (stamping a
 * manual-clear breadcrumb, counting, queueing a rescore): the helper below
 * also refuses, but a refusal it cannot report to a caller that then stamps
 * anyway would leave a clear breadcrumb on a flag that is still standing.
 *
 * @returns {'record-locked'|'approved-fix-held'|null}
 */
function clearHeldReason(data, opts = {}) {
  if (data && data._locked === true) return 'record-locked';
  const ok = opts.wrongShowOnly
    ? canChangeApprovedField(data, 'wrongShow', null)
    : canRecoverReview(data);
  return ok ? null : 'approved-fix-held';
}

/**
 * Clear wrongProduction/wrongShow flags (top-level + embedded contentVerification)
 * on a review data object, in place.
 *
 * @param {object} data - Review data object (mutated in place)
 * @param {object} opts
 * @param {string} opts.source - Identifies the calling script for the audit trail,
 *   e.g. 'unflag-wrong-production-fps.js'. Required.
 * @param {string} [opts.reason] - Human-readable reason to record alongside the clear.
 * @param {boolean} [opts.wrongShowOnly] - Scope the clear to wrongShow only; leave
 *   wrongProduction (top-level and embedded CV) untouched and stamp wrongShowOverride
 *   instead of wrongProductionOverride. See module doc above.
 * @param {boolean} [opts.noOverrideStamp] - Clear the flags but do NOT grant
 *   wrongProductionOverride (step 4 skipped). For callers that MOVE a file to a
 *   different production rather than assert the current one is right: the
 *   target's own wrongProduction guards must still run against the moved
 *   review. Added for migrate-reroute-backlog.js --cross-market (BRO-4204 audit
 *   S6-T2) — its year-proximity reroutes stamped the blanket override and
 *   force-included 37 London reviews on NYC shows (revoked by S1-T1). The
 *   caller records its own breadcrumbs (reroutedFrom / reroutedAt).
 * @returns {object} the same data object, for chaining
 */
function clearWrongProductionFlags(data, opts = {}) {
  const { source, reason = '', wrongShowOnly = false, noOverrideStamp = false } = opts;
  if (!source) throw new Error('clearWrongProductionFlags: opts.source is required');

  // BRO-9093: refuse here too, so a caller that forgot clearHeldReason() still
  // cannot erase an approved flag. Returns data untouched.
  if (clearHeldReason(data, opts)) return data;

  // 1. Top-level flags
  if (!wrongShowOnly) {
    delete data.wrongProduction;
    delete data.wrongProductionReason;
    delete data.wrongProductionNote;
    // BRO-2740: the flag's provenance dies with the flag. This helper is the
    // canonical clear for 9+ callers (flag-combined-reviews, rediscover-review-
    // urls, clear-contradicted-flag-basis, ...), so leaving the detector
    // breadcrumbs behind made every one of them an orphan producer: a file with
    // wrongProductionDetectedBy and no flag reads to every downstream auditor as
    // "this WAS flagged wrong-production". Scoped inside !wrongShowOnly on
    // purpose — that mode leaves wrongProduction standing, so its provenance
    // must stand too.
    for (const field of WRONG_PRODUCTION_PROVENANCE_FIELDS) delete data[field];
  }
  delete data.wrongShow;
  delete data.wrongShowReason;

  // 2. Embedded contentVerification sub-object — the ORIGINAL CV verdict that
  // caused the flag. rebuild-all-reviews.js reads this directly, so it must be
  // corrected too or the next rebuild silently re-flags the review.
  if (data.contentVerification) {
    data.contentVerification.isValid = true;
    if (!wrongShowOnly) data.contentVerification.wrongProduction = false;
    data.contentVerification.wrongArticle = false;
    data.contentVerification.isFilmTv = false;
    const wrapper = `Superseded by ${source} recovery${reason ? `: ${reason}` : ''}`.trim();
    // BRO-5437: wrongShowOnly leaves cv.wrongProduction standing, so the
    // verifier's reasoning behind that verdict is still live evidence (incl.
    // its "[OVERRIDE: review within Nd of opening ...]" marker, which the
    // cv-wrongproduction lifetime sweep keys off). Replacing it outright
    // turned already-handled low-confidence reviews into "NEW unhandled" hits
    // (pride-west-end-2026 british-theatre, 2026-10-16). Keep it after the
    // wrapper.
    const prior = String(data.contentVerification.reasoning || '').trim();
    const keepVerdict = wrongShowOnly && data.contentVerification.wrongProduction === true && prior;
    data.contentVerification.reasoning = !keepVerdict ? wrapper
      : prior.startsWith(wrapper) ? prior
        : `${wrapper} | wrongProduction verdict kept: ${prior}`;
  }

  // 3. A stale contentTier:'invalid' otherwise permanently blocks
  // isIncludableForRebuild's separate invalid-tier gate (review-guards.js)
  // even after wrongProduction/wrongShow are cleared above.
  if (data.contentTier === 'invalid') {
    delete data.incompleteReason;
    const tierResult = classifyContentTier(data);
    if (tierResult && tierResult.contentTier) {
      data.contentTier = tierResult.contentTier;
    }
  }

  // 4. Record the clear so every future automated wrong-production guard
  // recognizes this file as already recovered.
  if (wrongShowOnly) {
    data.wrongShowOverride = true;
    data.wrongShowOverrideReason = `${source}${reason ? `: ${reason}` : ''}`.trim();
    data.wrongShowOverrideAt = new Date().toISOString();
  } else if (noOverrideStamp) {
    // Reroute callers: flags cleared, no blanket exemption granted (see opts doc).
    clearHostRejection(data);
  } else {
    data.wrongProductionOverride = true;
    data.wrongProductionOverrideReason = `${source}${reason ? `: ${reason}` : ''}`.trim();
    data.wrongProductionOverrideSetAt = new Date().toISOString();
    data.wrongProductionOverrideSetBy = source;
  }

  return data;
}

/**
 * BRO-10035: the scoring ensemble rejects a review as 'wrong_production' for the page it sat on ("this is the Delacorte
 * run, not the current Broadway one"). Once the file moves to the run it reviews, that verdict is about another page,
 * and left in place it hides the review there for good: 40 of the reviews moved on 2026-12-27 never came back. The
 * scorer judges the moved file afresh against its new page. 'wrong_show' and 'not_a_review' are about the text, so they
 * stand. Mutates and returns true when it cleared something.
 */
function clearHostRejection(data) {
  if (!data || data.rejectionReason !== 'wrong_production') return false;
  data.rejectionBeforeMove = { reason: data.rejectionReason, at: data.rejectedAt || null, by: data.rejectedBy || null, reasoning: data.rejectionReasoning || null };
  for (const f of ['rejectionReason', 'rejectedAt', 'rejectedBy', 'rejectionReasoning']) delete data[f];
  if (/wrong production/i.test(String(data.incompleteDetail || ''))) delete data.incompleteDetail;
  return true;
}

/**
 * BRO-8953: approval holds for a planClear() result (cv-promoted-nonreview-selector.js).
 * All-or-none across families (BRO-4552): a held flag in either family holds both,
 * or the record ends half cleared and still excluded.
 * Returns { wrongHeld, nonReviewHeld, clearWrong, clearNonReview }.
 */
function approvalHolds(data, plan) {
  const wrongHeld = !!(plan && plan.clearWrong) && !!clearHeldReason(data, { wrongShowOnly: plan.wrongShowOnly });
  const nonReviewHeld = !!(plan && plan.clearNonReview) && !canChangeApprovedField(data, 'isNonReview', null);
  const held = wrongHeld || nonReviewHeld;
  return { wrongHeld, nonReviewHeld, clearWrong: !!(plan && plan.clearWrong) && !held, clearNonReview: !!(plan && plan.clearNonReview) && !held };
}

module.exports = { clearHostRejection, clearWrongProductionFlags, clearHeldReason, approvalHolds };
