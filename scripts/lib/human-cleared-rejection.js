'use strict';
/**
 * human-cleared-rejection.js: does a person's clear on this review overrule the ensemble's rejection verdict?
 *
 * llm-scoring/index.ts calls this before writing rejectedAt / rejectedBy / rejectionReason. When it returns true the
 * scorer scores the text with the single-model Haiku fallback instead of re-stamping the rejection, because
 * review-guards.js excludes any file that carries a rejectedAt the human clear does not defer.
 *
 *   wrong_production / wrong_show: a production or show clear (2026-04-22 audit B-class clears; aliases from the
 *     2026-05-01 opera sweeps), a combined review (issue 316), or an opening-night lane review (BRO-4807).
 *   not_a_review (BRO-4838): a person said the file IS a review (nonReviewManualClear). Before this, the scorer
 *     re-rejected such files on their next pass: From the Heart (Theatre News) was restored and re-rejected the same
 *     evening, the Baltimore Sun Maybe Happy Ending tour review two days after its clear. A wrongArticle clear does
 *     NOT count here: it says the stored URL is the right article, not that the article is a review (it sits on a
 *     podcast page, a CNN feature and a theatre's own listing in the corpus).
 *   garbage_text: never. A clear says what the article is, not that the stored text is readable.
 */
const { laneBypasses } = require('./opening-night-lane/trust-model');
const { approvedClearHolds } = require('./approved-fix-writer-guards');

function productionOrShowCleared(d) {
  return d.wrongProductionManualClear === true ||
    d.wrongProductionOverride === true ||
    d.wrongShowManualClear === true ||
    d.wrongShowOverride === true ||
    require('./review-guards').humanClearsWrongProduction(d) ||
    d.isCombinedReview === true ||
    d.wrongProductionCleared === true ||
    d.wrongShowCleared === true ||
    laneBypasses(d, 'wrongProduction');
}

/** Returns the clear that overrules `rejection` ('production-or-show' | 'non-review'), or null. */
function humanClearOverridingRejection(d, rejection) {
  if (!d || typeof d !== 'object') return null;
  if ((rejection === 'wrong_production' || rejection === 'wrong_show') && productionOrShowCleared(d)) return 'production-or-show';
  if (rejection === 'not_a_review' && d.nonReviewManualClear === true) return 'non-review';
  return null;
}

/**
 * For a writer about to stamp a NEW rejection (the scorer, which writes files itself, past the write guard): also an
 * approved plan's clear without its manual-clear marker (BRO-9080). Kept apart from the function above because the
 * readers use that one to lift a rejection already on file, and a bare clear of one flag does not do that.
 */
function clearBlockingNewRejection(d, rejection) {
  const human = humanClearOverridingRejection(d, rejection);
  if (human || !d || typeof d !== 'object') return human;
  if (rejection === 'wrong_production' && approvedClearHolds(d, 'wrongProduction')) return 'production-or-show';
  if (rejection === 'wrong_show' && approvedClearHolds(d, 'wrongShow')) return 'production-or-show';
  if (rejection === 'not_a_review' && approvedClearHolds(d, 'isNonReview')) return 'non-review';
  return null;
}

module.exports = { clearBlockingNewRejection, humanClearOverridingRejection };
