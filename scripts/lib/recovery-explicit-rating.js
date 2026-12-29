'use strict';
/**
 * BRO-10117: a review with a printed star rating is scored from that rating, so the LLM ensemble
 * never scores it and verify-review-recovery.js reported "NO LLM score (pipeline missed it)".
 */

/** PURE. The score the rebuild published for `file` from its own explicit rating, else null. */
function explicitRatingScore(file, showId, reviews) {
  if (!file || !file.originalScore || !file.url) return null;
  const row = (reviews || []).find((r) => r.showId === showId && r.url === file.url
    && /^originalScore/.test(String(r.scoreSource || '')) && Number.isFinite(r.assignedScore));
  return row ? row.assignedScore : null;
}

module.exports = { explicitRatingScore };
