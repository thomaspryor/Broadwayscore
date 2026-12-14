/**
 * Clear Failure Flags — Pattern Card #1 (Notion 346637c5-416f-8154-9500-f09fd49e5a2a)
 *
 * Failure-state flags persist on disk after the underlying issue is resolved,
 * causing reviews with valid text + scores to be silently excluded from reviews.json.
 *
 * Root cause: scripts write flags on failure paths but nothing systematically
 * clears them on success. `safeWriteReview` with merge:true copies existing
 * field values into any write that doesn't explicitly set them — so even after
 * collect-review-texts.js fetches correct content, a later score-reviews write
 * that doesn't touch `incompleteReason` will copy it back from disk.
 *
 * Fix: call `clearFailureFlags(data)` on every success path BEFORE writing,
 * so the in-memory data has explicit null values rather than missing fields.
 * Combined with removing `incompleteReason`/`incompleteDetail` from
 * PROTECTED_FIELDS (they're derived/descriptive, not irreplaceable scored data),
 * this prevents safeWriteReview from restoring stale flags.
 *
 * Per §15: extracted as a pure function for testability.
 */

const { isToBeCalculatedScored } = require('./scorable-text');

/**
 * Success condition: fullText is long enough to represent a real review.
 */
function hasCompletText(data) {
  return !!(data.fullText && typeof data.fullText === 'string' && data.fullText.trim().length >= 500);
}

/**
 * Success condition: review has been scored by LLM ensemble.
 */
function hasLlmScore(data) {
  return !!(data.llmScore && (data.llmScore.score != null || data.llmScore.ensemble));
}

/**
 * Success condition: review has any aggregator signal.
 */
function hasAggregatorSignal(data) {
  return !!(data.aggregatorStars != null || data.originalScore != null || data.assignedScore != null);
}

/**
 * Success condition: URL has been discovered and text has been fetched.
 */
function hasSuccessfulFetch(data) {
  return !!(data.url && data.textFetchedAt);
}

/**
 * Clear stale failure-state flags when success conditions are met.
 *
 * Explicitly sets cleared flags to null (not delete) so that safeWriteReview's
 * merge behavior does not copy the stale value back from disk.
 *
 * Rules:
 * - incompleteReason/incompleteDetail: clear when text is complete (≥500 chars)
 *   OR when there's an aggregator signal (score + excerpt). These are derived
 *   fields — rebuild re-classifies them every run anyway.
 * - rejectionReason/rejectedBy: clear when text is long enough to be a real review
 *   and not obviously garbage. Garbage text should remain flagged.
 * - serpRetryCount/serpDiscoveryAbandoned: clear when URL is successfully discovered.
 *   These prevent infinite SERP loops but must not block reviews after success.
 * - fetchAttempts: informational counter, clear when text is actually fetched.
 *
 * NOT cleared by this function:
 * - wrongShow / wrongProduction — only cleared via explicit nuclear overrides
 * - contentVerification fields — set by LLM verifier, require explicit clearing
 * - humanReview* fields — manual overrides, never auto-clear
 *
 * @param {object} data - Review JSON data (mutated in place)
 * @param {object} [opts]
 * @param {boolean} [opts.skipRejectionReasonClear=false] - Skip the
 *   rejectionReason/rejectedBy stale-clear rule below. For callers writing a
 *   FRESH rejection in the same object/call (e.g. the ensemble-scoreability
 *   write in llm-scoring/index.ts): garbage scrape text is frequently >=500
 *   chars, so the stale-clear rule would immediately null the reason that
 *   was just set, before it reaches disk (BRO-79 — 178+ files ended up with
 *   rejectedBy set, rejectionReasoning populated, rejectionReason: null).
 *   Every OTHER rule in this function still runs — this narrows the skip to
 *   exactly the one field a fresh-rejection write can't safely pass through.
 * @param {boolean} [opts.skipIncompleteReasonClear=false] - Skip the
 *   incompleteReason/incompleteDetail stale-clear rule. For callers that set
 *   a FRESH incompleteReason on the same object right before calling (e.g.
 *   collect-review-texts.js after classifyIncompleteReason): a non-complete
 *   tier with >=500 chars of text plus an aggregator/LLM score satisfies the
 *   generic clear rule, which would null the reason that was just set before
 *   it reaches disk (BRO-2241, sibling of BRO-79). Other rules still run.
 * @returns {string[]} List of flags that were cleared
 */
function clearFailureFlags(data, opts = {}) {
  if (!data || typeof data !== 'object') return [];
  const { skipRejectionReasonClear = false, skipIncompleteReasonClear = false } = opts;
  const cleared = [];

  const hasText = hasCompletText(data);
  const hasScore = hasLlmScore(data) || hasAggregatorSignal(data);
  const hasFetch = hasSuccessfulFetch(data);

  // incompleteReason/incompleteDetail: clear when content is good
  // These are descriptive metadata re-derived by rebuild — safe to auto-clear
  // when: (a) content tier is complete, OR (b) full text is long enough
  if (data.incompleteReason != null && !skipIncompleteReasonClear) {
    const contentComplete = data.contentTier === 'complete';
    const textGood = hasText;
    const aggSignal = hasAggregatorSignal(data);
    // Only clear if there's no legitimate reason to keep it:
    // - 'wrong_content': cleared when wrongShow + wrongProduction are both gone AND text is good
    // - 'no_url': cleared when URL is now present
    // - Other reasons: cleared when content tier is complete OR text is good + aggregator signal
    let shouldClear = false;
    if (data.incompleteReason === 'wrong_content') {
      shouldClear = !data.wrongShow && !data.wrongProduction && (contentComplete || textGood);
    } else if (data.incompleteReason === 'no_url') {
      shouldClear = !!data.url;
    } else {
      shouldClear = contentComplete || (textGood && (aggSignal || hasLlmScore(data)));
    }
    if (shouldClear) {
      data.incompleteReason = null;
      data.incompleteDetail = null;
      cleared.push('incompleteReason');
    }
  }

  // BRO-7171 Stage 4: a terminal "text cannot be recovered" record is moot once
  // the full text is here. Retire it with its breadcrumb so a rebase restore
  // does not bring it back (review-write-guard CLEAR_BREADCRUMBS).
  if (data.textUnrecoverable && data.contentTier === 'complete') {
    delete data.textUnrecoverable;
    data.textUnrecoverableClearReason = `text recovered (${new Date().toISOString()})`;
    cleared.push('textUnrecoverable');
  }

  // rejectionReason/rejectedBy: clear ONLY text-fetch rejections (garbage_text) —
  // semantic rejections (wrong_production, wrong_show, not_a_review) describe content
  // issues that text length does not resolve. Clearing them let a Vulture FILM review
  // of Hamlet (rejected as wrong_production) back into reviews.json (2026-04-20).
  const isTextFetchRejection = isTextFetchRejectionReason(data.rejectionReason);
  if (data.rejectionReason && hasText && isTextFetchRejection && !skipRejectionReasonClear) {
    data.rejectionReason = null;
    cleared.push('rejectionReason');
  }
  if (data.rejectedBy && Array.isArray(data.rejectedBy) && data.rejectedBy.length > 0 && hasText && isTextFetchRejection && !skipRejectionReasonClear) {
    // Keep the array but empty it — signals that prior rejection was re-evaluated
    data.rejectedBy = null;
    cleared.push('rejectedBy');
  }

  // SERP retry state: clear when URL has been successfully discovered
  if (data.serpRetryCount != null && data.url) {
    data.serpRetryCount = null;
    cleared.push('serpRetryCount');
  }
  // Pre-publication SERP tally (BRO-4281) is subtracted from serpRetryCount,
  // so it must reset with it or it would inflate a later cycle's budget.
  if (data.serpPrePubCount != null && data.url) {
    data.serpPrePubCount = null;
    cleared.push('serpPrePubCount');
  }
  if (data.serpDiscoveryAbandoned === true && data.url && data.fullText) {
    // Only clear serpDiscoveryAbandoned if we actually have content now — URL alone
    // could be a pre-seeded URL that hasn't been verified by SERP
    data.serpDiscoveryAbandoned = null;
    cleared.push('serpDiscoveryAbandoned');
  }

  // fetchAttempts: informational counter — clear when text has been successfully fetched
  if (data.fetchAttempts != null && hasFetch) {
    data.fetchAttempts = null;
    cleared.push('fetchAttempts');
  }

  // Fetch retry lifecycle gate state (BRO-787): clear once text has actually
  // been fetched — same reasoning as serpRetryCount/serpDiscoveryAbandoned
  // above, applied to the fetch-retry cooldown/abandonment gate instead of
  // the SERP one. Unlike serpRetryAfter (never auto-cleared), fetchRetryAfter
  // IS cleared here — see review-write-guard.js's PROTECTED_FIELDS comment
  // for why it's excluded from that list as a result.
  if (data.fetchRetryAfter != null && hasFetch) {
    data.fetchRetryAfter = null;
    cleared.push('fetchRetryAfter');
  }
  // Pre-publication fetch tally (BRO-4281): the ledger entry it offsets is
  // removed on success (clearFailedFetch), so it resets with fetchRetryAfter.
  if (data.fetchPrePubFailures != null && hasFetch) {
    data.fetchPrePubFailures = null;
    cleared.push('fetchPrePubFailures');
  }
  if (data.fetchDiscoveryAbandoned === true && hasFetch) {
    data.fetchDiscoveryAbandoned = null;
    cleared.push('fetchDiscoveryAbandoned');
  }

  // scoreStatus: 'TO_BE_CALCULATED' is set by score-all-unscored.js / mark-uncalculated-reviews.js
  // when a review couldn't be scored at the time. Once the LLM ensemble (or any other path) writes
  // a finalized score, the placeholder is stale and must clear — getBestScore() in
  // rebuild-helpers.js returns null on TO_BE_CALCULATED at line 336, silently excluding the
  // review from reviews.json with no audit signal beyond a 'no score' counter.
  // Stuart King email 2026-04-27 surfaced this on Flyby (Notion 351637c5-416f-81f2).
  // BRO-5227: isToBeCalculatedScored covers the LLM-score case plus a star
  // rating from a star outlet; the same predicate the rebuild reads.
  if (isToBeCalculatedScored(data)) {
    data.scoreStatus = null;
    cleared.push('scoreStatus');
  }

  // isPreviewPlaceholder (BRO-931 #3): stamped by gather-reviews.js/
  // opening-night-poller.js while a show is still in previews. Since
  // review-guards.js's explainExclusion() now excludes isPreviewPlaceholder
  // files from rebuild (and is-scoreable.ts delegates to the same predicate),
  // a file only reaches hasLlmScore(data)===true here if it was legitimately
  // scored BEFORE that guard shipped (an already-real review, not a stub) —
  // an ensemble score is proof of real content, so the stale bookkeeping flag
  // is safe to clear rather than leaving it to silently re-exclude the file
  // on the next rebuild. Same "clear stale flag on success" shape as the
  // scoreStatus rule above.
  if (data.isPreviewPlaceholder === true && hasLlmScore(data)) {
    data.isPreviewPlaceholder = null;
    cleared.push('isPreviewPlaceholder');
  }

  // manualClearFallback*: recorded when a human-cleared (wrongProduction/wrongShow
  // manual clear) file's Haiku rescue fails to produce a score, so the next run
  // can back off instead of re-attempting immediately (P1 352637c5-416f-81ab).
  // Clear once the file actually has a score — the failure is moot.
  if (data.manualClearFallbackFailedAt != null && hasLlmScore(data)) {
    data.manualClearFallbackFailedAt = null;
    data.manualClearFallbackFailureReason = null;
    data.manualClearFallbackAttempts = null;
    data.manualClearFallbackAbandoned = null;
    cleared.push('manualClearFallbackFailedAt');
  }

  return cleared;
}

/**
 * A rejection about the FETCHED BODY (garbage_text), not about the article: a good
 * refetch clears it (above). Semantic verdicts (not_a_review, wrong_show,
 * wrong_production) stay. Shared with text-gap-classify (BRO-9329), so the gap
 * engine keeps open exactly the rejections a recovered text can lift.
 */
function isTextFetchRejectionReason(reason) {
  return reason === 'garbage_text';
}

module.exports = {
  clearFailureFlags,
  isTextFetchRejectionReason,
  hasCompletText,
  hasLlmScore,
  hasAggregatorSignal,
  hasSuccessfulFetch,
};
