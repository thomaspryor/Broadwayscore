'use strict';
/**
 * adjudication-scoreable (BRO-10200): may adjudicate-review-queue.js put a score on this queued review at all?
 *
 * On 2026-12-28 three reviews with no text, quote or rating on file went live at 65. The rebuild queues a review
 * whose URL names another venue ('venue-url-mismatch'); the adjudicator treated that as a scoring question, asked
 * the model three times (60-62, low confidence) and then "kept the LLM score", which did not exist: the code fell
 * back to the constant 65. One of them was a review of a different play.
 */
const { getExcerpts } = require('./excerpt-fields');

/** Why the adjudicator must leave this review alone, or null when it has a scoring question it can answer. */
function whyNotScoreable(review, data) {
  // "Which production is this?" is answered by the vote in settle-live-wrong-production.js, never by a score.
  if (review && review.reason === 'venue-url-mismatch') return 'venue question, the production vote owns it';
  const d = data || {};
  const hasText = String(d.fullText || '').trim() !== '';
  const hasRating = [d.originalScore, d.aggregatorStars].some((v) => v != null && v !== '');
  if (!hasText && getExcerpts(d).length === 0 && !hasRating && modelScoreOnFile(d) === null) return 'no text, quote or rating to judge';
  return null;
}

/**
 * The model score an auto-accept may keep, or null when the review has none. Never a default, and never the queue
 * entry's copy: that is a snapshot from the last rebuild, so it can bring back a score removed since.
 */
function modelScoreOnFile(data) {
  const own = data && data.llmScore;
  const s = own && typeof own === 'object' ? own.score : own;
  return typeof s === 'number' && Number.isFinite(s) && s >= 1 && s <= 100 ? s : null;
}

module.exports = { whyNotScoreable, modelScoreOnFile };
