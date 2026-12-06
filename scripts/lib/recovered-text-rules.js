'use strict';
/**
 * recovered-text-rules.js: the pure text rules of gap-reopen-cause.js
 * (BRO-8632), split out with no dependencies so review-text-downgrade-guard.js
 * (BRO-8646, required by every review write) does not pull the gap-recovery
 * ledger / scraping graph into its importers. gap-reopen-cause re-exports these.
 */
// Same bar the reconcile uses: a text within 90% of what the recovery wrote is intact.
const INTACT_RATIO = 0.9;
const RECOVERY_METHOD_RE = /^(gap-recovery|wayback-recovery)/;
// A free same-url recovery (raw-HTML extraction of the page the collector also
// reads) may be replaced by the collector's cleaner, shorter extraction down to
// the reconcile's supersede bar (gap-recovery-ledger SUPERSEDE_MIN_RATIO,
// BRO-7171); below it the new text is the teaser the recovery replaced. Paid,
// archive and subscriber-browser recoveries hold text the free page lacks.
const SAME_URL_FREE_RE = /^gap-recovery-(refetch-free|url-find|url-rediscover)$/;
const SAME_URL_FREE_MIN_RATIO = 0.4;
const SUPERSEDE_MIN_CHARS = 500;

function textLen(review) {
  return review && typeof review.fullText === 'string' ? review.fullText.trim().length : 0;
}

/** Was the stored text written by gap recovery (the driver or the Wayback job)? */
function isRecoveredText(review) {
  if (!review || textLen(review) === 0) return false;
  if (review.textRecoveryProvenance && typeof review.textRecoveryProvenance === 'object') return true;
  return RECOVERY_METHOD_RE.test(String(review.fetchMethod || '')) || RECOVERY_METHOD_RE.test(String(review.sourceMethod || ''));
}

/**
 * Was the stored text judged to be the wrong page (a different article,
 * production or show, film/TV, a round-up)? A verdict whose only complaint is
 * that the right article is cut short (isValid:false + truncated:true) is not:
 * a shorter re-fetch of a truncated article is worse, never a fix. BRO-8841:
 * a 461-word Wayback recovery the LLM called truncated was overwritten by the
 * 250-word teaser it replaced, because isValid:false alone unlocked the shrink.
 * @param {object|null|undefined} cv contentVerification
 */
function judgedWrongPage(cv) {
  if (!cv || typeof cv !== 'object') return false;
  if (cv.wrongArticle || cv.wrongProduction || cv.wrongShow || cv.isFilmTv || cv.isRoundupArticle) return true;
  if (cv.isValid !== false) return false;
  const notAReview = cv.articleType && cv.articleType !== 'review';
  if (cv.truncated !== true || notAReview) return true;
  // The verifier sometimes names a different show or unrelated text only in its issues
  // (321 of 1697 truncation-only verdicts on 2026-12-06): that still unlocks a fix.
  return WRONG_PAGE_ISSUE_RE.test((Array.isArray(cv.issues) ? cv.issues : [cv.issues]).concat(cv.reasoning || '').join(' '));
}
const WRONG_PAGE_ISSUE_RE = /different (show|production|play|musical|review|article)|another (show|production|play|review)|unrelated|wrong (show|production|article|review|page)|not (about|a review of)/i;

/**
 * Should a collector write of `newText` be refused because it would replace a
 * recovered text with a materially shorter one? A refetch that is meant to
 * replace the stored body (forced wrong-page refetch, URL correction, stored
 * text judged the wrong article) is always allowed.
 * @param {object} existing review JSON on disk
 * @param {string} newText the fetched text about to be stored
 * @param {{forced?:boolean, urlCorrected?:boolean, differentUrl?:boolean}} [opts]
 * @returns {{skip:boolean, reason:string|null}}
 */
function recoveredTextDowngrade(existing, newText, opts = {}) {
  if (!isRecoveredText(existing)) return { skip: false, reason: null };
  if (opts.forced || opts.urlCorrected || opts.differentUrl) return { skip: false, reason: null };
  if (existing.needsRefetch === true) return { skip: false, reason: null };
  if (judgedWrongPage(existing.contentVerification)) return { skip: false, reason: null };
  const have = textLen(existing);
  const got = typeof newText === 'string' ? newText.trim().length : 0;
  const sameUrlFree = SAME_URL_FREE_RE.test(String(existing.sourceMethod || existing.fetchMethod || ''));
  if (got >= Math.floor(have * INTACT_RATIO)) return { skip: false, reason: null };
  // The reconcile only calls a free same-url replacement 'superseded' when it
  // is also substantive (gap-recovery-ledger isSubstantiveText: 500+ chars).
  if (sameUrlFree && got >= SUPERSEDE_MIN_CHARS && got >= Math.floor(have * SAME_URL_FREE_MIN_RATIO)) return { skip: false, reason: null };
  return {
    skip: true,
    reason: `recovered text (${existing.fetchMethod || existing.sourceMethod || 'gap-recovery'}, ${have}ch) would be replaced by a shorter fetch (${got}ch) (BRO-8632)`,
  };
}

/**
 * Was the stored text cut on purpose (a joint article split to this show's
 * section, a hand-isolated column, a trim of text that ran into the next
 * production)? Such a text is shorter than the recovery by design and must
 * not be restored over. Returns the marker name, or null.
 */
function deliberateTrimMarker(review) {
  if (!review) return null;
  for (const f of ['multiShowSplitParent', 'multiShowSplitChild', 'multiShowSplitTextLength', 'multiShowSectionIsolatedAt', 'multiShowTrim', 'multiShowHeldTrim', 'fullTextTrimmed', 'columnSectionIsolated']) {
    if (review[f] != null && review[f] !== false) return f;
  }
  const prov = review.textRecoveryProvenance;
  if (prov && typeof prov === 'object' && prov.columnSectionIsolated) return 'textRecoveryProvenance.columnSectionIsolated';
  return null;
}

module.exports = { judgedWrongPage, INTACT_RATIO, SAME_URL_FREE_MIN_RATIO, SUPERSEDE_MIN_CHARS, textLen, isRecoveredText, recoveredTextDowngrade, deliberateTrimMarker };
