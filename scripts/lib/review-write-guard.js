/**
 * Review Write Guard
 *
 * Prevents accidental destruction of scored/collected review data.
 * Any script that writes review JSON files should use safeWriteReview()
 * instead of raw fs.writeFileSync().
 *
 * Protected fields: assignedScore, llmScore, fullText, contentTier,
 * contentVerification, ensembleData, llmMetadata.
 *
 * Rules:
 * - If an existing file has a scored field and the new data doesn't,
 *   the scored field is preserved from the existing file.
 * - Set force=true to bypass (for intentional score clearing like rescoring).
 *
 * Used by:
 * - scripts/sweep-we-aggregators.js
 * - scripts/lib/review-file-writer.js (createOrMergeReviewFile, writeManualReview)
 * - scripts/ingest-manual-review.js (via review-file-writer)
 * - Any future script that writes to data/review-texts/
 *
 * URL-change invariant (Notion 399637c5): safeWriteReview() and
 * review-normalization.js mergeReviews() both enforce, via
 * lib/url-change-invariant.js, that a write moving a file's url to a different
 * canonical article clears old-URL-derived state (flags, excerpts, stars,
 * scores, text) and records a durable `_urlChangedClear` breadcrumb that
 * isIntentionalClear() honors so rebase-restores don't resurrect it.
 *
 * NOT used by (bespoke preservation, keep in sync with PROTECTED_FIELDS):
 * - scripts/gather-reviews.js URL-replacement path (line ~3101). Imports
 *   PROTECTED_FIELDS and intersects with REPLACE_CLEAR_FIELDS to derive its
 *   own preserve list. If you add a field here that should be cleared on
 *   URL replacement, also add it to REPLACE_CLEAR_FIELDS there.
 * - scripts/collect-review-texts.js terminal-state gate updates (intentional
 *   narrow patches that don't touch PROTECTED_FIELDS; see Notion P1 card).
 */

const { isReviewTextFile } = require('./review-text-sidecars');
const fs = require('fs');
const path = require('path');
const { parseRating } = require('./score-conversion-rules');
// Lazy: scripts/lib is copied flat into fixtures and sparse checkouts that carry no subdirectory, so a top-level require would break them.
const laneBypasses = (...args) => require('./opening-night-lane/trust-model').laneBypasses(...args);
const { validateTemporalAttribution } = require('./temporal-byline-guard');
const { wouldFormDuplicateCycle: _wouldFormDuplicateCycleN } = require('./duplicate-cycle');
const { shouldFlipDuplicateDirection } = require('./duplicate-direction-heal');

// Lazy-loaded, memoized once per process — safeWriteReview is called
// thousands of times per rebuild run and shows.json rarely changes mid-run.
// Keyed by the shows.json path (BRO-8107): SHOWS_JSON_PATH points a test at a
// fixture, and a change of path rebuilds the cache.
const { showsJsonPath: _showsJsonPath, readShowsList: _readShowsList } = require('./shows-json-path');
let _showsByIdCache = null;
let _showsByIdCachePath = null;
let _siblingOpeningsCache = null;
function _getShowById(showId) {
  const p = _showsJsonPath();
  if (!_showsByIdCache || _showsByIdCachePath !== p) {
    _showsByIdCache = new Map();
    _showsByIdCachePath = p;
    _siblingOpeningsCache = null;
    try {
      for (const s of _readShowsList(p)) { if (s && s.id) _showsByIdCache.set(s.id, s); }
    } catch { /* leave cache empty — guard below just no-ops */ }
  }
  return _showsByIdCache.get(showId) || null;
}
// Stable array of the same shows (url-names-other-show caches its prepared
// candidates by array identity).
let _showsListCache = null;
let _showsListCacheFor = null;
function _getShowsList() {
  _getShowById('');
  if (_showsListCacheFor !== _showsByIdCache) { _showsListCache = [..._showsByIdCache.values()]; _showsListCacheFor = _showsByIdCache; }
  return _showsListCache;
}

// Same-title sibling openings for the cross-market quarantine below. Derived
// from the SAME shows map _getShowById populates, so a test that seeds the
// cache seeds both. Built once per process — buildSiblingOpeningsMap is O(shows)
// and safeWriteReview runs thousands of times per rebuild.
function _getSiblingOpenings(showId) {
  _getShowById(showId); // ensure _showsByIdCache is populated
  if (!_siblingOpeningsCache) {
    const { buildSiblingOpeningsMap } = require('./cross-market-contamination');
    _siblingOpeningsCache = buildSiblingOpeningsMap(
      [..._showsByIdCache.values()],
      (d) => (d ? new Date(d) : null)
    );
  }
  return _siblingOpeningsCache.get(showId) || [];
}

/**
 * BRO-8090 root cause: both quarantines below "belong to the sibling" yet were filed under _pending/<this show>, where
 * the drain later settled them as out-of-window junk. Quarantine under the unique corroborated same-title sibling whose
 * window holds the date (same rule as the drain, pending-sibling-productions.resolveOutOfWindowStub); otherwise here.
 * Returns { dirId, payload }.
 */
function _quarantineTarget(parentDirName, show, payload, filePath) {
  try {
    _getShowById(parentDirName);
    const dirId = require('./pending-sibling-productions').intakeShowIdForStub(show && { ...show, id: show.id || parentDirName },
      [..._showsByIdCache.values()], require('./pending-triage').stubDateIso(payload && payload.publishDate), payload);
    if (dirId && dirId !== parentDirName) {
      // Never overwrite a file the sibling already has under that name: keep the quarantine in our own dir then.
      const dest = filePath && path.join(path.dirname(path.dirname(filePath)), '_pending', dirId, path.basename(filePath));
      if (dest && fs.existsSync(dest)) return { dirId: parentDirName, payload };
      const moved = require('./pending-sibling-productions').stripForeignShowFlags({ ...payload, showId: dirId, rehomedFrom: parentDirName, rehomedAt: new Date().toISOString() });
      return { dirId, payload: moved };
    }
  } catch (e) { console.warn(`[review-write-guard] sibling quarantine routing skipped: ${e.message}`); }
  return { dirId: parentDirName, payload };
}

// Test-only: seed the shows cache directly so date-plausibility.test.mjs can
// exercise safeWriteReview's quarantine routing without depending on the real
// data/shows.json corpus.
function _setShowsCacheForTest(map) { _showsByIdCache = map; _showsByIdCachePath = map ? _showsJsonPath() : null; _siblingOpeningsCache = null; }

// Fields that represent collected/scored data and must not be silently erased.
// KEEP IN SYNC with .github/actions/push-review-texts/action.yml PROTECTED array.
const PROTECTED_FIELDS = [
  // URLs of duplicate files merged into this one and deleted (BRO-4414). Losing
  // this list lets a writer re-adopt a loser's URL and wipe this review's text
  // and score. Read by scripts/lib/merged-duplicate-urls.js.
  'mergedDuplicateUrls',
  'assignedScore',
  'crossOutletVerified',
  // Audit-trail fields for the crossOutlet triage (audit-cross-outlet-
  // attributions.js / fix-cross-outlet-attributions*.js). The boolean flags
  // (crossOutletVerified, wrongAttribution below) were already protected,
  // but the notes/rename-history weren't — a rebase could silently drop WHY
  // a file was verified/renamed while the flag itself survived, defeating
  // the undo/audit trail (ship-check adversarial finding, task #991).
  'crossOutletVerifiedNote',
  'crossOutletOriginalCritic',
  'crossOutletOriginalOutletId',
  'humanReviewScore',
  'adjudicatedScore',
  'adjudicationNote',
  // BRO-4849: the retraction record the adjudicatedScore clear breadcrumb reads; a restore that dropped it would
  // resurrect the retracted score on the next write.
  'adjudicatedScoreInvalidated',
  'manualContentTier',
  // BRO-8691: the hash-bound corroborated-complete verdict classifyContentTier reads; lost on a rebase, the tier flips back.
  'corroboratedComplete',
  // and its withdrawal stamp (CLEAR_BREADCRUMBS): lost, a restore resurrects the withdrawn verdict/pin.
  'corroboratedCompleteClearReason',
  'originalScore',
  'originalScoreSource',
  'originalScoreNormalized',
  'llmScore',
  'llmMetadata',
  'fullText',
  'contentTier',
  'contentTierReason',
  'contentVerification',
  'ensembleData',
  'tierReason',
  'showTitle',
  'textFetchedAt',
  'textWordCount',
  'textStatus',
  'sourceMethod',
  'isFullReview',
  'wrongFullText',
  'wrongShow',
  'wrongShowReason',
  'wrongProduction',
  'wrongProductionNote',
  'originalScoreCleared',
  'originalScoreClearedReason',
  // Retires the clear above when a page-structure star superseded it (BRO-3171).
  'originalScoreClearSupersededBy',
  'originalScoreClearSupersededAt',
  'previousOriginalScore',
  'humanReviewNote',
  'humanReviewedWrongProduction',
  // Human-verified escape hatch for review-guards.js's listingPageUrl rule (2026 audit S1-T0) — same family as the *ManualClear breadcrumbs below.
  'listingPageUrlManualClear',
  'humanReviewedWrongArticle',
  // Operator opt-out for the anticipatory pre-opening gate (content-filters.js
  // isAnticipatoryPreviewPost). Same family as the two above and it was simply
  // missing (BRO-2828). It became load-bearing once collect-review-texts.js
  // stopped blanket-deleting the anticipatory flag on URL recovery: this field
  // is now the operator's clear path, so losing it to a CI rebase would leave
  // an intentionally-cleared review silently re-excluded with no way to say so.
  'humanReviewedEarlyPublish',
  'wrongProductionManualClear',
  'wrongArticleManualClear',
  'wrongShowManualClear',
  // "This file is not a review at all" — a human/audit exclusion (allegra-west-end-2026
  // westend--peter-quilter.json, 2026-08-14: a ticketing/listing page whose recorded
  // critic was the show's playwright, lifted out of the page's Creative-team block).
  // Read by the rebuild gate (rebuild-all-reviews.js ~2820), review-guards.js ~2939,
  // opening-signal.js, date-plausibility.js, star-score-mismatch.js and t1-silent-gap.js
  // — every one of them EXCLUDES the file when the flag is true. Nothing in the repo
  // writes it (grep: zero producers), so it only ever arrives by hand; that is exactly
  // the profile that gets silently dropped on a bot rebase, re-including a non-review
  // and reddening Data Validation on the same record. The reason/setAt/setBy siblings
  // are protected alongside the boolean for the same reason every other *Reason/*At/*By
  // trio here is: a protected flag with no provenance is an audit-trail hole (cf. the
  // wrongShowReasonAt/wrongProductionReasonAt note below).
  // NOTE deliberately NOT protected: rejectionReason / rejectedAt / rejectedBy /
  // rejectionReasoning. They look like the same family but are CI-derived, and two
  // scripts intentionally clear them with no PROTECTED_FIELDS breadcrumb —
  // flag-combined-reviews.js (~line 116, clearing a stale wrong_show rejection so
  // the scorer's UNSCORED / needsRescore queries stop excluding the file — the
  // girl-interrupted deadlock) and split-multi-show-roundups.js (~line 234, after
  // trimming a roundup down to its own show's section, via a direct
  // fs.writeFileSync that never goes through safeWriteReview). Protecting them
  // would make both clears no-ops on the next rebase and resurrect exactly the
  // deadlock they exist to break.
  //
  // Task #1624: NOT being in PROTECTED_FIELDS does not exempt a field from the
  // separate merge-mode restore pass below (safeWriteReview's "keep any existing
  // field not in newData" loop), which restores ANY field — protected or not —
  // deleted via plain `delete data.X` when the on-disk file still has a value.
  // flag-combined-reviews.js was hitting exactly that: its rejectionReason/
  // rejectedBy/rejectedAt/rejectionReasoning/rescoreCompletedAt deletes were
  // silently reverted every run. Fixed there by null-assigning instead of
  // deleting (null is not `undefined`, so the merge loop leaves it alone).
  // split-multi-show-roundups.js is unaffected because it writes directly via
  // fs.writeFileSync and never calls safeWriteReview for this path.
  'isNotReview',
  'isNotReviewReason',
  'isNotReviewSetAt',
  'isNotReviewSetBy',
  // Breadcrumb that makes an intentional UNSET of isNotReview possible (a record
  // later proven to be a real review). Self-protecting, like wrongShowManualClear:
  // if the breadcrumb itself were droppable the restore would resurrect the flag it
  // was raised to retire. See CLEAR_BREADCRUMBS below.
  'isNotReviewManualClear',
  // Same breadcrumb for the isNonReview family (BRO-5130): a person's "this is a
  // review" clear (isNonReview=false + nonReviewManualClear). Self-protecting; no
  // code retracts it, so a rebase-time restore must never drop it.
  'nonReviewManualClear',
  // The isNonReview verdict itself (BRO-3106). Unprotected, a manual "this is a
  // scraped contact page, not a review" flag could be dropped by a rewrite or
  // the push-time restore while every sibling exclusion flag (wrongShow,
  // wrongProduction, isNotReview) survived. Every clear path sets
  // isNonReview=false (+ reason null), which CLEAR_BREADCRUMBS honors below.
  'isNonReview',
  'isNonReviewReason',
  // BRO-9070: the automatic coverage-holes settler's no-edit verdicts and failure counter. Lost on a rebase, the
  // settler would pay for the same model vote again and its stuck-counter would restart.
  'coverageHoleSettlement',
  // BRO-9281: the held-out settler's verdicts (cross-show URL flags, held-out queue) and failure counter, same reason.
  'heldOutSettlement',
  // BRO-9286: the live wrong-production settler's verdicts and failure counter, same reason.
  'liveWrongProductionSettlement',
  // BRO-9409: the unnamed-show settler's verdicts and failure counter, same reason.
  'showMentionSettlement',
  // BRO-10305: which run of the title a hidden review reviews (settle-hidden-sibling-reviews.js), same reason.
  'siblingRefile', 'siblingRefetch',
  'wrongProductionOverride',
  'wrongProductionOverrideReason',
  'wrongProductionOverrideSetAt',
  'wrongProductionOverrideSetBy',
  'wrongProductionClearedNote',
  'wrongShowOverride',
  'wrongShowOverrideReason',
  'wrongShowOverrideAt',
  'wrongShowNote',
  'wrongShowAutoCleared',
  'wrongShowAutoClearedAt',
  'wrongProductionAutoCleared',
  'wrongProductionAutoClearedAt',
  'wrongProductionReason',
  // When the *Reason fields were STAMPED. Every sibling *At above is protected;
  // these two were not, so the timestamp on an audit-asserted flag was silently
  // dropped by the push-time restore on the next rebase while the flag itself
  // survived — leaving a protected flag with no provenance date, which is what
  // the wrongProduction provenance lint (task #1109) exists to prevent.
  // Written by scripts/audit-wrongshow-autoclear-conflicts.js --fix
  // (ship-check finding, 2026-08-09).
  'wrongShowReasonAt',
  'wrongProductionReasonAt',
  // rediscover-review-urls.js breadcrumb: prior wrong-flag values recorded when a
  // URL is rediscovered and the flags are deleted for re-scrape. Protected so the
  // intentional-clear signal (CLEAR_BREADCRUMBS) survives a rebase rather than
  // being lost, which would let the restore resurrect the stale flag.
  '_previousWrongFlags',
  // url-change-invariant.js breadcrumb: fields cleared because the file's url
  // moved to a different canonical article (Notion 399637c5). Same rationale as
  // _previousWrongFlags — isIntentionalClear() keys on it, so losing it on a
  // rebase would let the restore resurrect old-URL-derived flags/scores.
  '_urlChangedClear',
  // error-page-verdict.js breadcrumb (BRO-7171): verdicts judged on a saved
  // error page, voided when real text was accepted. isIntentionalClear() keys
  // on it; lost on a rebase, the restore would resurrect the voided verdicts.
  'errorPageVerdictVoid',
  // BRO-10085: junk page set aside with the verdicts read from it (junkPageClearedField keys on it), and the vote's stamp.
  'junkPageSetAside',
  'junkPageSettlement',
  'wrongAttribution',
  'wrongAttributionReason',
  'manualContentTier',
  // BRO-8691: the hash-bound corroborated-complete verdict classifyContentTier reads; lost on a rebase, the tier flips back.
  'corroboratedComplete',
  // and its withdrawal stamp (CLEAR_BREADCRUMBS): lost, a restore resurrects the withdrawn verdict/pin.
  'corroboratedCompleteClearReason',
  'designation',
  'isCriticsPick',
  'duplicateOf',
  'duplicateReason',
  // Task #1256 — duplicate-of-flagged-twin inheritance breadcrumb. A human
  // (or self-heal script) verified this file's content is genuinely distinct
  // from its duplicateOf sibling's content-wrongness flag (wrongShow/
  // wrongProduction/isNonReview), so scripts/lib/review-guards.js's
  // duplicateOfInheritedFlag() should NOT propagate that flag onto this
  // file. Same failure mode as duplicateClearReason above (PROTECTED_FIELDS
  // comment): an unprotected breadcrumb gets silently dropped on rebase and
  // resurrects the exclusion on a genuinely-cleared file.
  'duplicateOfFlagInheritanceCleared',
  'publishDateVerified',
  'publishDateSource',
  // Opening-night manual-ingest overrides — rebuild guards read these to bypass
  // date, market, tour, film, and routing flags. Missing from this list means
  // a CI push that rebases our commits silently drops them and the review
  // gets re-flagged on the next rebuild. See Beaches 2026-04-22 postmortem.
  'allowEarlyDate',
  'allowLateDate',
  'allowCrossMarket', '_auditAllowCrossMarket',
  'allowTourSignal',
  'allowTourSignalReason',
  'allowFilmSignal',
  'allowFilmSignalReason',
  'routedFromShowId',
  // Undo record of a tour move (tour-backfill.js prepareTourMove /
  // clearStaleScoringFailure). The manualClearFallback* breadcrumb reads it,
  // so it must survive a rebase alongside routedFromShowId (BRO-4656).
  'routedPriorVerdicts',
  'urlVerified',
  // BRO-7841: outlet pulled the review; must survive rewrites by collectors or the dead link comes back.
  'urlDead', 'urlDeadAt', 'urlDeadUrl', 'urlDeadStatus', 'urlRestoredAt',
  // Provenance marker (BRO-121): distinguishes an automated flip-flop pin
  // from a real human urlVerified decision. Must survive rebases alongside
  // urlVerified itself, or a restored file loses the marker and becomes
  // indistinguishable from a genuine manual verification.
  'urlVerifiedAuto',
  'urlManualOverride',
  'urlManualOverrideNote',
  // Additional override flags added in Rocky Horror 2026-04-23 postmortem (Session 2 #7):
  // losing any of these on rebase silently re-flags a manually-verified review.
  'humanReviewedTour',
  'humanReviewScoreProvisional',
  'humanReviewScoreClearedForLlm',
  'isTourReview',
  'isLikelyTourReview',
  // Aggregator thumb signals used by P2 thumb-validated-LLM path in getBestScore.
  // Losing these drops low-conf LLM reviews that would otherwise ship.
  'dtliThumb',
  'bwwThumb',
  // SERP retry state — set by collect-review-texts.js + gather-reviews.js lifecycle guard.
  // Losing these on rebase causes the cooldown to reset, which means a single
  // rebase can re-trigger 13K stuck wrong_content files. See sprint-plan-serp-cost-reduction.md S1-T1.
  // NOTE: serpRetryCount/serpDiscoveryAbandoned are intentionally excluded — clearFailureFlags()
  // clears them on success. serpRetryAfter is still protected (controls backoff timing).
  'serpRetryAfter',
  // Fetch retry lifecycle gate state (BRO-787, same pattern as the SERP fields
  // above, applied to failed-fetches.json retries instead of SERP calls —
  // see scripts/lib/review-guards.js shouldRetryFetch/recordFetchAttempt).
  // NOTE: BOTH fetchRetryAfter and fetchDiscoveryAbandoned are intentionally
  // excluded here — unlike serpRetryAfter, clearFailureFlags() clears
  // fetchRetryAfter too (not just fetchDiscoveryAbandoned) once a fetch
  // actually succeeds, so protecting it here would fight that null-write on
  // the next rebase. Durability across a REBASE (as opposed to a same-run
  // clear) still comes from push-review-texts/action.yml's ACTION_EXTRA list
  // and restore-protected-fields.js's MANUAL_FIELDS list — both include them.
  // Same for the pre-publication tallies fetchPrePubFailures/serpPrePubCount
  // (BRO-4281): clearFailureFlags() nulls them on success, so they live in
  // ACTION_EXTRA + MANUAL_FIELDS, not here.
  'wrongShowRetryAt', // existing bug fix — was silently droppable on rebase
  // Manual-clear Haiku-fallback failure state (P1 352637c5-416f-81ab). A rebase
  // conflict resolver that picks the remote/longer-text side on ties would
  // silently drop these and resurrect the infinite re-scoring credit loop the
  // whole fix exists to stop — same class of bug as serpRetryAfter above.
  'manualClearFallbackFailedAt',
  'manualClearFallbackFailureReason',
  'manualClearFallbackAttempts',
  'manualClearFallbackAbandoned',
  // Bug #10: manually-set pull quotes must survive rebuilds and LLM overrides.
  'pullQuote',
  // Lock audit-trail metadata (Lost Boys 2026-04-27 Gap #6). Set by
  // /api/admin/lock-score; surfaced on /admin/locks. Without explicit
  // protection, a rebase + rebuild round-trip would silently strip the
  // rationale + actor + timestamp, making the audit trail useless.
  'lockedReason',
  'lockedAt',
  'lockedBy',
  'lockedAcrossTier',
  'priorScoreAtLock',
  // Per-file protection array — unions with this global list in
  // getEffectiveProtectedFields(). Must self-protect so ingest-manual-review's
  // per-record locks can't be cleared by a rebase.
  'protectedFields',
  // Task #97 audit: strip-stale-single-model-scores.js --before-opening mode
  // nulls assignedScore/llmScore/llmMetadata/ensembleData to remove prior-
  // production contamination (opening-night-express.yml), stamping these two
  // breadcrumbs. Without protecting them, the SAME job's later push-review-
  // texts restore step sees committed HEAD (checked out before the strip)
  // still carrying the old score and resurrects it in the very run that
  // cleared it — silently defeating the contamination strip every time.
  // needsRescore is protected alongside so a lost stamp doesn't strand the
  // file scoreless-and-unqueued. staleScoredBeforeOpeningAt is the freshness
  // stamp the CLEAR_BREADCRUMBS predicate below gates on (codex adversarial
  // review, task #97: a bare boolean with no reset would suppress restoring
  // ANY future, unrelated score loss on this file forever).
  'staleScoredBeforeOpening',
  'staleScoredBeforeOpeningAt',
  // Same bug class, stale-automated-text-verdict.js: clearing a stale
  // not_a_review/garbage_text verdict parks the score computed from the old
  // body (llmScore/ensembleData/adjudicatedScore/assignedScore → null) and
  // stamps these two, which the CLEAR_BREADCRUMBS entries below honor.
  'staleTextVerdictScoreParked',
  'staleTextVerdictScoreParkedAt',
  // BRO-4391: one-shot stamp that a wrong_production verdict was re-judged with
  // the show's declared priorRuns/tourLegs in the prompt. Dropping it would
  // re-arm isPreContextWrongProduction and loop clear→rescore→re-reject.
  'productionVerdictRecheckedAt',
  'needsRescore',
  // Task #1237 audit (same bug class as #97 above): apply-audit-flags.js deletes
  // fullText/assignedScore/ensembleData and sets fullTextWrongAuthor=true when a
  // review's byline doesn't match its critic (contamination removal). Without
  // protecting the flag + its freshness stamp, the SAME job's later push-review-
  // texts restore step sees committed HEAD (checked out before apply-audit-flags.js
  // ran) still carrying the wrong-author fullText/score and resurrects it —
  // silently undoing the exact contamination removal this script exists to do.
  // fullTextWrongAuthorAt is the freshness stamp the CLEAR_BREADCRUMBS predicate
  // below gates on (mirrors staleScoredBeforeOpeningAt — a bare boolean with no
  // reset would suppress restoring ANY future, unrelated data loss on this file
  // forever). Reset alongside fullTextWrongAuthor by the byline-recovery paths in
  // collect-review-texts.js and backfill-theaterlife-bylines.js.
  'fullTextWrongAuthor',
  'fullTextWrongAuthorAt',
  // Task #1259 audit (same bug class as #97/#1237 above): audit-stuck-rescore-
  // flags.js --fix deletes needsRescore/rescoreReason/lateStarAnchorBand when a
  // flag is permanently stuck (the scorer would reject the file, so the flag
  // can never clear itself). It runs in the SAME enrich-reviews.yml job that
  // later calls push-review-texts — without protecting the breadcrumb + its
  // freshness stamp, that restore step sees committed HEAD (checked out before
  // the audit ran) still carrying the stuck flag and resurrects it, silently
  // undoing the exact clear the audit exists to do. stuckRescoreClearedAt is
  // the freshness stamp the CLEAR_BREADCRUMBS predicate below gates on (mirrors
  // staleScoredBeforeOpeningAt/fullTextWrongAuthorAt — a bare boolean with no
  // reset would suppress restoring ANY future, unrelated re-flag of this file
  // forever). No reset path clears it: strip-stale-single-model-scores.js is
  // the one producer that nulls needsRescore (rather than deleting it or
  // writing a real `true`), but it never runs in the SAME job as
  // audit-stuck-rescore-flags.js --fix, so it can't race this breadcrumb
  // within the freshness window this stamp is scoped to bridge — every OTHER
  // producer re-flags with a real (non-empty) `true`, which never reaches the
  // empty-field restore-suppression path this breadcrumb guards (see
  // review-write-guard test file).
  'stuckRescoreCleared',
  'stuckRescoreClearedAt',
  // rescoreReason/lateStarAnchorBand were not previously protected — nothing
  // needed to intentionally clear them until this fix. Both are cleared
  // alongside needsRescore by audit-stuck-rescore-flags.js --fix and must be
  // PROTECTED for the CLEAR_BREADCRUMBS entries above to have any effect (the
  // restore loop only iterates PROTECTED fields).
  'rescoreReason',
  'lateStarAnchorBand',
  // BRO-117: enqueue stamp written by markRescoreFlagged() (rescore-lifecycle.js)
  // alongside needsRescore. Protected for the same reason as needsRescore: a
  // restore that brings the flag back without its stamp loses the only
  // evidence of when it was queued. Retired with the flag by
  // markRescoreComplete() and audit-stuck-rescore-flags.js --fix, so it shares
  // needsRescore's CLEAR_BREADCRUMBS union below.
  'rescoreFlaggedAt',
  // NOTE: rescoreCompletedAt is intentionally NOT protected, even though
  // _freshRescoreCompleted (the CLEAR_BREADCRUMBS predicate for needsRescore)
  // reads it — same shape as duplicateClearReason below. flag-combined-
  // reviews.js null-assigns it as part of clearing the whole rejection family
  // (girl-interrupted deadlock fix) with no registered clear breadcrumb of its
  // own; protecting it makes that null-assignment a permanent no-op (proved by
  // tests/unit/review-write-guard.test.mjs "flag-combined-reviews.js pattern:
  // null-assigning the rejection family sticks", which went red the moment
  // this field was added here). See the READ_UNPROTECTED_ALLOWLIST entry in
  // tests/unit/intentional-clear-breadcrumb.test.mjs for the full rationale.
  // BRO-3225: the field-scoped retraction breadcrumb (_recordClearBreadcrumbRetraction)
  // that makes deleting a PROTECTED clear-breadcrumb field (e.g. wrongProductionAutoCleared)
  // legible to safeWriteReview as intent rather than data loss. Read by
  // _clearBreadcrumbRetracted (the CLEAR_BREADCRUMBS predicate several of the wrong-flag
  // auto-clear entries above delegate to), but was never itself in PROTECTED_FIELDS —
  // meaning the SAME git-level restore this breadcrumb exists to defeat could silently
  // drop the breadcrumb's own fields, since LOOP 1 (the git-level restore) only iterates
  // PROTECTED fields. Found by the BRO-3225 mirror-invariant test, which asks the reverse
  // question of "every CLEAR_BREADCRUMBS key is reachable": is every field a predicate
  // itself READS also durable?
  'clearBreadcrumbRetracted',
  'clearBreadcrumbRetractedAt',
  'clearBreadcrumbRetractedFields',
  // BRO-7171 Stage 4: the terminal "text cannot be recovered" record
  // (gap-terminal.js) is an owner/evidence decision a rebase must not drop;
  // clearing it needs textUnrecoverableClearReason (CLEAR_BREADCRUMBS below),
  // and a url change clears it (url-change-invariant URL_DERIVED_FIELDS).
  'textUnrecoverable',
  'textUnrecoverableClearReason',
  // NOTE: incompleteReason + incompleteDetail are intentionally NOT in this list.
  // They are derived fields that rebuild re-classifies every run. Having them here
  // caused stale 'wrong_content' flags to be preserved even after collect-review-texts.js
  // fetched correct content — blocking valid reviews from reviews.json.
  // clearFailureFlags() clears them explicitly on success paths. (Pattern Card #1,
  // Notion 346637c5-416f-8154-9500-f09fd49e5a2a, 2026-04-17)
];

/**
 * Generalized intentional-clear breadcrumbs.
 *
 * Rebase-time restorers (.github/actions/push-review-texts/action.yml and
 * scripts/lib/restore-protected-fields.js) treat an empty PROTECTED field whose
 * committed/remote counterpart had content as data-loss and revert it. That is
 * correct UNLESS the empty value is a DELIBERATE clear carrying a durable
 * breadcrumb — otherwise a CI rebase silently re-flags a human-verified review.
 *
 * Originally only duplicateOf/duplicateReason had this exception (via
 * duplicateClearReason). It is the same failure mode for the manual-clear
 * families that NULL or DELETE a flag and leave a durable signal:
 * wrongProduction (manual clear / override / humanReviewedWrongProduction:false),
 * wrongShow (review-guards.js wrongShowCleared), wrong-article, originalScore
 * (originalScoreCleared, set by fix-p0-score-corruption.js), and the rediscover
 * reset (rediscover-review-urls.js deletes wrongProduction/wrongShow for re-scrape
 * and records _previousWrongFlags). Without honoring the breadcrumb, a CI rebase
 * resurrects the stale flag and re-flags the review (or makes rediscover a no-op).
 *
 * Each entry maps a PROTECTED field to a predicate over the LOCAL record that
 * returns true when an empty value is an intentional clear. The wrong-flag and
 * originalScore breadcrumb fields are themselves in PROTECTED_FIELDS, so they survive
 * a rebase. duplicateClearReason is the one exception: it is intentionally NOT
 * protected (it must stay nullable — review-write-guard nulls it when a sibling
 * becomes a live duplicate again, see ~line 351), but the action.yml push-restore
 * reads it from the SAME working tree that wrote it, so it is still reliable on
 * that path. KEEP IN SYNC with the inline copy in
 * .github/actions/push-review-texts/action.yml (it requires this module).
 *
 * The predicates MIRROR the canonical "is-cleared" semantics used for inclusion
 * (review-guards.js) — not a broader/looser set — so the restore never diverges
 * from what the rebuild itself treats as cleared. NOTE: rebuild's
 * wrongProductionAutoCleared/wrongShowAutoCleared are STRING annotations (and set
 * the flag to `false`, which is not "empty"), so they are deliberately NOT
 * treated as clear breadcrumbs here — that matches review-guards.js, which also
 * ignores them. originalScoreCleared is sticky (never reset); the trade-off is
 * acceptable because backfill-original-scores.js already skips cleared files, so
 * a legitimate re-acquire of originalScore does not flow through the restore.
 */
const _isEmptyValue = (v) => v === undefined || v === null
  || (typeof v === 'string' && v.length === 0)
  || (Array.isArray(v) && v.length === 0);

// rediscover-review-urls.js DELETES wrongProduction/wrongShow (+reasons) to force a
// fresh re-scrape of a rediscovered URL, recording the prior values in
// _previousWrongFlags. That deletion is an intentional clear — the classifiers
// re-derive the flags on the next enrich pass — but without honoring this marker
// the rebase-restore resurrects the stale flag and rediscover becomes a no-op for
// flagged reviews (the whole point being to re-scrape wrong_content). Sub-field
// precise so it only suppresses restore of a flag rediscover actually cleared.
// BRO-3171 retirement breadcrumb. Honoured only when this write is the one
// retiring: if the committed copy already carries the same retirement, a clear
// set on it since then is a re-clear, and a stale copy (breadcrumb, no clear)
// must not delete it.
const _scoreClearSuperseded = (d, committed) =>
  typeof d.originalScoreClearSupersededBy === 'string' && d.originalScoreCleared !== true
  && !(committed && committed.originalScoreClearSupersededAt
    && committed.originalScoreClearSupersededAt === d.originalScoreClearSupersededAt);

const _rediscoveredWrongProduction = (d) =>
  !!(d._previousWrongFlags && d._previousWrongFlags.wrongProduction);
const _rediscoveredWrongShow = (d) =>
  !!(d._previousWrongFlags && d._previousWrongFlags.wrongShow);

// Canonical "human cleared wrongProduction" predicate — EXACTLY the triplet used
// by the rebuild nuclear guard (scripts/rebuild-all-reviews.js ~2041) and
// isLikelyStaleWrongProduction (scripts/lib/review-guards.js ~815). Do not add
// wrongProductionAutoCleared (string-typed, flag set false not deleted) or
// wrongProductionClearedNote (always co-occurs with ManualClear) — that would
// drift from the canonical predicate. The rediscover reset is the one non-human
// clear honored here (separate, sub-field-gated signal).
const _wrongProductionCleared = (d) =>
  d.wrongProductionManualClear === true ||
  d.wrongProductionOverride === true ||
  d.humanReviewedWrongProduction === false ||
  _rediscoveredWrongProduction(d);

// FRESH rebuild-time auto-clear breadcrumb (2026-08-04). The rebuild's
// wrongProduction self-heal passes DELETE the flag and stamp
// wrongProductionAutoCleared(+At) — but the push-time restore treated that
// deletion as data loss and resurrected the flag from HEAD in the SAME run
// ("Protected: …liamodell--liam-odell.json (wrongProduction,
// wrongProductionNote)"), making every auto-clear a no-op forever. This is a
// RESTORE-scope breadcrumb only: it is deliberately NOT added to
// _wrongProductionCleared (which mirrors the canonical is-cleared triplet used
// by scoring/guards — see comment above). Freshness-gated so a years-old stamp
// on a legitimately re-flagged file can never suppress a real data-loss
// restore: only clears stamped within the last 7 days count, and all rebuild
// clear paths stamp wrongProductionAutoClearedAt.
const AUTO_CLEAR_FRESH_DAYS = 7;

/**
 * Invalidate the auto-clear breadcrumb when a writer RE-FLAGS wrongProduction.
 * Without this, a legitimate re-flag within AUTO_CLEAR_FRESH_DAYS could be
 * suppressed by the still-fresh stamp if a stale checkout (carrying the cleared
 * state) races the push — the inverted ping-pong (ship-check 2026-08-04).
 * Every `wrongProduction = true` writer should call this.
 *
 * @param {object} d - review record being flagged (mutated in place)
 */
function invalidateWrongProductionAutoClear(d) {
  if (!d) return;
  const retracted = [];
  if (!_isEmptyValue(d.wrongProductionAutoCleared)) retracted.push('wrongProductionAutoCleared');
  if (!_isEmptyValue(d.wrongProductionAutoClearedAt)) retracted.push('wrongProductionAutoClearedAt');
  delete d.wrongProductionAutoCleared;
  delete d.wrongProductionAutoClearedAt;
  // BRO-6716: a rebuild self-heal marker is clear evidence for re-tiering
  // (stale-wrong-content-tier.js). A re-flag retracts it so a later loss of the
  // flag cannot ride it back onto the site. Null, not delete: the merge-mode
  // restore pass resurrects a deleted field that is still on disk (#1624).
  if (d.wrongProductionSelfHealed) { d.wrongProductionSelfHealed = null; d.wrongProductionSelfHealReason = null; }
  // BRO-2708: deleting the fields is not enough. Both are PROTECTED, so a NON-force
  // safeWriteReview reads the absence as data loss and restores them unless the incoming
  // payload carries the registered clear breadcrumb. rebuild-all-reviews.js:1593 is exactly
  // that shape — re-flag, invalidate, write without force — and the breadcrumb came straight
  // back, leaving wrongProduction=true beside a live wrongProductionAutoCleared. Measured on
  // a real rebuild: that write returned preserved:[wrongProductionAutoCleared,
  // wrongProductionAutoClearedAt]. It hits EVERY record that reaches this path, not only the
  // ones a previous drain had stamped.
  //
  // Recording the retraction here is what makes the delete legible to the guard. It is safe
  // to mint because _clearBreadcrumbRetracted is LIVE-SCOPED (see there): the stamp goes
  // inert the moment the field it names is non-empty again, so it cannot linger as a standing
  // permission to lose that field later. It is also the behaviour the re-flag callers already
  // depend on — see the contract spelled out at audit-wrongshow-autoclear-conflicts.js:142-151,
  // where failing to invalidate lets the push-time restore re-clear a freshly re-asserted flag
  // ("the inverted-ping-pong bug the helper was written to prevent").
  _recordClearBreadcrumbRetraction(
    d,
    retracted,
    'retracted wrongProductionAutoCleared: re-flagged wrongProduction (BRO-2708)'
  );
}

/**
 * Invalidate the auto-clear breadcrumb when a writer RE-FLAGS wrongShow. Mirrors
 * invalidateWrongProductionAutoClear above exactly — same inverted-ping-pong shape
 * (BRO-3225): without this, a legitimate re-flag within AUTO_CLEAR_FRESH_DAYS of a
 * fresh wrongShowAutoCleared stamp could have its restore suppressed by that
 * now-stale stamp if a stale checkout races the push.
 *
 * @param {object} d - review record being flagged (mutated in place)
 */
function invalidateWrongShowAutoClear(d) {
  if (!d) return;
  const retracted = [];
  if (!_isEmptyValue(d.wrongShowAutoCleared)) retracted.push('wrongShowAutoCleared');
  if (!_isEmptyValue(d.wrongShowAutoClearedAt)) retracted.push('wrongShowAutoClearedAt');
  delete d.wrongShowAutoCleared;
  delete d.wrongShowAutoClearedAt;
  // BRO-6716: a rebuild self-heal marker is clear evidence for re-tiering
  // (stale-wrong-content-tier.js). A re-flag retracts it so a later loss of the
  // flag cannot ride it back onto the site. Null, not delete: the merge-mode
  // restore pass resurrects a deleted field that is still on disk (#1624).
  if (d.wrongShowSelfHealed) { d.wrongShowSelfHealed = null; d.wrongShowSelfHealReason = null; }
  _recordClearBreadcrumbRetraction(
    d,
    retracted,
    'retracted wrongShowAutoCleared: re-flagged wrongShow (BRO-3225)'
  );
}

// Clear markers a SCRIPT leaves when it clears wrongProduction (clearWrongProductionFlags
// stamps Override*, clear-stale-wrong-production-flags.js adds ManualClear/ClearedNote).
// BRO-5000: a human flag set after such a clear lost to these markers, because
// isEffectivelyWrongProduction reads the override first (An Oak Tree, Time Out).
const WRONG_PRODUCTION_CLEAR_MARKERS = [
  'wrongProductionManualClear', 'wrongProductionOverride', 'wrongProductionOverrideReason',
  'wrongProductionOverrideSetAt', 'wrongProductionOverrideSetBy', 'wrongProductionClearedNote',
];

/**
 * A clear is a human verdict when a person stamped it: wrongProductionManualClear without a
 * script setBy, or a setBy that is not a script file. Script clears carry a `.js` setBy
 * (`clear-stale-wrong-production-flags.js`); an Override with no setBy and no ManualClear is
 * a legacy machine stamp (The Car Man, Daily Echo). Only script/legacy-machine clears yield to
 * a later flag.
 */
// One-shot batch clears stamp their script's bare name or a dated label instead of
// "<file>.js" (BRO-5239): both are machine clears, so a later human flag must win.
const { isUnstampedScriptClear, backfillClearCompanions, isVouchedBackfillRecord } = require('./unstamped-script-clear');
const SCRIPT_CLEAR_SET_BY = new Set([
  'clear-own-venue-tour-fps-2026-10',
  'reverify-era-venue-wrongprod',
  'clear-we-longrunner-fps-2026-04-24',
]);

function isScriptWrongProductionClear(d) {
  if (!d) return false;
  const by = typeof d.wrongProductionOverrideSetBy === 'string' ? d.wrongProductionOverrideSetBy.trim() : '';
  if (by) return (/\.js\b/.test(by) || SCRIPT_CLEAR_SET_BY.has(by)) && !isVouchedBackfillRecord(d);
  // BRO-9994: two scripts wrote ManualClear before they signed it; each is recognisable.
  return d.wrongProductionManualClear !== true || isUnstampedScriptClear(d);
}

/**
 * Retract a SCRIPT-made wrongProduction clear so a human flag takes effect. Moves the
 * reason/setBy into `_previousWrongProductionClear` (audit trail) and records the field-scoped
 * breadcrumb so safeWriteReview reads the deletes as intent instead of restoring the markers.
 *
 * @param {object} d review record (mutated in place)
 * @returns {{retracted: string[], blockedByHumanClear: boolean}}
 */
function retractScriptWrongProductionClear(d) {
  // BRO-9994: the sitemap backfill's own humanReviewedWrongProduction:false / allowEarlyDate make
  // the rebuild ignore the flag, so they go with its clear.
  const companions = backfillClearCompanions(d);
  const present = [...WRONG_PRODUCTION_CLEAR_MARKERS.filter((k) => !_isEmptyValue(d && d[k])), ...companions];
  if (present.length === 0) return { retracted: [], blockedByHumanClear: false };
  if (!isScriptWrongProductionClear(d)) return { retracted: [], blockedByHumanClear: true };
  // A later retraction must not forget companions an earlier one dropped (_companionRetracted reads them).
  const retractedCompanions = Array.from(new Set([...((d._previousWrongProductionClear || {}).companions || []), ...companions]));
  d._previousWrongProductionClear = {
    by: d.wrongProductionOverrideSetBy,
    at: d.wrongProductionOverrideSetAt || null,
    reason: d.wrongProductionOverrideReason || d.wrongProductionClearedNote || null,
    retractedAt: new Date().toISOString().split('T')[0],
    ...(retractedCompanions.length ? { companions: retractedCompanions } : {}),
  };
  for (const k of present) delete d[k];
  _recordClearBreadcrumbRetraction(d, present, 'retracted script wrongProduction clear: later human flag (BRO-5000)');
  return { retracted: present, blockedByHumanClear: false };
}

// Same class for wrongShow (BRO-4599): flag-combined-reviews.js clears a wrong_show rejection
// through clearWrongProductionFlags({ wrongShowOnly }), which stamps wrongShowOverride with a
// "<script>.js: ..." reason. wrongShowCleared reads the override first, so a later human
// wrongShow flag was a silent no-op (Magic Mike Live, Time Out).
const WRONG_SHOW_CLEAR_MARKERS = ['wrongShowOverride', 'wrongShowOverrideReason', 'wrongShowOverrideAt'];

/**
 * True when the wrongShowOverride was stamped by a script: its reason starts with the script
 * file (`flag-combined-reviews.js: ...`), or it has no reason at all (legacy machine stamp).
 * wrongShowManualClear is a verdict (human, or a script that meant it as one) and never yields.
 */
function isScriptWrongShowClear(d) {
  if (!d || d.wrongShowManualClear === true) return false;
  const reason = typeof d.wrongShowOverrideReason === 'string' ? d.wrongShowOverrideReason.trim() : '';
  return !reason || /^[\w.-]+\.js\b/.test(reason);
}

/**
 * Retract a SCRIPT-made wrongShow clear so a human flag takes effect. Mirrors
 * retractScriptWrongProductionClear: the old reason moves to `_previousWrongShowClear` and
 * the field-scoped breadcrumb lets safeWriteReview read the deletes as intent.
 *
 * @param {object} d review record (mutated in place)
 * @returns {{retracted: string[], blockedByManualClear: boolean}}
 */
function retractScriptWrongShowClear(d) {
  if (d && d.wrongShowManualClear === true) return { retracted: [], blockedByManualClear: true };
  const present = WRONG_SHOW_CLEAR_MARKERS.filter((k) => !_isEmptyValue(d && d[k]));
  if (present.length === 0) return { retracted: [], blockedByManualClear: false };
  if (!isScriptWrongShowClear(d)) return { retracted: [], blockedByManualClear: true };
  d._previousWrongShowClear = {
    at: d.wrongShowOverrideAt || null,
    reason: d.wrongShowOverrideReason || null,
    retractedAt: new Date().toISOString().split('T')[0],
  };
  for (const k of present) delete d[k];
  _recordClearBreadcrumbRetraction(d, present, 'retracted script wrongShow clear: later human flag (BRO-4599)');
  return { retracted: present, blockedByManualClear: false };
}

/**
 * Stamp (or extend) the field-scoped retraction breadcrumb that makes deleting a PROTECTED
 * clear-breadcrumb field legible to safeWriteReview as intent rather than data loss.
 *
 * Field-scoped on purpose: the stamp names exactly which fields it covers and
 * _clearBreadcrumbRetracted checks membership, so retracting one field never authorizes
 * losing an unrelated one. Union rather than replace, so a record that legitimately
 * retracted two different families keeps both covered.
 *
 * @param {object} d - record being written (mutated in place, like the rest of this path)
 * @param {string[]} fields - field names this retraction covers
 * @param {string} reason - human-readable retraction reason
 */
function _recordClearBreadcrumbRetraction(d, fields, reason) {
  if (!d || !Array.isArray(fields) || fields.length === 0) return;
  const prior = Array.isArray(d.clearBreadcrumbRetractedFields) ? d.clearBreadcrumbRetractedFields : [];
  d.clearBreadcrumbRetracted = reason;
  d.clearBreadcrumbRetractedAt = new Date().toISOString().split('T')[0];
  d.clearBreadcrumbRetractedFields = Array.from(new Set([...prior, ...fields]));
}

// Shared freshness gates (BRO-2444). Boolean flags require true; string
// annotations use truthiness. Omit flagField for timestamp-only breadcrumbs.
// age >= 0 rejects future stamps that could otherwise suppress data-loss
// restoration beyond the intended window (task #1237). Only the legacy
// wrongProduction gate opts out to preserve its existing behavior.
function makeFreshnessGate({ flagField, atField, days, flagIsString = false, allowFuture = false }) {
  return (d) => {
    if (!d || !d[atField]) return false;
    if (flagField && (flagIsString ? !d[flagField] : d[flagField] !== true)) return false;
    const at = Date.parse(String(d[atField]));
    if (Number.isNaN(at)) return false;
    const age = Date.now() - at;
    return (allowFuture || age >= 0) && age <= days * 86400000;
  };
}

const _freshWrongProductionAutoClear = makeFreshnessGate({
  flagField: 'wrongProductionAutoCleared',
  atField: 'wrongProductionAutoClearedAt',
  days: AUTO_CLEAR_FRESH_DAYS,
  flagIsString: true,
  allowFuture: true,
});

const _freshWrongShowAutoClear = makeFreshnessGate({
  flagField: 'wrongShowAutoCleared',
  atField: 'wrongShowAutoClearedAt',
  days: AUTO_CLEAR_FRESH_DAYS,
  flagIsString: true,
});

// BRO-8620: a fresh auto-clear breadcrumb is NOT intent when the committed copy
// already carries a live unanimous ensemble verdict for the same flag. Every
// shouldAutoClear* predicate refuses that case, so such a clear can only come
// from a writer that started on a checkout older than the verdict (a Gather /
// Rebuild run that cleared the flag at 16:30, pushed at 16:54, after the
// ensemble stamped wrong_production at 16:40) and the restore used to honor it,
// dropping the verdict's flag. 3 "autoclear-vs-ensemble corpus test" cards in
// 30 days. Uses the SAME classifier as the corpus scan, so "scan finds 0" and
// "restore refuses this clear" cannot drift apart. Lazy require: the scan
// module pulls review-guards, which loads this file.
function _autoClearOverridesCommittedVerdict(d, committed, spec) {
  if (!d || !committed) return false;
  try {
    const { classifyAutoclearVsEnsemble } = require('./autoclear-vs-ensemble-scan');
    const view = { ...committed, [spec.autoClearedField]: d[spec.autoClearedField], [spec.flagField]: undefined };
    // Exemption evidence the incoming record may hold that the committed copy lacks
    // (recheck stamp, OB-exempt marker, URL rewrite + re-fetched text, human override).
    for (const k of ['productionVerdictRecheckedAt', 'rejectionFlagNotApplied', 'rejectionFlagNotAppliedAt',
      'urlCorrectedFrom', 'urlUpdatedFrom', '_urlChangedClear', 'urlUpdatedAt', 'textFetchedAt',
      'wrongProductionManualClear', 'wrongProductionOverride', 'wrongShowManualClear', 'wrongShowOverride',
      'humanReviewedWrongProduction']) {
      if (d[k] !== undefined && d[k] !== null) view[k] = d[k];
    }
    return classifyAutoclearVsEnsemble(view, spec).isViolation === true;
  } catch (e) {
    // Fail closed: keep the committed flag rather than silently disable the guard.
    process.stderr.write(`[review-write-guard] autoclear-vs-verdict check failed, keeping committed flag: ${e && e.message}\n`);
    return true;
  }
}
const _WP_SPEC = { reason: 'wrong_production', autoClearedField: 'wrongProductionAutoCleared', flagField: 'wrongProduction' };
const _WS_SPEC = { reason: 'wrong_show', autoClearedField: 'wrongShowAutoCleared', flagField: 'wrongShow' };
const _freshWpClearHonored = (d, c) => _freshWrongProductionAutoClear(d) && !_autoClearOverridesCommittedVerdict(d, c, _WP_SPEC);
const _freshWsClearHonored = (d, c) => _freshWrongShowAutoClear(d) && !_autoClearOverridesCommittedVerdict(d, c, _WS_SPEC);

// staleScoredBeforeOpening freshness gate (task #97 codex adversarial review).
// Same shape as _freshWrongProductionAutoClear above but a shorter window: this
// only needs to bridge opening-night-express.yml's two same-job push-review-
// texts calls, not survive an ordinary rebuild cadence. rescore-lifecycle.js's
// markRescoreComplete() is the primary clear path (deletes both fields the
// moment a fresh score lands); this bounds the case where that path is never
// reached (e.g. the show never gets rescored) so the stamp can't suppress
// restoring a later, unrelated score loss indefinitely.
const STALE_SCORE_FRESH_DAYS = 3;
const _freshStaleScoredBeforeOpening = makeFreshnessGate({
  flagField: 'staleScoredBeforeOpening',
  atField: 'staleScoredBeforeOpeningAt',
  days: STALE_SCORE_FRESH_DAYS,
});

// fullTextWrongAuthor freshness gate (task #1237, same shape as
// _freshStaleScoredBeforeOpening above). apply-audit-flags.js is invoked by
// rebuild-reviews.yml, the same job that later calls push-review-texts twice —
// this only needs to bridge that single job run, not survive an ordinary
// rebuild cadence. The byline-recovery paths (collect-review-texts.js,
// backfill-theaterlife-bylines.js) are the primary clear path and delete both
// fields the moment a byline is corrected; this bounds the case where that
// never happens (file never re-collected) so the stamp can't suppress
// restoring a later, unrelated fullText/score loss on this file indefinitely.
const WRONG_AUTHOR_FRESH_DAYS = 3;
// stale-automated-text-verdict.js parkTextDerivedScore(): same 3-day bridge
// as _freshStaleScoredBeforeOpening; markRescoreComplete() retires the stamp
// the moment the scorer writes a score for the new text.
const _freshStaleTextVerdictScoreParked = makeFreshnessGate({
  flagField: 'staleTextVerdictScoreParked',
  atField: 'staleTextVerdictScoreParkedAt',
  days: STALE_SCORE_FRESH_DAYS,
});

// star-reliability.invalidateStarSidedAdjudication (BRO-4849): nulls adjudicatedScore/adjudicationNote and stamps
// adjudicatedScoreInvalidated {score, at}. Without this the restore put the retracted score back, and the rebuild
// does not read adjudicatedScoreInvalidated, so the bad adjudication stayed live. Freshness-gated like its siblings
// so an old stamp cannot suppress the restore of a later, unrelated adjudication forever.
const _freshAdjudicationInvalidated = (d) => {
  const s = d && d.adjudicatedScoreInvalidated;
  if (!s || typeof s !== 'object' || typeof s.score !== 'number' || !s.at) return false;
  const at = Date.parse(String(s.at));
  if (Number.isNaN(at)) return false;
  const age = Date.now() - at;
  return age >= 0 && age <= STALE_SCORE_FRESH_DAYS * 86400000;
};

const _freshFullTextWrongAuthor = makeFreshnessGate({
  flagField: 'fullTextWrongAuthor',
  atField: 'fullTextWrongAuthorAt',
  days: WRONG_AUTHOR_FRESH_DAYS,
});

// stuckRescoreCleared freshness gate (task #1259, same shape as
// _freshStaleScoredBeforeOpening/_freshFullTextWrongAuthor above).
// audit-stuck-rescore-flags.js --fix is invoked by enrich-reviews.yml, the
// same job that later calls push-review-texts — this only needs to bridge
// that single job run, not survive an ordinary rebuild cadence. There is no
// other clear path to retire the stamp (unlike the two siblings above, which
// have a "real work landed" success path): every OTHER producer re-flags
// needsRescore with a real (non-empty) `true`, which never reaches the
// empty-field restore-suppression this breadcrumb guards. The one producer
// that nulls it instead (strip-stale-single-model-scores.js) never runs in
// the SAME job as audit-stuck-rescore-flags.js --fix, so it can't collide
// with this stamp inside the freshness window. It only ever suppresses
// restoring a genuinely-cleared, still-empty field, and expires on its own
// after STUCK_RESCORE_FRESH_DAYS regardless.
const STUCK_RESCORE_FRESH_DAYS = 3;
const _freshStuckRescoreCleared = makeFreshnessGate({
  flagField: 'stuckRescoreCleared',
  atField: 'stuckRescoreClearedAt',
  days: STUCK_RESCORE_FRESH_DAYS,
});

// rescoreCompletedAt freshness gate (BRO-2429). rescore-lifecycle.js's
// markRescoreComplete() — called from EVERY ensemble scoring success path, not
// just the audit-fix path above — deletes needsRescore and stamps
// rescoreCompletedAt in the same write. No CLEAR_BREADCRUMBS predicate
// recognized that stamp, so a same-job push-review-texts restore (both the
// merge-mode loop here and the action.yml/restore-protected-fields.js git-level
// restore, which read this same predicate) saw committed HEAD still carrying
// needsRescore:true and resurrected it — the queue never drained (18 days
// monotonically non-decreasing; 418 already-scored files stuck re-queued as of
// 2026-08-26). Same shape/window as _freshStuckRescoreCleared: bridges one
// job's push-review-texts call(s), not permanent, so a genuine FUTURE re-flag
// of this file (a real, non-empty needsRescore=true write) still queues once
// the stamp ages out — see the "later legitimate re-flag" test below, mirrored
// from stuckRescoreCleared's sibling test.
const RESCORE_COMPLETED_FRESH_DAYS = 3;
const _freshRescoreCompleted = makeFreshnessGate({
  atField: 'rescoreCompletedAt',
  days: RESCORE_COMPLETED_FRESH_DAYS,
});

// Reuse the canonical wrongShow-cleared predicate (lazy require keeps this module
// circular-safe — review-guards.js has no top-level require back to here). It
// already unions the production-level human-clear signals, which a bespoke copy
// here previously omitted. Plus the rediscover reset.
const _wrongShowCleared = (d) => {
  if (_rediscoveredWrongShow(d)) return true;
  try {
    return !!require('./review-guards').wrongShowCleared(d);
  } catch {
    // Fallback if review-guards is unavailable in a minimal env — superset of
    // the production triplet plus the wrongShow-specific manual signals.
    return d.wrongShowManualClear === true || d.wrongShowOverride === true
      || _wrongProductionCleared(d);
  }
};

const _wrongArticleCleared = (d) =>
  d.wrongArticleManualClear === true ||
  d.humanReviewedWrongArticle === false;

// Retraction of a stale CLEAR breadcrumb (#1020/#1022/#1023). The inverse
// direction of everything else in this table: here the deleted field IS a clear
// breadcrumb, removed because it contradicted an exclusion flag that is still
// live (audit-self-contradictory-clears.js --fix). Without this exception the
// restore resurrects the very breadcrumb the sweep removed and --fix is a
// permanent no-op — the exact shape of the stale-duplicateOf incident above.
// FIELD-SCOPED: the stamp lists exactly which fields the retraction covers, and
// this checks membership. A bare "stamp is non-empty" test would be a standing
// bypass — one retraction of wrongProductionAutoCleared would thereafter
// authorize losing crossOutletVerified to any unrelated bad write. An ordinary
// run that never wrote the stamp still gets full data-loss protection.
// LIVE-SCOPED (BRO-2708): the retraction describes a DELETION, so it only speaks for
// a record while the field it names is actually gone from that record. Membership
// alone made it a permanent tombstone, and that broke clearHonored()'s second
// conjunct in safeWriteReview:
//
//     isIntentionalClear(field, incomingSnapshot, existing)
//     && !isIntentionalClear(field, existing, existing)
//
// which reads "existing already satisfies this breadcrumb, so the flag on disk was
// re-set deliberately over a prior clear — preserving wins". True for the manual-clear
// breadcrumbs (wrongProductionManualClear etc.), where the breadcrumb and a live value
// really do mean a deliberate re-set. False for a retraction, which outlives the
// deletion it describes: the stamp stayed on disk forever, so `existing` satisfied it
// even after a writer had legitimately RE-CREATED the field, the conjunct was
// permanently false, and every later non-force write that deleted the field had the
// delete silently reverted.
//
// Measured, by instrumenting safeWriteReview through one real rebuild of
// the-sound-of-music-2027/the-daily--ana-taveira.json:
//   w1  rebuild-all-reviews.js:1407  force:true  -> preserved: []
//       dateless-revival auto-clear RE-STAMPS wrongProductionAutoCleared.
//   w2  rebuild-all-reviews.js:1593  no force    -> preserved:
//       [wrongProductionAutoCleared, wrongProductionAutoClearedAt]
//       pre-opening guard re-flags and DOES call invalidateWrongProductionAutoClear;
//       the breadcrumb was gone in memory and back on disk after the call.
// End state: wrongProduction=true alongside a live wrongProductionAutoCleared — the
// self-contradictory clear the BRO-185 acceptance test fails on.
//
// The drain (audit-self-contradictory-clears.js --fix-safe) is what stamps the retraction,
// which made it tempting to conclude the remedy was arming its own recurrence. It was not,
// and that conclusion was wrong: probing a NEVER-DRAINED record through the same cycle
// showed it breaks too, failing the FIRST conjunct instead (no stamp at all, so nothing
// marks the delete as deliberate). Both populations produce the identical
// preserved=[wrongProductionAutoCleared, wrongProductionAutoClearedAt]. The drain is not
// causal; it is simply ineffective, and the red files were all drained ones only because
// being contradictory is what got them drained. Hence the second half of this fix, the
// self-recording retraction in invalidateWrongProductionAutoClear — liveness alone would
// have fixed only the stamped population while looking like a complete fix.
//
// Adding the liveness check is strictly NARROWING. It never authorizes a loss the
// membership test did not already authorize; it only stops the stamp speaking for a
// record whose value is present, where there is nothing to restore anyway.
//
// FIELD-SCOPED, unchanged: the stamp lists exactly which fields the retraction covers,
// and this checks membership. A bare "stamp is non-empty" test would be a standing
// bypass — one retraction of wrongProductionAutoCleared would thereafter authorize
// losing crossOutletVerified to any unrelated bad write. An ordinary run that never
// wrote the stamp still gets full data-loss protection.
//
// FRESHNESS (BRO-2708, second residual). Liveness alone still let a STALE stamp speak:
// on the 707 already-stamped files, once some writer legitimately re-created
// wrongProductionAutoCleared, a later payload that merely OMITTED the field would be read
// as a deliberate clear and the value dropped — the mirror image of the tombstone bug.
// The retraction only ever needs to bridge the delete and the write that follows it (and
// the same job's push-time restore), so bounding it the way this file bounds its other
// breadcrumbs (_freshWrongProductionAutoClear, the staleScoredBeforeOpening family) closes
// that window without weakening the path it exists for: every re-flag re-stamps a fresh
// retraction through invalidateWrongProductionAutoClear, so the live path is never stale.
// A stamp with no parseable date keeps speaking (see the predicate) — expiring it would
// widen, not narrow. All four writers of this breadcrumb do set the date
// (flag-contradiction.js:446, fix-cross-outlet-attributions.js:223,
// fix-cross-outlet-attributions-fulltext.js:332, fix-playbill-bleed-attributions.js:129).
const CLEAR_RETRACTION_FRESH_DAYS = 7;

const _companionRetracted = (d, field) => d.wrongProduction === true && d[field] == null
  && ((d._previousWrongProductionClear || {}).companions || []).includes(field);

const _clearBreadcrumbRetracted = (field) => (d) => {
  if (_isEmptyValue(d.clearBreadcrumbRetracted)) return false;
  const fields = d.clearBreadcrumbRetractedFields;
  if (!Array.isArray(fields) || !fields.includes(field)) return false;
  // Live-scoped: the retraction describes a deletion, so it stops speaking the moment the
  // field it names is present again. NOTE: crossOutletVerifiedNote is registered against
  // the key 'crossOutletVerified' (see CLEAR_BREADCRUMBS below), so the note's exemption is
  // keyed to the FLAG's liveness. That is correct for every caller today — the three
  // fix-cross-outlet-attributions* scripts always delete flag and note together — but a
  // future writer that deletes only the note while the flag stays live would find the note
  // restored.
  if (!_isEmptyValue(d[field])) return false;
  // An UNDATED stamp still speaks. Refusing it would be a WIDENING, not a narrowing: it
  // makes a previously-honored clear un-honored, so the guard resurrects the field the
  // sweep deliberately removed — the exact "--fix is a permanent no-op" failure this
  // breadcrumb exists to prevent. tests/unit/review-write-guard.test.mjs:1164 pins that
  // shape (a crossOutletVerified retraction carrying no date), and it caught this when the
  // first version of the freshness gate rejected undated stamps.
  const raw = d.clearBreadcrumbRetractedAt;
  if (_isEmptyValue(raw)) return true;
  const at = Date.parse(String(raw));
  if (Number.isNaN(at)) return true;
  return (Date.now() - at) <= CLEAR_RETRACTION_FRESH_DAYS * 86400000;
};

// Intentional-unset of the manual "not a review" exclusion. Two shapes count:
//   1. isNotReview === false — an explicit "no, this IS a review" assertion. `false`
//      is not _isEmptyValue, so the boolean itself is never restore-eligible in that
//      shape; this entry exists so the SIBLINGS (reason/setAt/setBy), which ARE
//      deleted alongside it, don't get resurrected and leave the file carrying a
//      "not a review because…" rationale with no flag.
//   2. isNotReviewManualClear === true — the durable breadcrumb for the delete-the-key
//      shape, mirroring wrongShowManualClear / wrongProductionManualClear. Without it
//      a deletion is indistinguishable from data loss and the restore traps the
//      exclusion permanently.
// Not freshness-gated (unlike the staleScoredBeforeOpening family): those bridge a
// single CI job and must expire; this is a durable human assertion, same as the other
// manual-clear predicates above, which are also unbounded.
const _isNotReviewCleared = (d) =>
  d.isNotReviewManualClear === true || d.isNotReview === false;
// isNonReview family (BRO-3106): the clear writers (classify-non-reviews.js,
// manual-review-fields.js, audit-exclusion-flags.js, the reverify-*-cv-promoted
// scripts, collect-review-texts.js) all write isNonReview=false and null the
// reason; a human clear also stamps nonReviewManualClear (BRO-5130).
const _isNonReviewCleared = (d) =>
  d.nonReviewManualClear === true || d.isNonReview === false;

// manualClearFallback* give-up markers (BRO-4656): tour-backfill.js
// clearStaleScoringFailure nulls them when a review routed to a tour carries a
// give-up recorded against the Broadway show it came from, archiving the old
// value in routedPriorVerdicts. Without this entry the push-review-texts
// restore copied the committed markers back and the tour review stayed blocked
// from scoring. Scoped tightly so the credit-loop protection still holds: an
// explicit null only, and only while the committed value is the very marker
// that was archived (a give-up recorded after the move is still restored).
const _manualClearFallbackCleared = (field) => (d, committed) => {
  if (d[field] !== null || !d.routedFromShowId) return false;
  const prior = d.routedPriorVerdicts;
  if (!prior || typeof prior !== 'object' || _isEmptyValue(prior[field])) return false;
  if (!committed || _isEmptyValue(committed[field])) return false;
  return JSON.stringify(committed[field]) === JSON.stringify(prior[field]);
};

// BRO-6154/6302 breadcrumb (also written by the BRO-9484 run-on cut, whose
// reason names BRO-6154): the Theatre Record merge replaced a wrong-production
// text and stamped fullTextTrimmed.at. Honored only while that stamp is newer than
// the committed copy's, so one lift never excuses a later re-flag (ensemble
// re-rejection, human wrongShow) and every fresh lift of a re-rejected file works.
function _trWrongProductionTextReplaced(d, committed) {
  const t = d && d.fullTextTrimmed;
  if (!t || !/BRO-6154/.test(String(t.reason || ''))) return false;
  const at = Date.parse(t.at);
  if (!Number.isFinite(at)) return false;
  const prior = committed && committed.fullTextTrimmed;
  if (!prior || !/BRO-6154/.test(String(prior.reason || ''))) return true;
  const priorAt = Date.parse(prior.at);
  return !Number.isFinite(priorAt) || at > priorAt;
}

function _wpFlagHasNonEnsembleBasis(c) {
  if (!c) return false;
  return !!(c.wrongProductionNote || c.wrongProductionReason || c.wrongProductionDetectedBy || c.humanReviewedWrongProduction === true
    || c.wrongProductionProvenance === 'manual');
}

// BRO-6716: the rebuild's ensemble category-quibble heal moves the rejection into
// rejectionSelfHealed and deletes it. Honour that delete only for the exact
// rejection on disk (same reason and rejectedAt), so a newer rejection is kept.
function _rejectionSelfHealedMatches(d, committed) {
  const h = d && d.rejectionSelfHealed;
  if (!h || typeof h !== 'object' || !committed) return false;
  if (!committed.rejectionReason && !committed.rejectedAt) return false;
  // The whole rejection must be the one healed: a newer rejection with the same
  // reason (or both rejectedAt null) but different reasoning is not (BRO-6716).
  return (h.rejectionReason || null) === (committed.rejectionReason || null)
    && (h.rejectedAt || null) === (committed.rejectedAt || null)
    && (h.rejectionReasoning || null) === (committed.rejectionReasoning || null);
}

// BRO-7171: gap-acceptance.js recoverReviewText replaced the text and stamped
// textRecoveryProvenance {newFullTextHash, at}. Its deletion of the stale
// incompleteReason/incompleteDetail is honored only while that stamp names
// the text being written and is newer than the committed copy's stamp.
function _textRecoveredFresh(d, committed) {
  const p = d && d.textRecoveryProvenance;
  if (!p || typeof d.fullText !== 'string' || !p.newFullTextHash) return false;
  if (require('crypto').createHash('sha256').update(d.fullText).digest('hex') !== p.newFullTextHash) return false;
  const at = Date.parse(p.at);
  if (!Number.isFinite(at)) return false;
  const prior = committed && committed.textRecoveryProvenance;
  const priorAt = prior ? Date.parse(prior.at) : NaN;
  return !Number.isFinite(priorAt) || at > priorAt;
}

// BRO-8691: a corroborated-complete verdict (or the manualContentTier pin its first
// version wrote) withdrawn by gap-close-corroborated.js. It stamps
// corroboratedCompleteClearReason {at, reason, pinCleared}; only a copy written no later
// than that stamp is the withdrawn one. A later re-close (newer `at`) restores
// normally. Without this a rebuild that rebased over the withdrawal put back
// 424 pins (review-texts c1378988086, 2026-12-02).
function _corroboratedCompleteCleared(field) {
  return (d, c) => {
    const stamp = d && d.corroboratedCompleteClearReason;
    if (!stamp || typeof stamp.at !== 'string') return false;
    // Only the auto-pin the stamp names as removed; a person's pin is never suppressed by it.
    if (field === 'manualContentTier') return stamp.pinCleared === true && !!c && c.manualContentTier === 'complete';
    const at = c && c.corroboratedComplete && c.corroboratedComplete.at;
    return typeof at === 'string' && at <= stamp.at;
  };
}

const CLEAR_BREADCRUMBS = {
  corroboratedComplete: _corroboratedCompleteCleared('corroboratedComplete'),
  manualContentTier: _corroboratedCompleteCleared('manualContentTier'),
  duplicateOf: (d) => !_isEmptyValue(d.duplicateClearReason),
  // duplicateTextOf (task #1624, found by ship-check codebase review): the
  // content-fingerprint dedup pointer shares duplicateClearReason with
  // duplicateOf/duplicateReason above — every setter in the codebase
  // (audit-duplicate-of-url-mismatch.js, cascade-clear-duplicate-refs.js,
  // heal-duplicate-of-direction.js, and safeWriteReview's own self-heal a few
  // hundred lines below) stamps it specifically when clearing EITHER pointer
  // field. audit-duplicate-of-url-mismatch.js --fix deletes duplicateTextOf
  // (rather than nulling it, because a deleted key is what every consumer's
  // truthiness check already expects. The reason ORIGINALLY given here was
  // "validate-data.js flags a null duplicateTextOf as should-be-string"; that
  // is no longer true. It was a false positive from `typeof null === 'object'`
  // and was fixed 2026-09-03, so null-assignment is no longer rejected — it is
  // simply still not the idiom here) right after
  // stamping duplicateClearReason, then calls safeWriteReview with default
  // options — without this entry, the merge-mode restore pass silently
  // resurrected the stale pointer on every run, making --fix a permanent
  // no-op for duplicateTextOf mismatches specifically.
  duplicateTextOf: (d) => !_isEmptyValue(d.duplicateClearReason),
  // crossOutletDuplicate companion fields (BRO-3872): clearCrossOutletFields()
  // (cascade-clear-duplicate-refs.js, used by the audit --fix sweep) deletes the
  // pointer/similarity/method/flaggedAt keys and stamps crossOutletClearReason.
  // Without these entries safeWriteReview's merge-mode restore pass copies them
  // straight back from disk, leaving crossOutletDuplicate:false beside a stale
  // crossOutletPrimaryFile — the cleared pointer would resurface on every write.
  crossOutletPrimaryFile: (d) => !_isEmptyValue(d.crossOutletClearReason),
  crossOutletSimilarity: (d) => !_isEmptyValue(d.crossOutletClearReason),
  crossOutletMethod: (d) => !_isEmptyValue(d.crossOutletClearReason),
  crossOutletFlaggedAt: (d) => !_isEmptyValue(d.crossOutletClearReason),
  // BRO-7171 Stage 4: a terminal record withdrawn on purpose (owner reversed it,
  // or the text turned up) by scripts/gap-terminal.js --clear or clearFailureFlags.
  textUnrecoverable: (d) => !_isEmptyValue(d.textUnrecoverableClearReason),
  isNotReview: _isNotReviewCleared,
  // BRO-6742: a tombstoned url the record has since adopted as its own (an
  // interview slot giving way to the same critic's review) is no longer a
  // merged-away duplicate. Only that exact url's removal counts as intended.
  mergedDuplicateUrls: (d, c) => {
    if (!d || !d.url || !c || !Array.isArray(c.mergedDuplicateUrls)) return false;
    const m = require('./merged-duplicate-urls');
    if (!m.isMergedDuplicateUrl(c, d.url)) return false;
    const rest = c.mergedDuplicateUrls.filter((u) => !m.isMergedDuplicateUrl({ mergedDuplicateUrls: [d.url] }, u));
    const kept = Array.isArray(d.mergedDuplicateUrls) ? d.mergedDuplicateUrls : [];
    return rest.every((u) => m.isMergedDuplicateUrl({ mergedDuplicateUrls: kept }, u));
  },
  isNotReviewReason: _isNotReviewCleared,
  isNonReview: _isNonReviewCleared,
  isNonReviewReason: _isNonReviewCleared,
  isNotReviewSetAt: _isNotReviewCleared,
  isNotReviewSetBy: _isNotReviewCleared,
  duplicateReason: (d) => !_isEmptyValue(d.duplicateClearReason),
  wrongProductionAutoCleared: _clearBreadcrumbRetracted('wrongProductionAutoCleared'),
  wrongProductionAutoClearedAt: _clearBreadcrumbRetracted('wrongProductionAutoClearedAt'),
  wrongShowAutoCleared: _clearBreadcrumbRetracted('wrongShowAutoCleared'),
  wrongShowAutoClearedAt: _clearBreadcrumbRetracted('wrongShowAutoClearedAt'),
  // BRO-6302: mergeTheatreRecordIntoExisting swapped a wrong-production TR text
  // for the section-aware one and lifted the ensemble wrong_show rejection,
  // stamping fullTextTrimmed (BRO-6154). Without these entries the merge-mode
  // restore pass copied the rejection straight back from disk.
  ...Object.fromEntries(['rejectedAt', 'rejectedBy', 'rejectionReason', 'rejectionReasoning', 'rejectionAgreeCount',
    'incompleteReason', 'incompleteDetail', 'llmPullQuote', 'wordCount', 'trNoRecordForProduction', 'stuckRescoreCleared', 'stuckRescoreClearedAt', 'wrongShowReason', 'wrongShowNote'].map((k) => [k, _trWrongProductionTextReplaced])),
  ...Object.fromEntries(['rejectedAt', 'rejectedBy', 'rejectionReason', 'rejectionReasoning'].map((k) => [k,
    (d, committed) => _trWrongProductionTextReplaced(d, committed) || _rejectionSelfHealedMatches(d, committed)])),
  ...Object.fromEntries(['incompleteReason', 'incompleteDetail'].map((k) => [k,
    (d, committed) => _trWrongProductionTextReplaced(d, committed) || _textRecoveredFresh(d, committed)])),
  crossOutletVerified: _clearBreadcrumbRetracted('crossOutletVerified'),
  // crossOutletVerifiedNote (task #1624, found by ship-check codebase review):
  // shares the SAME field-scope key as crossOutletVerified above — every
  // caller that retracts the flag (fix-cross-outlet-attributions.js and its
  // -fulltext/playbill-bleed siblings, 'flag' branch) deletes the note
  // alongside it but only ever stamps 'crossOutletVerified' in
  // clearBreadcrumbRetractedFields, never a separate 'crossOutletVerifiedNote'
  // entry — the two have always been written and cleared as a pair (see the
  // PROTECTED_FIELDS comment above: "the notes/rename-history weren't"
  // protected until task #991 added them). Reusing the flag's retraction key
  // here (rather than requiring callers to also list the note) means the
  // note's clear is honored without touching any caller. Before this entry,
  // wrongAttribution/wrongArticleManualClear correctly cleared the flag but
  // the note text was silently resurrected by the PROTECTED_FIELDS preserve
  // loop on every run — same bug shape as the isNonReviewReason fix earlier
  // in this task, one mechanism over (preserve loop, not merge-mode restore).
  crossOutletVerifiedNote: _clearBreadcrumbRetracted('crossOutletVerified'),
  // /what-else cousin of the crossOutletVerified row above (task #1023): the
  // SELF_CLEAR_PAIRS entries pairing wrongFullText/wrongAttribution with
  // wrongArticleManualClear (flag-contradiction.js) retract THIS field when
  // a re-flag leaves it stale. Without an entry here, that retraction is
  // itself an unprotected PROTECTED_FIELDS deletion — the next rebase-time
  // restore would treat it as data loss and resurrect the very breadcrumb
  // the sweep just removed, exactly the bug #1023 exists to fix, one level
  // deeper. Zero corpus instances as of 2026-08-14; this is prevention.
  wrongArticleManualClear: _clearBreadcrumbRetracted('wrongArticleManualClear'),
  wrongProductionManualClear: _clearBreadcrumbRetracted('wrongProductionManualClear'),
  wrongProductionOverride: _clearBreadcrumbRetracted('wrongProductionOverride'),
  wrongProductionOverrideReason: _clearBreadcrumbRetracted('wrongProductionOverrideReason'),
  wrongProductionOverrideSetAt: _clearBreadcrumbRetracted('wrongProductionOverrideSetAt'),
  wrongProductionOverrideSetBy: _clearBreadcrumbRetracted('wrongProductionOverrideSetBy'),
  // BRO-4998: retractScriptWrongProductionClear removes this marker too.
  // Without this entry merge mode resurrects it and refuses the fix plan.
  wrongProductionClearedNote: _clearBreadcrumbRetracted('wrongProductionClearedNote'),
  // BRO-9994: the same retraction drops the sitemap backfill's companions.
  // The second test has no 7-day expiry: a companion restored alone mutes the flag and no rebuild
  // step would notice, so the retraction stands for as long as the flag does.
  humanReviewedWrongProduction: (d) => _clearBreadcrumbRetracted('humanReviewedWrongProduction')(d) || _companionRetracted(d, 'humanReviewedWrongProduction'),
  allowEarlyDate: (d) => _clearBreadcrumbRetracted('allowEarlyDate')(d) || _companionRetracted(d, 'allowEarlyDate'),
  // BRO-4599: retractScriptWrongShowClear deletes these; without entries the guard restores them.
  wrongShowOverride: _clearBreadcrumbRetracted('wrongShowOverride'),
  wrongShowOverrideReason: _clearBreadcrumbRetracted('wrongShowOverrideReason'),
  wrongShowOverrideAt: _clearBreadcrumbRetracted('wrongShowOverrideAt'),
  // BRO-9484: the TR lift clears only the ensemble's wrongProduction; a flag on
  // the committed copy carrying another guard's or a person's evidence stands.
  wrongProduction: (d, c) => _wrongProductionCleared(d) || _freshWpClearHonored(d, c)
    || (_trWrongProductionTextReplaced(d, c) && !_wpFlagHasNonEnsembleBasis(c)),
  wrongProductionNote: (d, c) => _wrongProductionCleared(d) || _freshWpClearHonored(d, c),
  wrongProductionReason: _wrongProductionCleared,
  // BRO-3225: OR'd with _freshWrongShowAutoClear so shouldAutoClearWrongShowUkUrl's
  // rebuild-time auto-clear (rebuild-all-reviews.js ~3019/3033, which deletes all
  // three of wrongShow/wrongShowNote/wrongShowReason together — see
  // shouldAutoClearWrongShow) is honored the same way wrongProduction's sibling
  // auto-clear already is. wrongShowReason is included (plan-review "structure &
  // devil's advocate" finding, 2026-09-14): shouldAutoClearWrongShow deletes it
  // alongside the flag/note, but the original plan only gated wrongShow/
  // wrongShowNote, which would have left a stale wrongShowReason resurrectable
  // by the restore even while wrongShow itself stayed freshness-protected cleared.
  wrongShow: (d, c) => _wrongShowCleared(d) || _freshWsClearHonored(d, c) || _trWrongProductionTextReplaced(d, c),
  wrongShowReason: (d, c) => _wrongShowCleared(d) || _freshWsClearHonored(d, c) || _trWrongProductionTextReplaced(d, c),
  wrongShowNote: (d, c) => _wrongShowCleared(d) || _freshWsClearHonored(d, c) || _trWrongProductionTextReplaced(d, c),
  wrongFullText: _wrongArticleCleared,
  wrongAttribution: _wrongArticleCleared,
  // wrongAttributionReason (task #1624, found by ship-check codebase review):
  // same PROTECTED_FIELDS gap as wrongAttribution's sibling *Reason fields
  // elsewhere in this table — fix-cross-outlet-attributions.js and its
  // -fulltext/playbill-bleed siblings delete wrongAttribution AND
  // wrongAttributionReason together (their own comments claim
  // wrongArticleManualClear "is only honored with this breadcrumb" for both
  // fields, but only wrongAttribution actually had an entry). Without this,
  // the reason text was silently resurrected by the preserve loop even
  // though the flag itself correctly cleared.
  wrongAttributionReason: _wrongArticleCleared,
  originalScore: (d) => d.originalScoreCleared === true,
  originalScoreSource: (d) => d.originalScoreCleared === true,
  originalScoreNormalized: (d) => d.originalScoreCleared === true,
  // A star that superseded the clear retires it (score-routing
  // retireSupersededScoreClear, BRO-3171); without this the restore puts the
  // contradicted breadcrumb back next to the star.
  originalScoreCleared: _scoreClearSuperseded,
  originalScoreClearedReason: _scoreClearSuperseded,
  // strip-stale-single-model-scores.js --before-opening mode (opening-night-
  // express.yml): removes prior-production score contamination and stamps
  // staleScoredBeforeOpening(+At) so the restore doesn't undo it later in the
  // same job. See PROTECTED_FIELDS comment above for the incident this
  // prevents. FRESHNESS-GATED (codex adversarial review, task #97): the
  // strip's own markRescoreComplete() success path clears both fields the
  // moment a real score lands (rescore-lifecycle.js), but that's a second
  // line of defense, not the only one — mirrors _freshWrongProductionAutoClear
  // below. Without a bound, a stamp that outlives its job (e.g. a scoring
  // failure that never reaches markRescoreComplete) would keep suppressing
  // the restore of ANY future, unrelated score written to committed for this
  // file, forever. 3 days comfortably covers the two same-job push-review-
  // texts calls opening-night-express.yml makes (and any immediate retry)
  // while still expiring long before it could mask a later real bug.
  assignedScore: (d) => _freshStaleScoredBeforeOpening(d) || _freshFullTextWrongAuthor(d) || _freshStaleTextVerdictScoreParked(d),
  llmScore: (d) => _freshStaleScoredBeforeOpening(d) || _freshFullTextWrongAuthor(d) || _freshStaleTextVerdictScoreParked(d),
  llmMetadata: (d) => _freshStaleScoredBeforeOpening(d) || _freshFullTextWrongAuthor(d),
  ensembleData: (d) => _freshStaleScoredBeforeOpening(d) || _freshFullTextWrongAuthor(d) || _freshStaleTextVerdictScoreParked(d),
  adjudicatedScore: (d) => _freshStaleTextVerdictScoreParked(d) || _freshAdjudicationInvalidated(d),
  adjudicationNote: _freshAdjudicationInvalidated,
  // apply-audit-flags.js (task #1237): deletes fullText alongside assignedScore/
  // ensembleData when a byline mismatch is detected — see PROTECTED_FIELDS
  // comment above and _freshFullTextWrongAuthor. fullText has no other
  // CLEAR_BREADCRUMBS entry (unlike assignedScore/ensembleData, which are also
  // cleared by the unrelated stale-before-opening strip), so no OR needed.
  fullText: _freshFullTextWrongAuthor,
  // audit-stuck-rescore-flags.js --fix (task #1259): deletes needsRescore/
  // rescoreReason/lateStarAnchorBand when the flag is permanently stuck (the
  // scorer would reject the file, so it could never clear itself). See
  // PROTECTED_FIELDS comment above and _freshStuckRescoreCleared.
  // OR'd with _freshRescoreCompleted (BRO-2429): the NORMAL success path
  // (rescore-lifecycle.js markRescoreComplete(), every ensemble scoring
  // success) also deletes needsRescore, stamping rescoreCompletedAt instead of
  // stuckRescoreCleared — that stamp needs its own breadcrumb or the same-job
  // restore resurrects the flag on every drain. rescoreReason/
  // lateStarAnchorBand stay stuckRescoreCleared-only: markRescoreComplete
  // deliberately PRESERVES rescoreReason (see its own comment) and never
  // touches lateStarAnchorBand, so there is nothing for the completed-path
  // predicate to protect on those two fields.
  needsRescore: (d) => _freshStuckRescoreCleared(d) || _freshRescoreCompleted(d),
  rescoreReason: _freshStuckRescoreCleared,
  lateStarAnchorBand: _freshStuckRescoreCleared,
  // BRO-117: cleared by the same two paths as needsRescore.
  rescoreFlaggedAt: (d) => _freshStuckRescoreCleared(d) || _freshRescoreCompleted(d),
  manualClearFallbackFailedAt: _manualClearFallbackCleared('manualClearFallbackFailedAt'),
  manualClearFallbackFailureReason: _manualClearFallbackCleared('manualClearFallbackFailureReason'),
  manualClearFallbackAttempts: _manualClearFallbackCleared('manualClearFallbackAttempts'),
  manualClearFallbackAbandoned: _manualClearFallbackCleared('manualClearFallbackAbandoned'),
};

/**
 * Returns true when `field` is empty in `localData` BECAUSE it was deliberately
 * cleared (a durable breadcrumb proves it), so a rebase-time restore should NOT
 * resurrect the committed/remote value. Returns false for fields with no
 * registered breadcrumb (default to data-loss protection).
 *
 * @param {string} field
 * @param {object} localData - the local/working-tree review record
 * @param {object} [committedData] - the committed/remote counterpart the
 *   restore would copy FROM, when the caller has it. Lets the url-change
 *   breadcrumb distinguish old-era values (suppress) from same-era values
 *   (restore — that's legitimate data-loss healing).
 * @returns {boolean}
 */
// Fields one approved clear covers. A rating is three fields (BRO-5295): clearing originalScore on an already
// cleared record must also drop its normalized value and source, or the guard restores them and the rating is
// left half-written. Every other field covers only itself.
const APPROVED_CLEAR_SCOPE = { originalScore: ['originalScore', 'originalScoreNormalized', 'originalScoreSource'] };
function approvedClearScope(field) {
  return field ? (APPROVED_CLEAR_SCOPE[field] || [field]) : [];
}

function isIntentionalClear(field, localData, committedData) {
  if (!localData) return false;
  if (_deliberateTextTrim(field, localData, committedData)) return true;
  if (_differentArticleAtSamePath(field, localData, committedData)) return true;
  return _isBreadcrumbClear(field, localData, committedData);
}

/**
 * BRO-5141: a writer cut text that did not belong to this review (Theatre
 * Record text that ran on into the next production) and recorded the length
 * it cut from in `fullTextTrimmed.fromLength`. A push restore comparing
 * lengths would read the other copy, still holding exactly that original
 * text, as richer content and put it back. Only that exact original counts:
 * any other longer text (a real re-collection) is still restored.
 */
const TRIM_FOLLOWER_FIELDS = new Set(['fullText', 'textWordCount', 'wordCount', 'textStatus', 'textQuality', 'contentTier', 'contentTierReason']);
function _deliberateTextTrim(field, localData, committedData) {
  if (!TRIM_FOLLOWER_FIELDS.has(field)) return false;
  const t = localData.fullTextTrimmed;
  if (!t || typeof t.fromLength !== 'number' || !localData.fullText) return false;
  // A breadcrumb that names the text it produced (BRO-5198 toLength) only
  // covers that text: a later fetch replacing it is not a deliberate trim.
  if (typeof t.toLength === 'number' && localData.fullText.length !== t.toLength) return false;
  const lengthMatch = !!committedData && typeof committedData.fullText === 'string'
    && committedData.fullText.length === t.fromLength
    && committedData.fullText.length > localData.fullText.length;
  if (!lengthMatch) return false;
  // BRO-7171: a breadcrumb that names the exact prior text by hash covers only
  // that text; a different body of the same length is a real re-collection.
  if (typeof t.priorFullTextHash === 'string') {
    return require('crypto').createHash('sha256').update(committedData.fullText).digest('hex') === t.priorFullTextHash;
  }
  return true;
}

// The breadcrumb half alone. safeWriteReview's own merge uses this: there the
// incoming url may still be refused (urlVerified, _locked), and its
// url-change-invariant already clears old-article state when the url moves.
function _isBreadcrumbClear(field, localData, committedData) {
  if (!localData) return false;
  const pred = CLEAR_BREADCRUMBS[field];
  if (typeof pred === 'function' && pred(localData, committedData)) return true;
  // BRO-7171: a verdict judged on a saved error page, voided when real text was
  // accepted (errorPageVerdictVoid). Restore-scope only, and only while the
  // committed copy holds exactly the voided value; not a human clear.
  if (require('./error-page-verdict').isErrorPageVoidedField(field, localData, committedData)) return true;
  // BRO-10085: the same for any junk page stored in place of a review a listing site quotes.
  if (require('./junk-page-settlement').junkPageClearedField(field, localData, committedData)) return true;
  return _urlChangeCleared(field, localData, committedData);
}

// State that describes one fetched ARTICLE, on top of url-change-invariant's
// URL_DERIVED_FIELDS: its fetch/verification verdicts and the urls merged into it.
// (mergedDuplicateUrls is a tombstone of the SLOT, not the article, and
// needsReview can be about the critic: both stay restorable.)
const ARTICLE_STATE_FIELDS = new Set([
  'tierReason', 'fetchDiscoveryAbandoned', 'fetchRetryAfter',
  'contentMismatchReopenedFor', 'garbageRefusalReopenedFor', 'incompleteReason', 'incompleteDetail',
  'serpRetryAfter', 'serpRetryCount',
  'contentVerificationPromoted', 'stuckRescoreCleared', 'stuckRescoreClearedAt',
]);

/**
 * BRO-4956: the file at this path now holds a DIFFERENT article than the
 * committed one (a flagged record was retired to the graveyard and the real
 * review written at the same <outlet>--<critic>.json, or a plan moved a stale
 * stub away and re-ingested). No url-change breadcrumb exists because nothing
 * changed in place, so the push restore read the old article's score, flags
 * and verdicts as "lost" and copied them onto the new one: the 2026 LBO Blood
 * of my Blood review came back wrongProduction with the 2025 Juniper Blood
 * score. A field that belongs to an article never carries across articles.
 */
function _differentArticleAtSamePath(field, localData, committedData) {
  if (!committedData) return false;
  // A locked record keeps its unconditional restore.
  if (committedData._locked === true || localData._locked === true) return false;
  const { URL_DERIVED_FIELDS, urlCanonicallyChanged, MANUAL_WP_PREFIXES } = require('./url-change-invariant');
  if (!URL_DERIVED_FIELDS.includes(field) && !ARTICLE_STATE_FIELDS.has(field)) return false;
  // A manual 'Tour transfer' flag is about the production, not the article:
  // url-change-invariant keeps it across url changes, so the restore does too.
  if (/^wrongProduction/.test(field) && typeof committedData.wrongProductionNote === 'string'
      && MANUAL_WP_PREFIXES.some((p) => committedData.wrongProductionNote.startsWith(p))) return false;
  // BRO-6091: a video review transcript (data/video-reviews-transcripts/<show>/<creator>.json)
  // re-pointed at another video by select-best-reviews.js. The old video's
  // verdict flags are not this video's; restoring them hid 11 new picks.
  // Keyed on videoId: only ~9% of transcript files carry videoUrl.
  if (localData.videoId && committedData.videoId
      && (localData.videoId !== committedData.videoId || localData.platform !== committedData.platform)) return true;
  if (_replacedFlaggedText(localData, committedData)) return true;
  // BRO-2770: a recorded in-place body swap cleared this field on purpose.
  if (require('./body-date-mismatch').bodySwapClearsField(field, localData, committedData)) return true;
  if (!localData.url || !committedData.url) return false;
  return urlCanonicallyChanged(committedData.url, localData.url);
}

/**
 * BRO-5141: same url, different article. The committed record was flagged
 * for holding ANOTHER article's text (the Theatre Record parser filed Anna X
 * reviews under Joseph's Guardian url); a plan deleted it and re-ingested the
 * real review at the same path. The url never moved, so only the text tells
 * the two apart: both substantial, no shared passage. Requiring the old
 * record's own wrong-content flag keeps an ordinary bad re-fetch of the same
 * article (consent wall, truncation) on the normal restore path.
 */
function _replacedFlaggedText(localData, committedData) {
  if (committedData.wrongShow !== true && committedData.wrongProduction !== true) return false;
  const a = String(localData.fullText || '');
  const b = String(committedData.fullText || '');
  if (a.length < 1000 || b.length < 1000) return false;
  const { textsShareVerbatimPassage } = require('./review-text-identity');
  return !textsShareVerbatimPassage(a, b);
}

/**
 * url-change-invariant breadcrumb (Notion 399637c5): `_urlChangedClear.cleared`
 * lists fields deliberately deleted because the file's url moved to a different
 * canonical article. Honored generically for ANY field it names — but only
 * while the record still carries the url the clear was made for, so a later
 * URL era's legitimate values aren't suppressed by a stale breadcrumb. When the
 * caller supplies the committed/remote record, a same-era committed value is
 * never suppressed: it was written after the URL change, so restoring it heals
 * real data loss — without this, a post-refetch fullText lost to a later
 * rebase would stay lost because the old breadcrumb still names 'fullText'.
 * "Same era" requires the committed record to carry a matching breadcrumb
 * (same `to`, same url) — not merely a matching url. Frankenstein committed
 * states with the NEW url but old-era field values exist in history (produced
 * by the pre-invariant restores this machinery remediates, JCS 2026-07-08..10);
 * keying on url alone would restore that contamination on every rebase.
 */
function _urlChangeCleared(field, localData, committedData) {
  const b = localData._urlChangedClear;
  if (!b || !Array.isArray(b.cleared) || !b.cleared.includes(field)) return false;
  try {
    const cb = committedData && committedData._urlChangedClear;
    if (cb && cb.to && committedData.url && localData.url
        && _normalizeUrlForCollision(committedData.url) === _normalizeUrlForCollision(localData.url)
        && _normalizeUrlForCollision(String(cb.to)) === _normalizeUrlForCollision(committedData.url)) {
      return false;
    }
  } catch { /* fall through to the era gate */ }
  if (!b.to || !localData.url) return true;
  try {
    return _normalizeUrlForCollision(localData.url) === _normalizeUrlForCollision(b.to);
  } catch {
    return true;
  }
}

/**
 * Task #653/#816 — protect a file findExistingReviewFile() refused to hand
 * back as a merge target (it carries wrongProduction/wrongShow) from two
 * distinct ways a "fresh discovery/extraction" write can clobber it:
 *
 * 1. url: safeWriteReview() preserves PROTECTED_FIELDS, but a canonical URL
 *    change first runs applyUrlChangeInvariant, which deliberately clears
 *    wrongProduction/wrongProductionNote/contentTier AND publishDate as
 *    "old-URL-derived" — and with publishDate gone, flag-wrong-production-by-date
 *    can never re-derive the Date guard, so the review re-enters reviews.json
 *    permanently. The re-discovered/re-scraped URL is rarely the article's
 *    actual URL in this scenario (aggregator link, SERP guess, etc.); the
 *    file's own URL already won this fight once.
 * 2. Any other PROTECTED field (contentTier, fullText, assignedScore, …):
 *    several callers unconditionally stamp a fresh value on every write
 *    (fresh contentTier, freshly-scraped fullText, …). safeWriteReview only
 *    restores a PROTECTED field when the incoming write OMITS it — an
 *    explicit non-empty overwrite passes straight through unprotected — so a
 *    flagged file's tier/text/score would be silently replaced by content
 *    the extractor pulled for the WRONG production. Deleting every
 *    PROTECTED_FIELDS key the caller set lets safeWriteReview's
 *    merge-from-existing pass restore the on-disk values instead. A
 *    deliberate correction of a flagged file's content belongs to a
 *    dedicated flag-clearing script (force=true / manual clear), not an
 *    ordinary re-extraction blind to the flag.
 *
 * Mirrors the inline guard in extract-dtli-reviews.js saveReview() (Notion
 * 383637c5-416f-8107), generalized to the PROTECTED_FIELDS clobber found in
 * ship-check on the sibling scripts.
 *
 * @param {string} filePath - Absolute path the caller is about to write
 * @param {object} review - The review payload about to be written
 * @returns {object} `review`, or a shallow copy adjusted to defer to the on-disk flagged file
 */
function preserveFlaggedFields(filePath, review) {
  if (!review || !fs.existsSync(filePath)) return review;
  try {
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!onDisk || !(onDisk.wrongProduction || onDisk.wrongShow || onDisk.duplicateOf)) return review;
    // An incoming write that is itself an intentional clear (carries a
    // CLEAR_BREADCRUMBS breadcrumb — e.g. wrongProductionManualClear) must
    // reach safeWriteReview's isIntentionalClear/incomingSnapshot machinery
    // untouched. Every breadcrumb field lives in PROTECTED_FIELDS, so
    // stripping it here (as this function does below) would silently
    // resurrect a flag the caller deliberately cleared.
    for (const field of Object.keys(CLEAR_BREADCRUMBS)) {
      // A retired score clear (BRO-3171) is a standing breadcrumb that any
      // copy of the file carries; it says nothing about the flag on disk.
      if (field === 'originalScoreCleared' || field === 'originalScoreClearedReason') continue;
      if (isIntentionalClear(field, review)) return review;
    }
    const adjusted = { ...review };
    delete adjusted.url;
    delete adjusted.publishDate;
    for (const field of PROTECTED_FIELDS) {
      if (field in adjusted) delete adjusted[field]; // not-a-clear: safeWriteReview restores the on-disk flag
    }
    return adjusted;
  } catch { /* corrupt file — fall through */ }
  return review;
}

/**
 * Safely write a review JSON file, preserving any existing scored/collected data.
 *
 * @param {string} filePath - Absolute path to the review JSON file
 * @param {object} newData - The data to write
 * @param {object} [options]
 * @param {boolean} [options.force=false] - Skip protection (for intentional overwrites like rescoring)
 * @param {boolean} [options.merge=true] - If true, merge with existing; if false, replace (still protected)
 * @returns {{ wrote: boolean, preserved: string[] }} Which protected fields were preserved
 */
// Quarantine writes to _pending/<show>/ bypass safeWriteReview, so they need
// the same sparse-checkout check: in a sparse clone a tracked _pending file
// outside the sparse set would otherwise be replaced wholesale.
function _writeQuarantine(pendingPath, content, opts) {
  if (require('./sparse-checkout-guard').isPathHiddenBySparseCheckout(pendingPath)) {
    console.error(`[review-write-guard] NOT quarantining to ${pendingPath}: tracked but outside this sparse checkout`);
    return false;
  }
  // BRO-8089: a producer re-sends the same out-of-window review every run (show-score: 111 of the 162 "new"
  // stubs on 2026-11-22 were the same files quarantined, and settled, the day before). Rewriting wholesale reset
  // firstSeenAt and threw away the drain's settlement, so the queue looked like it refilled daily. Same url
  // already quarantined: a settled stub is left alone; an open one keeps its oldest firstSeenAt.
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(pendingPath, 'utf8')); } catch { /* new quarantine */ }
  let next = content;
  // Two different articles by one critic map to one quarantine filename (the show-score run swapped
  // theatermania--pete-hempstead.json between two urls every day, erasing the other each time). The second url
  // goes to a url-hashed sibling, so neither is lost and each later re-send lands on its own file.
  const incomingUrl = (() => { try { return JSON.parse(content).url; } catch { return null; } })();
  if (existing && existing.url && incomingUrl && !_sameQuarantineUrl(existing, content)) {
    const hash = require('crypto').createHash('md5').update(require('./pending-triage').normalizeReviewUrl(incomingUrl)).digest('hex').slice(0, 8);
    const aside = pendingPath.replace(/\.json$/, `--u${hash}.json`);
    if (aside !== pendingPath) return _writeQuarantine(aside, content, opts);
  }
  if (existing && _sameQuarantineUrl(existing, content)) {
    const merged = _mergeIntoExistingQuarantine(existing, content);
    if (merged === null) return pendingPath; // settled, and the re-send carries nothing new: leave the file alone
    next = merged;
    // The record already carries a settlement decision (a tag, or the drain's retry null): never re-judge it here.
    if (_SETTLE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(existing, k))) opts = { ...(opts || {}), settleJunk: false };
  }
  fs.writeFileSync(pendingPath, _settleQuarantineAtIntake(pendingPath, next, opts));
  return pendingPath; // truthy: the path actually written (a url-hashed sibling on a filename collision)
}

const _SETTLE_KEYS = ['promoteSkippedReason', 'promoteSkippedAt', 'rssIdentityRejected'];
const _BODY_KEYS = ['fullText', 'contentTier', 'contentTierReason', 'isFullReview', 'wordCount', 'textWordCount', 'textStatus', 'fetchMethod', 'textFetchedAt'];
const _RATING_KEYS = ['originalScore', 'originalScoreNormalized', 'originalScoreSource', 'scoreExtractedFrom'];
const _hasText = (r) => typeof (r && r.fullText) === 'string' && r.fullText.trim().length > 0;

/**
 * Re-quarantine of a url already in _pending. Returns null when the existing stub is settled and the incoming
 * record carries no article text (a plain re-send: nothing to write). A textless re-send keeps the stub's body. Otherwise the incoming record, with
 * the existing stub's oldest firstSeenAt and its settlement keys (including an explicit null) carried over, so
 * recovered text is never discarded and an operator's un-settle survives any number of replays. Pure.
 */
function _mergeIntoExistingQuarantine(existing, content) {
  let rec;
  try { rec = JSON.parse(content); } catch { return content; }
  const settled = require('./pending-triage').isSettledPendingStub(existing);
  // A textless re-send of a settled stub changes nothing.
  if (settled && !_hasText(rec)) return null;
  // The gather-reviews _pending merge policy (pending-review-health.js): oldest firstSeenAt, drain bookkeeping,
  // exclusion flags, and a recovered body + its scraped rating survive a textless re-discovery.
  const merged = require('./pending-review-health').mergePendingRecord(existing, rec);
  merged.pendingReason = rec.pendingReason || existing.pendingReason;
  // Both carry text: the longer body wins (a replayed teaser never replaces a recovered article).
  if (_hasText(rec) && _hasText(existing) && existing.fullText.trim().length > rec.fullText.trim().length) {
    for (const k of _BODY_KEYS) if (existing[k] !== undefined) merged[k] = existing[k];
    // The rating read with that body stays with it, unless the re-send brings a rating of its own.
    if (existing.originalScore != null && rec.originalScore == null) {
      for (const k of _RATING_KEYS) if (existing[k] !== undefined) merged[k] = existing[k];
    }
  } else if (!_hasText(rec) && _hasText(existing) && existing.textWordCount !== undefined) {
    merged.textWordCount = existing.textWordCount;
  }
  // Oldest first-seen clock wins (mergePendingRecord prefers the existing one even when the re-send is older).
  const a = Date.parse(existing.firstSeenAt || ''), b = Date.parse(rec.firstSeenAt || '');
  if (Number.isFinite(a) && Number.isFinite(b)) merged.firstSeenAt = a <= b ? existing.firstSeenAt : rec.firstSeenAt;
  // An explicit null (the drain's un-settle) is carried too; mergePendingRecord keeps only non-null values.
  for (const k of _SETTLE_KEYS) if (Object.prototype.hasOwnProperty.call(existing, k)) merged[k] = existing[k];
  return JSON.stringify(merged, null, 2) + '\n';
}

function _sameQuarantineUrl(existing, content) {
  try {
    const { normalizeReviewUrl } = require('./pending-triage');
    const u = JSON.parse(content).url;
    return !!(u && existing.url && normalizeReviewUrl(u) === normalizeReviewUrl(existing.url));
  } catch { return false; }
}


/**
 * BRO-8089: the date_implausible / cross_market quarantine wrote 219 of the 599 _pending arrivals in the 14 days
 * to 2026-11-22, every one of them triage junk: the stub's own date is outside the production's window, which the drain's
 * no-fetch triage (pending-triage.js) calls junk. Settle it at write time (promoteSkippedReason, KEPT and
 * recoverable, so the move still counts as complete) instead of leaving it open until the weekly drain.
 * Only `opts.settleJunk` quarantines; a recreated-excluded-url stub needs a human look and stays open.
 * Fails open (returns content unchanged) on any error.
 */
function _settleQuarantineAtIntake(pendingPath, content, opts) {
  if (!opts || !opts.settleJunk) return content;
  try {
    const rec = JSON.parse(content);
    if (rec.promoteSkippedReason) return content;
    const showId = path.basename(path.dirname(pendingPath));
    const v = require('./pending-intake').intakeVerdict(rec, showId);
    // Only junk settles: the drain leaves a 'duplicate' (url already scored for this show) for a fetch.
    if (v.verdict !== 'junk') return content;
    rec.promoteSkippedReason = `${v.reason} (BRO-8089 intake triage)`;
    rec.promoteSkippedAt = new Date().toISOString();
    return JSON.stringify(rec, null, 2) + '\n';
  } catch { return content; }
}

// A quarantine that could not be saved must not be reported with a
// quarantinedPath: writeReviewOrThrow treats that as a completed move and the
// caller would delete the source (Codex ship-check 2026-09-25).
const QUARANTINE_NOT_SAVED = { wrote: false, skipped: 'hidden-by-sparse-checkout' };

/**
 * safeWriteReview for MOVE/MERGE-then-delete callers: throws when the write
 * did not land, so the caller's following unlink of the source never runs.
 * safeWriteReview reports refusals (locked, quarantined, sparse-hidden target,
 * conflict-marked target) as {wrote:false}; callers that ignored the result
 * and deleted the source lost the review (review 2026-09-25: rebuild reroute,
 * merge-slug-directories, audit-we-market-misroutes).
 */
function writeReviewOrThrow(filePath, newData, options = {}) {
  const r = safeWriteReview(filePath, newData, options);
  // A quarantine (date-implausible, cross-market, recreated-excluded-url)
  // saved the payload to _pending/, so the move DID complete; throwing there
  // would turn a finished move into a retry + error on every rebuild (review
  // round 3). Only a refusal that saved the payload nowhere keeps the source.
  if (!r || (r.wrote === false && !r.quarantinedPath)) {
    throw new Error(`write to ${path.basename(filePath)} did not land (${(r && r.skipped) || 'no result'}) — source kept`);
  }
  return r;
}

/**
 * BRO-5198: return newData with the Dow Jones chrome prefix cut from fullText.
 * Word counts follow the cut text. `fullTextTrimmed` records the cut whenever
 * stored text loses the chrome, both when the incoming text carries it and
 * when a re-fetch that was already cut (collect-review-texts strips at fetch
 * time) replaces a chrome-bearing on-disk copy of the same review:
 *   - fromLength names the chrome-bearing text it replaced, so the push
 *     restore (_deliberateTextTrim) does not read a stale copy as richer
 *     content and put the chrome back;
 *   - its reason keeps classifyContentTier's "full WSJ page capture" signal
 *     after the evidence itself is gone.
 * A page that is ONLY the interstitial stores nothing new: the record keeps
 * the fullText it already had.
 */
function stripDowJonesChromeForWrite(filePath, newData) {
  const { stripDowJonesReprintChrome, detectWsjRegistrationInterstitial, DOW_JONES_TRIM_REASON } = require('./content-quality');
  const incoming = newData.fullText;
  const stripped = stripDowJonesReprintChrome(incoming);
  let onDisk = null;
  const readOnDisk = () => {
    if (onDisk === null) {
      try { onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { onDisk = {}; }
    }
    return onDisk;
  };
  const label = `${path.basename(path.dirname(filePath))}/${path.basename(filePath)}`;
  const trimmed = (fromLength, body) => require('./trim-breadcrumb').preserveTrimBreadcrumb(newData.fullTextTrimmed, { reason: DOW_JONES_TRIM_REASON, fromLength, toLength: body.length, at: new Date().toISOString() });

  const keepExistingText = () => {
    console.warn(`[review-write-guard] ${label}: incoming fullText is the WSJ registration interstitial — not stored`);
    const kept = { ...newData };
    if (typeof readOnDisk().fullText === 'string') kept.fullText = onDisk.fullText;
    else delete kept.fullText;
    return kept;
  };

  // A human-locked record keeps its text as-is (the merge restores it anyway,
  // which would leave a breadcrumb beside text that still has the chrome).
  if (readOnDisk()._locked === true) return newData;

  if (stripped === incoming) {
    // Already-clean text replacing a chrome-bearing copy of the same review.
    // Interstitial with no marker: no boundary to cut at, so store nothing new.
    if (detectWsjRegistrationInterstitial(incoming).detected) return keepExistingText();
    if (newData.fullTextTrimmed && newData.fullTextTrimmed.toLength === incoming.length) return newData; // already records this cut
    const diskText = typeof readOnDisk().fullText === 'string' ? onDisk.fullText : '';
    if (!diskText || diskText === incoming) return newData;
    const diskBody = stripDowJonesReprintChrome(diskText);
    if (diskBody === diskText || !diskBody.trim()) return newData;
    // Only the same review minus the chrome — never a shorter (truncated)
    // re-fetch, whose breadcrumb would block restoring the longer text.
    if (incoming.trim() !== diskBody.trim()) return newData;
    return { ...newData, fullTextTrimmed: trimmed(diskText.length, incoming) };
  }

  if (detectWsjRegistrationInterstitial(stripped).detected) return keepExistingText();
  const diskText = typeof readOnDisk().fullText === 'string' ? onDisk.fullText : '';
  const fromLength = diskText && diskText.length > stripped.length && stripDowJonesReprintChrome(diskText) !== diskText
    ? diskText.length
    : incoming.length;
  const out = { ...newData, fullText: stripped, fullTextTrimmed: trimmed(fromLength, stripped) };
  const words = stripped.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  console.log(`[review-write-guard] ${label}: cut ${incoming.length - stripped.length} chars of Dow Jones page chrome from fullText`);
  return out;
}

/**
 * Replace a review file atomically: write a unique dot-prefixed temp file in
 * the same directory, then rename over the target (BRO-7171). A crash or a
 * concurrent reader never sees a half-written JSON. The target is resolved
 * through symlinks first so a rename never replaces a link with a file.
 * @param {string} filePath
 * @param {string} contents
 */
function writeReviewFileAtomic(filePath, contents) {
  let target = filePath;
  try { target = fs.realpathSync(filePath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (target === filePath) {
    // A dangling file symlink: write through it like writeFileSync did,
    // never replace the link with a plain file.
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) target = path.resolve(path.dirname(filePath), fs.readlinkSync(filePath));
    } catch { /* not there yet */ }
  }
  if (target === filePath) {
    // New file: resolve its directory (data/review-texts is a symlink).
    try { target = path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath)); } catch { /* dir missing: write fails below */ }
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    fs.writeFileSync(tmp, contents);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never created */ }
    throw e;
  }
}

function safeWriteReview(filePath, newData, options = {}) {
  const { force = false, merge = true } = options;
  const callerRecord = newData;
  // A file missing only because this checkout is sparse is not new: writing it
  // replaces the committed review wholesale on the next commit (2026-09-25,
  // the-children-2017 WSJ; sparse-checkout-guard.js). Not bypassable by force.
  if (require('./sparse-checkout-guard').isPathHiddenBySparseCheckout(filePath)) {
    console.error(`[review-write-guard] BLOCKED write to ${path.basename(filePath)}: tracked in git but outside this sparse checkout`);
    return { wrote: false, skipped: 'hidden-by-sparse-checkout' };
  }
  // An on-disk file with committed conflict markers can't be parsed, so the
  // preserve/merge logic below would see "no existing record" and overwrite it
  // with whichever side the caller read, silently dropping the other side's
  // fields (e.g. a newer human override). Refuse; a person resolves it, then
  // any writer works again. Deliberate repair flows pass overwriteConflicted.
  if (!options.overwriteConflicted) {
    let onDiskRaw = null;
    try { onDiskRaw = fs.readFileSync(filePath, 'utf8'); } catch { /* absent/unreadable: nothing to protect */ }
    if (onDiskRaw && require('./conflict-markers').hasConflictMarkers(onDiskRaw)) {
      console.error(`[review-write-guard] BLOCKED write to ${path.basename(filePath)}: file on disk has git conflict markers — resolve it first`);
      return { wrote: false, skipped: 'on-disk-conflict-markers' };
    }
  }
  // Approved link-only fixes have already-verified stored text. Validate the
  // entire patch again here, then preserve every other field verbatim. Ordinary
  // URL discovery still runs the destructive article-change invariant below.
  if (options.approvedLinkOnly) {
    const res = require('./link-only-url-edit').prepareLinkOnlyWrite(filePath, newData, options.approvedLinkOnly);
    if (!res.ok) return { wrote: false, skipped: 'invalid-link-only-edit', reason: res.reason };
    require('./approved-fix-writer-guards').keepApprovedExclusions(res.record, res.before, { name: path.basename(filePath) });
    writeReviewFileAtomic(filePath, JSON.stringify(res.record, null, 2) + '\n');
    return { wrote: true };
  }
  const preserved = [];
  let lockedSkipped = false;
  // BRO-8646: explicit permission to store a shorter text (review-text-downgrade-guard).
  const allowTextShrink = options.allowTextShrink || (newData && newData._allowTextShrink) || null;
  if (newData && typeof newData === 'object') delete newData._allowTextShrink;
  let textDowngradeRefused = null;
  // Set true by the date-plausibility/cross-market write-time guard (card
  // #1678) when it silently added wrongProduction to what the caller thought
  // was a plain write — surfaced on the return value so a caller that cares
  // (an audit script, a batch summary) can tell "wrote what I sent" apart
  // from "wrote, but I also excluded it" without having to re-read the file.
  // Existing callers that only check `wrote`/`skipped` are unaffected — this
  // is purely additive (Codex adversarial review, task #1678).
  let autoFlaggedWrongProduction = false;
  let clearedWrongProductionFrom = null; // disk record whose wrongProduction this write cleared (BRO-7575)

  // Google-redirect unwrap at the write choke point. Enrichment writers that
  // fill `url` from SERP results can store the google.com/url?q=... WRAPPER
  // instead of the article URL; rebuild then drops the review as a blocked
  // domain (skippedBlockedUrl) while a byline-less SERP sibling takes its slot
  // (JCS artsdesk/Halliburton, 2026-07-09, Notion 39a637c5-416f-813a).
  // fetchPage() unwraps at FETCH time, so this catches only writes — the lazy
  // require fires exclusively on wrapped URLs (rare) to keep module load light.
  if (newData && typeof newData.url === 'string' && /\/\/(www\.)?google\.[^/]+\/url\?/.test(newData.url)) {
    const unwrapped = require('./scraper').unwrapRedirectUrl(newData.url);
    if (unwrapped !== newData.url) {
      newData = { ...newData, url: unwrapped, urlUnwrappedFrom: newData.url };
      console.log(`[review-write-guard] ${path.basename(filePath)}: unwrapped google-redirect url → ${unwrapped}`);
    }
  }

  // BRO-8065: a SiteGround bot-wall page (/.well-known/captcha/?r=<path>) stored as the url; 16 files carried one
  // (Google News RSS resolution, a url upgrade) and their slug then named no show. Store the guarded article url.
  if (newData && typeof newData.url === 'string' && newData.url.includes('/.well-known/')) {
    const unwrapped = require('./non-review-url-patterns').unwrapChallengeUrl(newData.url);
    if (unwrapped) {
      newData = { ...newData, url: unwrapped, challengeUrlUnwrappedFrom: newData.url };
      console.log(`[review-write-guard] ${path.basename(filePath)}: unwrapped bot-wall url → ${unwrapped}`);
    }
  }

  // BRO-9023: never re-create a text-less <outlet>--unknown.json beside the file
  // enrich-reviews already renamed from it (url variants slipped checkUrlCollision).
  if (newData && typeof newData === 'object' && !fs.existsSync(filePath) && /--unknown\.json$/i.test(filePath)) {
    const dir = path.dirname(path.resolve(filePath));
    if (!path.basename(dir).startsWith('_') && !path.basename(dir).startsWith('.')) {
      const siblings = [];
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!isReviewTextFile(f)) continue;
          try { siblings.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }); } catch { /* unreadable sibling */ }
        }
      } catch { /* dir unreadable: nothing to compare */ }
      const hit = require('./stub-rename-recreate').findRenamedSuccessor(path.basename(filePath), newData, siblings);
      if (hit) {
        console.warn(`[review-write-guard] Refusing to re-create ${path.basename(filePath)}: already filed as ${hit.file} (${hit.reason})`);
        return { wrote: false, skipped: 'renamed-successor-exists', successor: hit.file };
      }
    }
  }

  // BRO-7204: never re-create a review file whose (show, url) the wrongShow
  // blocker cleaner already deleted AND whose url names another show. Without
  // this the WE sweep put the same Romeo + Juliet review back under Cabaret
  // seven times, and each copy filed a slug-mismatch card.
  // Applies only to a brand-new file directly in a show dir.
  if (newData && newData.url && path.isAbsolute(filePath) && !fs.existsSync(filePath)) {
    const showDirName = path.basename(path.dirname(filePath));
    const rootDir = path.dirname(path.dirname(filePath));
    const rootName = path.basename(rootDir);
    if (!rootName.startsWith('_') && !showDirName.startsWith('_') && !showDirName.startsWith('.')) {
      const tomb = require('./wrong-show-url-tombstones');
      const decision = tomb.shouldRefuseTombstonedCreate({
        fileExists: false,
        showId: showDirName,
        data: newData,
        tombstones: tomb.loadTombstoneSet(rootDir),
        // Second, independent signal (only computed for a tombstoned url): the
        // url itself names a different show in shows.json.
        namesOtherShow: () => {
          const own = _getShowById(showDirName);
          if (!own) return null;
          return require('./url-names-other-show').urlNamesOtherShow(newData.url, own, _getShowsList());
        },
        // Escape: the incoming text names this show (a recovered joint review).
        textNamesOwnShow: () => {
          const own = _getShowById(showDirName);
          const text = typeof newData.fullText === 'string' ? newData.fullText : '';
          if (!own || !own.title || text.length < 200) return false;
          const { slugify } = require('./url-names-other-show');
          const t = slugify(own.title);
          return t.length >= 6 && `-${slugify(text)}-`.includes(`-${t}-`);
        },
      });
      if (decision) {
        console.error(`[review-write-guard] BLOCKED new ${showDirName}/${path.basename(filePath)}: url ${newData.url} was deleted here as wrong-show (${tomb.TOMBSTONE_DIRNAME}/) and names ${decision.showId} (BRO-7204)`);
        return { wrote: false, skipped: 'wrong-show-tombstoned' };
      }
    }
  }

  // BRO-10328: new files AND new excerpts merged into textless files must
  // belong to this run. The helper also resolves _pending/<show> paths.
  const excerptConflict = require('./excerpt-other-run').findExcerptWriteConflict({
    filePath, review: newData, shows: _getShowsList,
  });
  if (excerptConflict) {
    console.error(`[review-write-guard] BLOCKED ${path.basename(filePath)}: excerpt from ${excerptConflict.showId}/${excerptConflict.file} (BRO-10328)`);
    return { wrote: false, skipped: 'excerpt-other-run', siblingFile: `${excerptConflict.showId}/${excerptConflict.file}` };
  }
  // BRO-10536: on a review that stands on its own (its article, or a link and a date
  // in this run) the review is right and only the new quote is not, so keep the write and put back what the file had.
  const foreignExcerpts = require('./excerpt-other-run').foreignExcerptsInWrite({ filePath, review: newData, shows: _getShowsList });
  if (foreignExcerpts.length) {
    newData = { ...newData };
    for (const x of foreignExcerpts) {
      newData[x.field] = x.previous;
      console.warn(`[review-write-guard] ${path.basename(filePath)}: dropped ${x.field}, it quotes another run's review ${x.showId}/${x.file} (BRO-10536)`);
    }
  }

  // BRO-5198: Dow Jones page chrome (WSJ registration interstitial, nav rail,
  // print header) ahead of the review. collect-review-texts cuts it at fetch
  // time (stripExemptedChrome); this catches every other writer.
  if (newData && typeof newData.fullText === 'string' && newData.fullText) {
    newData = stripDowJonesChromeForWrite(filePath, newData);
  }

  // Temporal byline guard — refuse to write attributions to retired/deceased
  // critics for articles dated past their last-active date, or to a critic at
  // an outlet before they joined it (OUTLET_TENURES, BRO-5243).
  // (Soft warnings — like Brantley freelance pieces — pass through with a log.)
  if (newData && newData.criticName && (newData.publishDate || newData.parsedDate)) {
    const { normalizeOutlet } = require('./review-normalization');
    const outletId = normalizeOutlet(newData.outletId || newData.outlet || path.basename(filePath).split('--')[0]);
    const tcheck = validateTemporalAttribution(newData.criticName, newData.publishDate || newData.parsedDate, outletId);
    if (tcheck.warning) {
      console.warn(`[temporal-byline-guard] ${path.basename(filePath)}: ${tcheck.warning}`);
    }
    if (tcheck.hardBlock) {
      console.error(`[temporal-byline-guard] BLOCKED write to ${path.basename(filePath)}: ${tcheck.reason}`);
      // Downgrade attribution to Unknown so the review still lands but doesn't
      // pollute the dead/retired critic's page. Log so a human can fix later.
      newData = { ...newData, criticName: 'Unknown', _temporalGuardBlocked: tcheck.reason };
    }
  }

  // Date-plausibility quarantine (card #832, Notion 3b0637c5): a review file
  // whose publishDate lands implausibly before the show's earliest date is
  // almost always a different production of the same title leaking onto this
  // entry — 5 incidents of this class (sylvia #499, crocodile #730/#832,
  // oscar #738, cyrano #832), each only caught post-commit by validate-data.js
  // CHECK 0 after it had already turned main red. Gate the write here so the
  // bad publishDate never lands in the show dir at all.
  //
  // Fires when publishDate is arriving for the FIRST time: either a
  // brand-new file, or an existing dateless file (e.g. a stub written by
  // saveAggregatorStub()/registration passes with no publishDate yet) whose
  // incoming write finally supplies one. That covers the ship-check-flagged
  // gap where discovery writes a placeholder first and a later fetch pass
  // fills in the real (possibly implausible) date — a plain isNewFile check
  // would have let that second write sail through untouched. Does NOT
  // re-fire on every subsequent edit to an already-dated file (that would
  // re-litigate settled/flagged files and disrupt the 100+ other
  // safeWriteReview callers that merge updates), and does not fire once the
  // file carries any protected/scored field (a human-vetted or scored review
  // getting a corrected date is a deliberate fixup, not new ingest).
  {
    const parentDirName = path.basename(path.dirname(filePath));
    const grandparentDirName = path.basename(path.dirname(path.dirname(filePath)));
    let priorPublishDate = null;
    let hadProtectedContent = false;
    let onDiskHadLiveScore = false;
    let onDiskIsLocked = false;
    let onDiskHasOverrideClear = false;
    // BRO-5799: on-disk facts the incoming payload may not resend (partial-payload writers).
    let onDiskRecord = null;
    let onDiskHasVerdict = false;
    const fileExists = fs.existsSync(filePath);
    // A score is "live" via assignedScore (the common case — ensemble-scorer.ts
    // always writes it alongside llmScore) OR originalScore (an aggregator star
    // rating can be scraped and drive getBestScore()'s P0.5 branch in
    // rebuild-helpers.js BEFORE assignedScore is ever computed from it — Codex
    // adversarial review, task #1678: checking assignedScore alone missed this).
    const _hasLiveScoreField = (d) => !!(d && (
      (d.assignedScore !== undefined && d.assignedScore !== null && d.assignedScore !== '')
      || (d.originalScore !== undefined && d.originalScore !== null && d.originalScore !== '')
    ));
    if (fileExists) {
      try {
        const onDiskForDateCheck = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        onDiskRecord = onDiskForDateCheck;
        priorPublishDate = onDiskForDateCheck.publishDate || null;
        onDiskHasVerdict = onDiskForDateCheck.wrongProduction === true || !!onDiskForDateCheck.humanReviewScore
          || onDiskForDateCheck.humanReviewedWrongProduction === false;
        hadProtectedContent = getEffectiveProtectedFields(onDiskForDateCheck)
          .some(k => onDiskForDateCheck[k] !== undefined && onDiskForDateCheck[k] !== null && onDiskForDateCheck[k] !== '');
        onDiskHadLiveScore = _hasLiveScoreField(onDiskForDateCheck);
        onDiskIsLocked = onDiskForDateCheck._locked === true;
        // These two breadcrumbs are exactly what review-guards.js's inclusion
        // check treats as "wrongProduction cleared, include anyway" (line
        // ~2846-2850) — stamping wrongProduction=true over either one would be
        // silently neutralized for inclusion purposes AND would blind CHECK 0's
        // push-time safety net (evaluateDatePlausibility exempts any record
        // that already has wrongProduction===true). Deliberately excludes
        // humanReviewedWrongProduction===false — that is an actual human
        // verdict, not a script breadcrumb, and evaluateDatePlausibility never
        // checked it either (pre-existing, out of this card's scope).
        onDiskHasOverrideClear = onDiskForDateCheck.wrongProductionOverride === true
          || onDiskForDateCheck.wrongProductionManualClear === true;
      } catch { /* unreadable existing file — treat as dateless, still gate below */ }
    }
    // Card #1678: a review can be assigned a LIVE score (assignedScore, in
    // PROTECTED_FIELDS) while publishDate is still null — show-score-sourced
    // records routinely are. The date, arriving later, is the ONLY signal
    // that decides which production the review belongs to. hadProtectedContent
    // alone must not disable this guard for that case: quarantining an
    // EXISTING file is a no-op on the record itself (it only writes the
    // rejected payload to _pending/ and leaves the on-disk file untouched —
    // see the "stale dateless stub...must stay untouched" test below), which
    // is harmless for an unscored stub (nothing depends on its date yet) but
    // for an already-scored record means the bad-dated, live-scored file
    // just sits there forever, unflagged, until validate-data.js's
    // [wrong-production-by-date] CHECK 0 catches it at push-time CI as a red
    // main — the anansi-the-spider incident this card is about.
    //
    // Two different questions, two different flags:
    //  - Should the guard fire AT ALL (isDateFirstArriving, below)? Yes
    //    whenever a score is live on disk OR this very write is introducing
    //    one (a caller may set assignedScore and publishDate in the same
    //    call on a previously-dateless, previously-unscored file) — either
    //    way a score is about to be (or already is) live.
    //  - Should an implausible verdict STAMP instead of quarantine (below,
    //    at the two call sites)? Only onDiskHadLiveScore matters there:
    //    quarantining is a no-op ONLY when a scored record already sits live
    //    on disk from a PRIOR write — the original file is left untouched by
    //    the pendingDir write in that case. When nothing was live before
    //    this write (fileExists false, or existed without a score),
    //    quarantining is fully effective: it prevents this write — including
    //    any score it carries — from ever landing at filePath at all, which
    //    is strictly safer than stamping.
    const incomingHasScore = _hasLiveScoreField(newData);
    // Every OTHER protected field (contentTier, fullText, llmScore, etc. on an
    // unscored stub) was exempt here until BRO-5799, which now covers a dateless
    // unscored protected stub receiving a date (onDiskProtectedStub, below). Original note: it was
    // deliberately not widened beyond the scored case the card measured (2,861 currently-live
    // scored+dateless+unflagged reviews carry this exposure today; the far
    // larger population of protected-but-unscored stubs does not, and nothing
    // downstream depends on an unscored stub's date).
    // BRO-5799: a dateless UNSCORED stub that carries protected content (show-score / rss-discovery
    // write one first, the date is enriched in later) used to skip this guard, so a prior
    // production's date landed live and only validate-data CHECK 0 caught it. Stamp it in place
    // (quarantine would leave the stub dateless and re-quarantine every later enrichment).
    const onDiskProtectedStub = fileExists && !priorPublishDate && hadProtectedContent
      && !onDiskHadLiveScore && !incomingHasScore && !!(newData && newData.publishDate);
    const isDateFirstArriving = (!fileExists || !priorPublishDate)
      && (!hadProtectedContent || onDiskHadLiveScore || incomingHasScore || onDiskProtectedStub);
    if (isDateFirstArriving && grandparentDirName !== '_pending' && parentDirName
      && !parentDirName.startsWith('_') && !parentDirName.startsWith('.')) {
      const show = _getShowById(parentDirName);
      if (show) {
        let alreadyFlaggedThisWrite = false;
        // Shared stamp path for a live-scored record with an implausible
        // late-arriving date: flag it in place rather than quarantine (see
        // comment above — quarantining an existing scored file is a no-op).
        // Both call sites below (date-plausibility, cross-market) route
        // through this one helper so they can't drift out of sync with each
        // other the way two independently-inlined copies eventually would.
        // wrongProductionReason/ReasonAt are deliberately NOT stamped here —
        // established precedent (scripts/flag-wrong-production-by-date.js's
        // date-guard branch) sets only wrongProductionNote for exactly this
        // reason: wrong-production-autoclear.js's shouldAutoClearWrongProductionPriorRun
        // treats ANY non-DATE_GUARD_PREFIXES-matching wrongProductionReason as
        // a "manual" reason and permanently blocks priorRuns auto-clear, even
        // though the NOTE alone already satisfies both the auto-clear-eligible
        // prefix match (DATE_GUARD_PREFIXES) AND the wrongProduction provenance
        // lint (wrongproduction-provenance.js accepts note OR reason). Setting
        // both would have silently made this flag permanent — Codex adversarial
        // review, task #1678.
        const stampWrongProductionFromGuard = (note) => {
          // BRO-4807: a lane review is never flagged by a corpus guard (laneBypasses is the one predicate).
          if (laneBypasses(newData, 'wrongProduction', show || {})) return;
          newData = { ...newData, wrongProduction: true, wrongProductionNote: note };
          invalidateWrongProductionAutoClear(newData);
          alreadyFlaggedThisWrite = true;
          autoFlaggedWrongProduction = true;
          console.warn(`[review-write-guard] ${parentDirName}/${path.basename(filePath)} → auto-flagged wrongProduction (live score, date arrived after scoring): ${note}`);
        };
        // Two reasons NOT to stamp even though a score is live:
        //  - _locked: the merge/preserve loop further down this function
        //    restores every PROTECTED field (including wrongProduction) to its
        //    on-disk value on a locked file regardless of what we stamp here
        //    (see "Locked override" there) — so stamping would silently revert
        //    wrongProduction while leaving wrongProductionNote (which had no
        //    prior on-disk value to restore) set, an internally-inconsistent
        //    record that is WORSE than doing nothing.
        //  - wrongProductionOverride/ManualClear already on disk: review-guards.js's
        //    inclusion check treats either as "cleared, include anyway"
        //    regardless of wrongProduction — stamping would be silently
        //    neutralized for inclusion AND would blind CHECK 0's push-time
        //    safety net (evaluateDatePlausibility exempts wrongProduction===true).
        // Both are ship-check adversarial findings (task #1678); in both cases
        // a human or pipeline already made an authoritative decision about this
        // file, so deferring to the existing push-time CI catch is correct.
        const shouldStamp = (onDiskHadLiveScore || (onDiskProtectedStub && !onDiskHasVerdict)) && !onDiskIsLocked && !onDiskHasOverrideClear;
        const deferToCi = onDiskHadLiveScore || onDiskProtectedStub;

        const { evaluateDatePlausibility } = require('./date-plausibility');
        // Judge the merged record: a partial payload does not resend on-disk exemptions (humanReviewScore, _urlChangedClear, ...).
        const verdict = evaluateDatePlausibility({ review: onDiskRecord ? { ...onDiskRecord, ...newData } : newData, show });
        if (verdict.implausible) {
          if (shouldStamp) {
            stampWrongProductionFromGuard(
              `Date guard: publishDate ${newData.publishDate} is ${verdict.daysBefore}d before earliest show date ${verdict.earliestDate} (date arrived ${onDiskHadLiveScore ? 'after scoring' : 'on a dateless stub'})`
            );
          } else if (deferToCi) {
            console.warn(`[review-write-guard] date-implausible on ${onDiskIsLocked ? 'LOCKED' : 'override-cleared/human-verdict'} ${onDiskHadLiveScore ? 'live-scored record' : 'dateless stub'}: ${parentDirName}/${path.basename(filePath)} → deferring to push-time CI catch, not auto-stamping (${verdict.daysBefore}d before earliest date)`);
          } else {
            const qt = _quarantineTarget(parentDirName, show, {
              ...newData,
              pendingReason: 'date_implausible',
              _dateImplausibleDetail: `publishDate ${newData.publishDate} is ${verdict.daysBefore}d before earliest show date ${verdict.earliestDate}`,
            }, filePath);
            const pendingDir = path.join(path.dirname(path.dirname(filePath)), '_pending', qt.dirId);
            fs.mkdirSync(pendingDir, { recursive: true });
            const pendingPath = path.join(pendingDir, path.basename(filePath));
            const _qPath = _writeQuarantine(pendingPath, JSON.stringify(qt.payload, null, 2) + '\n', { settleJunk: true });
            if (!_qPath) return { ...QUARANTINE_NOT_SAVED };
            console.warn(`[review-write-guard] date-implausible: ${parentDirName}/${path.basename(filePath)} → quarantined to _pending/${qt.dirId}/${path.basename(filePath)} (${verdict.daysBefore}d before earliest date, not within priorRuns)`);
            return { wrote: false, skipped: 'date_implausible', quarantinedPath: _qPath, daysBefore: verdict.daysBefore };
          }
        }

        // Cross-market class-A quarantine (card #1085). The mirror of the check
        // above: date-plausibility only catches a review dated implausibly
        // BEFORE this show's earliest date. It cannot see the tryout/transfer
        // shape, where the leaking review is dated LATER than the folder show's
        // opening — on a same-title sibling's. That is exactly what re-reddened
        // main: gather for 'the-outsiders-world-premiere-regional-2023' (La
        // Jolla, opened 2023-03-07) picked up EW + TheWrap reviews of the
        // BROADWAY production dated 2024-04-11 — 0 days from the-outsiders-2024's
        // opening, 401 from the tryout's. Deleted by hand on 2026-08-06; the
        // Weekly review refresh cron re-created them 17h later, because the
        // preventer added that day lives inline in gather-reviews.js's
        // saveReview and extract-dtli-reviews.js does not go through it.
        //
        // Putting it HERE, at the shared write chokepoint (78 caller scripts),
        // is what makes the class unrepeatable rather than per-writer whack-a-mole.
        // Uses classifyClassAContamination — the SAME predicate the zero-tolerance
        // CI gate flags on — so detector and preventer can never disagree.
        // Quarantines rather than drops: _pending/ is recoverable if a human
        // disagrees, and `_auditAllowCrossMarket` (the audit's own manual
        // allowlist) opts a file out here too.
        if (!alreadyFlaggedThisWrite && newData && newData.publishDate && !newData._auditAllowCrossMarket && !(onDiskRecord && onDiskRecord._auditAllowCrossMarket)) {
          const sibOpenings = _getSiblingOpenings(parentDirName);
          const cm = require('./cross-market-contamination');
          if (sibOpenings.length && !cm.isClassAExempt(show, newData.publishDate, _dayMs, { data: { ...(onDiskRecord || {}), ...newData }, shows: [..._showsByIdCache.values()] })) {
            const { classifyClassAContamination } = require('./cross-market-contamination');
            const xv = classifyClassAContamination(
              new Date(require('./date-utils').toDateMs(newData.publishDate)),
              show.openingDate ? new Date(show.openingDate) : null,
              sibOpenings
            );
            if (xv.isClassA) {
              const detail = `publishDate ${newData.publishDate} is ${Math.round(xv.sibDiff)}d from a same-title sibling production's opening but ${Math.round(xv.thisDiff)}d from this show's — it belongs to the sibling`;
              if (shouldStamp) {
                stampWrongProductionFromGuard(`Auto-flagged (cross-market): ${detail}`);
              } else if (deferToCi) {
                console.warn(`[review-write-guard] cross-market (class A) on ${onDiskIsLocked ? 'LOCKED' : 'override-cleared/human-verdict'} ${onDiskHadLiveScore ? 'live-scored record' : 'dateless stub'}: ${parentDirName}/${path.basename(filePath)} → deferring to push-time CI catch, not auto-stamping (${detail})`);
              } else {
                const qt = _quarantineTarget(parentDirName, show, { ...newData, pendingReason: 'cross_market_contamination', _crossMarketDetail: detail }, filePath);
                const pendingDir = path.join(path.dirname(path.dirname(filePath)), '_pending', qt.dirId);
                fs.mkdirSync(pendingDir, { recursive: true });
                const pendingPath = path.join(pendingDir, path.basename(filePath));
                const _qPath = _writeQuarantine(pendingPath, JSON.stringify(qt.payload, null, 2) + '\n', { settleJunk: true });
                if (!_qPath) return { ...QUARANTINE_NOT_SAVED };
                console.warn(`[review-write-guard] cross-market (class A): ${parentDirName}/${path.basename(filePath)} → quarantined to _pending/${qt.dirId}/${path.basename(filePath)} (${detail})`);
                return {
                  wrote: false,
                  skipped: 'cross_market_contamination',
                  quarantinedPath: _qPath,
                  sibDiff: xv.sibDiff,
                  thisDiff: xv.thisDiff,
                };
              }
            }
          }
        }
      }
    }
  }

  // BRO-10085: a link removed with its junk page (a ticket page, another article) must not be filled back in by a
  // listing import, which would hide the review again.
  if (newData && newData.url && fs.existsSync(filePath)) {
    try {
      const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (!onDisk.url && require('./junk-page-settlement').isRemovedLink(onDisk, newData.url)) newData = { ...newData, url: null };
    } catch { /* unreadable file: nothing to compare */ }
  }

  // Wrong-article write guard (BRO-4383). Text ARRIVING (new or changed fullText)
  // that never names the show and carries no cast/creative/venue evidence is a
  // different article. Recovery writers (wayback, WSJ, SERP) validate against a
  // slug-derived title and accept coincidental id-word pairs, so two such texts
  // were scored live (little-bear-ridge-road NYTheater, pied-a-terre WSJ). Stamp
  // wrongShow in place (recoverable, keeps the text for audit) rather than drop.
  // Only titleMentions===0 fires here; the ambiguous 1-mention class is left to
  // the daily audit-wrong-article.js LLM pass. Respects human/auto clears.
  if (newData && typeof newData.fullText === 'string' && !newData.wrongShow && !newData._auditAllowWrongArticle) {
    const parentDirName = path.basename(path.dirname(filePath));
    const grandparentDirName = path.basename(path.dirname(path.dirname(filePath)));
    if (parentDirName && !parentDirName.startsWith('_') && !parentDirName.startsWith('.') && grandparentDirName !== '_pending') {
      const show = _getShowById(parentDirName);
      let onDiskForArticle = null;
      try { onDiskForArticle = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { /* new/unreadable file */ }
      const textArriving = !onDiskForArticle || onDiskForArticle.fullText !== newData.fullText;
      const humanDecided = onDiskForArticle && (onDiskForArticle._locked === true || _wrongShowCleared(onDiskForArticle) || _freshWrongShowAutoClear(onDiskForArticle));
      if (show && textArriving && !humanDecided && !laneBypasses(newData, 'wrongProduction', show || {})) {
        const verdict = require('./wrong-article-screen').screenWrongArticle(newData.fullText, show);
        const neverNamed = verdict.applicable && !verdict.sparseIdentity && verdict.suspect && verdict.titleMentions === 0;
        // BRO-10085: a review a listing site quotes keeps standing on its quote when the fetched page is another page.
        // The page is refused; before this, the page was stored and the review was hidden for what the page said.
        if (require('./junk-page-settlement').refusesArrivingPage(onDiskForArticle, newData.fullText, neverNamed)) {
          newData = require('./junk-page-settlement').withoutArrivingPage(newData, onDiskForArticle);
          console.warn(`[review-write-guard] ${parentDirName}/${path.basename(filePath)} → fetched page refused (not the review its listing quotes)`);
        } else if (neverNamed) {
          newData = {
            ...newData,
            wrongShow: true,
            wrongShowReason: `Write guard (BRO-4383): fullText never names "${show.title}" and has no cast/creative/venue evidence for it — likely a different article`,
            wrongShowAt: new Date().toISOString(),
          };
          invalidateWrongShowAutoClear(newData);
          console.warn(`[review-write-guard] ${parentDirName}/${path.basename(filePath)} → auto-flagged wrongShow (incoming text never names the show)`);
        }
      }
    }
  }

  // Bug #25: When force=true, log protected fields that would be lost so CI logs show it.
  if (force && fs.existsSync(filePath)) {
    let existingForAudit;
    try { existingForAudit = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch {}
    if (existingForAudit) {
      const effectiveFields = getEffectiveProtectedFields(existingForAudit);
      const overriding = effectiveFields.filter(k => {
        const existingVal = existingForAudit[k];
        const newVal = newData[k];
        const existingIsReal = existingVal !== undefined && existingVal !== null
          && !(typeof existingVal === 'string' && existingVal.length === 0)
          && !(Array.isArray(existingVal) && existingVal.length === 0);
        const incomingIsEmpty = newVal === undefined || newVal === null
          || (typeof newVal === 'string' && newVal.length === 0)
          || (Array.isArray(newVal) && newVal.length === 0);
        return existingIsReal && incomingIsEmpty;
      });
      if (overriding.length > 0) {
        console.warn(`[review-write-guard] FORCE write to ${path.basename(filePath)} — overriding: ${overriding.join(', ')}`);
      }
    }
  }

  if (!force && fs.existsSync(filePath)) {
    let existing;
    try {
      existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      existing = null;
    }

    if (existing) {
      // Joe Turner postmortem P0 #2 (2026-04-26): _locked must be honored
      // at the writer, not in each enrichment script. existing was just read
      // fresh from disk above, so a parallel writer's _locked flag is visible
      // to us. force=true still bypasses (intentional override path —
      // strip-stale-single-model-scores --force-strip-locked, etc.).
      const lockedOverride = existing._locked === true && !force;

      // Intentional-clear decisions are FROZEN against a snapshot of the
      // caller's original payload BEFORE the preserve loop mutates newData.
      // Without the snapshot, restoring a breadcrumb field (e.g.
      // wrongProductionOverride) from `existing` into `newData` mid-loop
      // makes every later breadcrumb-keyed field look intentionally cleared
      // even though the incoming write carried no breadcrumb at all
      // (adversarial review, 2026-08-02).
      //
      // Additionally, a clear is only honored when the incoming write is the
      // one PERFORMING it: if `existing` ALREADY satisfies the same clear
      // breadcrumb, the flag on disk was re-set deliberately over a prior
      // clear (or the caller is replaying a stale read) — preserving wins.
      // Re-clearing such a file goes through a compare-and-set approved edit,
      // the canonical clear scripts (direct write), or force=true.
      const incomingSnapshot = { ...newData };
      // Approved plans may only add a manual exclusion to a locked record.
      // Validate the field and value here too; the rest of the lock stays in force.
      const approvedLockedNonReviewField = options.approvedLockedNonReviewField;
      const approvedLockedExclusion = approvedLockedNonReviewField === 'isNonReview'
        ? incomingSnapshot.isNonReview === true && /^manual \(not a review\)/i.test(String(existing.isNonReviewReason || ''))
        : approvedLockedNonReviewField === 'isNonReviewReason'
          && typeof incomingSnapshot.isNonReviewReason === 'string'
          && /^manual \(not a review\)/i.test(incomingSnapshot.isNonReviewReason);
      const clearHonored = (field) =>
        _isBreadcrumbClear(field, incomingSnapshot, existing)
        && (!_isBreadcrumbClear(field, existing, existing)
          // executeReviewFieldEditIn has compared the on-disk value with the
          // approved plan. A previously stored breadcrumb does not make that
          // explicit, field-scoped null stale. Locks and collisions still win.
          || (approvedClearScope(options.approvedFieldClear).includes(field) && incomingSnapshot[field] === null)
          // BRO-10085: a junk-page clear names this exact stored value (by hash), so an older breadcrumb cannot make it stale.
          || require('./junk-page-settlement').junkPageClearedField(field, incomingSnapshot, existing));

      const effectiveFields = getEffectiveProtectedFields(existing);
      for (const field of effectiveFields) {
        const existingVal = existing[field];
        const newVal = newData[field];
        // Preserve existing non-empty when incoming is any form of empty.
        // Previously only undefined/null were treated as empty — the poller
        // writes stubs with fullText='' (empty string) which passed the
        // check and CLOBBERED scored reviews. See 2026-04-17 Proof opening
        // P0 incident (card 345637c5-416f-81df).
        const existingIsReal = existingVal !== undefined && existingVal !== null
          && !(typeof existingVal === 'string' && existingVal.length === 0)
          && !(Array.isArray(existingVal) && existingVal.length === 0);
        const incomingIsEmpty = newVal === undefined || newVal === null
          || (typeof newVal === 'string' && newVal.length === 0)
          || (Array.isArray(newVal) && newVal.length === 0);
        // Locked override: preserve every PROTECTED field on a locked file
        // even when incoming has a real value. The lock means the human or
        // ingest pipeline declared the file canonical; nothing downstream
        // should mutate scored/collected fields without force=true.
        //
        // Intentional-clear exception (2026-08-02): a write that DELETES a
        // flag while carrying its registered clear breadcrumb (e.g. deletes
        // wrongProduction with wrongProductionOverride/ManualClear set) is a
        // deliberate recovery, not data loss — the same isIntentionalClear()
        // contract the rebase-time restore already honors. Without this, a
        // clearWrongProductionFlags() + safeWriteReview() pipeline silently
        // resurrects the flag it just cleared (observed live: Traitors/Space
        // Dogs FP recovery, session 2026-08-02). A lock still wins: clearing
        // flags on a _locked file requires force=true.
        if (existingIsReal && (incomingIsEmpty || (lockedOverride && !(approvedLockedExclusion && field === approvedLockedNonReviewField)))) {
          const intentionalClear = !lockedOverride && incomingIsEmpty
            && clearHonored(field);
          if (intentionalClear) {
            console.log(`[review-write-guard] ${path.basename(filePath)}: honoring intentional clear of "${field}" (breadcrumb present on incoming write)`);
          } else if (newData[field] !== existingVal) {
            newData[field] = existingVal;
            preserved.push(field);
            if (lockedOverride && !incomingIsEmpty) lockedSkipped = true;
          }
        }
      }

      // If merge mode, also keep any existing fields not in newData.
      // Intentional-clear exception (2026-08-02): same contract as the
      // preserve loop above — a field deleted WITH its registered clear
      // breadcrumb must not be merged back from disk, or the merge pass
      // silently undoes the clear the preserve loop just honored. Locked
      // files still merge everything back (lock requires force to clear).
      const mergeLockedOverride = existing._locked === true && !force;
      if (merge) {
        for (const [key, val] of Object.entries(existing)) {
          if (newData[key] === undefined) {
            if (!mergeLockedOverride && clearHonored(key)) continue;
            newData[key] = val;
          }
        }
      }

      // BRO-10292 / BRO-7575: a flag still standing on disk and gone here was cleared deliberately (the loop above
      // restores any other loss). Its trail is dropped below, once no later step can put the flag back.
      if (existing.wrongProduction === true && newData.wrongProduction == null) clearedWrongProductionFrom = existing;

  // BRO-5162: a url that is not an absolute http(s) URL with a dotted host (relative
  // byline paths, review text stored as a url) is never stored. Runs BEFORE
  // url-change-invariant so a damaged value never triggers its clear. Recover an
  // embedded URL, else keep the existing good url, else null it.
  if (newData.url != null && newData.url !== '') {
    const urlCheck = require('./malformed-review-url').classifyUrlField(newData.url);
    if (!urlCheck.ok) {
      const keep = existing && require('./malformed-review-url').isWellFormedReviewUrl(existing.url) ? existing.url : null;
      const fixed = urlCheck.recovered || keep;
      console.warn(`[review-write-guard] malformed url in ${path.basename(filePath)}: ${String(newData.url).slice(0, 80)} -> ${fixed || 'null'}`);
      newData.url = fixed;
    }
  }

      // Write-topology invariant (Notion 399637c5): a write that moves this
      // file's url to a DIFFERENT canonical article must not carry old-URL-
      // derived state (flags, excerpts, stars, scores, text) — that state was
      // computed from an article this file no longer points at. Runs AFTER the
      // preservation+merge passes so it catches exactly what they carried over
      // (fields the incoming write refreshed differ from `existing` and
      // survive). Manual URL decisions win first: a urlVerified /
      // urlManualOverride url — and any url on a _locked file — is only
      // replaceable via force (mirrors mergeReviews' blockUrlChange). An auto
      // pin (urlVerifiedAuto) also yields to approvedUrlRepair (BRO-6488).
      {
        const { urlCanonicallyChanged, applyUrlChangeInvariant, isUrlFlipFlop } = require('./url-change-invariant');
        // The protection block must NOT key on urlCanonicallyChanged: that
        // predicate deliberately returns false for garbage incoming urls
        // ('undefined', non-http), and gating the block on it would let a
        // garbage url silently overwrite a verified/locked url (ship-check
        // 2026-07-11 regression catch). A garbage incoming url never replaces
        // a real existing url on ANY file — compared as RAW strings, because a
        // protocol-less variant of the same article ('nytimes.com/x' vs
        // 'https://nytimes.com/x') normalizes EQUAL yet must still be
        // rejected, not written.
        const existingUrlReal = typeof existing.url === 'string' && existing.url
          && !existing.url.includes('undefined');
        const incomingUrlGarbage = typeof newData.url === 'string' && newData.url
          && (newData.url.includes('undefined') || !/^https?:\/\//i.test(newData.url));
        const normalizedUrlDiffers = existingUrlReal && typeof newData.url === 'string' && newData.url
          && _normalizeUrlForCollision(newData.url) !== _normalizeUrlForCollision(existing.url);
        // An AUTO pin (urlVerifiedAuto, set by the flip-flop breaker) yields to
        // the poller's real-review url or to an approved fix-plan url repair
        // (BRO-6488: a file auto-pinned onto another production's url could not
        // be repaired by any plan). A human pin, urlManualOverride and _locked
        // still need force.
        const autoPinLiftable = existing.urlVerifiedAuto === true && typeof newData.url === 'string'
          && (options.approvedUrlRepair === true || _flipFlopShouldTakeIncoming(existing.url, newData.url, existing));
        if (existingUrlReal && incomingUrlGarbage && newData.url !== existing.url) {
          console.warn(`[review-write-guard] rejecting garbage url ${JSON.stringify(newData.url)} on ${path.basename(filePath)}: keeping ${existing.url}`);
          newData.url = existing.url;
        } else if (normalizedUrlDiffers && (lockedOverride || existing.urlManualOverride === true
          || (existing.urlVerified === true && !autoPinLiftable))) {
          console.warn(`[review-write-guard] blocked url change on ${path.basename(filePath)} (${lockedOverride ? '_locked' : 'urlVerified/urlManualOverride'}): keeping ${existing.url}`);
          newData.url = existing.url;
        } else if (normalizedUrlDiffers && !force && options.approvedUrlRepair !== true
          && _isRegressedUrlSwap(filePath, existing, newData.url)) {
          // BRO-3781 (#1416 class): one chokepoint for every url swap. The
          // per-producer isUrlSwapRegression checks (maybeUpgradeUrl,
          // mergeReviews, the file-writer) each missed a path at some point;
          // Good Time Charlie's real /page/ob/ review was swapped to a TB forum
          // thread and later swaps reached prior productions of revived shows.
          // A candidate url that is a forum thread or is dated outside the
          // show's run, replacing one that is not, is a downgrade: keep the
          // current url and drop the fields that arrived paired with the
          // rejected one. force / an approved repair still win.
          console.warn(`[review-write-guard] refused url downgrade on ${path.basename(filePath)}: ${existing.url} -> ${newData.url} (wrong production or forum thread) — keeping current url (BRO-3781)`);
          newData.url = existing.url;
          _rollbackUrlDerivedFields(newData, existing);
          // The producer's own swap bookkeeping describes a swap that did not
          // happen: put it back too, or the file claims it was corrected away
          // from the url it still holds and queues a pointless refetch.
          for (const f of ['urlCorrectedFrom', 'urlCorrectedReason', 'urlUpdatedFrom', 'urlDiscoveredAt', 'urlDiscoveryMethod', 'needsRefetch', 'wrongUrl', 'wrongUrlReason']) {
            if (existing[f] === undefined) delete newData[f];
            else newData[f] = existing[f];
          }
        } else if (normalizedUrlDiffers && isUrlFlipFlop(existing, newData.url)
          && options.approvedUrlRepair !== true
          && !_flipFlopShouldTakeIncoming(existing.url, newData.url, existing)) {
          // options.approvedUrlRepair (BRO-4430): an owner-approved url repair
          // (execute-approved-fix review-field-edit on `url`, whose guards
          // already proved the current url wrong) is a decision, not a poller
          // oscillation. NYSR: David Finkle's file was moved onto Frank
          // Scheck's review, so restoring his own url IS a swap back to the
          // prior url, and the breaker pinned Scheck's url instead.
          // Flip-flop breaker (BRO-121): newData.url matches the url this file
          // held before its last URL-change clear (_urlChangedClear.from) — a
          // poller/aggregator is oscillating between two url variants
          // normalizeUrl() treats as different articles. Refuse the swap-back
          // and pin the file so neither direction of the cycle reopens it.
          console.warn(`[review-write-guard] blocked url flip-flop on ${path.basename(filePath)}: ${existing.url} <-> ${newData.url} — pinning urlVerified`);
          const flippedFromUrl = newData.url;
          newData.url = existing.url;
          // BRO-4130: maybeUpgradeUrl (upstream, in _mergeIntoExisting) may
          // already have merged URL_DERIVED_FIELDS (originalScore, etc.) that
          // arrived paired with flippedFromUrl in THIS write — those values
          // describe the article at flippedFromUrl, not the pinned
          // existing.url the write is being forced back onto. Since the url
          // change itself is being rejected, roll those fields back to their
          // genuine on-disk (existing) state too, or a score/flag that
          // belongs to the rejected url gets misattributed to the pinned one.
          _rollbackUrlDerivedFields(newData, existing);
          if (!newData.urlVerified) {
            newData.urlVerified = true;
            newData.urlVerifiedAuto = true;
            newData.urlVerifiedNote = `Auto-pinned ${new Date().toISOString().slice(0, 10)}: url flip-flopped back to a prior value (poller alternates ${existing.url} <-> ${flippedFromUrl}) — locked against further automated changes (BRO-121).`;
          }
        } else if (urlCanonicallyChanged(existing.url, newData.url)) {
          const liftAutoPin = autoPinLiftable;
          if (liftAutoPin) {
            // The auto-pin belonged to the non-review url being replaced; it must
            // not lock in the incoming url (its note names the old one).
            delete newData.urlVerified; delete newData.urlVerifiedAuto; delete newData.urlVerifiedNote;
          }
          const manualMerge = options.manualUrlChangeFields
            ? require('./manual-review-fields').prepareManualUrlChangeFields(newData, options.manualUrlChangeFields)
            : null;
          // options.preserveUrlDerivedFields (BRO-7171): a recovery that PROVED
          // the new url is the same review (gap-acceptance identity proof)
          // keeps the review's aggregator excerpts/stars across the move, the
          // rule recover-serp-text/rediscover-review-urls already applied via
          // updateFileUrlWithInvariant's preserveFields.
          const preserveUrlDerived = Array.isArray(options.preserveUrlDerivedFields) && options.preserveUrlDerivedFields.length
            ? new Set([...(manualMerge && manualMerge.preserveFields ? manualMerge.preserveFields : []), ...options.preserveUrlDerivedFields])
            : (manualMerge && manualMerge.preserveFields);
          const inv = applyUrlChangeInvariant(existing, newData, {
            fileLabel: path.basename(filePath),
            preserveFields: preserveUrlDerived,
          });
          // BRO-3151: equality with the old body is not evidence of stale
          // content when a manual ingest explicitly supplied that body. Apply
          // the old-URL clear BEFORE merging these incoming fields, at the
          // final write boundary so a second invariant pass cannot wipe them.
          if (manualMerge) {
            require('./manual-review-fields').mergeManualUrlChangeFields(newData, manualMerge.incoming);
          }
          if (liftAutoPin) {
            // Breadcrumb so the push-review-texts action's PROTECTED_FIELDS restore
            // (isIntentionalClear) treats the lifted pin as intentional. The
            // invariant only writes a fresh _urlChangedClear when it cleared
            // something else, so build one for THIS swap when it didn't.
            const bc = newData._urlChangedClear;
            if (!(inv.changed && bc && bc.to === newData.url && Array.isArray(bc.cleared))) {
              newData._urlChangedClear = { from: existing.url, to: newData.url, at: new Date().toISOString(), cleared: [] };
            }
            for (const f of ['urlVerified', 'urlVerifiedAuto', 'urlVerifiedNote']) {
              if (!newData._urlChangedClear.cleared.includes(f)) newData._urlChangedClear.cleared.push(f);
            }
          }
          for (const f of inv.cleared) {
            const i = preserved.indexOf(f);
            if (i !== -1) preserved.splice(i, 1);
          }
          // The llm-scores sidecar is keyed by filename; when the URL change
          // cleared the inline llmScore, the sidecar's copy belongs to the old
          // article and must go too, or sidecar consumers re-read stale scores.
          if (inv.cleared.includes('llmScore')) {
            const { removeLlmScoreSidecar } = require('./url-change-invariant');
            removeLlmScoreSidecar(filePath);
          }
        }
      }

      // BRO-8646: a same-url write may not replace the stored review with a
      // shorter text that drops review prose (a paywall teaser, a lede-only
      // re-fetch, a section the scorer chose). The stored text and the fields
      // describing it are kept; the rest of the write goes through. A writer
      // that means to cut passes options.allowTextShrink or _allowTextShrink.
      if (!lockedOverride) {
        const tg = require('./review-text-downgrade-guard').applyTextDowngradeGuard(existing, newData, { reason: allowTextShrink });
        if (tg.block) {
          textDowngradeRefused = tg.reason;
          console.warn(`[review-write-guard] ${path.basename(filePath)}: kept stored text: ${tg.reason}`);
        }
      }

      // BRO-2770: same url, different article. A body swapped in place with a
      // byline dated days away from the old body's keeps the old article's
      // publishDate/stars/scores unless they are cleared here, after the
      // preserve+merge passes carried them over. The date guards then flag the
      // real review off the stale date, or a cleared flag ships the old page's
      // stars as its score.
      if (!lockedOverride && typeof newData.fullText === 'string' && typeof existing.fullText === 'string'
          && !require('./url-change-invariant').urlCanonicallyChanged(existing.url, newData.url)) {
        const bodyDates = require('./body-date-mismatch');
        const swap = bodyDates.isDifferentDatedArticle(existing.fullText, newData.fullText, { recordDate: existing.publishDate });
        if (swap) {
          const cleared = bodyDates.invalidateStaleArticleFields(newData, existing, swap);
          console.warn(`[review-write-guard] ${path.basename(filePath)}: body replaced in place (byline ${swap.oldBodyDate} -> ${swap.newBodyDate}); cleared stale ${cleared.join(', ') || '(nothing carried over)'}; url marked for repair`);
          for (const f of cleared) {
            const i = preserved.indexOf(f);
            if (i !== -1) preserved.splice(i, 1);
          }
          if (cleared.includes('llmScore')) {
            require('./url-change-invariant').removeLlmScoreSidecar(filePath);
          }
        }
      }
    }
  }

  // Orphaned protected-verdict rescue (BRO-2559). A review's on-disk identity
  // can be RENAMED to a different filename — url-change-invariant above
  // correctly clears old-URL-derived state when a file's OWN url moves to a
  // new canonical article, stamping previousUrl/urlCorrectedFrom to remember
  // where it came from — but that leaves the OLD filename empty. If some
  // OTHER writer later recreates a file at that now-empty path for the exact
  // same url (a stale aggregator page that never re-scraped, e.g. BWW's
  // cached roundup still listing a legacy article id long after a
  // byline-correction moved this outlet's review to a different filename),
  // the write looks like a brand-new file with nothing on disk at filePath
  // to merge/preserve from — so a human-set wrongProduction/wrongShow/
  // isNotReview verdict on that exact url never lands on the recreated file.
  //
  // Measured incident: the-producers-west-end-2025/variety--bob-verini.json,
  // flagged wrongProduction by hand twice (6092d7b42ac, b7b31d3285a) and
  // dropped both times by exactly this path — collect-review-texts.js
  // renamed it to variety--ellise-shafer.json (a legitimate url-change-
  // invariant clear, recorded via _urlChangedClear), then scrape-bww-
  // reviews.js recreated variety--bob-verini.json days later from BWW's
  // still-stale roundup listing of the SAME legacy url.
  //
  // Scoped narrowly: only runs for a genuinely brand-new file (nothing at
  // filePath to merge from), and only matches a sibling in the SAME show
  // directory, same outlet, whose recorded previousUrl/urlCorrectedFrom
  // (never its current url — see _findOrphanedProtectedVerdict) equals this
  // write's url — i.e. the sibling's identity traces back to the exact
  // article this write is (re)creating a file for. Deliberately separate
  // from checkUrlCollision/findExistingReviewFile (which decide whether to
  // MERGE content, and which intentionally skip wrongProduction/duplicateOf
  // files as merge targets) — this only rescues a narrow set of exclusion-
  // verdict fields onto the new write, it never merges content into an
  // existing file.
  if (!force && !fs.existsSync(filePath) && typeof newData.url === 'string' && newData.url) {
    const orphan = _findOrphanedProtectedVerdict(filePath, newData);
    if (orphan) {
      for (const field of orphan.fields) {
        const v = newData[field];
        const incomingIsEmpty = v === undefined || v === null || v === ''
          || (Array.isArray(v) && v.length === 0);
        if (incomingIsEmpty) newData[field] = orphan.data[field];
      }
      newData._orphanedVerdictRescuedFrom = orphan.filename;
      console.warn(`[review-write-guard] ${path.basename(filePath)}: rescued protected verdict (${orphan.fields.join(', ')}) from orphaned sibling ${orphan.filename} (same url, different filename)`);
    } else {
      // Fallback: no sibling carries a LIVE verdict for this url, but one may
      // have had wrongProduction/wrongShow CLEARED specifically because ITS
      // OWN url moved away from this one (url-change-invariant's
      // _urlChangedClear breadcrumb — see applyUrlChangeInvariant above). That
      // clear only records field NAMES, not the original reason text, so
      // there is nothing left to rescue verbatim — but the fact that this
      // exact url was previously judged wrongProduction/wrongShow is real
      // signal that a scraper blindly recreating it here (the actual
      // the-producers-west-end-2025/variety--bob-verini.json incident: BWW's
      // stale roundup page recreated the identity the sibling's rename had
      // legitimately moved away from) needs a human look, not a silent
      // pristine write. Quarantine to _pending/, mirroring the
      // date-plausibility/cross-market quarantine pattern already used
      // earlier in this function for the same reason: recoverable, not lossy.
      const clearedOrphan = _findClearedVerdictOrphan(filePath, newData);
      if (clearedOrphan) {
        const parentDirName = path.basename(path.dirname(filePath));
        const pendingDir = path.join(path.dirname(path.dirname(filePath)), '_pending', parentDirName);
        fs.mkdirSync(pendingDir, { recursive: true });
        const pendingPath = path.join(pendingDir, path.basename(filePath));
        const _qPath = _writeQuarantine(pendingPath, JSON.stringify({
          ...newData,
          pendingReason: 'recreated_previously_excluded_url',
          _recreatedPreviouslyExcludedUrlDetail: `url previously carried ${clearedOrphan.clearedFields.join('/')} on ${clearedOrphan.filename}, cleared ${clearedOrphan.at || 'at an unknown date'} when that file's own url changed away from this one`,
        }, null, 2) + '\n');
        if (!_qPath) return { ...QUARANTINE_NOT_SAVED };
        console.warn(`[review-write-guard] ${path.basename(filePath)}: quarantined to _pending/${parentDirName}/${path.basename(filePath)} — url previously excluded (${clearedOrphan.clearedFields.join(', ')}) on ${clearedOrphan.filename}, cleared via url change, no live verdict to rescue`);
        return { wrote: false, skipped: 'recreated_previously_excluded_url', quarantinedPath: _qPath };
      }
    }
  }

  // Approved sourceless-stars clear (BRO-6018): an approved fix nulled a copied,
  // sourceless aggregatorStars. Round-up scrapers refill the field whenever it
  // is empty (scrape-westendtheatre-roundups onMerge, merge-wet-stars-urls,
  // sweep-we-aggregators), which would re-anchor the score on the copied stars.
  // Keep it cleared unless the incoming stars carry a source.
  try {
    if (newData.aggregatorStars != null && !newData.aggregatorStarsSource && fs.existsSync(filePath)) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const cleared = Array.isArray(disk.approvedFixes)
        && disk.approvedFixes.some((f) => f && f.field === 'aggregatorStars' && f.newValue === null);
      if (cleared && disk.aggregatorStars == null) {
        console.warn(`[review-write-guard] ${path.basename(filePath)}: keeping aggregatorStars cleared (approved fix), incoming stars have no source`);
        newData.aggregatorStars = null;
      }
    }
  } catch (_) { /* unreadable disk copy: leave the write alone */ }

  // Aggregator score contamination guard (2026-05-25): when scoreSource is in
  // AGGREGATOR_SCORE_SOURCES, the aggregator stars belong in aggregatorStars
  // only — never in originalScore. The merge-mode above can re-introduce a
  // stale originalScore if the previous on-disk file had one. validate-data.js
  // validateAggregatorScoreContamination fails CI on this combination; the
  // scrapers (gather-reviews.js, sweep-we-aggregators.js) correctly write
  // originalScore=null but the merge restores the disk value. Strip here.
  {
    const { AGGREGATOR_SCORE_SOURCES } = require('./review-normalization');
    if (newData.scoreSource && AGGREGATOR_SCORE_SOURCES.has(newData.scoreSource) && newData.originalScore != null) {
      console.warn(`[review-write-guard] stripping originalScore (${JSON.stringify(newData.originalScore)}) from ${path.basename(filePath)}: scoreSource=${newData.scoreSource} is aggregator; canonical value lives in aggregatorStars`);
      newData.originalScore = null;
      newData.originalScoreSource = null;
      newData.originalScoreType = null;
      newData.originalScoreNormalized = null;
    }
  }

  // BRO-10359: a letter grade the outlet never gives and the text does not print is not a rating. One already on disk is
  // left for settle-unsourced-stars.js, which reads the page and queues the re-score.
  if (typeof newData.originalScore === 'string' && require('./star-reliability').falseLetterGrade(newData) === newData.originalScore) {
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* new file */ }
    if (!disk || disk.originalScore !== newData.originalScore) {
      console.warn(`[review-write-guard] not storing letter grade ${JSON.stringify(newData.originalScore)} in ${path.basename(filePath)}: ${newData.outletId} gives no letter grades and the text prints none`);
      for (const k of ['originalScore', 'originalScoreSource', 'originalScoreType', 'originalScoreNormalized']) newData[k] = disk && disk[k] != null ? disk[k] : null;
      require('./rescore-flagging').queueRescoreForClearedRating(newData, 'letter grade refused'); // a score read inside its band goes with it
    }
  }

  // BRO-10359: a bare "★★★" stored as "3/3 stars" is a perfect score nobody gave.
  const readDisk = () => { try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; } };
  for (const f of require('./full-run-star').correctFullRuns(newData, { readDisk })) {
    console.warn(`[review-write-guard] ${path.basename(filePath)}: ${f.field} ${JSON.stringify(f.from)} read as ${f.to} (${newData.outletId} never printed that scale)`);
  }

  // Pattern Card #7: schema validation — originalScore must be a string, not a bare integer.
  // A bare number like 5 is ambiguous (5/100 or 5 stars?). The canonical form is always a
  // string ("5/5", "★★★★★", "5 stars"). Log a warning but don't block the write.
  if (newData.originalScore != null && typeof newData.originalScore === 'number') {
    const caller = new Error().stack.split('\n')[2]?.trim() || 'unknown';
    console.warn(`[review-write-guard] originalScore is a number (${newData.originalScore}) in ${path.basename(filePath)} — should be a string. Caller: ${caller}`);
  }

  // Schmigadoon 2026 bug #6 guard: assignedScore must be null or a finite number.
  // Schema drift shipped "2/4 stars" (string) to reviews.json because some ingest
  // path wrote the raw rating string into the numeric slot. Coerce known rating
  // patterns via the shared parseRating() helper; null + log anything unparseable.
  const coercion = coerceAssignedScore(newData, filePath);
  if (coercion.changed) {
    console.warn(`[review-write-guard] assignedScore coerced in ${path.basename(filePath)}: ${JSON.stringify(coercion.from)} → ${coercion.to} (${coercion.reason})`);
  }

  // Pattern Card #8: Placeholder URL detection — flag fabricated/stub URLs that
  // contain sequential-digit placeholder patterns (e.g. Joe Turner WSJ fake ID
  // SB123944876543210987 found in 2026-04-26 catalog audit, 8 similar files).
  // FLAG-ONLY — does not block the write because the false-positive rate on real
  // URLs is not yet characterised. Downstream auditors can filter urlPlaceholderSuspect=true.
  if (newData.url && hasPlaceholderUrlPattern(newData.url)) {
    newData.urlPlaceholderSuspect = true;
    console.warn(`[review-write-guard] placeholder URL detected in ${path.basename(filePath)}: ${newData.url}`);
  }

  // BRO-5162: same check for a write with no existing file (the pre-invariant
  // block above only runs when a file already exists).
  if (newData.url != null && newData.url !== '') {
    const urlCheck = require('./malformed-review-url').classifyUrlField(newData.url);
    if (!urlCheck.ok) {
      console.warn(`[review-write-guard] malformed url in ${path.basename(filePath)}: ${String(newData.url).slice(0, 80)} -> ${urlCheck.recovered || 'null'}`);
      newData.url = urlCheck.recovered || null;
    }
  }

  // Self-heal self-referential `duplicateOf` — a file can never be a duplicate of
  // itself. This nonsensical state (145 corpus-wide, 2026-06-28) is reported as a
  // "duplicate" gap by the completeness census and can confuse dedup tiebreaks.
  // Always clear; duplicateClearReason is the push-restore exception breadcrumb.
  if (newData.duplicateOf && newData.duplicateOf === path.basename(filePath)) {
    console.warn(`[review-write-guard] clearing self-referential duplicateOf in ${path.basename(filePath)}`);
    newData.duplicateClearReason = `auto-cleared at write: self-referential duplicateOf (pointed at own filename)`;
    newData.duplicateOf = null;
    newData.duplicateReason = null;
  }

  // Same self-heal for `duplicateTextOf` (the content-fingerprint dedup pointer):
  // self-reference (born when safeRenameReview renames a flagged *--unknown.json
  // ONTO its pointer target once the byline is identified — 116 corpus-wide,
  // 2026-07-09 JCS) and dangling target. URL mismatch is deliberately NOT
  // checked here — identical text at different URLs is exactly what
  // duplicateTextOf encodes (syndication). No duplicateTextOfCleared marker:
  // the fingerprint pass must stay free to re-flag with a correct pointer.
  if (newData.duplicateTextOf && newData.duplicateTextOf === path.basename(filePath)) {
    console.warn(`[review-write-guard] clearing self-referential duplicateTextOf in ${path.basename(filePath)}`);
    newData.duplicateClearReason = `auto-cleared at write: self-referential duplicateTextOf (pointed at own filename)`;
    // Delete rather than null, to match what every consumer's truthiness check
    // expects. (The old reason given here — "validate-data flags null as should
    // be string" — was a false positive from `typeof null === 'object'`, fixed
    // 2026-09-03. Nulling is no longer rejected, just not the idiom.)
    delete newData.duplicateTextOf;
  }
  if (newData.duplicateTextOf && typeof newData.duplicateTextOf === 'string' && newData.duplicateTextOf.endsWith('.json')) {
    try {
      if (!fs.existsSync(path.join(path.dirname(filePath), newData.duplicateTextOf))) {
        console.warn(`[review-write-guard] clearing dangling duplicateTextOf in ${path.basename(filePath)}: sibling ${newData.duplicateTextOf} no longer exists`);
        newData.duplicateClearReason = `auto-cleared at write: duplicateTextOf sibling ${newData.duplicateTextOf} no longer exists`;
        delete newData.duplicateTextOf;
      }
    } catch { /* silent — best-effort self-heal */ }
  }

  // Self-heal stale `duplicateOf` whose URL no longer matches the referenced file.
  // Triggered by Can I Be Frank case (2026-05-24): Sommers's URL was briefly
  // corrected to Bernardo's URL, fired url-collision-detected-at-write, then the
  // URL was restored to Sommers's actual review URL — but the duplicateOf flag
  // persisted, silently excluding a legitimate T2 review from the rebuild.
  // Rule: if duplicateOf points at a sibling whose URL no longer matches ours,
  // the collision basis is gone, so clear the flag.
  if (newData.duplicateOf && newData.url) {
    try {
      const siblingPath = path.join(path.dirname(filePath), newData.duplicateOf);
      if (!fs.existsSync(siblingPath)) {
        // Sibling was deleted (typically *--unknown.json files swept as junk by
        // collect-review-texts cleanup). The duplicateOf reference is now
        // dangling and excludes this review from rebuild for no reason.
        // The CI audit-duplicate-of-url-mismatch.js gate flags this; clear at
        // write site so it self-heals on the next gather/rebuild rather than
        // accumulating until the next manual --fix run.
        console.warn(`[review-write-guard] clearing dangling duplicateOf in ${path.basename(filePath)}: sibling ${newData.duplicateOf} no longer exists`);
        newData.duplicateClearReason = `auto-cleared at write: sibling ${newData.duplicateOf} no longer exists`;
        newData.duplicateOf = null;
        newData.duplicateReason = null;
      } else {
        const siblingData = JSON.parse(fs.readFileSync(siblingPath, 'utf-8'));
        if (siblingData.url) {
          // BRO-2409: compare with the query string stripped entirely
          // (_trivialCanonUrl), not bare _normalizeUrlForCollision. Two
          // fetches of the same article routinely differ by an outlet's own
          // share/recirculation param (NYT smtyp=/_r=1&, Guardian CMP=,
          // EW taid=, Variety categoryid=/cmpid=, AP page=, …) that
          // normalizeUrl's tracking-param allowlist doesn't (and, given how
          // many outlets mint their own, never fully will) enumerate. Without
          // this, this self-heal was the SECOND of two independent repairs
          // that could each clear one side of an A<->B pair with no
          // knowledge of the other, landing on a same-URL cluster with ZERO
          // duplicateOf pointer on either side — audit-duplicate-of-url-
          // mismatch.js already treats exactly this query-string variance as
          // trivial (its own stripTrivial), so the two must agree on what
          // "the same URL" means or they keep fighting each other. A
          // genuinely different article still differs by PATH, which
          // stripTrivial never touches.
          const normHere = _trivialCanonUrl(newData.url);
          const normSibling = _trivialCanonUrl(siblingData.url);
          if (normHere !== normSibling && !require('./manual-duplicate').isManuallyProtectedDuplicate(newData)
              && !require('./syndication-pairs').isCrossOutletSyndicationPair(newData, siblingData, require('./review-normalization').normalizeOutlet)
              && !require('./syndication-pairs').isRenameCollisionPair(newData, siblingData)) {
            console.warn(`[review-write-guard] clearing stale duplicateOf in ${path.basename(filePath)}: URL no longer matches ${newData.duplicateOf} (${newData.url} vs ${siblingData.url})`);
            newData.duplicateClearReason = `auto-cleared at write: URL ${newData.url} no longer matches sibling ${newData.duplicateOf} URL ${siblingData.url}`;
            newData.duplicateOf = null;
            newData.duplicateReason = null;
          }
        }
      }
    } catch { /* silent — best-effort self-heal */ }
  }

  // Pattern Card #4: URL collision detection — warn before writing a file whose URL
  // already exists in another file in the same show directory.
  // Files mid-correction (urlCorrectedFrom set) get the CONSERVATIVE decision
  // path (shouldMarkPostCorrectionDuplicate) instead of being skipped entirely:
  // the URL-upgrade path is exactly where same-URL duplicates are born
  // (maybeUpgradeUrl adopting an aggregator-cited URL a named sibling already
  // owns), and the old blanket skip meant those could never be tombstoned —
  // plus urlCorrectedFrom persists forever, permanently exempting the file
  // (the-enormous-crocodile london-theatre--unknown weekly oscillation,
  // 2026-08-01).
  if (!force && newData.url) {
    const collider = checkUrlCollision(filePath, newData);
    if (collider) {
      let colliderData = null;
      try {
        colliderData = JSON.parse(fs.readFileSync(path.join(path.dirname(filePath), collider), 'utf-8'));
      } catch { /* unreadable collider — fall back to marking dup (historical behavior) */ }
      // BRO-4192: the inclusion check behind the invalid-collider rule needs the
      // show record; the parent dir IS the show id (same rule as the showId
      // backstop below), so fill it where a writer omitted it.
      const dirShowId = path.basename(path.dirname(filePath));
      if (dirShowId && !dirShowId.startsWith('_') && !dirShowId.startsWith('.')) {
        if (colliderData && !colliderData.showId) colliderData.showId = dirShowId;
        if (!newData.showId) newData.showId = dirShowId;
      }
      // Sibling loader for the N-hop cycle walk, seeded with the collider read
      // above so it costs no extra I/O in the (overwhelmingly common) 2-node
      // case; only walking past the collider touches disk again.
      const siblingDir = path.dirname(filePath);
      const siblingCache = { [collider]: colliderData };
      const loadSibling = (name) => {
        if (Object.prototype.hasOwnProperty.call(siblingCache, name)) return siblingCache[name];
        try {
          siblingCache[name] = JSON.parse(fs.readFileSync(path.join(siblingDir, name), 'utf-8'));
        } catch {
          siblingCache[name] = null;
        }
        return siblingCache[name];
      };
      if (wouldFormDuplicateCycle(path.basename(filePath), collider, loadSibling)) {
        // The collider's duplicateOf chain already loops back to us (directly,
        // the A↔B 2-cycle, or via one or more intermediate siblings) — marking
        // us dup of it would close the loop and exclude every member from the
        // rebuild (242 corpus-wide, 2026-07-11; N-node case: Notion #941
        // washpost 3-cycle). Decline to mark; we are the canonical the collider
        // (transitively) defers to. If we were previously (wrongly) marked dup
        // of this same collider, clear it now with a breadcrumb so the
        // push-restore exception (isIntentionalClear) doesn't resurrect the cycle.
        console.warn(`[review-write-guard] URL collision: ${path.basename(filePath)} shares URL with ${collider}, but ${collider}'s duplicateOf chain already loops back to us — keeping primary to avoid a duplicateOf cycle`);
        if (newData.duplicateOf === collider) {
          newData.duplicateClearReason = `auto-cleared at write: refusing duplicateOf cycle with ${collider} (it already points back at us)`;
          newData.duplicateOf = null;
          newData.duplicateReason = null;
        }
      } else if (newData.urlCorrectedFrom
          ? shouldMarkPostCorrectionDuplicate(newData, colliderData)
          : shouldMarkUrlCollisionDuplicate(newData, colliderData)) {
        console.warn(`[review-write-guard] URL collision: ${path.basename(filePath)} shares URL with ${collider} — marking as duplicate`);
        // BRO-6905: a file that already points at this collider keeps the
        // reason it was marked with (e.g. criticName-override-collided-at-rename,
        // which syndication-pairs.js keys on). Restamping it turned an unrelated
        // field edit into a duplicateReason change the fix executor refuses.
        const alreadyMarked = newData.duplicateOf === collider && !_isEmptyValue(newData.duplicateReason);
        newData.duplicateOf = collider;
        if (!alreadyMarked) newData.duplicateReason = 'url-collision-detected-at-write';
        // Clear any stale clear-breadcrumb from a prior heal — this file is now a
        // live duplicate again, so a leftover duplicateClearReason would lie about
        // its state (and the push-review-texts restore exception keys on that
        // breadcrumb). Keep the marker consistent with the live flag. 2026-06-01.
        newData.duplicateClearReason = null;
      } else if (newData._duplicateOfCleared) {
        // #1655: shouldMarkUrlCollisionDuplicate/shouldMarkPostCorrectionDuplicate
        // already declined (both bail out on _duplicateOfCleared, above), so we
        // land here whether or not the caller ALREADY set newData.duplicateOf to
        // this exact collider before calling safeWriteReview. That second case is
        // the actual bug: a caller re-asserting the very same-URL duplicate the
        // breadcrumb claims was cleared, with nothing here to strip the
        // now-contradicted breadcrumb (this function only ever decided whether to
        // SET duplicateOf itself — it never audited an incoming value). Precedent
        // (SELF_CLEAR_PAIRS, flag-contradiction.js #1020/#1022/#1023): the setter
        // that ran most recently wins and the breadcrumb — now proven stale by
        // that same fresh write — is retracted, not the other way around.
        if (newData.duplicateOf === collider) {
          console.warn(`[review-write-guard] URL collision: ${path.basename(filePath)} re-asserts duplicateOf=${collider} while still carrying a stale _duplicateOfCleared for the same URL — retracting the breadcrumb (#1655)`);
          delete newData._duplicateOfCleared;
        } else {
          console.warn(`[review-write-guard] URL collision: ${path.basename(filePath)} shares URL with ${collider} but carries a _duplicateOfCleared breadcrumb — honoring the prior clear, not re-marking`);
        }
      } else {
        // Normal path: newData carries the real review body and the collider is
        // a thin/empty same-URL stub. Marking newData duplicate here BURIES the
        // real review under the stub and re-forms a byline-explosion cluster on
        // every write (much-ado Sarah Crompton → alun-hood, 2026-07-05).
        // Post-correction path: newData has a substantive body (possibly a
        // legitimate multi-critic review sharing the URL) or the collider is
        // unreadable — too uncertain to tombstone. Keep primary either way.
        console.warn(`[review-write-guard] URL collision: ${path.basename(filePath)} shares URL with ${collider} — keeping primary (${newData.urlCorrectedFrom ? 'post-URL-correction, not provably duplicate' : 'has the substantive body'})`);
      }
    }
  }

  // BRO-5321: a write that introduces a body a same-show sibling already holds
  // word for word under a different named critic is the same article filed
  // twice (show-score/BWW/DTLI/domain-redirect copies). Point it at that
  // sibling with the existing duplicateTextOf so it cannot double count; the
  // text stays, and the rebuild re-admits it if the sibling goes away.
  if (!force && newData.fullText && !newData.duplicateTextOf && !newData.duplicateOf) {
    try {
      const { findIdenticalTextSibling, MIN_IDENTICAL_CHARS } = require('./identical-text-sibling');
      if (String(newData.fullText).length >= MIN_IDENTICAL_CHARS) {
        const dir = path.dirname(filePath);
        const thisFile = path.basename(filePath);
        let existingData = null;
        try { existingData = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { /* new file */ }
        const siblings = [];
        for (const f of fs.readdirSync(dir)) {
          if (!isReviewTextFile(f) || f === thisFile) continue;
          try { siblings.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')) }); } catch { /* skip unreadable */ }
        }
        const twin = findIdenticalTextSibling({ thisFile, newData, existingData, siblings });
        if (twin) {
          console.warn(`[review-write-guard] identical text: ${thisFile} carries the same body as ${twin} under a different critic, setting duplicateTextOf (BRO-5321)`);
          newData.duplicateTextOf = twin;
          newData.duplicateClearReason = null; // a stale clear note would contradict the live pointer
        }
      }
    } catch (e) {
      console.warn(`[review-write-guard] identical-text check skipped for ${path.basename(filePath)}: ${e.message}`);
    }
  }

  // BRO-3470: the #1655 retraction above only runs on non-force writes, but the
  // duplicateOf setters that must force (a same-URL pair re-fires the collision
  // detector otherwise) are exactly the ones that leave the contradiction
  // (fix-inverted-byline-duplicates.js, 9 files 2026-09-15). force bypasses the
  // collision DECISION; it is no reason to keep a breadcrumb the record's own
  // duplicateOf now contradicts. Same predicate as the CI gate
  // (audit-duplicate-of-cleared-contradiction.js), so the two cannot disagree.
  // Inclusion-neutral: rebuild reads duplicateOf, never the breadcrumb.
  // Only when THIS write sets/changes duplicateOf (#1655's "re-asserts"
  // semantics): an unrelated rewrite of an already-contradicted record must
  // not silently erase the human "two critics, one URL" verdict.
  if (newData._duplicateOfCleared && typeof newData.duplicateOf === 'string' && newData.duplicateOf
      && path.basename(newData.duplicateOf) !== path.basename(filePath)) {
    let onDiskDuplicateOf;
    try { onDiskDuplicateOf = JSON.parse(fs.readFileSync(filePath, 'utf-8')).duplicateOf; } catch { onDiskDuplicateOf = undefined; }
    if (newData.duplicateOf !== onDiskDuplicateOf) {
      const { detectDuplicateOfClearedContradiction, retractDuplicateOfCleared } = require('./duplicate-of-cleared-contradiction');
      let target = null;
      try {
        target = JSON.parse(fs.readFileSync(path.join(path.dirname(filePath), path.basename(newData.duplicateOf)), 'utf-8'));
      } catch { /* unreadable/missing target: not provably the same URL, leave it */ }
      const hit = detectDuplicateOfClearedContradiction({ review: newData, target });
      if (hit.contradicted) {
        console.warn(`[review-write-guard] ${path.basename(filePath)} sets duplicateOf=${newData.duplicateOf} (same URL) while carrying a stale _duplicateOfCleared — retracting the breadcrumb with a provenance stamp (BRO-3470)`);
        retractDuplicateOfCleared(newData, hit);
      }
    }
  }

  // BRO-4406 cloned-excerpt guard: an aggregator excerpt lives on ONE file per
  // show+outlet. A writer that matched an aggregator row to a file by outlet
  // alone (or a web-search record that copied the excerpt into its own text)
  // used to leave the same excerpt on two files; both counted (phantom
  // double-counts, 2026-09-30 scan). Strip it from the INCOMING record only
  // when a same-outlet sibling provably owns it. Same-review twins are left to
  // the duplicate machinery; audit-cloned-excerpts.js reports them daily.
  if (!force) {
    try {
      const guard = require('./cloned-excerpt-guard');
      if (guard.excerptValues(newData).size > 0) {
        const dir = path.dirname(filePath);
        const self = path.basename(filePath);
        const siblings = [];
        for (const f of fs.readdirSync(dir)) {
          if (!isReviewTextFile(f) || f === self) continue;
          try { siblings.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')) }); } catch { /* unreadable sibling */ }
        }
        const strip = guard.excerptFieldsToStrip(self, newData, siblings);
        for (const f of strip.fields) newData[f] = null;
        if (strip.fields.length) {
          console.warn(`[review-write-guard] cloned excerpt: stripped ${strip.fields.join(',')} from ${self} (${strip.because.join('; ')})`);
        }
      }
    } catch (e) {
      console.warn(`[review-write-guard] cloned-excerpt guard skipped for ${path.basename(filePath)}: ${e.message}`);
    }
  }

  // BRO-4412 phantom-critic guard: web-search invents bylines/URLs, and its
  // records used to land beside the real review of the same outlet (Time Out
  // "Adam Feldman" beside Bernardo; 3 Variety bylines on one Doll's House
  // review). Engine dedup is (outlet, criticName), so each byline counted.
  // Refuse a NEW web-search record that is the same article as, or an
  // unverifiable guess beside, a live same-outlet sibling under another byline.
  if (!force) {
    try {
      const guard = require('./cloned-excerpt-guard');
      const dir = path.dirname(filePath);
      const self = path.basename(filePath);
      if (newData.source === 'web-search' && !fs.existsSync(filePath)) {
        const siblings = [];
        for (const f of fs.readdirSync(dir)) {
          if (!isReviewTextFile(f) || f === self) continue;
          try { siblings.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')) }); } catch { /* unreadable sibling */ }
        }
        const twin = guard.phantomOfSibling(self, newData, siblings);
        if (twin) {
          console.warn(`[review-write-guard] phantom critic refused: ${self} is a web-search duplicate of ${twin}`);
          return { wrote: false, skipped: 'phantom_of_sibling', duplicateOfFile: twin };
        }
      }
    } catch (e) {
      console.warn(`[review-write-guard] phantom-critic guard skipped for ${path.basename(filePath)}: ${e.message}`);
    }
  }

  // showId backstop (2026-07-18): validate-review-texts --gate hard-fails any
  // corpus file missing showId, and writers that build payloads from scratch
  // (show-not-mentioned-recovery URL updates shipped allegra-west-end-2026/
  // whatsonstage--aliya-al.json without one) can turn the whole Test Suite red
  // with a single file. The corpus layout guarantees the immediate parent
  // directory name IS the show id — including under _pending/, whose layout
  // nests show-id dirs (_pending/{show-id}/file.json) — so derive it at the
  // write choke point. The underscore/dot skip exists for dirs whose own name
  // can never be a show id: test-guard dirs, tmp dirs, hidden dirs.
  {
    const dirName = path.basename(path.dirname(filePath));
    if (dirName && !dirName.startsWith('_') && !dirName.startsWith('.')) {
      if (!newData.showId) {
        newData.showId = dirName;
      } else if (newData.showId !== dirName) {
        // Don't auto-correct: a mismatch means the file is misfiled or carries
        // a stale id after a move — both need eyes, not silent rewriting.
        // rebuild files it under the directory show and ignores data.showId
        // (rebuild-all-reviews.js "ALWAYS use directory showId"), but other
        // readers trust data.showId, so the two disagreeing is still a defect.
        console.warn(`[review-write-guard] showId mismatch in ${path.basename(filePath)}: field says "${newData.showId}" but file lives in "${dirName}"`);
      }
    }
  }

  // BRO-7498: gather-reviews, the shared aggregator writer and excerpt backfills
  // all reach this point. Check after merging so an existing URL, publication
  // date or human clearance cannot be hidden by a sparse incoming payload.
  if (!force) {
    const { isExcerptCandidate, rejectedShowScoreExcerptReason } = require('./rejected-show-score-excerpt');
    if (isExcerptCandidate(newData)) {
      const show = _getShowById(path.basename(path.dirname(filePath)));
      if (show && !laneBypasses(newData, 'wrongProduction', show || {})) {
        const reason = rejectedShowScoreExcerptReason(
          newData, show, [..._showsByIdCache.values()], path.dirname(path.dirname(filePath))
        );
        if (reason) {
          newData.wrongProduction = true;
          newData.wrongProductionNote = reason;
          invalidateWrongProductionAutoClear(newData);
        }
      }
    }
  }

  // BRO-8953: an approved exclusion survives every writer. Three drift cards in
  // 30 days (BRO-7209/8485/8888) were writers that cleared an approved flag
  // because each had to opt in to the approval check and did not
  // (reverify-stale-cv-promoted.js twice). Pin it here, after every step that
  // can clear a flag, on any in-place write, force or not, while the disk copy
  // still holds the approved flag. The return value names what was kept
  // (pinnedApprovedExclusions). Rules: approved-fix-writer-guards.js.
  let pinnedApprovedExclusions = [];
  if (newData && fs.existsSync(filePath)) {
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* unreadable: nothing on disk to keep */ }
    pinnedApprovedExclusions = require('./approved-fix-writer-guards').keepApprovedExclusions(newData, disk, { name: path.basename(filePath), caller: callerRecord });
    if (autoFlaggedWrongProduction && newData.wrongProduction !== true) autoFlaggedWrongProduction = false; // an approved clear held (BRO-9080)
  }

  // BRO-10292 / BRO-7575: an honoured clear of wrongProduction takes along the trail that explained the flag,
  // whether it came back from disk in the merge or the caller forgot it. Left behind, the record reads "flagged,
  // flag lost". Files hidden by another flag count: their orphan surfaces when that flag clears. All or nothing:
  // if the caller changed any trail value (a fresh detection) or the record's own protectedFields names one, the
  // whole trail stays and the corpus audit reports it. After the pin above: a restored flag keeps its trail.
  if (clearedWrongProductionFrom
      && require('./orphaned-wrongprod-provenance').isOrphanedWrongProdProvenance(newData, { includeExcluded: true })) {
    const was = clearedWrongProductionFrom;
    const own = Array.isArray(was.protectedFields) ? was.protectedFields : [];
    const trail = require('./wrongproduction-provenance').WRONG_PRODUCTION_PROVENANCE_FIELDS.filter((f) => newData[f] != null);
    if (trail.every((f) => !own.includes(f) && JSON.stringify(newData[f]) === JSON.stringify(was[f]))) {
      for (const f of trail) {
        delete newData[f];
        if (preserved.includes(f)) preserved.splice(preserved.indexOf(f), 1);
      }
    }
  }

  // BRO-5367: a cleared wrongShow/wrongProduction leaves the 'invalid' tier it
  // caused; reclassify it here, after every step that can set those flags
  // again, so the review does not drop off the site when an auto-clear stamp
  // ages out. Rules (clear evidence required; rejected/garbage skipped):
  // stale-wrong-content-tier.js. A locked file changes only with force.
  if (newData && newData.contentTier === 'invalid') {
    let lockedOnDisk = false;
    try { lockedOnDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'))._locked === true; } catch { /* new or unreadable */ }
    if (force || !(lockedOnDisk || newData._locked === true)) {
      const retier = { ...newData };
      if (require('./stale-wrong-content-tier').retierStaleWrongContentTier(retier).length) {
        console.log(`[review-write-guard] ${path.basename(filePath)}: wrong-content flag cleared, contentTier invalid -> ${retier.contentTier}`);
        newData = retier;
      }
    }
  }

  // BRO-4403: last stop before disk — no writer can (re)introduce an
  // HTML-escaped url or a leaked leading <img> in fullText.
  newData = require('./review-url-entity-decode').sanitizeReviewRecord(newData);

  // BRO-5064: an originalScore on a no-critic-rating outlet (london-theatre)
  // that is not the outlet's own page rating is a Show Score relay, a hard
  // violation in check-score-integrity.js. collect-review-texts discards it
  // (BRO-2809), but gather and text-backfill writers bypassed that path and
  // shipped 3 such files on 2026-10-11. Discard it here so no writer can.
  // A rating read from the page (originalScoreSource = page data) or verified
  // by a human (BRO-4849) is kept.
  if (newData && newData.originalScore != null && newData.originalScore !== ''
      && !require('./verified-original-score').isHumanVerifiedRating(newData)
      && require('./no-rating-outlet-score').discardNoRatingOutletScore(newData)) {
    console.warn(`[review-write-guard] discarded relayed originalScore on no-critic-rating outlet ${newData.outletId}: ${path.basename(filePath)}`);
  }

  // BRO-7082: record who created the file (pipeline / person / unknown), once, at
  // creation. Never guessed from where the process runs; never blocks the write.
  if (!fs.existsSync(filePath)) require('./review-provenance').stampIngestOrigin(newData);

  // BRO-10359: cleaning a stored text does not re-open what the models already decided about it.
  if (newData && newData.fullTextTrimmed) {
    let before = null;
    try { before = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* new or unreadable: no verdict to carry */ }
    if (before) {
      newData = JSON.parse(JSON.stringify(newData)); // never change the caller's nested stamps
      require('./vote-binding-carry').carryVotesOverCut(before, newData);
    }
  }

  require('./critic-name-title').guardTitleByline(filePath, newData, _getShowById);
  writeReviewFileAtomic(filePath, JSON.stringify(newData, null, 2) + '\n');
  return { wrote: true, preserved, lockedSkipped, ...(pinnedApprovedExclusions.length ? { pinnedApprovedExclusions } : {}), ...(autoFlaggedWrongProduction ? { autoFlaggedWrongProduction: true } : {}), ...(textDowngradeRefused ? { textDowngradeRefused } : {}) };
}

/**
 * Check if writing newData would destroy scored data in an existing file.
 * Returns list of fields that would be lost. Empty array = safe to write.
 *
 * @param {string} filePath - Path to existing review file
 * @param {object} newData - Proposed new data
 * @returns {string[]} Fields that would be lost
 */
function checkForDataLoss(filePath, newData) {
  if (!fs.existsSync(filePath)) return [];
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return [];
  }

  const effectiveFields = getEffectiveProtectedFields(existing);
  const losses = [];
  for (const field of effectiveFields) {
    if (existing[field] !== undefined && existing[field] !== null && (newData[field] === undefined || newData[field] === null)) {
      losses.push(field);
    }
  }
  return losses;
}

/**
 * Returns the effective set of protected fields for a given existing file's data.
 * Unions the global PROTECTED_FIELDS with any per-file protectedFields array.
 * 'protectedFields' itself is always included so it can't be cleared unless force=true.
 *
 * @param {object|null} existingData - Parsed JSON from the existing file (or null)
 * @returns {string[]}
 */
function getEffectiveProtectedFields(existingData) {
  const perFile = (existingData && Array.isArray(existingData.protectedFields))
    ? existingData.protectedFields
    : [];
  const all = new Set([...PROTECTED_FIELDS, ...perFile, 'protectedFields']);
  return Array.from(all);
}

/**
 * Check if the URL in newData is already used by a different review file in
 * the same show directory. Returns the conflicting filename, or null if no collision.
 *
 * Pattern Card #6: URL collisions cause duplicate content when two passes of
 * gather-reviews assign the same URL to different filenames for the same show.
 * Call this before safeWriteReview when creating new files to detect the issue
 * early rather than letting it propagate to reviews.json.
 *
 * @param {string} filePath - The file being written (used to determine show directory)
 * @param {object} newData - The data to write (must have a .url field to be checked)
 * @returns {string|null} Conflicting filename (basename only), or null if no collision
 */
/**
 * Decide whether a URL-collision should mark the NEW file as duplicateOf the
 * collider. Returns false — i.e. keep the new file PRIMARY — when (a) the new
 * file carries a _duplicateOfCleared breadcrumb from a prior reviewed clear,
 * (b) the new file carries a substantive review body and the collider is a
 * materially thinner (empty/stub) same-URL sibling, or (c) both bodies are
 * substantive but the new file is provably higher quality (named byline or
 * anchored-scorer band) than an Unknown/unanchored collider. Otherwise defer
 * to the collider (historical behavior: the first same-URL file wins).
 *
 * Why (a)/(b): checkUrlCollision returns the first same-URL sibling in
 * readdir order, regardless of which holds the real review. Blindly marking
 * the new file a duplicate buries a real review under an empty
 * byline-explosion stub and re-forms the cluster on every write (much-ado
 * Sarah Crompton re-dupped to an empty alun-hood, 2026-07-05). A body is the
 * only per-file signal that a review actually exists, so the file with the
 * body must stay primary.
 *
 * Why (c): the body-length check alone can't tell two substantive same-URL
 * files apart, so a named/anchored new write can still get buried under an
 * Unknown/unanchored collider that merely happened to exist first — the same
 * pattern task #1338 retro-healed 26 pre-existing pairs of (Death Note
 * WhatsOnStage: named+anchored Alun Hood review vs an Unknown-byline review,
 * both with full text). Reuses shouldFlipDuplicateDirection from
 * duplicate-direction-heal.js so write-time and the post-hoc retro-heal audit
 * can never disagree about which side should be canonical. Role mapping:
 * `newData` plays the "loser" role (about to be subordinated via duplicateOf
 * if this function returns true) and `colliderData` plays the "winner" role
 * (what it would point to) — see the call below.
 *
 * Pure (no I/O) for tests/unit/url-collision-canonical.test.mjs.
 * @param {{fullText?:string,criticName?:string,llmScore?:object}} newData
 * @param {{fullText?:string,criticName?:string,llmScore?:object}|null} colliderData
 * @returns {boolean} true → mark new file duplicate; false → keep new file primary
 */
/**
 * Would marking `thisBasename` as duplicateOf `candidateTarget` complete a
 * duplicateOf cycle of ANY length, not just the direct 2-node case (the
 * collider pointing its duplicateOf back at us — A.duplicateOf=B AND
 * B.duplicateOf=A, and the rebuild then excludes BOTH files, silently
 * dropping the review, 242 corpus-wide, 2026-07-11)? A longer chain is just
 * as real: A already duplicateOf B, B already duplicateOf C, and this write
 * sets C.duplicateOf=A closes A->B->C->A just as surely (Notion #941 washpost
 * 3-cycle: andor-brodeur -> justin-davidson -> michael-andor-brodeur ->
 * andor-brodeur — caught only by the post-hoc audit, never at write time).
 * Delegates the actual walk to scripts/lib/duplicate-cycle.js so write-time
 * refusal and the audit's post-hoc detection can never disagree about what
 * counts as a cycle. Declining to mark leaves the pre-existing chain intact,
 * so exactly one direction survives.
 *
 * Pure (no I/O) — `loadSibling` is injected — for tests/unit/circular-duplicate-pair.test.mjs.
 * @param {string} thisBasename basename of the file being written
 * @param {string|null|undefined} candidateTarget the duplicateOf value about to be set (the collider's basename)
 * @param {(basename: string) => ({duplicateOf?: string}|null)} loadSibling loads a sibling's parsed record by basename
 * @returns {boolean}
 */
function wouldFormDuplicateCycle(thisBasename, candidateTarget, loadSibling) {
  return _wouldFormDuplicateCycleN(thisBasename, candidateTarget, loadSibling);
}

// Body-length thresholds shared by the collision-decision helpers below.
// SUBSTANTIVE: long enough to claim canonical status / be LLM-scoreable.
// NEAR_EMPTY: short enough to hold nothing unique (stub / nulled-by-correction).
const SUBSTANTIVE_BODY_CHARS = 500;
const NEAR_EMPTY_BODY_CHARS = 200;

/**
 * BRO-4192: true when the same-URL collider is itself invalidated
 * (wrongShow / wrongProduction / nonReview / rejected, via the heal module's
 * canonical isTargetInvalidated) while the incoming record is not. Such a
 * collider is not a legitimate canonical, so the incoming record must stay
 * primary. Without this, heal-orphaned-duplicate-pointers cleared 97 pointers
 * per rebuild and this collision check re-set every one in the same write
 * (e.g. you-got-older 2026 Helen Shaw buried under a misfiled 2014 Isherwood
 * review, hiding its NYT Critic's Pick).
 *
 * Lazy require: orphaned-duplicate-pointer-heal.js requires this module at
 * load time, so a top-level require here would be circular.
 */
function isInvalidCollisionCanonical(newData, colliderData) {
  if (!newData || !colliderData) return false;
  return isExcludedIgnoringDuplicate(colliderData) && !isExcludedIgnoringDuplicate(newData);
}

/**
 * Would the rebuild exclude this record for a reason OTHER than its own
 * duplicate pointer? Uses the canonical predicate (review-guards
 * explainExclusion) with duplicateOf/duplicateTextOf blanked, so "is this a
 * legitimate canonical?" matches what actually ships. The heal's narrower
 * isTargetInvalidated disagrees with the rebuild on some records (e.g. a raw
 * wrongProduction the rebuild still includes: all-my-sons-2019 Vulture Sara
 * Holdren), and using it here admitted a same-URL double count.
 * Falls back to isTargetInvalidated when the show record is unavailable
 * (pure unit tests, orphan dirs).
 */
function isExcludedIgnoringDuplicate(rec) {
  if (!rec) return false;
  const show = rec.showId ? _getShowById(rec.showId) : null;
  if (!show) {
    const { isTargetInvalidated } = require('./orphaned-duplicate-pointer-heal.js');
    return isTargetInvalidated(rec);
  }
  const { explainExclusion } = require('./review-guards');
  return explainExclusion({ ...rec, duplicateOf: null, duplicateTextOf: null }, show, null) !== null;
}

function shouldMarkUrlCollisionDuplicate(newData, colliderData) {
  // A prior cleanup pass explicitly reviewed this URL collision and cleared it
  // as a false positive (_duplicateOfCleared breadcrumb — e.g. two distinct
  // critics genuinely publishing under one Guardian/BWW article URL). Without
  // this check, ANY later write — even an unrelated field like publishDate —
  // re-flagged the file duplicateOf and silently excluded it from scoring
  // (163 corpus-wide, 2026-07-15). Honor the breadcrumb: never re-mark.
  if (newData && newData._duplicateOfCleared) return false;
  // Can't read the collider → defer to historical behavior (mark duplicate). We
  // only keep the new file primary when we can PROVE the collider is thinner.
  if (!colliderData) return true;
  // BRO-4192: never bury a valid review under an invalid same-URL sibling.
  if (isInvalidCollisionCanonical(newData, colliderData)) return false;
  const newLen = String((newData && newData.fullText) || '').trim().length;
  const colLen = String((colliderData && colliderData.fullText) || '').trim().length;
  // New file has a real body AND the collider is (near-)empty → new file is the
  // canonical; do not mark it duplicate.
  if (newLen >= SUBSTANTIVE_BODY_CHARS && colLen < NEAR_EMPTY_BODY_CHARS) return false;
  // Both bodies substantive — the length check can't resolve it. Fall back to
  // the same named/anchored-beats-Unknown quality signal the retro-heal audit
  // uses: newData is the would-be "loser" (about to point duplicateOf at
  // colliderData, the would-be "winner"); if newData is provably better, keep
  // it primary instead. Gated on BOTH bodies clearing the substance floor —
  // without this, a short named/anchored stub could out-rank a genuinely
  // substantive Unknown-byline collider, inverting the "below the substance
  // floor, don't claim canonical" rule this function enforces everywhere else.
  if (newLen >= SUBSTANTIVE_BODY_CHARS && colLen >= SUBSTANTIVE_BODY_CHARS
      && shouldFlipDuplicateDirection(newData, colliderData)) return false;
  return true;
}

/**
 * Collision decision for a file whose URL was just corrected (urlCorrectedFrom
 * set) — the branch the blanket `!newData.urlCorrectedFrom` skip used to
 * swallow. Same-URL identity is NOT transient (that was only ever true of the
 * body, which maybeUpgradeUrl nulls), so a corrected file adopting a URL a
 * sibling already owns is by definition the newcomer to that URL.
 *
 * Mark duplicateOf ONLY when this file's body is near-empty: it holds nothing
 * unique, so deferring to the same-URL sibling loses nothing (the
 * enormous-crocodile london-theatre--unknown case — maybeUpgradeUrl always
 * leaves the corrected file bodyless). A substantive body means a
 * possibly-legitimate multi-critic review sharing the sibling's URL (88 such
 * corpus files, review probe 2026-08-01) — those are NEVER buried here; the
 * dedicated dedup passes own that call. Unreadable collider → decline (the
 * normal branch's mark-on-unproven default is too aggressive for a file in a
 * transient state).
 *
 * Pure (no I/O) for tests/unit/url-collision-canonical.test.mjs.
 * @param {{fullText?:string,_duplicateOfCleared?:any,assignedScore?:number,aggregatorStars?:string}|null} newData
 * @param {{fullText?:string,assignedScore?:number,aggregatorStars?:string}|null} colliderData
 * @returns {boolean} true → mark corrected file duplicateOf the collider
 */
function shouldMarkPostCorrectionDuplicate(newData, colliderData) {
  if (!newData) return false;
  if (newData._duplicateOfCleared) return false;
  if (!colliderData) return false;
  if (isInvalidCollisionCanonical(newData, colliderData)) return false;
  const newLen = String(newData.fullText || '').trim().length;
  if (newLen >= NEAR_EMPTY_BODY_CHARS) return false;
  // Sole-score guard: a bodyless file can still be the pair's only scored copy
  // (paywalled-star-outlet stubs score via aggregatorStars-fallback — corpus
  // probe found ap--mark-kennedy score 65 vs a scoreless same-URL sibling).
  // Never bury the only score-bearing copy; a sibling with a score, stars, or
  // a scoreable body can stand in, so deferring to it loses nothing.
  const newHasScore = newData.assignedScore != null || newData.aggregatorStars != null;
  const colCanScore = colliderData.assignedScore != null
    || colliderData.aggregatorStars != null
    || String(colliderData.fullText || '').trim().length >= SUBSTANTIVE_BODY_CHARS;
  if (newHasScore && !colCanScore) return false;
  return true;
}

// Exclusion-verdict field FAMILIES the orphan rescue carries forward.
// Deliberately a NARROW subset of PROTECTED_FIELDS — not fullText/
// assignedScore/contentTier/duplicateOf/etc, which have their own dedicated
// collision/dedup reasoning elsewhere (checkUrlCollision, findExistingReviewFile's
// body-length tiebreaks) that a blind field-copy here would silently corrupt
// (a rescued fullText made a bodyless post-correction write look "substantive"
// and defeated shouldMarkPostCorrectionDuplicate's tombstone decision in
// testing). This is exactly "a human or auditor decided this identity does
// not belong here" — the class of verdict that must never depend on which
// exact filename currently holds it.
//
// Grouped by family with an `isClearedOnIncoming` predicate (reusing the
// SAME canonical clear predicates the rest of this file uses —
// _wrongProductionCleared/_wrongShowCleared/_isNotReviewCleared/
// _wrongArticleCleared) so the rescue never resurrects a family the incoming
// write is itself in the middle of clearing (codex adversarial review: a
// caller supplying wrongProductionManualClear=true without also explicitly
// setting wrongProduction=false must not have wrongProduction resurrected).
// `primaryFields`: at least one must be TRUTHY (or a non-empty string, for
// the reason-only case) for a sibling to count as carrying a live verdict for
// this family at all. Without this, a sibling carrying ONLY a secondary field
// (e.g. a stale wrongProductionReason left behind after wrongProduction was
// independently reset to false) would "match" on that secondary field alone —
// both hiding a BETTER sibling further down the directory listing and
// producing a nonsensical rescue (a reason with no flag). Codex adversarial
// review, second pass.
const ORPHAN_RESCUE_FAMILIES = [
  {
    primaryFields: ['wrongProduction', 'wrongProductionOverride', 'wrongProductionManualClear'],
    fields: ['wrongProduction', 'wrongProductionNote', 'wrongProductionReason', 'wrongProductionReasonAt',
      'wrongProductionOverride', 'wrongProductionOverrideReason', 'wrongProductionOverrideSetAt', 'wrongProductionOverrideSetBy',
      'wrongProductionManualClear', 'humanReviewedWrongProduction'],
    isClearedOnIncoming: _wrongProductionCleared,
  },
  {
    primaryFields: ['wrongShow', 'wrongShowOverride', 'wrongShowManualClear'],
    fields: ['wrongShow', 'wrongShowReason', 'wrongShowNote', 'wrongShowReasonAt',
      'wrongShowOverride', 'wrongShowOverrideReason', 'wrongShowOverrideAt', 'wrongShowManualClear'],
    isClearedOnIncoming: _wrongShowCleared,
  },
  {
    primaryFields: ['isNotReview', 'isNotReviewManualClear'],
    fields: ['isNotReview', 'isNotReviewReason', 'isNotReviewSetAt', 'isNotReviewSetBy', 'isNotReviewManualClear'],
    isClearedOnIncoming: _isNotReviewCleared,
  },
  {
    primaryFields: ['wrongAttribution', 'wrongFullText', 'wrongArticleManualClear'],
    fields: ['wrongAttribution', 'wrongAttributionReason', 'wrongArticleManualClear', 'humanReviewedWrongArticle', 'wrongFullText'],
    isClearedOnIncoming: _wrongArticleCleared,
  },
];
const ORPHAN_RESCUE_FIELDS = ORPHAN_RESCUE_FAMILIES.flatMap((f) => f.fields);

function _isLiveValue(v) {
  return v !== undefined && v !== null && v !== false
    && !(typeof v === 'string' && v.length === 0)
    && !(Array.isArray(v) && v.length === 0);
}

// Sibling lookup for the "orphaned protected-verdict rescue" call site above.
// Only ever reads OTHER files in the directory (filePath itself is known not
// to exist at the call site). Matches on previousUrl/urlCorrectedFrom ONLY
// (not the sibling's current url) — a live url match is a DUPLICATE-content
// question checkUrlCollision already owns; previousUrl/urlCorrectedFrom means
// the sibling's identity used to BE this exact url before it moved on, which
// is the orphaned-identity question this function exists to answer. Returns
// { filename, data, fields } for the first same-outlet sibling whose recorded
// prior url matches newData.url and carries a live verdict field (a family
// with a truthy primary field, not already being cleared by the incoming
// write), or null.
function _findOrphanedProtectedVerdict(filePath, newData) {
  const dir = path.dirname(filePath);
  let files;
  try {
    files = fs.readdirSync(dir).filter(f => isReviewTextFile(f));
  } catch {
    return null;
  }
  const { normalizeOutlet } = require('./review-normalization');
  const targetOutlet = normalizeOutlet(newData.outletId || newData.outlet || path.basename(filePath).split('--')[0]);
  const targetUrl = _normalizeUrlForCollision(newData.url);
  const eligibleFamilies = ORPHAN_RESCUE_FAMILIES.filter((fam) => !fam.isClearedOnIncoming(newData));
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
    } catch {
      continue;
    }
    if (!data) continue;
    const fileOutlet = normalizeOutlet(data.outletId || f.split('--')[0]);
    if (fileOutlet !== targetOutlet) continue;
    const priorUrls = [data.previousUrl, data.urlCorrectedFrom]
      .filter(u => typeof u === 'string' && u);
    const urlMatches = priorUrls.some(u => _normalizeUrlForCollision(u) === targetUrl);
    if (!urlMatches) continue;
    const liveFamilies = eligibleFamilies.filter((fam) => fam.primaryFields.some((k) => _isLiveValue(data[k])));
    if (liveFamilies.length === 0) continue;
    const fields = liveFamilies.flatMap((fam) => fam.fields).filter((k) => _isLiveValue(data[k]));
    if (fields.length === 0) continue;
    return { filename: f, data, fields };
  }
  return null;
}

// Field-name-to-family map for _findClearedVerdictOrphan's incoming-clear
// check below — reuses the SAME family definitions as the live rescue so the
// two paths can never disagree about what counts as "the incoming write is
// already handling this."
const ORPHAN_RESCUE_FAMILY_BY_FIELD = new Map(
  ORPHAN_RESCUE_FAMILIES.flatMap((fam) => fam.fields.map((k) => [k, fam]))
);

// Which flag fields url-change-invariant.js's URL_DERIVED_FIELDS can actually
// clear, mapped to the corroborating field(s) that must ALSO appear in
// `cleared` before treating the flag's presence in `cleared` as proof it was
// a live exclusion (see the function doc below). isNotReview is deliberately
// absent — url-change-invariant never touches it (not in URL_DERIVED_FIELDS),
// so it can never legitimately appear in a `cleared` array.
//
//   wrongProduction/wrongShow: corroborate with their reason/note siblings.
//   Every producer in this codebase that sets the flag true also sets a
//   reason or note; the self-heal scripts that write `= false` (confirmed via
//   grep — audit-bro79-ensemble-rejections.js, rebuild-all-reviews.js,
//   clear-stale-wrong-production-flags.js, etc.) never set one.
//
//   wrongAttribution/wrongFullText: no corroboration required — grepping this
//   codebase found zero producers that ever write `wrongAttribution: false`
//   or `wrongFullText: false` (unlike wrongProduction/wrongShow, these have
//   no dedicated "reset to false" self-heal script), so the false-positive
//   risk _findOrphanedProtectedVerdict's `_isLiveValue` guard exists to catch
//   doesn't apply here. codex adversarial review (third pass): the original
//   cut of this fallback only watched wrongProduction/wrongShow, silently
//   missing the exact same failure shape one family over.
const CLEARABLE_VERDICT_FLAGS = {
  wrongProduction: ['wrongProductionReason', 'wrongProductionNote'],
  wrongShow: ['wrongShowReason', 'wrongShowNote'],
  wrongAttribution: [],
  wrongFullText: [],
};

// Fallback for the "orphaned protected-verdict rescue" call site when no
// sibling carries a LIVE verdict, but one has _urlChangedClear recording that
// one of CLEARABLE_VERDICT_FLAGS was among the fields cleared specifically
// because its own url moved away from newData.url (applyUrlChangeInvariant,
// above).
//
// The breadcrumb's `cleared` array names fields that were REMOVED, but
// url-change-invariant pushes a field onto it whenever the OLD value was
// merely *defined* (including an explicit `false`, e.g. a prior auto-heal
// clearing wrongProduction=false) — not only when it was a live exclusion
// (codex adversarial review, second pass; confirmed against
// url-change-invariant.js's "cleared BY OMISSION" branch, which pushes on
// `existing[field] !== undefined` with no truthiness check). A bare
// `cleared.includes('wrongProduction')` would therefore quarantine recreations
// of urls that were never actually flagged — so for flags with a real
// "reset to false" self-heal producer, this requires a corroborating
// reason/note field to also appear in `cleared`.
function _findClearedVerdictOrphan(filePath, newData) {
  const dir = path.dirname(filePath);
  let files;
  try {
    files = fs.readdirSync(dir).filter(f => isReviewTextFile(f));
  } catch {
    return null;
  }
  const { normalizeOutlet } = require('./review-normalization');
  const targetOutlet = normalizeOutlet(newData.outletId || newData.outlet || path.basename(filePath).split('--')[0]);
  const targetUrl = _normalizeUrlForCollision(newData.url);
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
    } catch {
      continue;
    }
    if (!data || !data._urlChangedClear || !data._urlChangedClear.from) continue;
    const fileOutlet = normalizeOutlet(data.outletId || f.split('--')[0]);
    if (fileOutlet !== targetOutlet) continue;
    if (_normalizeUrlForCollision(data._urlChangedClear.from) !== targetUrl) continue;
    const cleared = Array.isArray(data._urlChangedClear.cleared) ? data._urlChangedClear.cleared : [];
    const clearedFields = Object.keys(CLEARABLE_VERDICT_FLAGS).filter((flag) => {
      if (!cleared.includes(flag)) return false;
      const corroboration = CLEARABLE_VERDICT_FLAGS[flag];
      if (corroboration.length > 0 && !cleared.some((c) => corroboration.includes(c))) return false;
      // Don't quarantine a family the INCOMING write is itself clearing (same
      // contract as the live rescue above).
      const fam = ORPHAN_RESCUE_FAMILY_BY_FIELD.get(flag);
      if (fam && fam.isClearedOnIncoming(newData)) return false;
      return true;
    });
    if (clearedFields.length === 0) continue;
    return { filename: f, clearedFields, at: data._urlChangedClear.at };
  }
  return null;
}

function checkUrlCollision(filePath, newData) {
  if (!newData || !newData.url || typeof newData.url !== 'string') return null;
  const dir = path.dirname(filePath);
  const thisFile = path.basename(filePath);
  let files;
  try {
    files = fs.readdirSync(dir).filter(f => isReviewTextFile(f) && f !== thisFile);
  } catch {
    return null;
  }
  const normNew = _sameArticleKey(newData.url);
  // BRO-4192: prefer a VALID same-URL sibling. The write-time decision now
  // declines to bury a valid record under an invalid collider, so returning an
  // invalid sibling first would hide a valid twin and admit a double count
  // (all-my-sons-2019 Vulture: Jesse Green + Sara Holdren, one URL).
  let firstInvalid = null;
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
      if (data.url && typeof data.url === 'string' && _sameArticleKey(data.url) === normNew) {
        if (!data.showId && !path.basename(dir).startsWith('_')) data.showId = path.basename(dir);
        if (!isExcludedIgnoringDuplicate(data)) return f;
        if (!firstInvalid) firstInvalid = f;
      }
    } catch { /* skip unreadable */ }
  }
  return firstInvalid;
}

// Normalize a URL for collision comparison.
//
// Delegates to review-normalization.normalizeUrl (the project's canonical
// URL-comparison primitive), which handles protocol/www/trailing-slash
// stripping, fragment removal, AMP-suffix strip (added 2026-04-28), and
// the shared tracking-param allowlist (utm_, ref, source, fbclid, etc.).
// Inlining a second normalizer here was the design problem flagged in
// tonight's plan-review — two normalizers drift over time. Single source
// of truth: review-normalization.normalizeUrl.
//
// Deliberately NOT the lenient same-article key: the url-lock, flip-flop and
// url-change-era checks use this, and url-change-invariant.js compares with
// plain normalizeUrl. A looser key here let an alias rewrite of a urlVerified
// url skip the lock and then have its text and score wiped (BRO-5321 review).
function _normalizeUrlForCollision(url) {
  // Lazy require to avoid circular dep at module load.
  const { normalizeUrl } = require('./review-normalization');
  return normalizeUrl(url);
}

// BRO-5321: the same-article key for duplicate POINTERS only (checkUrlCollision
// and the stale-pointer clearer): normalizeUrl + registry domain aliases +
// Variety's trailing article id, so theater.nytimes.com vs nytimes.com and
// legacy vs modern Variety slugs of one article collide. 143 same-show pairs
// in the corpus differed only that way, every one the same article.
function _sameArticleKey(url) {
  const { canonicalArticleKey } = require('./review-normalization');
  return canonicalArticleKey(url);
}

// BRO-2409: normalizeUrl() PLUS a full query-string strip (review-normalization's
// stripTrivial — the same comparator audit-duplicate-of-url-mismatch.js uses to
// decide whether a duplicateOf pointer's URL mismatch is real or trivial). Used
// ONLY by the stale-duplicateOf self-heal above, deliberately more lenient than
// _normalizeUrlForCollision: that function still gates whether a BRAND NEW
// duplicateOf gets set on a fresh URL collision, where the tighter tracking-param
// allowlist is the right level of caution (recirculation/share params are the
// noise there too, but a false NEGATIVE just means a real dupe goes unflagged
// until the next write, not a live review getting silently dropped).
//
// Same key as the collision setter (_sameArticleKey; BRO-5321 closed the
// domain-alias gap noted here before), so anything the setter calls one
// article the clearer does too: equal without ignoreQuery implies equal with it.
function _trivialCanonUrl(url) {
  const { canonicalArticleKey } = require('./review-normalization');
  return canonicalArticleKey(url, { ignoreQuery: true });
}

/**
 * Check whether a URL contains a sequential-digit placeholder pattern that
 * suggests it was fabricated rather than copied from a live page.
 *
 * Motivation: Joe Turner 2009 catalog audit (2026-04-26) found
 * https://www.wsj.com/articles/SB123944876543210987 — a WSJ legacy-ID URL
 * containing both ascending (1239…) and a long descending run (876543210).
 * Eight similar files were identified in the catalog. This function provides
 * a write-time detector so urlPlaceholderSuspect=true is set before the file
 * lands on disk, without blocking the write (false-positive rate unknown).
 *
 * Pattern coverage:
 *  1. WSJ legacy IDs where the SB-prefixed numeric portion contains a
 *     4-digit ascending sequential run (SB1234…, SB2345…, …, SB0123…) OR
 *     a 4-digit descending run (SB9876…, SB8765…, …, SB1098…).
 *     The real test URL SB123944876543210987 matches via descending 9876 run
 *     embedded in the digits (…4876…).
 *  2. Any URL path containing 7+ strictly ascending sequential digits
 *     (1234567 … 1234567890) — common stub tail pattern.
 *  3. Any URL path containing 7+ strictly descending sequential digits
 *     (9876543 … 9876543210) — the Joe Turner WSJ ID contains 876543210.
 *  4. Path that ENDS in any of the above sequences (stub tail).
 *
 * @param {string} url
 * @returns {boolean} true if the URL looks like a placeholder
 */
function hasPlaceholderUrlPattern(url) {
  if (!url || typeof url !== 'string') return false;

  // Pattern 1a: WSJ-style SB-prefixed IDs with a 4-digit ascending sequential run.
  // Matches embedded SB1234…, SB2345…, SB3456…, SB4567…, SB5678…, SB6789…, SB7890…, SB0123…
  const WSJ_ASCENDING = /wsj\.com\/articles\/SB\d{0,8}(?:1234|2345|3456|4567|5678|6789|7890|0123)/i;

  // Pattern 1b: WSJ-style SB-prefixed IDs with a 4-digit DESCENDING sequential run.
  // The Joe Turner fake ID SB123944876543210987 contains "4876" which embeds a
  // descending 4-digit sequence (4→3→2→1 is not matching, but the broader
  // string contains "9876" within "44876"). Capture it via any descending 4-run.
  // Also covers: SB9876…, SB8765…, SB7654…, SB6543…, SB5432…, SB4321…, SB3210…, SB2109…, SB1098…
  const WSJ_DESCENDING = /wsj\.com\/articles\/SB\d{0,8}(?:9876|8765|7654|6543|5432|4321|3210|2109|1098)/i;

  // Pattern 2: Any URL containing 7+ strictly ascending sequential digits.
  // Covers: 1234567, 12345678, 123456789, 1234567890 in any path position.
  const ASCENDING_LONG = /(?:SB)?\d{0,4}(?:1234567|12345678|123456789|1234567890)/i;

  // Pattern 3: Any URL containing 7+ strictly descending sequential digits.
  // The Joe Turner WSJ URL contains 876543210 (9-digit descending run).
  // Covers: 9876543, 87654321, 876543210, 9876543210.
  const DESCENDING_LONG = /(?:9876543(?:210?)?|87654321(?:0)?|76543210|65432109)/i;

  // Pattern 4: Path ending in a sequential run (stub tail pattern).
  const PATH_ASCENDING_TAIL = /\/(?:SB)?\d{0,4}(?:1234567|12345678|123456789|1234567890)\/?(?:[?#].*)?$/i;

  return (
    WSJ_ASCENDING.test(url) ||
    WSJ_DESCENDING.test(url) ||
    ASCENDING_LONG.test(url) ||
    DESCENDING_LONG.test(url) ||
    PATH_ASCENDING_TAIL.test(url)
  );
}

/**
 * Coerce a non-numeric assignedScore into a number, or null it if unparseable.
 *
 * Schmigadoon 2026 shipped the NY Post review with assignedScore="2/4 stars"
 * (string) because schema drift let a raw rating string land in the numeric
 * slot. validate-data.js catches this post-rebuild, but the gate is too late —
 * the bad value had already gone to subscribers. Block it at write time.
 *
 * Recognized patterns (via shared parseRating()): "N/N stars", "N stars",
 * "B+" / letter grades, sentiment words, bare numeric strings. Anything else
 * becomes null + flag, and the caller's stderr shows the coercion.
 *
 * @param {object} data The review-text JSON object (mutated in place).
 * @param {string} [filePath] Optional, only used for log context.
 * @returns {{ changed: boolean, from?: any, to: number|null, reason?: string }}
 */
function coerceAssignedScore(data, filePath) {
  const val = data.assignedScore;
  // Already the right shape (null, undefined, or finite number) — no-op.
  if (val === null || val === undefined) return { changed: false, to: val ?? null };
  if (typeof val === 'number' && Number.isFinite(val)) return { changed: false, to: val };

  const original = val;

  // First preference: originalScoreNormalized is the authoritative 0-100 form
  // that setExtractedScore() already wrote from the extractor's normalizedScore.
  // If it's present and sane, trust it.
  if (
    typeof data.originalScoreNormalized === 'number' &&
    Number.isFinite(data.originalScoreNormalized) &&
    data.originalScoreNormalized >= 0 &&
    data.originalScoreNormalized <= 100
  ) {
    data.assignedScore = data.originalScoreNormalized;
    data._assignedScoreCoercedFrom = original;
    data._assignedScoreCoercedAt = new Date().toISOString();
    return {
      changed: true,
      from: original,
      to: data.originalScoreNormalized,
      reason: 'from-originalScoreNormalized',
    };
  }

  // Second preference: string form that parseRating() understands (stars, grades, etc.).
  if (typeof val === 'string') {
    const parsed = parseRating(val);
    if (
      parsed &&
      !parsed.unparseable &&
      typeof parsed.expected === 'number' &&
      Number.isFinite(parsed.expected)
    ) {
      data.assignedScore = parsed.expected;
      data._assignedScoreCoercedFrom = original;
      data._assignedScoreCoercedAt = new Date().toISOString();
      return {
        changed: true,
        from: original,
        to: parsed.expected,
        reason: `parsed-as-${parsed.type}`,
      };
    }
  }

  // Unrecoverable: null the score and flag for human review so the bad value
  // can't propagate to reviews.json. Rebuild will skip this review.
  data.assignedScore = null;
  data._assignedScoreCoercionFailed = true;
  data._assignedScoreCoercedFrom = original;
  data._assignedScoreCoercedAt = new Date().toISOString();
  data.needsReview = true;
  return { changed: true, from: original, to: null, reason: 'unparseable' };
}

/**
 * Decide whether a poller text-update should be skipped to protect existing data.
 *
 * Joe Turner postmortem A #1, A #16 (2026-04-26): collect-review-texts.js was
 * writing fullText:'' on top of existing non-empty content when its scraper
 * tier returned nothing. The push-action patch (commit 6c34f1ebf7) caught it
 * at push time, but the right place is at the source. This predicate is the
 * source-side gate.
 *
 * Returns { skip, reason } so callers can log a meaningful breadcrumb.
 *
 * @param {object} existingData - Parsed JSON of the existing review file
 * @param {string|null|undefined} newText - The freshly-fetched fullText
 * @returns {{ skip: boolean, reason: string|null }}
 */
/**
 * Decide whether an enrichment script should skip a locked file entirely.
 *
 * Joe Turner postmortem P0 #2 (2026-04-26): safeWriteReview's lockedOverride
 * only protects PROTECTED_FIELDS. Enrichment scripts that mutate
 * NON-PROTECTED fields on locked files (criticName backfill, isSyndicatedDuplicate
 * detection, outletId re-aliasing) need an explicit early-return — the writer
 * guard alone does not save them.
 *
 * Returns { skip, reason } so callers can log a meaningful breadcrumb.
 *
 * @param {object|null|undefined} existingData - Parsed JSON of the existing review file
 * @returns {{ skip: boolean, reason: string|null }}
 */
function shouldSkipLockedEnrichment(existingData) {
  if (!existingData || typeof existingData !== 'object') {
    return { skip: false, reason: null };
  }
  if (existingData._locked === true) {
    return { skip: true, reason: '_locked=true' };
  }
  return { skip: false, reason: null };
}

function shouldSkipPollerUpdate(existingData, newText) {
  const existingTextLen = (existingData && typeof existingData.fullText === 'string')
    ? existingData.fullText.trim().length
    : 0;
  const newTextLen = (typeof newText === 'string') ? newText.trim().length : 0;

  if (existingData && existingData._locked === true && existingTextLen > 0) {
    return { skip: true, reason: `_locked=true with ${existingTextLen}ch existing fullText` };
  }
  if (existingData && existingData.manualContentTier === 'complete' && existingTextLen > 0) {
    return { skip: true, reason: `manualContentTier=complete with ${existingTextLen}ch existing fullText` };
  }
  if (newTextLen === 0 && existingTextLen > 0) {
    return { skip: true, reason: `new text empty; existing fullText is ${existingTextLen}ch` };
  }
  return { skip: false, reason: null };
}

/**
 * Move/rename a review-text file under the lock contract.
 *
 * Refuses to move when the SOURCE is `_locked: true` unless `force: true` is
 * passed. This is the topology-side counterpart to safeWriteReview's
 * lockedOverride: the field-level guard cannot stop a rename, an unlink, or
 * a cross-show MOVE — those operations bypass the writer entirely. This
 * helper closes the gap.
 *
 * Conflict semantics: if `dstPath` already exists, the helper returns
 * `{ skipped: 'conflict', conflictPath }` and DOES NOT touch either file.
 * The caller decides what to do (set data.duplicateOf, flag wrongProduction,
 * etc.). This explicit non-merge eliminates the PR #290 corruption surface
 * where merging into existing dest was silently undone by a downstream
 * write to the original (source) path.
 *
 * Sister-store side effects on a successful rename:
 * 1. data/llm-scores/{srcShow}/{srcFile}.json → {dstShow}/{dstFile}.json
 *    (renamed if present; conflict at sister store is logged + source unlinked).
 * 2. Same-show duplicateTextOf pointers in sibling files referencing the old
 *    basename are rewritten to the new basename. Cross-show pointers become
 *    orphaned (validate-review-texts catches them as missing-target).
 *
 * @param {string} srcPath - Absolute path to the source file
 * @param {string} dstPath - Absolute path the file should land at
 * @param {object} [options]
 * @param {boolean} [options.force=false] - Bypass the source `_locked` check
 * @param {boolean} [options.allowSameUrlSibling=false] - Rename even when a
 *   different file in the destination dir already holds the same url
 *   (otherwise skipped: 'same-url-exists' with duplicateOf/conflictPath, BRO-3557)
 * @param {object|null} [options.newData=null] - Optional updated content to
 *   write at dstPath. When omitted, the helper writes the source file's
 *   content verbatim. Pass updated data when migrating cross-show MOVEs that
 *   stamp `movedFrom`/`movedReason`/`showId` fields onto the moved file.
 * @returns {{
 *   wrote: boolean,
 *   renamed?: boolean,
 *   skipped?: 'source-missing'|'source-unreadable'|'locked'|'conflict'|'noop'|'same-url-exists',
 *   duplicateOf?: string,
 *   conflictPath?: string,
 *   lockedSkipped?: boolean,
 *   sisterStoreMoved?: boolean,
 *   siblingPointersUpdated?: number,
 *   error?: string,
 * }}
 */
/**
 * A different file in dstPath's show dir, same outlet prefix, holding the same
 * canonical url, that the rename must not duplicate. Returns
 * { duplicateOf, duplicateReason, conflictPath } or null. The duplicate-or-not
 * call is shouldMarkUrlCollisionDuplicate, so a substantive file is never
 * blocked by an empty sibling and a cleared collision stays cleared.
 */
function _sameUrlSiblingBlockingRename(srcPath, dstPath, data) {
  if (!data || !data.url) return null;
  const dstDir = path.dirname(dstPath);
  const dstBase = path.basename(dstPath);
  const sep = dstBase.indexOf('--');
  if (sep <= 0) return null;
  const { findExistingFileForUrl, decideSameUrlDifferentFileGuard } = require('./review-url-clusters');
  const srcBase = path.basename(srcPath);
  const sameDir = path.resolve(path.dirname(srcPath)) === path.resolve(dstDir);
  let existing;
  try {
    existing = findExistingFileForUrl(path.dirname(dstDir), path.basename(dstDir),
      dstBase.slice(0, sep), data.url, sameDir ? srcBase : null);
  } catch { return null; }
  if (!existing) return null;
  let colliderData = null;
  try { colliderData = JSON.parse(fs.readFileSync(path.join(dstDir, existing), 'utf8')); } catch { /* null → historical "mark" */ }
  // A sibling already pointing at the file being renamed is ITS duplicate;
  // the rename repoints it (_updateSisterStoresOnRename), so it never blocks.
  if (sameDir && colliderData && (colliderData.duplicateOf === srcBase || colliderData.duplicateTextOf === srcBase)) return null;
  const guard = decideSameUrlDifferentFileGuard({
    currentFile: sameDir ? srcBase : null, newFilename: dstBase, existingSameUrl: existing,
    newData: data, colliderData, shouldMarkDuplicate: shouldMarkUrlCollisionDuplicate,
  });
  return guard ? { ...guard, conflictPath: path.join(dstDir, existing) } : null;
}

function safeRenameReview(srcPath, dstPath, options = {}) {
  const { force = false, newData = null } = options;

  if (!fs.existsSync(srcPath)) {
    return { wrote: false, skipped: 'source-missing' };
  }

  let srcData;
  try {
    srcData = JSON.parse(fs.readFileSync(srcPath, 'utf-8'));
  } catch (e) {
    return { wrote: false, skipped: 'source-unreadable', error: e.message };
  }

  if (srcData && srcData._locked === true && !force) {
    console.warn(`[review-write-guard] Refusing rename of locked file ${path.basename(srcPath)} → ${path.basename(dstPath)}`);
    return { wrote: false, skipped: 'locked', lockedSkipped: true };
  }

  if (path.resolve(srcPath) === path.resolve(dstPath)) {
    return { wrote: false, skipped: 'noop' };
  }

  if (require('./sparse-checkout-guard').isPathHiddenBySparseCheckout(dstPath)) {
    console.error(`[review-write-guard] Refusing rename onto ${path.basename(dstPath)}: tracked but outside this sparse checkout`);
    return { wrote: false, skipped: 'hidden-by-sparse-checkout' };
  }

  if (fs.existsSync(dstPath)) {
    return { wrote: false, skipped: 'conflict', conflictPath: dstPath };
  }

  let contentToWrite = (newData && typeof newData === 'object') ? newData : srcData;
  // BRO-3557: the same review already lives in the destination dir under a
  // DIFFERENT filename (rotating bylines, a stale-checkout rename). Renaming
  // would mint a second primary for one url. Same decision collect-review-
  // texts made at its own call site (BRO-3550), now shared by every caller.
  if (!options.allowSameUrlSibling) {
    const sameUrl = _sameUrlSiblingBlockingRename(srcPath, dstPath, contentToWrite);
    if (sameUrl) {
      console.warn(`[review-write-guard] Refusing rename ${path.basename(srcPath)} → ${path.basename(dstPath)}: same url already filed as ${sameUrl.duplicateOf}`);
      return { wrote: false, skipped: 'same-url-exists', ...sameUrl };
    }
  }

  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  // A file flagged as a duplicate of `dstFile` that is now being renamed ONTO
  // that name (byline identified: outlet--unknown.json → outlet--critic.json)
  // would carry the pointer along and become a duplicate of itself — silently
  // dropped from every rebuild. It IS the canonical file now; strip the pointer.
  const dstBasename = path.basename(dstPath);
  for (const field of ['duplicateOf', 'duplicateTextOf']) {
    if (contentToWrite[field] === dstBasename) {
      delete contentToWrite[field];
      if (field === 'duplicateOf') delete contentToWrite.duplicateReason;
      console.log(`[review-write-guard] stripped self-referential ${field} on rename → ${dstBasename}`);
    }
  }
  // Re-stamp showId to the destination show dir. rebuild-all-reviews files by
  // directory (not data.showId), but a cross-show move that keeps the source
  // id verbatim leaves a wrong id for every other reader — and validate-review-
  // texts won't catch it (it derives its key from the directory). The dir name
  // is the show id by corpus layout (same rule as safeWriteReview's backstop);
  // skip dirs whose own name can't be a show id (test/tmp/hidden).
  {
    const dstDirName = path.basename(path.dirname(dstPath));
    if (dstDirName && !dstDirName.startsWith('_') && !dstDirName.startsWith('.')
        && contentToWrite.showId !== dstDirName) {
      if (contentToWrite.showId) {
        console.log(`[review-write-guard] re-stamped showId on rename: "${contentToWrite.showId}" → "${dstDirName}" (${dstBasename})`);
      }
      contentToWrite.showId = dstDirName;
    }
  }
  contentToWrite = require('./review-url-entity-decode').sanitizeReviewRecord(contentToWrite); // BRO-4403
  // BRO-5356: the push-time restores compare a file with its committed history
  // at the same path; this stamp tells them the history is the source path's.
  contentToWrite = { ...contentToWrite, _renamedFrom: {
    ...require('./rename-identity').renameStamp(path.basename(path.dirname(srcPath)), path.basename(srcPath)),
    // BRO-8409: missing-path field edits may follow this rename only while
    // the source article's URL is unchanged, including when newData is used.
    url: typeof srcData.url === 'string' ? srcData.url : null,
  } };
  // BRO-9080: a rename inside the show folder is an in-place write of the source record, so its approved exclusions are
  // kept too. Without this the collector's byline rename cleared one, and the later write compared with the cleared copy.
  // A move to another show is a new question about the review: clearStaleLocationFlags decides that one.
  let pinnedApprovedExclusions = [];
  if (path.resolve(path.dirname(srcPath)) === path.resolve(path.dirname(dstPath))) {
    pinnedApprovedExclusions = require('./approved-fix-writer-guards').keepApprovedExclusions(contentToWrite, srcData, { name: dstBasename, caller: newData });
  } else {
    contentToWrite = require('./approved-fix-writer-guards').bindClearsToShow(contentToWrite, path.basename(path.dirname(srcPath)));
  }
  require('./critic-name-title').guardTitleByline(dstPath, contentToWrite, _getShowById);
  writeReviewFileAtomic(dstPath, JSON.stringify(contentToWrite, null, 2) + '\n');
  fs.unlinkSync(srcPath);

  const sister = _updateSisterStoresOnRename(srcPath, dstPath);

  return {
    wrote: true,
    renamed: true,
    ...(pinnedApprovedExclusions.length ? { pinnedApprovedExclusions } : {}),
    sisterStoreMoved: sister.llmScoreMoved,
    sisterStoreConflict: sister.sisterStoreConflict,
    sisterStoreError: sister.sisterStoreError,
    siblingPointersUpdated: sister.pointersUpdated,
  };
}

/**
 * Delete a review-text file under the lock contract.
 *
 * Refuses to delete when the file is `_locked: true` unless `force: true`.
 * Mirrors safeRenameReview's source-side gate. Used by topology operations
 * that delete a redundant file (cleanup-phantom-outlets merge-then-unlink,
 * any future unlink path on review-texts).
 *
 * @param {string} filePath - Absolute path to the file to delete
 * @param {object} [options]
 * @param {boolean} [options.force=false] - Bypass `_locked`
 * @returns {{
 *   wrote: boolean,
 *   unlinked?: boolean,
 *   skipped?: 'source-missing'|'unreadable'|'locked',
 *   lockedSkipped?: boolean,
 *   error?: string,
 * }}
 */
function safeUnlinkReview(filePath, options = {}) {
  const { force = false } = options;

  if (!fs.existsSync(filePath)) {
    return { wrote: false, skipped: 'source-missing' };
  }

  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (e) {
    if (!force) {
      return { wrote: false, skipped: 'unreadable', error: e.message };
    }
    // force=true on a corrupt file: allow unlink (file is already broken).
  }

  if (data && data._locked === true && !force) {
    console.warn(`[review-write-guard] Refusing unlink of locked file ${path.basename(filePath)}`);
    return { wrote: false, skipped: 'locked', lockedSkipped: true };
  }

  // Cascade-clear: any sibling in the same directory whose `duplicateOf`
  // points at this file becomes a dangling reference once we unlink. Clear
  // those references before the unlink so the audit-duplicate-of-url-
  // mismatch gate doesn't flag them later. Lazy-require to avoid a circular
  // import (cascade-clear-duplicate-refs is a leaf, but defensive here).
  const dir = path.dirname(filePath);
  const basename = path.basename(filePath);
  try {
    const { cascadeClearDuplicateRefs } = require('./cascade-clear-duplicate-refs');
    cascadeClearDuplicateRefs(dir, basename);
  } catch { /* best-effort */ }

  fs.unlinkSync(filePath);
  return { wrote: true, unlinked: true };
}

/**
 * Internal: rename the llm-scores sidecar and rewrite same-show
 * duplicateTextOf sibling pointers. Returns a result describing partial
 * failures so callers (and the calling helper's return value) can surface
 * them rather than silently log-and-drop.
 *
 * Sister-store scope notes:
 *   - llm-scores: at data/llm-scores/{showId}/{file}.json. Conflict at the
 *     sister store means BOTH sidecars existed. We MUST NOT silently delete
 *     the loser — that drops scoring data. Instead we surface
 *     `sisterStoreConflict: true` so the caller can log + the operator can
 *     triage. The old sidecar stays in place under the source's filename
 *     until reconciled.
 *   - duplicateTextOf pointer rewrites: ONLY srcDir is scanned. For same-
 *     show renames srcDir === dstDir so siblings get correctly retargeted.
 *     For cross-show MOVE, scanning dstDir would falsely rewrite any
 *     dstDir sibling whose duplicateTextOf coincidentally equals srcFile
 *     (basename collision across shows). Cross-show pointers in srcDir
 *     become orphaned references — left for validate-review-texts to flag.
 *     (Codex ship-check P0 2026-04-29.)
 */
function _updateSisterStoresOnRename(srcPath, dstPath) {
  const srcDir = path.dirname(srcPath);
  const dstDir = path.dirname(dstPath);
  const srcFile = path.basename(srcPath);
  const dstFile = path.basename(dstPath);
  const srcShowId = path.basename(srcDir);
  const dstShowId = path.basename(dstDir);
  const repoRoot = path.resolve(__dirname, '..', '..');

  let llmScoreMoved = false;
  let sisterStoreConflict = false;
  let sisterStoreError = null;
  const oldLlmPath = path.join(repoRoot, 'data', 'llm-scores', srcShowId, srcFile);
  if (fs.existsSync(oldLlmPath)) {
    const newLlmPath = path.join(repoRoot, 'data', 'llm-scores', dstShowId, dstFile);
    try {
      fs.mkdirSync(path.dirname(newLlmPath), { recursive: true });
      if (!fs.existsSync(newLlmPath)) {
        fs.renameSync(oldLlmPath, newLlmPath);
        llmScoreMoved = true;
      } else {
        // CONFLICT: both sidecars exist. Do not silently drop either —
        // surface to caller. Old sidecar stays at oldLlmPath until operator
        // reconciles. (Pre-ship-check this branch silently unlinked old.)
        sisterStoreConflict = true;
        console.warn(`[review-write-guard] llm-scores sidecar conflict — KEEPING BOTH for triage. old=${path.relative(repoRoot, oldLlmPath)} new=${path.relative(repoRoot, newLlmPath)}`);
      }
    } catch (e) {
      sisterStoreError = e.message;
      console.warn(`[review-write-guard] llm-scores sidecar move failed: ${e.message}`);
    }
  }

  let pointersUpdated = 0;
  // Only scan srcDir. For cross-show MOVE, dstDir siblings sharing srcFile
  // basename are coincidental and must NOT be retargeted. Same-show case:
  // srcDir === dstDir so the single scan covers everything.
  if (fs.existsSync(srcDir)) {
    let files;
    try {
      files = fs.readdirSync(srcDir).filter(f => isReviewTextFile(f));
    } catch { files = []; }
    for (const f of files) {
      if (f === dstFile && srcDir === dstDir) continue;
      if (f === srcFile) continue;
      const sibPath = path.join(srcDir, f);
      let sibData;
      try {
        sibData = JSON.parse(fs.readFileSync(sibPath, 'utf-8'));
      } catch { continue; }
      if (sibData && sibData.duplicateTextOf === srcFile) {
        sibData.duplicateTextOf = dstFile;
        try {
          fs.writeFileSync(sibPath, JSON.stringify(sibData, null, 2) + '\n');
          pointersUpdated++;
        } catch (e) {
          console.warn(`[review-write-guard] failed to rewrite duplicateTextOf in ${path.relative(repoRoot, sibPath)}: ${e.message}`);
        }
      }
    }
  }

  return { llmScoreMoved, pointersUpdated, sisterStoreConflict, sisterStoreError };
}

/**
 * BRO-2559: safeWriteReview only protects a field when the file it's about to
 * overwrite is still ON DISK — its whole preserve/merge machinery reads
 * `fs.existsSync(filePath)` and merges from there. That is a no-op when the
 * file has already been DELETED from the working tree by something upstream
 * of any writer: a `git add -A` checkpoint (scripts/collect-review-texts.js's
 * pushReviewTextsCheckpoint(), the confirmed root cause — a local working
 * copy that was missing the-producers-west-end-2025/variety--bob-verini.json
 * staged its absence as an intentional deletion and committed it) stages
 * EVERY tracked-but-locally-absent file as removed, with zero awareness of
 * what it's discarding. By the time the next scraper run recreates the file
 * at that same path, safeWriteReview correctly sees "no existing file" and
 * has nothing left to merge from — the flag was already gone.
 *
 * This is the git-level counterpart to safeWriteReview's disk-level
 * protection: call it right after `git add -A` (or equivalent) in any
 * checkpoint/commit path that stages a working tree wholesale. It walks the
 * staged deletions, and for any whose HEAD (pre-deletion) copy carries a real
 * value in a protected field, restores that file from HEAD and re-stages it
 * — reversing just that one deletion — instead of letting it commit.
 *
 * NOT a blanket "undelete anything protected" — a same-run rename
 * (renameReviewFileForCriticOverride() in collect-review-texts.js calls
 * safeRenameReview(), an fs.renameSync-based move that deletes the OLD path
 * and creates the NEW one with the same content, including protected
 * fields, carried forward) stages exactly this shape: a `D` for the old
 * filename. Restoring that old file back onto disk would resurrect a stale
 * duplicate sitting alongside the correctly-renamed file — trading BRO-2559's
 * data loss for a corpus duplicate, which is its own class of bug (ship-check
 * adversarial finding on this fix). Adversarial run confirmed the codebase's
 * OWN rename path collides with a naive "restore every flagged deletion"
 * rule. Guarded by requiring the deletion to be ISOLATED: if this same staged
 * diff touches ANY other path in the same directory (an add, modify, or
 * another delete — a rename shows up as a same-directory D+A pair when git's
 * similarity heuristic doesn't cross the rename-detection threshold), this
 * function leaves it alone rather than guess whether it's a rename. Verified
 * against the real incident: commit 6f36468ea3d (broadway-review-texts) that
 * deleted the-producers-west-end-2025/variety--bob-verini.json touched no
 * other path under that show directory in the same commit — an isolated
 * deletion, exactly what this guard is for.
 *
 * @param {string} cwd - git working directory with changes already staged
 * @param {object} [options]
 * @param {(path: string) => boolean} [options.filter] - only consider staged-deleted
 *   paths for which this returns true (default: '*.json' files)
 * @returns {string[]} repo-relative paths restored (deletion reversed)
 */
function protectStagedDeletions(cwd, options = {}) {
  const { execFileSync } = require('child_process');
  const filter = options.filter || ((f) => f.endsWith('.json'));

  let statusOut;
  try {
    statusOut = execFileSync('git', ['diff', '--cached', '--name-status'], { cwd, encoding: 'utf8' });
  } catch {
    return [];
  }

  const stagedLines = statusOut.split('\n').filter(Boolean);
  // path -> set of OTHER staged paths in the same directory (any status),
  // built once so a same-directory sibling change (a same-run rename/merge)
  // disqualifies a deletion from restoration without an O(n^2) rescan.
  const dirCounts = new Map();
  for (const line of stagedLines) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const p = line.slice(tab + 1).trim().split('\t')[0];
    if (!p) continue;
    const dir = path.posix.dirname(p);
    dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1);
  }

  const restored = [];
  for (const line of stagedLines) {
    // Deletion lines are "D\t<path>". Skip renames/copies (R100\told\tnew)
    // and any other status — this function only reverses plain deletions.
    if (!line.startsWith('D\t')) continue;
    const f = line.slice(2).trim();
    if (!f || !filter(f)) continue;

    // Not isolated — some other staged change shares this file's directory
    // in the SAME commit. Could be an in-progress rename/merge that already
    // carries the protected data forward under a different name; restoring
    // the old path here would create a stale duplicate. Leave it to the
    // normal duplicate/data-loss audits rather than guess.
    if ((dirCounts.get(path.posix.dirname(f)) || 0) > 1) continue;

    let committed;
    try {
      // maxBuffer: `f` can be reviews.json-scale (20+ MB) when a bulk staged
      // deletion sweeps it up — execFileSync's 1MB default would throw
      // ENOBUFS here, get swallowed by this catch, and skip restoring the
      // exact large file this guard exists to protect (BRO-3153 what-else:
      // same silent-buffer-swallow bug class found and fixed in
      // triage-review-gap.js).
      committed = JSON.parse(execFileSync('git', ['show', `HEAD:${f}`], { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 512, stdio: ['pipe', 'pipe', 'pipe'] }));
    } catch {
      continue; // nothing committed at HEAD to restore from (genuinely new/renamed-away file)
    }
    if (!committed || typeof committed !== 'object') continue;

    const effectiveFields = getEffectiveProtectedFields(committed);
    const hasProtectedContent = effectiveFields.some((k) => {
      const v = committed[k];
      return v !== undefined && v !== null
        && !(typeof v === 'string' && v.length === 0)
        && !(Array.isArray(v) && v.length === 0);
    });
    if (!hasProtectedContent) continue;

    try {
      execFileSync('git', ['checkout', 'HEAD', '--', f], { cwd, stdio: 'pipe' });
      execFileSync('git', ['add', '--', f], { cwd, stdio: 'pipe' });
      restored.push(f);
      console.warn(`[review-write-guard] protectStagedDeletions: reversed staged deletion of ${f} (carries protected fields: ${effectiveFields.filter(k => {
        const v = committed[k];
        return v !== undefined && v !== null && !(typeof v === 'string' && v.length === 0) && !(Array.isArray(v) && v.length === 0);
      }).join(', ')})`);
    } catch (e) {
      console.warn(`[review-write-guard] protectStagedDeletions: failed to restore ${f}: ${e.message}`);
    }
  }
  return restored;
}

/**
 * A url flip-flop between a named NON-review page (e.g. a The Stage /news/
 * item, a ticket listing) and a real review url must resolve to the review,
 * not to whichever side the file happened to hold when the breaker fired.
 * my-sons-a-queer-but-what-can-you-do-west-end-2026 and
 * white-rabbit-red-rabbit-west-end-2026 were auto-pinned (BRO-121) onto
 * thestage.co.uk/news/ urls while the /reviews/ url kept arriving (2026-09-25).
 * Also lets an AUTO pin (urlVerifiedAuto) on such a url be corrected; a human
 * pin (urlManualOverride / urlVerified without Auto) is never overridden.
 */
// Restore the url-derived fields (score, stars, excerpts...) to their on-disk
// values when a write's url change is being rejected: values that arrived with
// the rejected url describe that article, not the url the file keeps.
function _rollbackUrlDerivedFields(newData, existing) {
  const { URL_DERIVED_FIELDS } = require('./url-change-invariant');
  for (const field of URL_DERIVED_FIELDS) {
    if (newData[field] === existing[field]) continue;
    if (existing[field] === undefined) delete newData[field];
    else newData[field] = existing[field];
  }
}

// BRO-3781: is moving this file from existing.url to newUrl a downgrade onto a
// wrong-production / forum-thread url? Only when the current url is NOT itself
// such a url (repairing one bad url to another bad one is not this guard's
// call). Needs the show record from the file's directory; fails open without it.
function _isRegressedUrlSwap(filePath, existing, newUrl) {
  const showId = path.basename(path.dirname(filePath));
  if (!showId || showId.startsWith('_') || showId.startsWith('.')) return false;
  const { isUrlSwapRegression } = require('./url-downgrade-guard');
  const show = _getShowById(showId);
  const outletId = existing.outletId;
  if (!isUrlSwapRegression({ newUrl, show, outletId }).regression) return false;
  return !isUrlSwapRegression({ newUrl: existing.url, show, outletId }).regression;
}

function _flipFlopShouldTakeIncoming(existingUrl, incomingUrl, existing) {
  // BRO-2690: never pin onto a malformed url (review body text parsed as a url,
  // e.g. 'https://So%20what?s%20needed...'): angels-in-america thewrap and
  // burn-this deadline were auto-pinned onto such strings while the real
  // outlet url kept arriving. A well-formed incoming url always beats it.
  const wellFormed = (u) => typeof u === 'string' && /^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([\/?#]|$)/i.test(u);
  if (!wellFormed(existingUrl) && wellFormed(incomingUrl)) return true;
  // BRO-8065: a bot-wall interstitial (/.well-known/captcha/) is never the article; the url it guards always wins
  // (the breaker pinned girls-off-west-end-2026's londontheatre1 file onto its sgcaptcha url).
  // Only the exact article the interstitial's r= names: any other url could release an auto-pin onto another outlet.
  const { isChallengeUrl, unwrapChallengeUrl } = require('./non-review-url-patterns');
  if (isChallengeUrl(existingUrl)) {
    const dest = unwrapChallengeUrl(existingUrl);
    // Same article = same host + path + query (story.asp?ID=1111 is not ID=2222); tracking params dropped.
    const canon = (u) => { try { const x = new URL(u); [...x.searchParams.keys()].filter((k) => /^(?:utm_|fbclid|gclid)/i.test(k)).forEach((k) => x.searchParams.delete(k)); x.searchParams.sort(); return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase(); } catch { return null; } };
    if (dest && wellFormed(incomingUrl) && canon(incomingUrl) === canon(dest)) return true;
  }
  // Same site only: a host-wide named pattern can sit over real reviews
  // elsewhere, so never let this hop an auto-pin to a different outlet.
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
  if (!host(existingUrl) || host(existingUrl) !== host(incomingUrl)) return false;
  const { namedNonReviewReason, listingPageUrlReason } = require('./non-review-url-patterns');
  // A tag / category / author index (theatermania.com/tags/<show>/) is just as
  // non-review as a named page: the poller alternated between such a page and a
  // news article, the breaker pinned the index, and a complete review sat
  // unscored under it (A Ghost in Your Ear, TheaterMania, BRO-5557). Both
  // reasons must be clear on the incoming side so one index cannot hop to another.
  const nonReview = (u) => namedNonReviewReason(u || '') || listingPageUrlReason(u || '');
  if (nonReview(existingUrl) && !nonReview(incomingUrl)) return true;
  // Corroboration tie-break (School Girls 2026-09-29): BWW's roundup linked
  // Theatrely with a stray trailing 'j' (a 404) while Playbill Verdict had the
  // real url; the poller alternated and the breaker pinned the 404 because
  // the file happened to hold it. When an independent aggregator record on
  // this file names one side and not the other, that side is the real article.
  // BRO-8632: the tie-break is for a dead url. A url whose stored text is
  // complete and not judged wrong is live, and an aggregator's older address
  // for it (Playbill Verdict's legacy newsday.com/...-1.5075539) must not
  // displace it: the flip cleared a 4965-char recovered Newsday review (the
  // url-change invariant drops the text) and reopened it (the-nance 12-02).
  if (_holdsLiveText(existing, existingUrl)) return false;
  return _urlCorroboration(incomingUrl, existing) > _urlCorroboration(existingUrl, existing);
}

/**
 * BRO-8632: does `record` hold a complete, not-judged-wrong text that was
 * fetched AT `url`? Text under a url is no proof by itself: a flip keeps the
 * other url's text (School Girls held 3000 chars under its 404). Proof is a
 * fetch after the url last changed to this value (_urlChangedClear), or a
 * gap-recovered text (its acceptance read this url and proved identity).
 */
function _holdsLiveText(record, url) {
  if (!record || typeof record !== 'object' || !url || record.url !== url) return false;
  if (record.contentTier !== 'complete' || record.needsRefetch === true) return false;
  // Any rejection verdict on the record means the text proves nothing about the url (ship-check).
  if (['wrongArticle', 'wrongShow', 'wrongProduction', 'isRoundupArticle', 'nonReview', 'duplicateOf', 'duplicateTextOf'].some((f) => record[f] != null && record[f] !== false && record[f] !== '')) return false;
  if (typeof record.fullText !== 'string' || record.fullText.trim().length < 500) return false;
  const rules = require('./recovered-text-rules');
  if (rules.judgedWrongPage(record.contentVerification)) return false;
  const fetchedMs = Date.parse(record.textFetchedAt || '');
  if (!Number.isFinite(fetchedMs)) return false;
  const ch = record._urlChangedClear;
  if (ch && typeof ch === 'object' && ch.to === url && Number.isFinite(Date.parse(ch.at || ''))) return fetchedMs > Date.parse(ch.at);
  return !!(record.textRecoveryProvenance && typeof record.textRecoveryProvenance === 'object');
}

// Per-aggregator review-url fields. Aggregator PAGE urls stored in the same
// fields (a DTLI/Show Score show page) never equal a review url, so they
// cannot vouch for either side.
const _CORROBORATING_URL_FIELDS = ['playbillVerdictUrl', 'dtliUrl', 'showScoreUrl', 'stagedoorUrl', 'wetUrl', 'aggregatorUrl'];

function _urlCorroboration(url, record) {
  if (!url || !record || typeof record !== 'object') return 0;
  const target = _normalizeUrlForCollision(url);
  let n = 0;
  for (const field of _CORROBORATING_URL_FIELDS) {
    const v = record[field];
    if (typeof v === 'string' && v && _normalizeUrlForCollision(v) === target) n++;
  }
  return n;
}

const _dayMs = (v) => require('./date-utils').toDateMs(v);

/**
 * Class-A (cross-market) stamp for writers that persist an EXISTING review
 * file without going through safeWriteReview (persistReviewSnapshot, used by
 * the collector and 10+ backfills, writes with a bare fs.writeFileSync).
 *
 * Why this exists (BRO-6983): collect-review-texts.js filled in the page date
 * of maybe-happy-ending-2024/theatrely--joey-sims.json on 2026-11-03 through
 * persistReviewSnapshot, so safeWriteReview's class-A check never ran and the
 * review (dated 22d from the 2026 tour's opening, 692d from the folder show's)
 * landed live. The audit re-reddened main twice in two days.
 *
 * Mutates `record` (the merged record about to be written) in place: stamps
 * wrongProduction with the same note shape as the in-guard stamp. Stamps, never
 * quarantines, because the file already exists and the writer is mid-update.
 * Uses the same predicate (classifyClassAContamination), the tour exemption
 * (isClassAExempt) and the same opt-outs as the audit and the in-guard check, so detector and preventer cannot drift.
 * A date that was already class A before this write is left alone: the audit
 * owns pre-existing contamination, and re-stamping every enrichment would undo
 * a human's _auditAllowCrossMarket / override decision.
 *
 * @returns {{flagged:boolean, detail?:string}}
 */
function flagSiblingEraDateOnPersist(filePath, priorRecord, record) {
  const none = { flagged: false };
  if (!record || !record.publishDate) return none;
  if (priorRecord && priorRecord.publishDate === record.publishDate) return none;
  const parentDirName = path.basename(path.dirname(filePath));
  const grandparentDirName = path.basename(path.dirname(path.dirname(filePath)));
  if (!parentDirName || parentDirName.startsWith('_') || parentDirName.startsWith('.') || grandparentDirName === '_pending') return none;
  if (record.wrongProduction || record.wrongShow || record.isRoundupArticle || record.wrongAttribution
    || record.duplicateOf || record.isNonReview || record._auditAllowCrossMarket
    || record._locked === true || record.wrongProductionOverride === true || record.wrongProductionManualClear === true
    || record.humanReviewedWrongProduction === false || !!record.humanReviewScore
    || (priorRecord && (priorRecord._auditAllowCrossMarket || priorRecord._locked === true
      || priorRecord.humanReviewedWrongProduction === false || !!priorRecord.humanReviewScore))) return none;
  const show = _getShowById(parentDirName);
  if (!show || !show.openingDate) return none;
  const { classifyClassAContamination, isClassAExempt } = require('./cross-market-contamination');
  // Same exemption as the audit: tour stops legitimately carry dates near a sibling's opening (BRO-6114).
  if (isClassAExempt(show, record.publishDate, _dayMs, { data: record, shows: [..._showsByIdCache.values()] })) return none;
  const sibOpenings = _getSiblingOpenings(parentDirName);
  if (!sibOpenings.length) return none;
  const { toDateMs } = require('./date-utils');
  const classify = (d) => classifyClassAContamination(new Date(toDateMs(d)), new Date(show.openingDate), sibOpenings);
  const xv = classify(record.publishDate);
  if (!xv.isClassA) return none;
  if (priorRecord && priorRecord.publishDate && !isClassAExempt(show, priorRecord.publishDate, _dayMs, { data: priorRecord, shows: [..._showsByIdCache.values()] }) && classify(priorRecord.publishDate).isClassA) return none;
  if (laneBypasses(record, 'wrongProduction', show || {})) return none;
  const detail = `publishDate ${record.publishDate} is ${Math.round(xv.sibDiff)}d from a same-title sibling production's opening but ${Math.round(xv.thisDiff)}d from this show's, so it belongs to the sibling`;
  record.wrongProduction = true;
  record.wrongProductionNote = `Auto-flagged (cross-market): ${detail}`;
  invalidateWrongProductionAutoClear(record);
  console.warn(`[review-write-guard] ${parentDirName}/${path.basename(filePath)} → auto-flagged wrongProduction at persist (date arrived through a non-guard writer): ${detail}`);
  return { flagged: true, detail };
}

module.exports = {
  _quarantineTarget, _getShowById, safeWriteReview, writeReviewFileAtomic, flagSiblingEraDateOnPersist, safeRenameReview, safeUnlinkReview, checkForDataLoss, getEffectiveProtectedFields, checkUrlCollision, isExcludedIgnoringDuplicate, shouldMarkUrlCollisionDuplicate, shouldMarkPostCorrectionDuplicate, wouldFormDuplicateCycle, coerceAssignedScore, shouldSkipPollerUpdate, shouldSkipLockedEnrichment, hasPlaceholderUrlPattern, preserveFlaggedFields, protectStagedDeletions, PROTECTED_FIELDS, CLEAR_BREADCRUMBS, CLEARABLE_VERDICT_FLAGS, isIntentionalClear, invalidateWrongProductionAutoClear, retractScriptWrongProductionClear, isScriptWrongProductionClear, WRONG_PRODUCTION_CLEAR_MARKERS, retractScriptWrongShowClear, isScriptWrongShowClear, WRONG_SHOW_CLEAR_MARKERS, isFreshWrongProductionAutoClear: _freshWrongProductionAutoClear, invalidateWrongShowAutoClear, isFreshWrongShowAutoClear: _freshWrongShowAutoClear, _setShowsCacheForTest, SUBSTANTIVE_BODY_CHARS, NEAR_EMPTY_BODY_CHARS, _flipFlopShouldTakeIncoming, writeReviewOrThrow, isRegressedUrlSwap: _isRegressedUrlSwap };
