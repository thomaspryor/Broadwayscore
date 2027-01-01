'use strict';
/**
 * non-review-clear-plan-checks (BRO-10200): a plan that says "this file IS a review" but leaves something that hides it
 * again. It applies cleanly and reports done, and the review never shows. 11 of 29 reviews put back on 2026-12-29 were
 * hidden again within minutes; BRO-6705 and BRO-6910 made the same mistake one review at a time.
 *
 * Judged on the record AFTER the whole plan (edit order does not matter), with the rebuild's own predicates, so a clear
 * that will hold is left alone. A leftover from the not-a-review family is a problem: the plan meant to settle exactly
 * that. Any other exclusion (duplicate, wrong run, no text yet) is only a warning, since the plan may not be about it.
 */
const { computeCvIsStale, cvWrongArticlePromotion, explainExclusion } = require('./review-guards');
const { isCvVerdictFromPartialWindow, shouldDeferCvWrongShow } = require('./content-verifier');

/** explainExclusion reasons that mean "not a review", and what settles each. */
const REMEDY = {
  nonReview: 'set isNonReview=false, and nonReviewFlag=false if it is set',
  rejectionReason: 'set nonReviewManualClear=true',
  rejectedByMultipleModels: 'set nonReviewManualClear=true',
  rejectedAt: 'set rejectedAt=null',
  cvWrongArticleHighConfidence: 'set wrongArticleManualClear=true',
};

/** Any one of these edits says "this is a review"; each is only half of the job when another of them is still set. */
const CLEARS = { isNonReview: false, nonReviewFlag: false, nonReviewManualClear: true, wrongArticleManualClear: true, rejectionReason: null, rejectedAt: null };
const isReviewClear = (a) => a && a.type === 'review-field-edit' && a.file && Object.hasOwn(CLEARS, a.field) && a.newValue === CLEARS[a.field];

/** A clear of these flags holds against every flagger only with its manual-clear marker beside it (BRO-10464). */
const CLEAR_MARKERS = { wrongProduction: 'wrongProductionManualClear', wrongShow: 'wrongShowManualClear' };
const isFlagClear = (a) => a && a.type === 'review-field-edit' && a.file && Object.hasOwn(CLEAR_MARKERS, a.field) && a.newValue === false;

const hasRating = (d) => [d.originalScore, d.aggregatorStars, d.assignedScore, d.llmScore].some((v) => v != null);

/** The rebuild's CV pre-pass (rebuild-all-reviews.js "Promote contentVerification") would set isNonReview=true again. */
function rebuildWillReHide(d) {
  const cv = d.contentVerification;
  return !!cv && (cv.confidence === 'high' || cv.confidence === 'medium') && !computeCvIsStale(d) && !shouldDeferCvWrongShow(d)
    && cvWrongArticlePromotion(d, cv, { cvPartialWindow: isCvVerdictFromPartialWindow(cv, d.fullText, d) }) === 'nonReview';
}

/**
 * `readAfter(rel)` returns the file as the replayed plan leaves it, or null when the plan removed it; `showFor(id)` its
 * shows.json entry or null. Returns { problems, warnings }.
 */
function nonReviewClearPlanChecks(actions, { readAfter, showFor = () => null }) {
  const problems = [];
  const warnings = [];
  for (const file of new Set((actions || []).filter(isReviewClear).map((a) => String(a.file)))) {
    const d = readAfter(file);
    if (!d) continue;
    let why = explainExclusion(d, showFor(file.split('/')[0]), file);
    // The rebuild shows a file with this verdict once it has a rating (isCvWrongArticleHighConfidence's note); without
    // one the scorer never reads it, so it never shows.
    if (why === 'cvWrongArticleHighConfidence' && hasRating(d)) why = null;
    if (REMEDY[why]) problems.push(`${file}: called a review, but "${why}" still hides it (${REMEDY[why]})`);
    else if (rebuildWillReHide(d)) problems.push(`${file}: called a review, but the next rebuild turns its stored "not a review" check back into isNonReview=true (set nonReviewManualClear=true)`);
    else if (why) warnings.push(`${file}: called a review, but "${why}" still hides it`);
  }
  for (const a of (actions || []).filter(isFlagClear)) {
    const d = readAfter(String(a.file));
    const marker = CLEAR_MARKERS[a.field];
    if (d && !d[a.field] && d[marker] !== true) warnings.push(`${a.file}: ${a.field} is cleared without ${marker}=true, so a later automatic check can set it again`);
  }
  return { problems, warnings };
}

module.exports = { nonReviewClearPlanChecks };
