'use strict';
/**
 * BRO-9516: review files held off the site as junk (contentTier 'invalid')
 * because the stored body is a dead page, a 404, a domain-for-sale page or a
 * browser-update wall. A saved archive copy can restore the real review.
 *
 * A repair is accepted only as a COMPLETE review (see recover-wayback-reviews.js),
 * the same bar review-file-writer.js sets for a same-url junk-body replacement.
 *
 * Only junk bodies qualify: a file flagged as the wrong show or production is
 * invalid for a reason an archive copy cannot fix, so it never qualifies.
 */
const { isGarbageContent } = require('./content-quality');
// Text-quality reasons a new body makes stale (stale-automated-text-verdict.js TEXT_QUALITY_REASONS).
const TEXT_QUALITY_REJECTIONS = new Set(['not_a_review', 'garbage_text', 'truncated_text']);

function isJunkBodyInvalidRecord(data) {
  if (!data || data.contentTier !== 'invalid') return false;
  if (data.wrongShow || data.wrongProduction || data.wrongArticle) return false;
  // A person's call (or a cleared-garbage mark) stands; same exclusions as empty-body-retry.js.
  if (data._locked || data.manualContentTier || data.textStatus === 'garbage_cleared') return false;
  // A rejection the repair could not void (wrong show, a person's rejection) keeps it out.
  if (data.rejectionReason != null || data.rejectedBy != null) {
    const v = require('./stale-automated-text-verdict');
    if (!TEXT_QUALITY_REJECTIONS.has(data.rejectionReason) || !v.isAutomatedRejecter(data.rejectedBy)) return false;
  }
  if (typeof data.fullText !== 'string' || !data.fullText.trim()) return false;
  return isGarbageContent(data.fullText).isGarbage === true;
}

/**
 * A model's "not a review" verdict made on the junk body ("stored body is a
 * domain-for-sale page") is stale once a real body replaces it: clear it, keep
 * a breadcrumb, and let the scorer re-judge. A person's call stands.
 */
function clearJunkBodyNonReview(data) {
  if (!data || data.isNonReview !== true) return false;
  if (data.manualNonReviewSet === true || data.manualNonReviewBy || data.manualReviewedBy) return false;
  // An approved fix that set the flag stands too (BRO-9080).
  if (!require('./approved-fix-writer-guards').canChangeApprovedField(data, 'isNonReview', false)) return false;
  data.nonReviewBeforeJunkRepair = {
    clearedFlag: 'isNonReview',
    nonReviewType: data.nonReviewType ?? null,
    nonReviewClassifiedBy: data.nonReviewClassifiedBy ?? null,
    isNonReviewReason: data.isNonReviewReason ?? null,
  };
  data.isNonReview = false;
  // A reason written as a manual note is kept as text (the review write guard keeps it anyway).
  if (data.isNonReviewReason != null && !/^manual\b/i.test(String(data.isNonReviewReason))) data.isNonReviewReason = null;
  return true;
}

module.exports = { isJunkBodyInvalidRecord, clearJunkBodyNonReview };
