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

module.exports = { isJunkBodyInvalidRecord };
