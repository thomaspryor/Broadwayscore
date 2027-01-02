#!/usr/bin/env node
/**
 * Rebuild reviews.json from ALL review-texts data
 *
 * IMPORTANT: Reviews WITHOUT a valid score source are EXCLUDED
 * We NEVER use a default score of 50 - that skews results
 *
 * Score priority (in order):
 * P0a. EXPLICIT RATING IN TEXT (★★★★☆, "4 out of 5", letter grades, X/5)
 *      - Most reliable - override LLM scores which had 33% error rate
 * P0b. humanReviewScore (manual override from audit queue, 1-100)
 * P0c. originalScore field (aggregator-provided: "4/5 stars", "B+")
 *      - Parsed before LLM to prevent paywall/garbage text from overriding
 * P1.  llmScore.score (HIGH/MEDIUM confidence, with original fullText only)
 *      - Excerpt-only and garbage-recovered reviews are downgraded to low confidence
 * P2.  Thumb-validated LLM (when low-conf LLM AND thumb agrees with direction)
 *      - LLM already sees thumb data in prompt; thumbs boost confidence, not replace score
 * P3.  llmScore.score (low confidence, needs review, or excerpt-only - when no thumb or mixed signals)
 * P4.  assignedScore (if already set and valid, with known source)
 *      WARNING: assignedScore is an OUTPUT of rebuild, not an INPUT.
 *      Setting it manually in source files has no effect — rebuild recalculates it.
 *      To override a score, set humanReviewScore (P0b) instead.
 * P5.  bucket mapping (Rave=90, Positive=82, Mixed=65, Negative=48, Pan=30)
 * P5.5 bwwScore fallback (BWW editorial 1-10 × 10, more granular than thumbs)
 * P6.  dtliThumb or bwwThumb (Up=80, Flat=60, Down=35) - final fallback
 * P7.  SKIP - do not include in reviews.json
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
// BRO-8503: per-show row cache, off unless REBUILD_ROW_CACHE=on|write (scripts/lib/rebuild-row-cache.js).
// Read tracking starts before every other require so their load-time data reads are in the cache's input manifest.
const { hasLoggedExclusion, hasErrorExclusion } = require('./lib/rebuild-drop-explain');
const rowCacheLib = require('./lib/rebuild-row-cache');
const rowCacheTracker = process.argv.some(a => a.startsWith('--show=') || a === '--help' || a === '-h')
  ? rowCacheLib.startReadTracking({ env: {} })
  : rowCacheLib.startReadTracking({ reviewTextsDir: process.env.REBUILD_REVIEW_TEXTS_DIR || require('path').join(__dirname, '../data/review-texts') });
const rebuildStartedAt = Date.now();
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { hasExcerpt: hasAnyExcerpt, getExcerpts } = require('./lib/excerpt-fields');
const { parseVerdictTierId, verdictAppliesToSource } = require('./lib/score-tiers');
const { constrainStarVerdict, ratingForVerdict } = require('./lib/ensemble-verdict-star-band');
const { dropWrongProductionProvenance } = require('./lib/wrongproduction-provenance');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getOutletDisplayName, normalizeOutlet: normalizeOutletCanonical, normalizeCritic: normalizeCriticCanonical, generateReviewFilename, isJunkOutlet, loadCriticRegistry, outletOwnsUrlDomain, reviewSlugNamesDifferentShow } = require('./lib/review-normalization');
const { findGluedBylineTwins } = require('./lib/glued-byline-twin'); // BRO-5104
const { decideUnknownTwinUrlCarry, decideDuplicateTwinUrlCarry, decidePlaceholderBylineTwin, decideSameArticleNamedTwin, textsShareVerbatimPassage, SAME_ARTICLE_MIN_COVERAGE } = require('./lib/review-text-identity');
const { BLOCKLIST_FILENAME } = require('./lib/poller-blocklist');
const { parseAgreeingConflictedReview } = require('./lib/conflict-markers');
// Pre-pass readers (sort metadata, dup-cycle siblings) must see the same
// record the main loop keeps for a conflict-marked file, or the dedup
// tie-break ranks it from defaults and can still drop it (review, 2026-09-25).
function parseReviewFileText(raw) {
  try { return JSON.parse(raw); } catch (e) {
    const resolved = parseAgreeingConflictedReview(raw);
    if (resolved) return resolved.data;
    throw e;
  }
}
const { decodeHtmlEntities } = require('./lib/text-cleaning');
const { groundLlmQuote, isShiftedText } = require('./lib/llm-quote-grounding');
const { createFingerprintMemo } = require('./lib/fingerprint-memo');
const { resolveRelativeReviewUrl, reverseCrossMarketExclusion } = require('./lib/recovery-exclusions');
const { buildOutletRegionMap, buildRegisteredOutletIds, evaluateForwardCrossMarketGuard, evaluateReverseLondonCrossMarketGuard, evaluateUrlPathCrossMarketGuard, urlPathOppositeMarketIndicator, urlPathGuardTreatsShowAsUk, evaluateLateDualMarketUkOnBroadway, outletIsUkSideSelfHealRegion, UK_MARKET_REGIONS, outletIsUkMarketRegion, buildCrossMarketCriticIndex, findSiblingInOtherMarket, classifyDualMarketNullUrl, outletRegionExplicitlyNotLondon } = require('./lib/cross-market-guard');
const { computeContentFingerprint } = require('./lib/content-quality');
const { textMentionsShowTitle } = require('./lib/show-title-variants');
const { classifyTierWriteBack, applyTierResultInMemory } = require('./lib/content-tier-reason-sync');
const { shouldDeferCvWrongShow, isCvVerdictFromPartialWindow, contentHash: cvContentHash } = require('./lib/content-verifier');
const { classifyIncompleteReason } = require('./lib/incomplete-reason');
const { mergeUniqueReviewFields, isExclusionFlagged } = require('./lib/merge-review-fields');
const { runOutletMismatchCleanup, renameAndRepoint, makeDirIO } = require('./lib/outlet-mismatch-heal');
const { LETTER_GRADES, BUCKET_SCORES, THUMB_SCORES } = require('./lib/score-extractors');
const { parseStarRating, parseLetterGrade, parseOriginalScore, LETTER_GRADE_OUTLETS } = require('./lib/score-parsers');
const { excerptMentionsWrongShow, isTourReviewExcerpt, tourContextForShow, isFilmTvReview, excerptMentionsFormerCast } = require('./lib/excerpt-validation');
const {
  shouldRejectAsReservation, isInternalNote, hasCopyrightChrome, stripPageNotices, stripLeadingChrome, isPromoTeaser,
  hasListingChrome, stripListingPrelude, stripLeadingCredits, isTagCloudExcerpt, isMidWordTruncation,
  isContiguousInSource, snapToSourceSpan, isExcerptAnchoredInSource, isTrustedContiguitySource, startsWithPageChrome,
  phraseContradictsScore, EXCERPT_SOURCE_RANK, RAW_SOURCE_RANK, pickExcerptCandidate,
  isClippedAggregatorBlurb, startsAsFragment, stripLeadingParenAside, stripCaptionChrome, PAREN_ASIDE_START_RE,
  combinedColumnQuoteLacksOwnShow, quoteFromOtherShowPassage, hasBodyFurniture,
  extendThroughPayoff, isSetupSentence, stopsMidSentence, MAX_QUOTE_LENGTH,
  REVIEW_SENTENCE_SPLIT_RE, repairAbbreviationCut,
} = require('./lib/pull-quote-guards');
const { isRefusedQuote } = require('./lib/pull-quote-show-check'); // BRO-10401
const { quoteContradictsVerdict } = require('./lib/quote-direction'); // BRO-10473
const { isTrailerOnlyTruncation, isKnownTrailerComplete, trailerSafeBody, PAYWALL_PROMPT_TAIL_RE } = require('./lib/trailer-signatures');
const { emitStage, readTrackedShowIds, readPendingTerminalShowIds, selectTerminalShowIds, createExcludedStageEmitter, createHeldStageEmitter, SHOW_HELD_REASONS, isHeldBeforeOpeningNight } = require('./lib/stage-latency');
const emitExcludedStage = createExcludedStageEmitter();
const emitHeldStage = createHeldStageEmitter();
let _heldTrackedShows = null; // lazy: readTrackedShowIds() once per run, only if a held show is seen
const { buildMultiProdDirectorGuard, inheritPriorRunReviews, findPriorRunSiblings, supersededPriorRunReviews, preWindowExemptPriorRuns } = require('./lib/prior-run-sibling');
const { inheritUrlFromDuplicateLosers } = require('./lib/duplicate-fold-url');
const { siblingRatingForClamp } = require('./lib/sibling-rating-inherit');
const { detectBandFromReviewFile } = require('./lib/star-reliability');
const { displayedOriginalRating } = require('./lib/displayed-original-rating');
const { regionalVenueMismatch } = require('./lib/regional-venue-mismatch');
const { isNycRoundupExcerptOnLocalShow } = require('./lib/regional-roundup-excerpt-guard');
const { otherFitsReviewYearBetter, showRunYears } = require('./lib/url-cross-production');
const { humanClearsWrongProduction, shouldPromoteViaStaleCvReasonFallback, decideEarlyFileExclusion, isRoundupUrl, isLikelyStaleRoundupFlag, isLikelyStaleSuspectedMisattribution, getCriticRegistry, isVenueMismatch, shouldSkipWrongProductionAudit, shouldSkipCrossShowUrlFlag, multiShowSplitGroup, isMultiShowSplitSibling, shouldSkipRoundupAudit, isRoundupPageAsReview, isQuotingRoundupHostUrl, cvBlocksUkWrongProductionAutoClear, buildShowKeywordSet, findShowKeywordInText, checkLlmVerificationAgainstKeywords, pickRerouteTarget, buildMultiProdYearGuard, isIncludableForRebuild, hasIncludableSyndicationPrimary, isRejectedByReasonExclusion, isFullTextWrongAuthorActive, isRejectedAtExclusion, isRegistrationWallStubExclusion, duplicateOfInheritedFlag, duplicateOfRefIsCopy, hasStrongDifferentShowSignal, hasHighConfidenceLlmScore, canonicalizeUrlForDedup, areSameCriticFuzzy, isStaleCvPromotedWrongProduction, isStaleCvPromotedWrongShow, isStaleCvPromotedNonReview, isMisFamilyCvPromotedWrongShow, isStaleGenericHomepageWrongShow, isStaleBulkTitleWrongShow, computeCvIsStale, applyVenueClassificationCarveout, cvWrongProductionIsVenueCarveout, isVenueCarveoutPersistedWrongProduction, isOwnCastEvidencePersistedWrongProduction, isEnsembleCategoryQuibbleRejection, isReviewWithinOwnProductionWindow, isPrematureReviewForUnopenedShow, isNonReviewDemotedByFreshCV, isReviewContentTrustworthy, cvFlagVetoedInWindow, soloVerdictHeld, isNamedNonReviewUrlRecord, isRefusedSubmissionUrlRecord, isCancelledBeforeOpeningShow, isUnverifiableWebSearchRow, isPreviewFirstLookPiece, isCombinedReviewOfOtherMemberOnly, isBodylessAggregatorScoreUncorroborated, cvNonReviewHumanCleared, cvWrongArticleFamily, cvArticleTypeNonReview, cvArticleTypeVerdictIsPartialWindow, cvWrongArticlePromotion, wrongShowCleared, wrongShowExplicitlyCleared, evaluateLateDateGuard, evaluateUrlYearGuard, evaluateDirectorGuard } = require('./lib/review-guards');
const { venueQuestionSettled } = require('./lib/live-wrong-production-settlement'); // BRO-9400
const { urlYearsExcludingTitle, urlYearFarFromShow, urlYearNoteIsShowTitleYear } = require('./lib/show-title-years');
const { ownShowTextEvidence } = require('./lib/own-show-text-evidence');
const { cvWrongProductionPromotion } = require('./lib/cv-wrongproduction-promotion'); // BRO-7894
const { canonicalizeCritic } = require('./lib/critic-canonicalization');
const { isSoft404Body } = require('./lib/soft-404-body');
const { shouldFillDefaultCritic, needsDefaultCriticFill, publishedCritic } = require('./lib/critic-fill-rules');
const { extractBylineFromText, otherNamedCriticAtOutlet, printedBylineOverride } = require('./lib/byline-from-text');
const { isPlaceholderByline } = require('./lib/placeholder-byline');
const { isBylineAttestedInText } = require('./lib/byline-attestation');
const { startsInsideQuotationShipped } = require('./lib/pull-quote-starts-inside-quotation');
const { repairStrayOpeningQuotes, normalizeThumb, normalizePublishDate, fixMojibake, fixMissingPeriods, isJunkExcerpt, isGenericQuote, trimToCompleteSentence, normalizeQuoteWrapping, cleanExcerpt, truncateAtSentenceBoundary, isOverlongExcerpt, hardCutExcerpt, isContentVerificationActive, getBestScore: _getBestScoreCore, scoreToBucket, scoreToThumb, extractDateFromUrl, compareFilesForDedupPriority, applyScoreRelevantMigrations, SCORE_SOURCE_LABELS } = require('./lib/rebuild-helpers');
const { normalizeCriticName } = require('./lib/byline-normalization');
const { recoverDisplayBylinesForShow, resolveCriticName, nameFromPlaceholderSlug } = require('./lib/byline-recovery');
const { canonicalReviewUrl } = require('./lib/review-url-clusters'); // BRO-9049
const { displayCriticName, isPlaceholderCritic } = require('./lib/critic-display-name');
const { mergeManualEntries, loadManualEntryBaseline, manualEntryKey } = require('./lib/manual-entry-merge');
const { isStaleScoreInput, markRescoreNeeded, queueRescoreForCvPartialWindow } = require('./lib/rescore-flagging');
const { isLondonMarket, isUkOutletUrl, isBroadwayCategory } = require('./lib/venue-classification');
const { isValidBroadwayCopy, shouldClearStaleObTransfer } = require('./lib/ob-transfer-guard');
const { isLongRunningProduction, preOpeningPassScope } = require('./lib/long-runner-registry');
const { isBlockedReviewRecord } = require('./lib/domain-filters');
const { explainOutletDomainMismatch, classifyOutletHostMismatch } = require('./lib/outlet-domain-validation');
const { cascadeClearDuplicateRefs } = require('./lib/cascade-clear-duplicate-refs');
const { dedupeByReviewKey, dedupeBySameUrl, loadSameUrlBaseline } = require('./lib/final-key-dedup');
const { parseDate, maxPlausibleYear } = require('./lib/date-utils');
const {
  shouldAutoClearWrongProduction,
  shouldAutoClearWrongShow,
  shouldAutoClearWrongProductionUrlYear,
  hasEnsembleConsensus,
  isTextStaleRelativeToUrlRewrite,
  shouldAutoClearWrongShowUkUrl,
  isWithinPriorRun,
  isWithinOptOutPriorRun,
  isWithinTourLeg,
  shouldAutoClearWrongProductionPriorRun,
  shouldAutoClearWrongProductionTourLeg,
  isAdjudicatedTourVerdict,
  supersedeAdjudicatedTourVerdict,
  shouldAutoClearDatelessRevival,
  shouldAutoClearCollectedBeforePreviews,
  shouldAutoClearStaleDateGuard,
  isDatedGuardNote,
  shouldAutoClearAnticipatoryGrace,
  restoreParkedFullText,
  hasLiveWrongProductionVerdict,
  shouldAutoClearWrongProductionUkDualMarket,
  isStructuralWrongProductionNote,
  shouldAutoClearStaleLondonOutletCrossMarket,
  isInOwnWindowByDateOrUrlYear,
  isWrongProductionHeld,
  isDateOnlyAutoReason,
} = require('./lib/wrong-production-autoclear');
const { isAnticipatoryPreviewPost } = require('./lib/content-filters');
const { evaluateRepublishedReview, humanFlagOutranksScriptClear, republishGuardOpen } = require('./lib/run-contamination');
const { detectPriorRunRepublish, shouldReleasePriorRunRepublish } = require('./lib/prior-run-republish-guard');
const { detectOtherProductionUrl, shouldReleaseOtherProductionUrl, OTHER_PRODUCTION_URL_REASON } = require('./lib/other-production-signal');
const { shouldFlagWrongCityHub, shouldReleaseWrongCityHub, WRONG_CITY_HUB_REASON } = require('./lib/bww-hub-city'); // BRO-8473
const { resolveBackfillPublishDate, resolveGuardReviewDate } = require('./lib/backfill-publish-date');
const { COLLECTED_BEFORE_PREVIEWS_REASON, COLLECTED_BEFORE_PREVIEWS_NOTE_PREFIX, shouldFlagCollectedBeforePreviews } = require('./lib/collected-before-previews');
const { guardPublishDate, evaluateDatelessRevivalGuard, earliestShowDate, evaluateDateGuard, evaluatePreWindowInclusion, PRE_WINDOW_DAYS } = require('./lib/date-guard');
const { rebuildPreWindowHold } = require('./lib/date-guard-hold');
const { isAwaitingUrlCorrectionRefetch, shouldWithholdStaleExclusionFlag } = require('./lib/stale-flag-after-url-correction');
const { safeWriteReview, writeReviewOrThrow, invalidateWrongProductionAutoClear, invalidateWrongShowAutoClear, retractScriptWrongProductionClear } = require('./lib/review-write-guard');
const { KNOWN_SYNDICATION_PAIRS, getSyndicationPrimaries, getSyndicationPrimariesInDir, isBylinelessPortalOutlet, bylinelessPortalPrimaryFiles, hasLiveBylinelessPortalPrimary, hasLiveSyndicationPrimary, hasFullerSecondary, isSyndicatedDuplicateActive } = require('./lib/syndication-pairs');
const { checkExcerptDuplicate } = require('./lib/excerpt-fingerprint-dedup');
const { isTrByline, checkTheatreRecordDuplicate } = require('./lib/tr-review-identity');
const { createClaimLedger, primaryFilesFor, unknownOutletShadowTargets, orderWithCopies, copyOriginals, originalIsGone, originalsToWaitFor, syndicationShieldDecision, shadowShieldDecision } = require('./lib/dedup-survivor');
const { logExclusion: _sharedLogExclusion } = require('./lib/exclusion-logger');
const { writeShowExclusionsFile, writeDailyExclusionTotals } = require('./lib/rebuild-exclusion-audit');
const { isRebuildPaused, readRebuildPause, REBUILD_PAUSE_PATH } = require('./lib/rebuild-pause');
const { listShowDirs } = require('./lib/list-show-dirs');
const { duplicateOfExclusion, duplicateTextOfDecision } = require('./lib/duplicate-of-exclusion');
const { isJointCombinedCopy } = require('./lib/joint-combined-copy');
const { cycleTiebreakFor } = require('./lib/duplicate-cycle');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { evaluateReviewCountRegression, isRunningInCI, WARN_THRESHOLD_PCT, LOCAL_HARD_BLOCK_PCT } = require('./lib/regression-guard');

const USAGE = `rebuild-all-reviews.js — rebuild reviews.json from data/review-texts.

Usage:
  node scripts/rebuild-all-reviews.js                 rebuild + write reviews.json
  node scripts/rebuild-all-reviews.js --ignore-pause   bypass an opening-night rebuild-pause tombstone
  node scripts/rebuild-all-reviews.js --force-write    suppress the >2% review-count regression guard
  node scripts/rebuild-all-reviews.js --verbose        run cross-show dry-run diagnostics and log hedge deferrals
  node scripts/rebuild-all-reviews.js --help, -h       print this usage and exit — no reads/writes

  REBUILD_ROW_CACHE=write   full rebuild that also saves each show's built rows to .cache/rebuild-row-cache.json
  REBUILD_ROW_CACHE=on      replay unchanged shows from that cache, rebuild only shows whose inputs changed
                            (BRO-8503; output is identical to a full rebuild; off by default, ignored with --show=)

WARNING: this script has no main() wrapper — the whole rebuild pipeline (shows.json
read, review-texts walk, reviews.json write) is top-level module code, so --help
MUST be checked before any of it runs (see task #498 / memory/feedback_local_rebuild_stale_clone_hazard.md).
`;

// --help/-h checked BEFORE any of the "Main execution" pipeline below —
// no shows.json/review-texts read, no reviews.json write (cousin of
// #260/#263/#264/#266, this script's own bug per task #498's evidence).
//
// (The --help check itself is below the #483 helper — a function declaration
// and a zeroed counter, no reads or writes.)

// #483: every guard below that PERSISTS an exclusion flag consults this first.
// A record mid-URL-correction (breadcrumb present, body not yet refetched)
// carries nothing that describes its CURRENT url — publishDate, outlet region
// and contentVerification all still describe the OLD article — so a flag
// derived from any of them is stale by construction, and re-creates exactly
// the state audit-stale-flag-after-url-correction.js --gate fails on.
//
// This is NOT an inclusion decision: each call site keeps its logExclusion +
// return untouched, so the review stays out of this rebuild either way. Only
// the PERSISTENT on-disk flag is withheld, until the refetched body arrives
// and the guards can judge the real article.
//
// Measured 2026-08-14 against a full sandboxed corpus (drain to 0 -> run this
// script -> re-gate): 34 files came back across six sites. The 2026-08-13 fix
// (02276ec0b3f) guarded only the two inline date guards at ~line 1415 — the
// six sites below were never covered, which is why the gate went red again
// hours after that fix landed.
let awaitingRefetchFlagSkipped = 0;
// BRO-4807: opening-night lane reviews (provenance + productionVerified:"aggregator") are never flagged by a
// corpus guard; laneBypasses is the one predicate (trust-model.js), this only supplies the show's openingDate.
function laneHolds(d, guard) {
  const show = d && showById[d.showId];
  return laneBypasses(d, guard, show || {});
}
function skipStaleFlagWrite(d) {
  if (laneHolds(d, 'wrongProduction')) return true;
  // shouldWithholdStaleExclusionFlag, NOT the bare isAwaitingUrlCorrectionRefetch:
  // the bare predicate omits the manual-clear check the gate applies, so keying
  // on it would withhold flags the gate never objected to.
  if (!shouldWithholdStaleExclusionFlag(d)) return false;
  awaitingRefetchFlagSkipped++;
  return true;
}

if (hasHelpFlag(process.argv.slice(2))) {
  console.log(USAGE);
  process.exit(0);
}

// Authoritative NYT Critic's Pick set — union of two sources:
//   1. data/nyt-critics-picks.json — scraped from nytimes.com/spotlight/theater-critics-picks
//      (covers ~100 most recent picks, back to ~April 2024)
//   2. data/designations.json → nyt_critics_pick — human-verified historical picks
//      (Hamilton, Hadestown, Lion King, etc. that fell off the spotlight window)
// A review is designated only if its URL is in this set. Both are URL-keyed; we
// look up the designations.json entries by finding the show's NYT review URL.
function canonicalPickUrl(u) {
  if (!u) return '';
  try {
    const url = new URL(u);
    // Strip query strings and trailing slashes so ?searchResultPosition=1,
    // ?ref=theater, #:~:text=... etc. don't hide matches.
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return u;
  }
}
// BRO-7766: NYT pick membership is a per-show row-cache lookup (rebuild-hot-input-lookups.js). The set is
// built untracked: nyt-critics-picks.json is rewritten by most CI runs, and its whole-file hash in the
// manifest threw every cached show away. Each show records its answer, which also covers designations.json
// and the manual-pick review files read while building the set.
// BRO-7598 (cousin of BRO-7523): built on first use, not at import. It walks
// data/review-texts for every manual NYT pick, so building it above the
// require.main guard made every importer (tests, helpers) read the corpus.
const hotInputs = require('./lib/rebuild-hot-input-lookups');
hotInputs.setNytPickSource(buildNytCriticsPickUrls);
function buildNytCriticsPickUrls() {
  const set = new Set();
  try {
    const picksData = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'nyt-critics-picks.json'), 'utf8'));
    for (const u of (picksData.urls || [])) set.add(canonicalPickUrl(u));
  } catch (e) {
    console.warn('[nyt-critics-picks] Could not load data/nyt-critics-picks.json:', e.message);
  }
  try {
    const designations = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'designations.json'), 'utf8'));
    const manualPicks = designations.nyt_critics_pick || {};
    for (const [showId, entry] of Object.entries(manualPicks)) {
      // Only trust entries explicitly marked as Critics_Pick — some entries
      // track non-picks (e.g. "Critic's Notebook" pieces with designation: null).
      if (entry?.designation !== 'Critics_Pick') continue;
      const showDir = path.join(__dirname, '..', 'data', 'review-texts', showId);
      if (!fs.existsSync(showDir)) continue;
      // Match the specific critic recorded in designations.json — avoids
      // picking up misfiled old NYT reviews in the same show directory
      // (e.g. mamma-mia-2025 also has the 2001 Brantley review on file).
      const criticSlug = (entry.critic || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      for (const f of fs.readdirSync(showDir)) {
        if (!f.startsWith('nytimes--')) continue;
        // If we know the critic, require the filename to match. Files are
        // generated as `nytimes--<slug>.json`; allow partial match to tolerate
        // slight slug variants (last-name-only, hyphenation).
        if (criticSlug && !f.toLowerCase().includes(criticSlug)) {
          // Fall back to last-name match
          const lastName = criticSlug.split('-').pop();
          if (lastName && !f.toLowerCase().includes(lastName)) continue;
        }
        try {
          const r = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
          // Skip misfiled reviews known to be wrong production.
          if (r.wrongProduction === true || r.contentVerification?.wrongProduction === true) continue;
          if (r.url) set.add(canonicalPickUrl(r.url));
        } catch { /* skip unreadable */ }
      }
    }
  } catch (e) {
    console.warn('[nyt-critics-picks] Could not load data/designations.json:', e.message);
  }
  return set;
}

// Load outlet registry for cross-market guard
const outletRegistry = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'outlet-registry.json'), 'utf8'));
const outletRegionMap = buildOutletRegionMap(outletRegistry);  // outletId -> region (e.g., 'london')
// canonicalOutletId (alias -> registry key) + a per-file evidence collector for the
// outlet-region backfill (BRO-133). Populated from EVERY review file the per-file loop
// touches below — including ones that get excluded (cross-market, dedup, wrongProduction,
// etc.) — not just the final included set. An outlet whose reviews are currently excluded
// (the exact bug this backfill fixes) would otherwise never accumulate the category
// evidence needed to backfill its own region: allReviews (the included-only set) can't
// prove an outlet's market when that outlet's only reviews are the ones being excluded.
const { canonicalOutletId: OUTLET_CANONICAL_ID_MAP, internationalTradeOutlets } = require('./lib/outlet-region-map').buildOutletMaps(outletRegistry);
const outletShowCategoriesRaw = {};
// outlet id -> { london: Set<showId>, nyc: Set<showId> } for retracting a london
// stamp the outlet's own reviews contradict (BRO-5896, retractContradictedOutletRegions).
const outletMarketShowsRaw = {};
const { regionEvidenceMarket } = require('./lib/outlet-region-map');
// All registered outlet ids + aliases (lowercased) — lets the cross-market guard
// distinguish "registered but region-less" (US nationals; keep flagging) from
// "not in the registry at all" (brand-new outlet; bootstrap exemption, task #817).
const REGISTERED_OUTLET_IDS = buildRegisteredOutletIds(outletRegistry);
// Outlets that genuinely cover BOTH Broadway and West End markets.
// Derived from `isDualMarket: true` in outlet-registry.json — single source of truth.
// Used by the REVERSE guard (London→Broadway), so only truly dual-market outlets belong here.
const DUAL_MARKET_OUTLETS = new Set();
for (const [id, info] of Object.entries(outletRegistry.outlets || {})) {
  if (info.isDualMarket) {
    DUAL_MARKET_OUTLETS.add(id);
    if (info.aliases) {
      for (const alias of info.aliases) DUAL_MARKET_OUTLETS.add(alias.toLowerCase());
    }
  }
}

// Load critic registry for resolving "unknown" outlet reviews
const criticRegistry = loadCriticRegistry();
const { criticAffiliation } = require('./lib/critic-registry-reads');
// BRO-9044: the registry says this person writes for this outlet (tracked lookup, counts excluded).
function registryAttestsCriticAtOutlet(name, outletId) {
  if (!criticRegistry) return false;
  const slug = normalizeCriticCanonical(name || '');
  const e = slug && criticAffiliation(slug);
  if (!e) return false;
  const o = String(outletId || '').toLowerCase();
  return e.primaryOutlet === o || (Array.isArray(e.knownOutlets) && e.knownOutlets.includes(o));
}

// Human review queue — flagged items written to data/audit/needs-human-review.json
const humanReviewQueue = [];

// Exclusion logging: routes through shared lib (scripts/lib/exclusion-logger.js).
// Exclusions always write to data/audit/exclusions-YYYY-MM-DD.jsonl and emit a
// [EXCLUSION] line on stdout for CI grep. REBUILD_VERBOSE no longer required.
//
// BRO-925: every PER-FILE call here (a real `file`, not the "-" sentinel)
// ALSO buffers into stats.byShow[showId].exclusions, flushed to a per-show
// data/audit/rebuild-exclusions-{showId}.json after the showDirs.forEach loop
// below. The daily JSONL is the event-by-event log; this is the same events
// grouped by show, so "what got excluded for show X" doesn't require grepping
// it. Whole-show skips that fire BEFORE any file is ever read (file === '-':
// skippedOrphanDirs, skippedPreviewsShows, skippedUpcomingShows) are excluded
// from the buffer — they aren't a file silently dropped mid-pipeline (the
// failure mode this ticket targets), and including them would create a
// rebuild-exclusions-{showId}.json for every previews/upcoming show on every
// run, defeating the "only shows worth looking at" point of the file.
// Set once the row cache exists and is enabled (BRO-8503); null means call exclusionSideEffects directly.
let rowCacheEffect = null;
const scalarFields = (o) => { const out = {}; for (const [k, v] of Object.entries(o)) if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) if (k !== 'fullText') out[k] = v; return out; };

/** The parts of logExclusion that leave the process: daily JSONL + [EXCLUSION] stdout, held / excluded stage events. */
function exclusionSideEffects(statKey, showId, file, details, data) {
  _sharedLogExclusion({
    script: 'rebuild-all-reviews',
    showId: showId || 'unknown',
    file: file || '-',
    reason: statKey,
    details,
  });
  // BRO-5427: a recent review rebuild rejects as not-a-review-of-this-show gets a
  // per-review 'excluded' terminal, so the opening-night SLA stops paging it as stuck.
  // BRO-5480: a tracked show skipped wholesale as not yet open gets a
  // show-level 'held' line, so its pre-opening finds do not page as stuck.
  // Only until opening NIGHT (BRO-9604): the status flips some hours into opening
  // day, and a show still marked 'previews' that evening is the stall the SLA must catch.
  const heldShow = showById[showId] || {};
  if ((!file || file === '-') && SHOW_HELD_REASONS.has(statKey) && showId
      && isHeldBeforeOpeningNight(statKey, heldShow.openingDate, heldShow.category)) {
    if (!_heldTrackedShows) { try { _heldTrackedShows = readTrackedShowIds(); } catch { _heldTrackedShows = new Set(); } }
    if (_heldTrackedShows.has(showId)) emitHeldStage(showId, statKey);
  }
  if (data && data.url && data.outletId) {
    emitExcludedStage(showId || 'unknown', statKey, data,
      `${data.outletId}:${normalizeCriticCanonical(data.criticName || data.critic || 'unknown')}:${data.url}`);
  }
}

function logExclusion(statKey, showId, file, data, extra) {
  const key = showId || 'unknown';
  const details = {
    url: (data && data.url) || undefined,
    outletId: (data && (data.outletId || data.outlet)) || undefined,
    criticName: (data && (data.criticName || data.critic)) || undefined,
    publishDate: (data && data.publishDate) || undefined,
    ...(extra || {}),
  };
  // BRO-8503: with the row cache on, these writes go through it so a replayed show repeats them.
  if (rowCacheEffect) rowCacheEffect('exclusion', [statKey, showId, file, details, data ? scalarFields(data) : null]);
  else exclusionSideEffects(statKey, showId, file, details, data);
  if (file && file !== '-') {
    if (!stats.byShow[key]) stats.byShow[key] = { files: 0, reviews: 0, skipped: 0, exclusions: [] };
    if (!stats.byShow[key].exclusions) stats.byShow[key].exclusions = [];
    stats.byShow[key].exclusions.push({ file, reason: statKey, evidence: details });
  }
}

// normalizeThumb, normalizePublishDate — imported from ./lib/rebuild-helpers

function flagForHumanReview(data, reason, detail) {
  humanReviewQueue.push({
    showId: data.showId,
    outletId: data.outletId || data.outlet,
    criticName: data.criticName || null,
    reason,
    detail,
    llmScore: data.llmScore?.score || null,
    llmBucket: data.llmScore?.bucket || null,
    llmConfidence: data.llmScore?.confidence || null,
    dtliThumb: data.dtliThumb || null,
    bwwThumb: data.bwwThumb || null,
    bwwScore: data.bwwScore ?? null,
    flaggedAt: new Date().toISOString()
  });
}

// EXPLICIT RATING EXTRACTION removed — now handled at collection time
// by LLM extraction (scripts/lib/llm-score-extractor.js).
// Rebuild only consumes pre-stored originalScore via parseOriginalScore().

// Paths
// REBUILD_REVIEW_TEXTS_DIR (tests only, with --show= diagnostic mode): read a
// fixture tree instead of data/review-texts. Same convention as
// REBUILD_EXCLUSION_AUDIT_DIR. BRO-5901's end-to-end test uses it.
const reviewTextsDir = process.env.REBUILD_REVIEW_TEXTS_DIR || path.join(__dirname, '../data/review-texts');

// BRO-5398: the one "is this byline a placeholder?" test shared by the dedup sort
// and the placeholder-twin dedup, fed exactly what the emit-time displayCriticName
// call gets (canonical outlet id + registry entry with id, normalized name), so
// the three places can never disagree about the same file.
function isPlaceholderBylineFor(rawCritic, outletIdOrName) {
  if (!rawCritic) return false;
  const oid = normalizeOutletCanonical(outletIdOrName);
  const entry = outletRegistry.outlets[oid];
  return isPlaceholderCritic(normalizeCriticName(rawCritic), getOutletDisplayName(oid) || outletIdOrName, entry ? { id: oid, ...entry } : undefined);
}
const reviewsJsonPath = path.join(__dirname, '../data/reviews.json');

// BRO-7296: build-time hold for verifier-flagged wrong-production reviews. Grandfather set = rows already
// live in the previous reviews.json, read once before anything rewrites it. Missing/unreadable file => gate
// off (fail open, loud). CV_WP_BUILD_GATE=off disables; =advisory logs would-be holds without excluding.
const cvWpBuildGate = require('./lib/cv-wrongproduction-build-gate');
// Same normalisers the row writer uses, so a live row and its review-texts file produce the same key.
const cvWpNorm = () => ({ url: (u) => (u ? normalizeUrlForDedup(u) : ''), outlet: (o) => (o ? normalizeOutletCanonical(o) : ''), critic: (c) => (c ? normalizeCriticName(c) : '') });

// --show=<id>: scope this run to one show and print its per-file exclusion
// reasons, then exit before any AGGREGATE write (reviews.json, watermark,
// registry, etc). This is the diagnostic command review-count-match.check.js
// has documented since it was written (`rebuild-all-reviews.js --show=ID
// --verbose | grep EXCLUSION`) — the flag didn't actually exist (task #1846),
// so that documented remediation command has never worked.
// NOTE: the target show's own review-text files still get the same
// normalization writes a full rebuild always performs (stale --unknown
// rename/merge, contentVerification promotion, designation correction) —
// those are pre-existing, idempotent, single-show-scoped side effects, not
// something this flag disables. Only the cross-show aggregate outputs are
// skipped.
const SHOW_FILTER_ARG = process.argv.find(a => a.startsWith('--show='));
if (SHOW_FILTER_ARG && SHOW_FILTER_ARG.slice('--show='.length).length === 0) {
  // Ship-check finding (Codex, task #1846): a bare `--show=` (id omitted —
  // typo'd trailing arg, copy-paste truncation) must never silently fall
  // through to an unscoped full rebuild that writes the real reviews.json.
  console.error('❌ --show= requires a show id (e.g. --show=some-show-2026). Refusing to run an unscoped rebuild.');
  process.exit(1);
}
const SHOW_FILTER = SHOW_FILTER_ARG ? SHOW_FILTER_ARG.slice('--show='.length) : null;

// decodeHtmlEntities imported from ./lib/text-cleaning

// fixMojibake, fixMissingPeriods — imported from ./lib/rebuild-helpers

// isJunkExcerpt — imported from ./lib/rebuild-helpers

// cleanExcerpt — imported from ./lib/rebuild-helpers

/**
 * Extract a good opening excerpt from full review text
 */
function extractExcerptFromFullText(fullText, showTitle) {
  if (!fullText || fullText.length < 200) return null;

  // Pre-process: strip leading page-chrome lines (Review:/By/Photo/Credit/
  // venue/date/just-name) BEFORE the existing line-by-line strip and sentence
  // scoring. The existing strip didn't handle "Review: <Title>" prefixes or
  // standalone venue lines ("Palace Theatre"), so chrome leaked into the
  // fallback "first substantive sentences" path. Lost Boys 2026-04-26 Exeunt.
  // stripLeadingChrome bails (returns null) if it would skip >70% of text;
  // in that case keep the original.
  const chromeStripped = stripLeadingChrome(fullText, { maxLen: fullText.length });
  // Then drop a one-line listing/credits prelude, which the line-based strip
  // above cannot see. British Theatre Guide leads every review with
  // "<credits> @<venue> <run dates> Listing details and ticket info..." on a
  // single line; it shipped as the Tao of Glass pull quote (owner report
  // 2026-08-01). No-op when the boilerplate terminator is absent.
  let text = fixMissingPeriods(fixMojibake(
    stripLeadingCredits(decodeHtmlEntities(stripListingPrelude(chromeStripped || fullText)), { showTitle })
  ));

  // Strip control characters (U+0080–U+009F range)
  text = text.replace(/[\u0080-\u009F]/g, '');

  // Strip leading star ratings (★★★★☆, ⭐⭐⭐, etc.)
  text = text.replace(/^[\s★☆⭐✩✪❤]+/, '');

  // Strip NYSR-style star-rating subtitles: cast list + show description tagline before the review body
  // Pattern: "Name, Name, Name, and [Name(s)] [verb] this [description]... circa YEAR."
  // These appear right after star ratings and run into the review text without clear separation
  text = text.replace(/^[A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z]+(?:,\s+[A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z]+){2,}[^.]*\b(?:cast|musical|new|spark|star|exceptional)\b[^.]*\.\s*/i, '');

  // Strip leading metadata/boilerplate lines before the actual review
  // Split on newlines first to skip header junk
  const lines = text.split(/\n+/).map(l => l.trim()).filter(l => l.length > 0);
  let startIdx = 0;
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    const line = lines[i];
    // Skip: dates, bylines, categories, photo credits, "Theater review", metadata
    if (/^(By|Photo|Posted in|Author:|Date:|Published|Reviews?\s+['\u2018\u2019"\u201c\u201d]|Theater review|Read our review|Category:|Tags:)/i.test(line)) { startIdx = i + 1; continue; }
    if (/^(Broadway|Off-Broadway|Theater Reviews?|Musical|Play)\s*[,|]/i.test(line)) { startIdx = i + 1; continue; }
    // Skip navigation skip links, newspaper mottos, quiz widgets, WaPo boilerplate
    if (/^Skip to (content|main)/i.test(line)) { startIdx = i + 1; continue; }
    if (/^Democracy Dies/i.test(line)) { startIdx = i + 1; continue; }
    if (/^Q:\s/i.test(line)) { startIdx = i + 1; continue; }
    if (/^This article was published more than/i.test(line)) { startIdx = i + 1; continue; }
    if (/^Listen\s*\d+\s*min/i.test(line)) { startIdx = i + 1; continue; }
    if (/^Posted on\s+\w+\s+\d/i.test(line)) { startIdx = i + 1; continue; }
    if (/^No Comment\b/i.test(line)) { startIdx = i + 1; continue; }
    if (/^Review by\s+[A-Z]/i.test(line)) { startIdx = i + 1; continue; }
    if (/^\d{1,2}:\d{2}\s*(AM|PM)/i.test(line)) { startIdx = i + 1; continue; }
    if (/^\w+\s+\d{1,2},\s+\d{4}/.test(line) && line.length < 50) { startIdx = i + 1; continue; }  // "November 20, 2025"
    if (/^(Leave a Comment|Comments?:?\s*\d)/i.test(line)) { startIdx = i + 1; continue; }
    if (line.length < 15) { startIdx = i + 1; continue; }  // Very short header fragments
    // If line contains "Date:" or "Author:" mid-line, it's metadata
    if (/\bDate:\s*\w+\s+\d/i.test(line) || /\bAuthor:\s*[A-Z]/i.test(line)) { startIdx = i + 1; continue; }
    // Skip article subtitles like "'Title' is a ... (Broadway review)" or "(review)"
    if (/\((?:Broadway |theater |play )?review\)/i.test(line)) { startIdx = i + 1; continue; }
    // Skip lines with "\d+ Comments" (WordPress metadata)
    if (/^\d+\s+Comments?\b/i.test(line)) { startIdx = i + 1; continue; }
    // Skip "Share this:" and similar social media prompts
    if (/^Share (this|on|via)/i.test(line)) { startIdx = i + 1; continue; }
    // Skip photo caption lines (Theatrely format: "Name | Photo: Photographer")
    if (/\|\s*Photo\s*:/i.test(line)) { startIdx = i + 1; continue; }
    // Skip URL-only lines
    if (/^https?:\/\//i.test(line) && line.length < 200) { startIdx = i + 1; continue; }
    // Skip site navigation/branding (Cititour, etc.)
    if (/^NYC Events|Cititour\.com|^(Facebook|Twitter)\s+(Twitter|Facebook)/i.test(line)) { startIdx = i + 1; continue; }
    break;
  }
  text = lines.slice(startIdx).join(' ');

  // Strip navigation/boilerplate prefixes that may be on same line as content
  text = text.replace(/^Skip to (content|main content)\s*/i, '');
  text = text.replace(/^(This article was published more than[^.]*\.\s*)?Democracy Dies in Darkness\s*/i, '');
  text = text.replace(/^Q:\s+[^?]*\?\s*/i, '');
  text = text.replace(/^Posted on\s+\w+\s+\d{1,2},?\s+\d{4}\s*/i, '');
  text = text.replace(/^No Comment\s*(BY\s+[A-Z][^|]*\|\s*)?/i, '');
  text = text.replace(/^Listen\s*\d+\s*min\s*/i, '');
  // Strip WaPo photo captions: "Name as Character in 'Title'. (Photographer)" or "Name in 'Title'. (Photographer)"
  text = text.replace(/^[A-Z][^.]{10,80}\.\s*\([A-Z][a-z]+ [A-Z][a-z]+\)\s*/i, '');
  // Strip "Review by Author NAME —" or "Review by Author" followed by location
  text = text.replace(/^Review by\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s*(?:—\s*)?(?:NEW YORK\s*—?\s*)?/i, '');

  // Strip photo caption + credit at start (Theatrely: "Name | Photo: Photographer Review text...")
  text = text.replace(/^[^|]{0,80}\|\s*Photo\s*:\s*[A-Z][a-z]+(?:\s+(?:and\s+)?[A-Z][a-z]+)*(?:\s+[A-Z][a-z]+)*\s+/i, '');
  text = text.replace(/^[^.!?]*\bPhoto\s+(by|credit|courtesy)\b[^.]*\.\s*/i, '');
  // Strip URLs at start of text
  text = text.replace(/^https?:\/\/\S+\s*/i, '');
  // Strip Cititour site navigation preamble
  text = text.replace(/^NYC Events,?\s+Restaurants,?\s+Music,?\s+&\s+Nightlife\s+/i, '');
  text = text.replace(/^(Facebook\s+)?Twitter\s+X\s+Pinterest\s+Threads\s+Snapchat\s+WhatsApp\s+Message\s+Email\s+/i, '');
  text = text.replace(/^Tickets from \$\d+\s+Buy Tickets\s+/i, '');
  text = text.replace(/^Cititour\.com\s+Review\s+/i, '');

  // Strip concatenated page title + metadata blobs (common on One-Minute Critic, CultureSauce, etc.)
  // Pattern: "Reviews 'Title' <headline> <Author> <Date> <number> <Cast> in "Title"." Photo by X. Share this: By Author <actual review>"
  text = text.replace(/^Reviews?\s+['\u2018\u2019"\u201c\u201d][^'\u2018\u2019"\u201c\u201d]+['\u2018\u2019"\u201c\u201d][^.]*\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b[^.]*\.\s*(?:Photo\s+by\b[^.]*\.\s*)?(?:Share\s+this:[^.]*\.\s*)?(?:By\s+[A-Z][a-z]+\s+[A-Z][a-z]+\s+)?/i, '');

  // Strip "Share this:" / "Share on:" social sharing prompts at start of text
  text = text.replace(/^Share\s+(this|on|via)\s*:\s*/i, '');
  // Strip "By Author Name" byline at start (after other stripping)
  text = text.replace(/^By\s+[A-Z][a-z]+\s+[A-Z][a-z]+\s+/i, '');

  // Strip "Things you buy through our links..." affiliate disclaimers
  text = text.replace(/^Things you buy through our links[^.]*\.\s*/i, '');

  // Strip inline ad injection code (adsbygoogle, googletag, etc.)
  text = text.replace(/\(adsbygoogle\s*=\s*window\.adsbygoogle\s*\|\|\s*\[\]\)\.push\(\{[^}]*\}\);?\s*/g, '');
  text = text.replace(/googletag\.cmd\.push\([^)]*\);?\s*/g, '');

  // Split into sentences
  const sentences = text.split(REVIEW_SENTENCE_SPLIT_RE);

  // Filter to substantive sentences only (skip bylines, photo credits, metadata, junk)
  const substantive = [];
  // Position of each kept sentence in `sentences`, so the cluster builder below
  // joins only sentences that are adjacent in the source. Without it, a short
  // sentence the filter drops ("Musical??", "Even worse.") let its neighbours
  // be spliced together as if consecutive (Vulture, Hole! 2026-12-08).
  const sourcePos = [];
  for (let sentIdx = 0; sentIdx < sentences.length; sentIdx++) {
    const sentence = sentences[sentIdx];
    if (sentence.length < 30) continue;
    // Starts inside someone else's quotation: a closing curly quote before any
    // opening one ("Even worse.” What’s a pair..." from a quoted program note).
    if (/^[^\u201c\u201d]*\u201d/.test(sentence)) continue;
    if (/^By\s+[A-Z]/i.test(sentence)) continue;
    if (/^Photo:/i.test(sentence)) continue;
    if (/^\d{1,2}:\d{2}/i.test(sentence)) continue;
    if (/\b(Published Date|Leave a Comment|Posted in)\b/i.test(sentence)) continue;
    if (/^Read (more|our review|the full)/i.test(sentence)) continue;
    if (/^[★☆⭐✩✪❤\s]{3,}/.test(sentence)) continue;
    if (/^Reviews?\s+['\u2018\u2019"\u201c\u201d]/i.test(sentence)) continue;
    if (/^Share\s+(this|on|via)\b/i.test(sentence)) continue;
    if (/\bPhoto\s+(by|credit|courtesy)\b/i.test(sentence)) continue;
    if (/\|\s*Photo\s*:/i.test(sentence)) continue;
    if (/\bin\s+["\u201c\u201d][^"\u201c\u201d]+["\u201c\u201d]\s*\.\s*$/i.test(sentence) && sentence.length < 120) continue;
    if (/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}\s+\d+\s+/i.test(sentence) && sentence.indexOf('Photo') !== -1) continue;
    if (/^Home\s*[>|]/i.test(sentence)) continue;
    if (/By clicking submit/i.test(sentence)) continue;
    if (/newsletter|sign up for|subscribe to|Get all the top news/i.test(sentence)) continue;
    // Affiliate / reader-funding disclaimers (Evening Standard etc.) that lead many pages
    if (/affiliate commission|purchase through links|journalism is supported by|supported by our readers|we may earn a/i.test(sentence)) continue;
    if (/<a\s+href=/i.test(sentence)) continue;
    if (/^Skip to (content|main)/i.test(sentence)) continue;
    if (/Democracy Dies/i.test(sentence)) continue;
    if (/^Q:\s/i.test(sentence)) continue;
    if (/^Posted on\s+\w+\s+\d/i.test(sentence)) continue;
    if (/^No Comment\b/i.test(sentence)) continue;
    if (/^Listen\s*\d+\s*min/i.test(sentence)) continue;
    if (/^This article was published/i.test(sentence)) continue;
    if (/^[A-Z][a-z]+ [A-Z][a-z]+\s+(as|in|and|stars|is)\s/i.test(sentence) && /\([A-Z][a-z]+ [A-Z][a-z]+\)\s*$/.test(sentence)) continue;
    if (/^[A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z]+,\s+[A-Z][a-z]+/.test(sentence) && /\b(cast|musical|new|spark|star)\b/i.test(sentence) && sentence.length < 200) continue;
    // Skip CMS/navigation junk (USA Today, AP, etc.)
    if (/^(MUSIC|THEATER|ARTS|ENTERTAINMENT)\s*[A-Z]/i.test(sentence) && /Add Topic|Keep Watching|mins ago/i.test(sentence)) continue;
    if (/^NEW YORK\s*[-–—]\s*$/i.test(sentence)) continue;  // Orphaned dateline

    substantive.push(sentence);
    sourcePos.push(sentIdx);
  }

  // Score sentences for evaluative content — critics put opinions in the middle, not the opening
  const evaluativePatterns = /\b(brilliant|stunning|magnificent|masterful|superb|exquisite|riveting|extraordinary|tremendous|dazzling|remarkable|outstanding|phenomenal|triumphant|glorious|mesmerizing|unforgettable|electrifying|breathtaking|enthralling|captivating|compelling|powerful|moving|touching|stirring|soaring|ambitious|accomplished|impressive|enjoyable|entertaining|delightful|charming|witty|clever|smart|sharp|terrific|wonderful|excellent|great|good|solid|fine|decent|satisfying|adequate|mediocre|uneven|mixed|disappointing|lackluster|overwrought|tedious|plodding|uninspired|dull|bland|lifeless|clumsy|awkward|misguided|tiresome|labored|dreary|flat|overwrought|pretentious|bloated|muddled|incoherent|terrible|awful|abysmal|disastrous|dire|painful|insufferable|excels|succeeds|fails|stumbles|falters|shines|soars|triumphs|delivers|struggles|suffers|manages|achieves|misses|works|doesn't work|falls short|rises above|worth seeing|must.see|not to be missed|skip this|avoid|highly recommended)\b/i;

  // Also detect evaluative structure: "is a [adjective] [noun]", "proves to be", comparative language
  const evaluativeStructure = /\b(is a|is an|proves to be|turns out|makes for|offers a|provides|lacks|needs more|could use|doesn't quite|more than|less than|better than|worse than|the best|the worst|one of the|not enough|too much|too many|too little|though .{5,30} (it|the|this)|but .{5,30} (it|the|this)|despite|unfortunately|thankfully|fortunately|sadly)\b/i;

  // Score each sentence
  const scored = substantive.map((sentence, idx) => {
    let score = 0;

    // Evaluative language match
    const evalMatches = sentence.match(evaluativePatterns);
    if (evalMatches) score += 3;

    // Evaluative structure match
    if (evaluativeStructure.test(sentence)) score += 2;

    // Bonus for sentences that feel like a verdict
    if (/\b(overall|in the end|ultimately|all in all|on balance|the result|the bottom line|what emerges)\b/i.test(sentence)) score += 2;

    // Penalty for pure scene-setting/context (dates, "back in YEAR", "when X first", producer/cast lists)
    if (/^(In|Back in|When)\s+\d{4}/i.test(sentence)) score -= 2;
    if (/^(With|Featuring|Starring|Directed by|Written by|Produced by)\s+[A-Z]/i.test(sentence)) score -= 1;
    if (/^NEW YORK\s*[-–—]/i.test(sentence)) score -= 2;
    // Penalty for pure plot summary language
    if (/^(The story|The plot|The show|The musical|The play)\s+(follows|centers|is about|is set|takes place|begins|opens|starts|revolves)/i.test(sentence)) score -= 1;

    // Slight preference for mid-review sentences (where opinions tend to be)
    if (idx > 0 && idx < 8) score += 0.5;
    // Heavy penalty for very early sentences in long reviews (likely context)
    if (idx === 0 && substantive.length > 5) score -= 1;

    return { sentence, score, idx, pos: sourcePos[idx] };
  });

  // Try to build an excerpt from the highest-scored evaluative sentences
  // First, try to find a cluster of 1-3 consecutive evaluative sentences
  let bestExcerpt = '';
  let bestScore = -Infinity;

  for (let i = 0; i < Math.min(scored.length, 15); i++) {
    let excerpt = scored[i].sentence;
    let totalScore = scored[i].score;

    // Try adding the next 1-2 sentences for context
    for (let j = i + 1; j < Math.min(i + 3, scored.length); j++) {
      if (scored[j].pos !== scored[j - 1].pos + 1) break; // Only consecutive in the source
      excerpt += ' ' + scored[j].sentence;
      totalScore += scored[j].score;
      if (excerpt.length >= 250) break;
    }

    if (excerpt.length >= 50 && excerpt.length <= 400 && totalScore > bestScore) {
      bestScore = totalScore;
      bestExcerpt = excerpt;
    }
  }

  // Fallback: if no evaluative sentences found, take the first substantive sentences
  if (bestScore <= 0 || bestExcerpt.length < 50) {
    bestExcerpt = '';
    for (let k = 0; k < substantive.length; k++) {
      // Same source-adjacency rule as the cluster above: never splice across a dropped sentence.
      if (bestExcerpt && sourcePos[k] !== sourcePos[k - 1] + 1) break;
      const s = substantive[k];
      bestExcerpt += (bestExcerpt ? ' ' : '') + s;
      if (bestExcerpt.length >= 250 || (bestExcerpt.match(/[.!?]/g) || []).length >= 2) break;
    }
  }

  let excerpt = bestExcerpt;
  if (excerpt.length < 50) return null;

  // Strip trailing "Read more." or similar
  excerpt = excerpt.replace(/\s*Read more\.?\s*$/i, '');

  // Reject if excerpt is ad code, URL, HTML attributes, or junk
  if (/defineSlot|setTargeting|blogherads|adsbygoogle|googletag/i.test(excerpt)) return null;
  if (/^https?:\/\//i.test(excerpt)) return null;
  if (/data-\w+="/i.test(excerpt)) return null;  // Raw HTML data attributes

  // Reject if starts mid-word (lowercase with no preceding context)
  if (/^(?:[a-z]|[,;:])/.test(excerpt)) {
    const nextSentence = excerpt.search(/[.!?]\s+[A-Z]/);
    if (nextSentence > 0 && nextSentence < excerpt.length - 50) {
      excerpt = excerpt.substring(nextSentence + 2);
    } else {
      return null;
    }
  }

  // Strip any remaining "| Photo:" artifacts
  excerpt = excerpt.replace(/\|\s*Photo\s*:\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s*/g, '');

  // Truncate at a real sentence end. With none, leave it uncut: validateExcerpt
  // defers it as 'overlong' so a cleaner source wins (no "..." hard cut).
  if (excerpt.length > 350) {
    excerpt = truncateAtSentenceBoundary(excerpt, 350) || excerpt;
  }

  // "...as author J.K." / "Eliot musical is moving": finish the broken sentence.
  excerpt = repairAbbreviationCut(excerpt, text);
  if (!excerpt) return null;

  return excerpt.length > 50 ? excerpt : null;
}

/**
 * Select the best available excerpt using smart priority
 * Aggregator excerpts are preferred over fullText extraction because critics
 * typically open reviews with context/scene-setting, not evaluative content.
 * Aggregator editors hand-pick evaluative quotes.
 *
 * Priority: llmPullQuote > LLM keyPhrases > showScoreExcerpt > bwwExcerpt >
 *           nycTheatreExcerpt > stagedoorExcerpt > dtliExcerpt > theatreReviewsExcerpt >
 *           westEndTheatreExcerpt > lboRoundupExcerpt > fullText extract > existing pullQuote
 */
// Cross-show enforcement is opt-in. Its diagnostic-only title scan is expensive
// across the full corpus, so default rebuilds (including fast_path) skip it.
// --verbose restores the dry-run scan and per-candidate hedge diagnostics.
const CROSS_SHOW_DRY_RUN = process.env.DRY_RUN_CROSS_SHOW !== 'false';
const VERBOSE_EXCERPTS = process.argv.includes('--verbose');

// isGenericQuote, trimToCompleteSentence — imported from ./lib/rebuild-helpers

const NOT_A_WHOLE_SENTENCE = new Set(['parenthetical-aside', 'lowercase-fragment', 'starts-inside-quotation', 'page-chrome']);
function selectBestExcerpt(data, showTitle, opts = {}) {
  const showId = data.showId;
  // BRO-10473: the score the row ships with. An automated quote saying the opposite of it is not used.
  const verdictScore = opts.score ?? data.assignedScore ?? data.llmScore?.score ?? null;
  const contradictsVerdict = (quote) => quoteContradictsVerdict(decodeHtmlEntities(quote), verdictScore);

  // Bug #10: Manually-set pullQuote always wins — human editors set this
  // deliberately and it must not be overridden by LLM or aggregator sources.
  // Only apply the internal-note and copyright-chrome guards (not cross-show /
  // tour / hedge guards, which are meant for automated pipeline candidates).
  if (data.pullQuote && typeof data.pullQuote === 'string' && data.pullQuote.trim()) {
    const cleaned = cleanExcerpt(data.pullQuote);
    if (cleaned && cleaned.length > 20) {
      // isPromoTeaser also guards this fast-path: a teaser here would come
      // from a bulk import writing pullQuote, not a human editor's choice.
      // Same reasoning extends the listing-chrome and tag-cloud guards here
      // (2026-08-01 Codex review): a bulk import that wrote a British Theatre
      // Guide listing block or a Reviews Hub tag list into `pullQuote` would
      // otherwise sail past every new guard and ship, with the corpus audit
      // reporting it only after the fact. Mid-word truncation is deliberately
      // NOT applied — a human editor may legitimately quote a prefix.
      if (!isShiftedText(cleaned) && !isInternalNote(cleaned) && !hasCopyrightChrome(cleaned) && !isPromoTeaser(cleaned)
          && !hasListingChrome(cleaned) && !isTagCloudExcerpt(cleaned)) {
        // cleanExcerpt no longer hard-cuts; a human quote with no sentence end
        // within the limit keeps the old word-boundary cut + "...".
        return hardCutExcerpt(cleaned);
      }
    }
  }

  // Soft-rejected candidates (hedge/fragment guards), kept as fallbacks so a
  // review is never left with a raw-fullText slice or no quote at all when a
  // curated candidate existed. See pull-quote-guards.pickExcerptCandidate.
  const deferred = [];

  // Texts a candidate can be checked against for mid-word truncation. Any
  // string here that CONTAINS a candidate as a prefix-with-letter-following
  // proves the candidate was cut mid-word.
  const sourceTexts = [
    data.fullText,
    ...(data.llmScore?.keyPhrases || []).map(p => p && p.quote).filter(Boolean),
    data.llmScore?.keyQuote,
    data.showScoreExcerpt,
    data.bwwExcerpt,
    data.nycTheatreExcerpt,
    data.stagedoorExcerpt,
    data.dtliExcerpt,
    data.theatreReviewsExcerpt,
    data.westEndTheatreExcerpt,
    data.lboRoundupExcerpt,
    data.theStageExcerpt,
    data.outletStandfirst,
  ].filter(t => typeof t === 'string' && t);

  // Body text automated candidates must be a contiguous passage of (2026-10-19:
  // 2,970 displayed quotes dropped a mid-sentence clause, an invented terminal
  // period, or spliced passages with "..."). Same mojibake/entity/period fixes
  // cleanExcerpt applies to candidates, so those never read as a mismatch.
  // Only a substantial, untruncated body that is not flagged as some other
  // article is authoritative (pull-quote-guards.isTrustedContiguitySource) —
  // a quote from past the end of a truncated scrape, or checked against a
  // wrong-show body, is not evidence of splicing.
  // Letter-shifted subscriber text is never a sentence source, even without an LLM candidate.
  let scrambledBodyClosed = isShiftedText(data.fullText || '');
  let contiguitySource = !scrambledBodyClosed && isTrustedContiguitySource(data)
    ? fixMissingPeriods(fixMojibake(decodeHtmlEntities(data.fullText)))
    : null;
  const reviewScore = data.llmScore?.score ?? null;
  // Candidates the LLM / extractor took from this very fullText.
  const LLM_DERIVED_SOURCES = new Set(['llmPullQuote', 'keyPhrase', 'keyQuote', 'fullText', 'fullText-chrome-skip']);
  // A soft-404 template saved as fullText is not review prose to quote from.
  const bodyIsSoft404 = isSoft404Body(data.fullText);
  // fullText is quotable unless it is really cut off. A file tiered "truncated" only because the page
  // ends in a run-info / star / listing line (BRO-8084) is read through trailerSafeBody(): the signal
  // cannot prove a trailer exists, and the trailer or a cut final sentence must never become the quote.
  // Only the trailer-only case and a file complete once a KNOWN trailer is stripped are opened. Any other stored-truncated file the classifier calls complete is NOT: the A/B over the
  // review-texts corpus showed those are mostly ticket-listing and widget pages, so they keep shipping no quote.
  // Either route also needs the body to carry no paywall prompt anywhere: the classifier scans only the first 70% of a
  // long body, and the paywall override fires only for a labelled or recently rechecked file (ship-check, BRO-8084).
  const bodyTextQuotable = data.textStatus !== 'truncated'
    || ((isTrailerOnlyTruncation(data) || isKnownTrailerComplete(data)) && !PAYWALL_PROMPT_TAIL_RE.test(String(data.fullText || '')));
  const quoteBody = data.textStatus === 'truncated' ? trailerSafeBody(data.fullText, data.outletId) : data.fullText;
  // A stored-truncated body has no better fallback than its opening furniture, so a quote made of it is dropped (BRO-8084).
  const bodyFurnitureOnTruncated = (q) => data.textStatus === 'truncated' && hasBodyFurniture(q);

  /**
   * Resolve the final excerpt once a candidate has been accepted (or every
   * source has been exhausted). Applies the accepted-vs-deferred ranking so a
   * soft-rejected curated quote beats a raw-fullText slice.
   */
  function finish(accepted) {
    const picked = pickExcerptCandidate({ accepted, deferred: deferred.filter((d) => !isRefusedQuote(d.excerpt, data) && !contradictsVerdict(d.excerpt)) });
    if (picked && (!accepted || picked !== accepted.excerpt)) {
      stats.deferredExcerptsUsed = (stats.deferredExcerptsUsed || 0) + 1;
    }
    return picked;
  }

  /**
   * Validate an excerpt candidate against cross-show and tour guards.
   * Returns the excerpt if valid, null if suppressed.
   *
   * `rank` is the source's position in the priority cascade
   * (pull-quote-guards.EXCERPT_SOURCE_RANK). Soft rejects are recorded at that
   * rank in `deferred`; hard rejects drop the candidate entirely.
   */
  function validateExcerpt(excerpt, source, rank, abbreviationChecked = false) {
    const passed = screenExcerpt(excerpt, source, rank, abbreviationChecked);
    const contradiction = passed && contradictsVerdict(passed);
    if (contradiction) {
      stats.contradictingQuotesRejected = (stats.contradictingQuotesRejected || 0) + 1;
      console.log(`  🚫 [quote-direction] ${showId}: "${source}" ${contradiction.direction} ("${contradiction.word}", score ${verdictScore})`);
      return null;
    }
    // BRO-10401: the models already read this very quote and it is about another show; the next source wins.
    if (!passed || !isRefusedQuote(passed, data)) return passed;
    stats.refusedOtherShowQuotes = (stats.refusedOtherShowQuotes || 0) + 1;
    return null;
  }
  function screenExcerpt(excerpt, source, rank, abbreviationChecked) {
    if (!excerpt || isShiftedText(excerpt)) return null;
    if (rank == null) rank = EXCERPT_SOURCE_RANK[source];
    if (rank == null) rank = EXCERPT_SOURCE_RANK.fullText;

    // Layer -1: Former-cast mention (BRO-1397) — a priorRuns review naming a
    // since-departed cast member (e.g. a 2022-run pull-quote praising a lead
    // who isn't in the 2026 revival's cast). Runs BEFORE every soft-defer
    // layer below (fragment, hedge): those layers push a rejected candidate
    // onto `deferred` and pickExcerptCandidate() can still choose it later as
    // a fallback, which would let a former-cast mention that also happens to
    // start lowercase (or read as a hedge) slip past a check placed after
    // them (ship-check adversarial review, 2026-09-16). Hard reject: unlike
    // the hedge guard, a factually-wrong actor name doesn't get better by
    // falling back to a lower-ranked candidate that also names them, so
    // every candidate is screened the same way and the review simply ships
    // with no pull quote if none pass.
    const formerCastCheck = excerptMentionsFormerCast(excerpt, {
      show: showById[showId],
      reviewDate: data.publishDate,
      reviewData: data,
    });
    if (formerCastCheck.mentionsFormerCast) {
      if (!stats.formerCastExcerptRejected) stats.formerCastExcerptRejected = [];
      stats.formerCastExcerptRejected.push({ showId, source, name: formerCastCheck.name, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [former-cast] ${showId}: "${source}" mentions former cast ("${formerCastCheck.name}")`);
      return null;
    }

    // Layer 0: Fragment guard. Fallback sources (LLM keyPhrases, aggregator
    // excerpts) can surface mid-sentence fragments that the dedicated
    // llmPullQuote path would have trimmed. Trim a trailing partial sentence,
    // then reject anything that still starts lowercase — a lowercase start means
    // a mid-sentence fragment ("disappointing: poorly directed, oddly paced")
    // that reads as a broken pull quote on the site. Dropping it lets a cleaner
    // source (fullText extraction) win instead. 2026-06-12: ~20 displayed quotes
    // were lowercase-start fragments from the keyPhrase fallback.
    // Skip any leading wrapping quote/paren/whitespace before the fragment check:
    // cleanExcerpt leaves the wrapping quote on (normalizeQuoteWrapping strips it
    // downstream), so a Show Score excerpt like '"disappointing: poorly directed…'
    // or '"a mysterious and deeply moving dance-musical"' would slip past a bare
    // /^[a-z]/ test. (Re-applied 2026-06-15 after a parallel-session merge reverted it.)
    // 2026-08-01: this is now a SOFT reject. Cititour on Les Misérables Arena
    // had exactly one usable quote and it started lowercase, so the review
    // shipped with no pull quote at all (owner report). Deferring keeps the
    // "prefer a cleaner source" behaviour while guaranteeing a fallback.
    // BRO-7675: cut a closed leading aside/photo credit ("(Courtesy ...) The
    // stage musical..."); an aside that is the whole candidate is deferred last.
    // Layer 0a (before the soft-defer layers below, which would otherwise ship it as a fallback) (BRO-7977): a combined multi-show column's quote must name this show.
    if (combinedColumnQuoteLacksOwnShow(excerpt, data, showById[showId])) {
      if (!stats.combinedColumnQuoteRejected) stats.combinedColumnQuoteRejected = [];
      stats.combinedColumnQuoteRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [combined-column] ${showId}: "${source}" does not name this show`);
      return null;
    }

    // Layer 0b (BRO-8326): a quote from another show's section of the column (Village Voice: Feingold's paragraph on The Price shown on
    // Come From Away) or from the lede of a news column ahead of this show's blurb (Out Magazine). Dropping it lets the next source win.
    const otherShowPassage = quoteFromOtherShowPassage(excerpt, data, showById[showId]);
    if (otherShowPassage) {
      if (!stats.otherShowPassageRejected) stats.otherShowPassageRejected = [];
      stats.otherShowPassageRejected.push({ showId, source, reason: otherShowPassage, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [other-show-passage] ${showId}: "${source}" ${otherShowPassage}`);
      return null;
    }

    // BRO-10401: a candidate that needs a login or share notice cut off it does not displace the critic's sentence already on hand.
    if (stripPageNotices(excerpt) !== excerpt && deferred.some((d) => !NOT_A_WHOLE_SENTENCE.has(d.reason))) return null;
    excerpt = stripLeadingParenAside(stripCaptionChrome(excerpt));
    if (!abbreviationChecked) excerpt = trimToCompleteSentence(excerpt); // a finished "...and T.R. Knight" would be cut back
    if (!excerpt) return null; // a caption-only candidate has nothing left to quote
    // BRO-10025: every source, not only the body extractor. The 350-character trim and some stored excerpts also stop
    // at "...as author J.K.". Finish the sentence from a text that shows it going on; a cut nothing can finish is
    // dropped so the next source wins. The added words are screened from the top, once.
    if (!abbreviationChecked) {
      const bare = decodeHtmlEntities(excerpt).trim().replace(/^["“]([^"“”]*)["”]$/, '$1');
      const tries = (contiguitySource ? [contiguitySource, ...sourceTexts] : sourceTexts).map((src) => repairAbbreviationCut(bare, src));
      const repaired = tries.find((r) => r && r !== bare);
      if (repaired) return validateExcerpt(repaired, source, rank, true);
      if (tries.includes(null)) {
        // An aggregator excerpt joined with "..." keeps the passages before the cut one.
        const kept = /^(.{50,}\w\.\.\.)/s.exec(bare);
        return kept ? validateExcerpt(kept[1], source, rank, true) : null;
      }
    }
    if (PAREN_ASIDE_START_RE.test(excerpt)) {
      deferred.push({ rank, excerpt: hardCutExcerpt(excerpt), reason: 'parenthetical-aside', source });
      return null;
    }
    if (startsAsFragment(excerpt)) {
      deferred.push({ rank, excerpt: hardCutExcerpt(excerpt), reason: 'lowercase-fragment', source });
      return null;
    }
    // BRO-9064: a candidate that opens inside a quotation ("... back?\u201d That's one of the questions ...") is a cut
    // sentence, not a quote. Stray closing marks typed as openers are repaired first; what still starts inside is deferred (a last resort, never a first choice).
    excerpt = repairStrayOpeningQuotes(decodeHtmlEntities(excerpt));
    if (startsInsideQuotationShipped(excerpt)) {
      deferred.push({ rank, excerpt: hardCutExcerpt(excerpt), reason: 'starts-inside-quotation', source });
      return null;
    }

    // Layer 1: Internal-note guard — reject editorial notes that leaked into excerpt fields.
    if (isInternalNote(excerpt)) {
      if (!stats.internalNoteExcerptsRejected) stats.internalNoteExcerptsRejected = [];
      stats.internalNoteExcerptsRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [internal-note] ${showId}: "${source}" rejected as internal note`);
      return null;
    }

    // Layer 2: Copyright-chrome guard — reject scraping artifacts.
    if (hasCopyrightChrome(excerpt)) {
      if (!stats.copyrightChromeRejected) stats.copyrightChromeRejected = [];
      stats.copyrightChromeRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [copyright-chrome] ${showId}: "${source}" rejected for copyright/subscribe text`);
      return null;
    }

    // Layer 2c: Promo-teaser guard — reject SEO standfirsts / ticket CTAs
    // ("Read our review of <show>...", "Buy tickets..."). NYTG/LondonTheatre
    // articles open with one; it shipped as the displayed quote on 6 shows
    // (Whoopi Monologues audit, 2026-07-14).
    if (isPromoTeaser(excerpt)) {
      if (!stats.promoTeaserRejected) stats.promoTeaserRejected = [];
      stats.promoTeaserRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [promo-teaser] ${showId}: "${source}" rejected as promo teaser`);
      return null;
    }

    // Layer 2d: Listing/credits chrome — production credits + venue + run dates
    // + "Listing details and ticket info" (British Theatre Guide house style).
    // The prelude strip in extractExcerptFromFullText removes it upstream; this
    // catches the same block arriving via llmPullQuote or an aggregator field.
    // Tao of Glass 2026-08-01 (owner report).
    if (hasListingChrome(excerpt)) {
      if (!stats.listingChromeRejected) stats.listingChromeRejected = [];
      stats.listingChromeRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [listing-chrome] ${showId}: "${source}" rejected as listing/credits block`);
      return null;
    }

    // Layer 2e: Tag-cloud guard — a run of capitalised tag names with no
    // sentence punctuation. The Reviews Hub renders its per-review tag list
    // beside the headline and the LLM swallowed the whole run on A Midsummer
    // Night's Dream (WE 2026).
    if (isTagCloudExcerpt(excerpt)) {
      if (!stats.tagCloudRejected) stats.tagCloudRejected = [];
      stats.tagCloudRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [tag-cloud] ${showId}: "${source}" rejected as tag list`);
      return null;
    }

    // Layer 2f: Mid-word truncation — the candidate is a prefix of a longer run
    // in the source text and the next source character is a letter, i.e. the
    // quote was cut mid-word. Evening Standard on Teeth 'n' Smiles shipped
    // "...one of the few sa" while the sibling keyPhrase held the full sentence.
    if (isMidWordTruncation(excerpt, sourceTexts)) {
      if (!stats.midWordTruncationRejected) stats.midWordTruncationRejected = [];
      stats.midWordTruncationRejected.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      console.log(`  🚫 [mid-word-truncation] ${showId}: "${source}" rejected as cut mid-word`);
      return null;
    }

    // Layer 2g: Contiguity — the candidate must be a passage the critic wrote,
    // not words stitched across a dropped clause or closed with an invented
    // period (pull-quote-guards.isContiguousInSource). When it is not, SNAP to
    // the one or two source sentences it came from (the critic's exact words
    // win over a lower source). Only when no snap exists is it deferred; the
    // deferral is decided after Layers 3-5 so it still passes cross-show and
    // hedge screening. A deferred non-contiguous quote never outranks a
    // contiguous accepted candidate (pickExcerptCandidate).
    let pendingDeferral = null;
    if (contiguitySource && !isContiguousInSource(excerpt, contiguitySource)) {
      // BRO-7675: the snapped source sentence can carry a photo credit/aside the candidate skipped.
      const snapped = stripLeadingParenAside(stripCaptionChrome(repairAbbreviationCut(snapToSourceSpan(excerpt, contiguitySource), contiguitySource)));
      if (snapped && !startsAsFragment(snapped) && !startsWithPageChrome(snapped)
          && !hasCopyrightChrome(snapped) && !isPromoTeaser(snapped) && !hasListingChrome(snapped)) {
        stats.nonContiguousExcerptsSnapped = (stats.nonContiguousExcerptsSnapped || 0) + 1;
        excerpt = snapped;
      } else if (!LLM_DERIVED_SOURCES.has(source) && !isExcerptAnchoredInSource(excerpt, contiguitySource)) {
        // An aggregator quote with no anchor anywhere in this body was not
        // copied from it (print edition / other version): unverifiable, not
        // spliced. LLM candidates were extracted from this body, so for them
        // absence means paraphrase and they defer.
        stats.unanchoredAggregatorExcerpts = (stats.unanchoredAggregatorExcerpts || 0) + 1;
      } else {
        stats.nonContiguousExcerptsDeferred = (stats.nonContiguousExcerptsDeferred || 0) + 1;
        pendingDeferral = 'non-contiguous';
      }
    }

    // Layer 2g2 (BRO-9684): unfinished quotes. A candidate with no closing
    // punctuation that the review continues past mid-sentence ("...a
    // hard-working cast vainly trying") ships as the whole source sentence when
    // it fits; otherwise it is deferred so a complete candidate wins. A setup
    // sentence (its point is in the next sentence) gets that next sentence, or
    // is deferred as a last resort.
    if (!pendingDeferral && contiguitySource && stopsMidSentence(excerpt, contiguitySource)) {
      const whole = snapToSourceSpan(excerpt, contiguitySource, { maxLen: MAX_QUOTE_LENGTH });
      const snapped = whole && stripLeadingParenAside(stripCaptionChrome(whole));
      if (snapped && !startsAsFragment(snapped) && !startsWithPageChrome(snapped) && !hasCopyrightChrome(snapped)
          && !isPromoTeaser(snapped) && !hasListingChrome(snapped) && !stopsMidSentence(snapped, contiguitySource)) {
        stats.midSentenceExcerptsSnapped = (stats.midSentenceExcerptsSnapped || 0) + 1;
        // The added words never met the earlier layers (former cast, other
        // show, junk): screen the repaired text from the top. It ends a source
        // sentence, so this block does not fire again.
        return (!isJunkExcerpt(snapped) && !isGenericQuote(snapped)) ? validateExcerpt(snapped, source, rank) : null;
      }
      stats.midSentenceExcerptsDeferred = (stats.midSentenceExcerptsDeferred || 0) + 1;
      // Not fallback-only: the 2026-12-20 corpus run made it fallback-only and
      // all 23 changed reviews fell to raw body slices (subscribe prompts, plot
      // summary). A clipped critic verdict still beats those (BRO-6631 tier).
      pendingDeferral = 'source-truncated';
    }
    if (!pendingDeferral && isSetupSentence(excerpt)) {
      const paid = contiguitySource && extendThroughPayoff(excerpt, contiguitySource);
      // Same rescreen for the appended payoff sentence (it is no longer a setup).
      if (paid) return (!isJunkExcerpt(paid) && !isGenericQuote(paid)) ? validateExcerpt(paid, source, rank) : null;
      pendingDeferral = 'setup-sentence';
    }

    // Layer 2h: Overlong — no sentence end within the display limit to cut at
    // (cleanExcerpt / extractExcerptFromFullText leave it uncut). Deferred in
    // its word-boundary-cut form, ranked after every other deferral.
    if (!pendingDeferral && isOverlongExcerpt(excerpt)) {
      stats.overlongExcerptsDeferred = (stats.overlongExcerptsDeferred || 0) + 1;
      pendingDeferral = 'overlong';
    }

    // Layer 2h2: a multi-sentence aggregator blurb the aggregator clipped
    // with "..." (BWW roundups cut at a fixed length) is a partial passage.
    // Deferred as a fallback only, so a complete critic sentence (even a
    // hedge-deferred one) wins: A Few Good Men / USA Today and The
    // Independent shipped a three-sentence BWW blurb ending "and ..." over a
    // clean LLM verdict (BRO-6631). A one-line blurb with "..." appended is
    // kept: the 2026-10-30 corpus A/B found its fallbacks no better.
    if (!pendingDeferral && !LLM_DERIVED_SOURCES.has(source) && isClippedAggregatorBlurb(excerpt)) {
      stats.sourceTruncatedExcerptsDeferred = (stats.sourceTruncatedExcerptsDeferred || 0) + 1;
      pendingDeferral = 'source-truncated';
    }

    // Layer 2i: raw body text that opens with page chrome ("Gift this
    // articleShare Any honest musician…", "The New York SunJoin TodaySign
    // In…") is the last resort of all: it only ships when the review has no
    // other candidate (old OCR'd print scans glue words the same way).
    if (!pendingDeferral && rank >= RAW_SOURCE_RANK && startsWithPageChrome(excerpt)) {
      stats.pageChromeExcerptDeferred = (stats.pageChromeExcerptDeferred || 0) + 1;
      pendingDeferral = 'page-chrome';
    }

    // Layer 2b: Off-topic guard is disabled in the automated pipeline.
    // isOffTopicExcerpt() has a ~20% false-positive rate on llmPullQuote: legitimate
    // theater criticism often uses metaphorical language ("It has remembered the ladies")
    // without standard theater vocabulary. The guard is kept in pull-quote-guards.js
    // for targeted use (e.g., validating human-set pullQuotes in audits), but applying
    // it here would silently downgrade 1-in-5 valid LLM excerpts to lower-quality sources.

    // Layer 3: Cross-show validation
    const crossCheck = (!CROSS_SHOW_DRY_RUN || VERBOSE_EXCERPTS)
      ? excerptMentionsWrongShow(excerpt, showId, showTitle)
      : null;
    if (crossCheck?.isWrongShow) {
      const msg = `[cross-show] ${showId}: "${source}" mentions "${crossCheck.mentionedTitle}" (${crossCheck.mentionedShowId})`;
      if (CROSS_SHOW_DRY_RUN) {
        // Log only — don't suppress
        if (!stats.crossShowExcerptFlags) stats.crossShowExcerptFlags = [];
        stats.crossShowExcerptFlags.push({ showId, source, mentionedTitle: crossCheck.mentionedTitle, mentionedShowId: crossCheck.mentionedShowId });
        console.log(`  ⚠️  DRY-RUN ${msg}`);
        // Return excerpt anyway in dry-run mode
      } else {
        if (!stats.crossShowExcerptSuppressed) stats.crossShowExcerptSuppressed = [];
        stats.crossShowExcerptSuppressed.push({ showId, source, mentionedTitle: crossCheck.mentionedTitle });
        console.log(`  🚫 SUPPRESSED ${msg}`);
        return null;
      }
    }

    // Layer 4: Tour review detection (only for non-tour-stop shows)
    if (data._showStatus !== 'tour-stop') {
      const tourCheck = isTourReviewExcerpt(excerpt, tourContextForShow(showById[showId]) || { currentShowId: showId, currentShowTitle: showTitle });
      if (tourCheck.isTourReview) {
        if (!stats.tourExcerptFlags) stats.tourExcerptFlags = [];
        stats.tourExcerptFlags.push({ showId, source, signal: tourCheck.signal });
        console.log(`  ⚠️  [tour-excerpt] ${showId}: "${source}" has tour signal: ${tourCheck.signal}`);
        // Tour detection is always log-only for now (excerpt still used)
      }
    }

    // Layer 5: Hedge-opener guard (Pattern Card #3)
    // Aggregator excerpts on positive reviews often quote a middle-paragraph caveat
    // ("But the book still needs work") rather than the critic's actual verdict.
    // shouldRejectAsReservation returns false when score is null (safe for aggregator-only reviews).
    // 2026-08-01: SOFT reject. Hard-rejecting here starved two shipped reviews:
    // Body Count / Theater Scene fell through to a raw fullText slice cut
    // mid-word, and Les Misérables Arena / Cititour got no quote at all. A
    // hedged critic quote still beats page scrapings.
    if (shouldRejectAsReservation(excerpt, reviewScore)) {
      if (!stats.hedgeExcerptSuppressed) stats.hedgeExcerptSuppressed = [];
      stats.hedgeExcerptSuppressed.push({ showId, source, excerpt: excerpt.slice(0, 80) });
      if (VERBOSE_EXCERPTS) console.log(`  🛡️  [hedge-guard] ${showId}: "${source}" deferred as reservation (score ${reviewScore})`);
      deferred.push({ rank, excerpt: hardCutExcerpt(excerpt), reason: pendingDeferral || 'hedge', source });
      return null;
    }

    if (pendingDeferral) {
      deferred.push({ rank, excerpt: hardCutExcerpt(excerpt), reason: pendingDeferral, source });
      return null;
    }

    return excerpt;
  }

  // Every model source must be grounded before validation can defer it (BRO-10348).
  let ungroundedLogged = false;
  function groundedPhrase(quote, source) {
    const result = groundLlmQuote(quote, data, contiguitySource);
    if (result.blockBody) { scrambledBodyClosed = true; contiguitySource = null; }
    if (result.quote) return result.quote;
    if (!ungroundedLogged) console.log(`  🚫 [ungrounded-phrase] ${showId}: "${source}" is not in the review's own text`);
    ungroundedLogged = true;
    return null;
  }

  // 0. Try dedicated LLM pull quote (highest quality — focused extraction prompt)
  //    Quality gate: reject generic/scene-setting, trim mid-sentence cutoffs
  if (data.llmPullQuote && data.llmPullQuote.length > 30) {
    // BRO-9684: a setup sentence ships with the critic's own next sentence (its payoff).
    const llmQuote = (data.fullText && extendThroughPayoff(data.llmPullQuote, data.fullText)) || data.llmPullQuote;
    const trimmed = trimToCompleteSentence(llmQuote);
    const cleaned = groundedPhrase(trimmed, 'llmPullQuote');
    // A setup that could not be extended is a last-resort fallback only: any
    // accepted candidate from a later source beats it.
    if (cleaned && isSetupSentence(cleaned)) {
      const v = (!isJunkExcerpt(cleaned) && !isGenericQuote(cleaned)) ? validateExcerpt(cleaned, 'llmPullQuote') : null;
      if (v) deferred.push({ rank: EXCERPT_SOURCE_RANK.llmPullQuote, excerpt: hardCutExcerpt(v), reason: 'setup-sentence', source: 'llmPullQuote' });
    } else if (cleaned && !isJunkExcerpt(cleaned) && !isGenericQuote(cleaned)) {
      const validated = validateExcerpt(cleaned, 'llmPullQuote');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.llmPullQuote, excerpt: validated });
    }
  }

  // 1. Try LLM-extracted key phrases (from scoring pipeline)
  if (data.llmScore?.keyPhrases?.length > 0) {
    // Find a positive or descriptive quote
    for (const phrase of data.llmScore.keyPhrases) {
      if (phrase.quote && phrase.quote.length > 30 && phrase.sentiment !== 'negative'
          && !phraseContradictsScore(phrase.sentiment, reviewScore)) {
        const cleaned = groundedPhrase(phrase.quote, 'keyPhrase');
        if (cleaned && !isJunkExcerpt(cleaned)) {
          const validated = validateExcerpt(cleaned, 'keyPhrase');
          if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.keyPhrase, excerpt: validated });
        }
      }
    }
    // Fall back to any quote. One whose sentiment contradicts the score (a
    // negative phrase on a 78 review shipped as the quote: Snow Geese / USA
    // Today "spins its wheels for a bit.") is only a last-resort deferral:
    // it never outranks another accepted candidate, but still beats no quote.
    for (const phrase of data.llmScore.keyPhrases) {
      if (phrase.quote && phrase.quote.length > 30) {
        const cleaned = groundedPhrase(phrase.quote, 'keyPhrase');
        if (cleaned && !isJunkExcerpt(cleaned)) {
          const validated = validateExcerpt(cleaned, 'keyPhrase');
          if (!validated) continue;
          if (phraseContradictsScore(phrase.sentiment, reviewScore)) {
            deferred.push({ rank: EXCERPT_SOURCE_RANK.keyPhrase, excerpt: validated, reason: 'sentiment-mismatch', source: 'keyPhrase' });
            continue;
          }
          return finish({ rank: EXCERPT_SOURCE_RANK.keyPhrase, excerpt: validated });
        }
      }
    }
  }

  // 1b. Try V5 keyQuote (single string from V5 scoring, not yet converted to keyPhrases)
  if (data.llmScore?.keyQuote && data.llmScore.keyQuote.length > 30) {
    const cleaned = groundedPhrase(data.llmScore.keyQuote, 'keyQuote');
    if (cleaned && !isJunkExcerpt(cleaned)) {
      const validated = validateExcerpt(cleaned, 'keyQuote');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.keyQuote, excerpt: validated });
    }
  }

  // 2. Try showScoreExcerpt (usually human-curated, cleaner)
  if (data.showScoreExcerpt) {
    const cleaned = cleanExcerpt(data.showScoreExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'showScoreExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.showScoreExcerpt, excerpt: validated });
    }
  }

  // 3. Try bwwExcerpt (aggregator-curated, usually evaluative)
  if (data.bwwExcerpt) {
    const cleaned = cleanExcerpt(data.bwwExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'bwwExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.bwwExcerpt, excerpt: validated });
    }
  }

  // 4. Try nycTheatreExcerpt (aggregator-curated)
  if (data.nycTheatreExcerpt) {
    const cleaned = cleanExcerpt(data.nycTheatreExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'nycTheatreExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.nycTheatreExcerpt, excerpt: validated });
    }
  }

  // 4b. Try stagedoorExcerpt (aggregator-curated, UK critics)
  if (data.stagedoorExcerpt) {
    const cleaned = cleanExcerpt(data.stagedoorExcerpt);
    if (cleaned && cleaned.length > 20) {
      const validated = validateExcerpt(cleaned, 'stagedoorExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.stagedoorExcerpt, excerpt: validated });
    }
  }

  // 5. Try dtliExcerpt with aggressive cleaning (aggregator-curated)
  if (data.dtliExcerpt) {
    const cleaned = cleanExcerpt(data.dtliExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'dtliExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.dtliExcerpt, excerpt: validated });
    }
  }

  // 5b. Try theatreReviewsExcerpt (aggregator-curated, theatre.reviews)
  if (data.theatreReviewsExcerpt) {
    const cleaned = cleanExcerpt(data.theatreReviewsExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'theatreReviewsExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.theatreReviewsExcerpt, excerpt: validated });
    }
  }

  // 5c. Try westEndTheatreExcerpt (aggregator-curated, West End Theatre)
  if (data.westEndTheatreExcerpt) {
    const cleaned = cleanExcerpt(data.westEndTheatreExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'westEndTheatreExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.westEndTheatreExcerpt, excerpt: validated });
    }
  }

  // 5d. Try lboRoundupExcerpt (aggregator-curated, London Box Office)
  if (data.lboRoundupExcerpt) {
    const cleaned = cleanExcerpt(data.lboRoundupExcerpt);
    if (cleaned && cleaned.length > 40) {
      const validated = validateExcerpt(cleaned, 'lboRoundupExcerpt');
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK.lboRoundupExcerpt, excerpt: validated });
    }
  }

  // 6. Extract from fullText (last automated option — critics often open with
  //    context/scene-setting, so this is lower priority than aggregator excerpts)
  // A file stored 'truncated' only reaches the body steps when nothing soft-rejected is on hand: its existing quote
  // (a deferred candidate) keeps shipping, as before (BRO-8084). Complete files keep the original priority.
  const bodyStepsOpen = !scrambledBodyClosed && quoteBody && quoteBody.length > 300 && bodyTextQuotable && !bodyIsSoft404
    && !(data.textStatus === 'truncated' && deferred.length);
  if (bodyStepsOpen) {
    const extracted = extractExcerptFromFullText(quoteBody, data.showId);
    if (extracted && extracted.length > 50) {
      const validated = validateExcerpt(extracted, 'fullText');
      if (validated && !bodyFurnitureOnTruncated(validated)) return finish({ rank: EXCERPT_SOURCE_RANK.fullText, excerpt: validated });
    }
  }

  // 7. Chrome-skip raw fullText fallback. Defense-in-depth: when the
  //    evaluative-sentence extractor returns null (too few substantive
  //    sentences, all rejected, etc.), still try to surface SOMETHING from
  //    fullText rather than nothing — but skip the leading page chrome first
  //    so we don't return "Review: <Title> at the Palace Theatre Palace
  //    Theatre ⋄ ...". See pull-quote-guards.stripLeadingChrome.
  //    Operates on quoteBody (the whole body, or its trailer-safe part for a stored-truncated file) and bails
  //    when the heuristic would skip >70% of text.
  if (bodyStepsOpen) {
    const stripped = stripLeadingChrome(quoteBody, { maxLen: 600 });
    if (stripped && stripped.length > 50) {
      const cleaned = cleanExcerpt(stripped);
      if (cleaned && cleaned.length > 50 && !isJunkExcerpt(cleaned)) {
        const validated = validateExcerpt(cleaned, 'fullText-chrome-skip');
        if (validated && !bodyFurnitureOnTruncated(validated)) return finish({ rank: EXCERPT_SOURCE_RANK['fullText-chrome-skip'], excerpt: validated });
      }
    }
  }

  // 8. Last-resort quotes for reviews with no body text: The Stage roundup
  //    blurb, then the outlet's own standfirst salvaged from a walled page
  //    (walled-page-meta.js). Ranked after fullText so existing quotes never
  //    change; before this, paywalled The Stage reviews shipped quote-less.
  // Only when NOTHING else produced a candidate: a soft-rejected critic
  // sentence (deferred) used to win via finish(null) below, and these rank at
  // or above RAW_SOURCE_RANK, so letting them in would replace it (ship-check
  // on #940). Gating on an empty `deferred` keeps every existing quote as is.
  // A parenthetical-aside deferral (BRO-7675) is never a critic sentence, so it does not shut these out.
  for (const field of deferred.some(d => d.reason !== 'parenthetical-aside') ? [] : ['theStageExcerpt', 'outletStandfirst', 'metaExcerpt']) {
    if (!data[field]) continue;
    const cleaned = cleanExcerpt(data[field]);
    if (cleaned && cleaned.length > 25) {
      const validated = validateExcerpt(cleaned, field);
      if (validated) return finish({ rank: EXCERPT_SOURCE_RANK[field], excerpt: validated });
    }
  }

  // Nothing passed every guard — fall back to the best soft-rejected candidate
  // rather than shipping a review with no pull quote.
  return finish(null);
}

// normalizeQuoteWrapping — imported from ./lib/rebuild-helpers

// Stats tracking
const { humanScoreOutsideStarBand } = require('./lib/human-score-star-guard');
const humanOverridesOutsideBand = [];
const soloVerdictHoldLog = [];
const stats = {
  totalFiles: 0,
  totalReviews: 0,
  skippedNoScore: 0,
  skippedDuplicate: 0,
  // BRO-4204 S7-T11: seed EVERY label getBestScore() can emit (its
  // SCORE_SOURCE_LABELS, in priority order) so `_meta.stats.scoreSources`
  // reports 0 — never absent, never null — for a source no review hit this
  // run. Before this the seed listed a hand-copied subset: 'llm-v6',
  // 'anchored-v6' and 'adjudicated' (the three MAIN sources) were missing,
  // and until S6-T5 made the counter below safe for unlisted labels,
  // `undefined++` produced NaN, which JSON serialised as null in reviews.json.
  // The four 'explicit-*' keys are legacy (extraction moved to collection
  // time); they stay at 0 because the summary at the bottom still sums them.
  scoreSources: {
    'explicit-stars': 0,
    'explicit-outOf': 0,
    'explicit-slash': 0,
    'explicit-letterGrade': 0,
    ...Object.fromEntries(SCORE_SOURCE_LABELS.map((label) => [label, 0])),
    originalScore: 0,               // legacy key kept for the stats-shape consumers
  },
  // explicitOverrideLlm removed — extraction now at collection time
  thumbValidatedLlm: 0,    // Count how many times thumb validated low-conf LLM direction
  unscoredWithText: [],     // Reviews with text but no LLM score (should be scored!)
  byShow: {}
};

const skippedReviews = [];

// parseStarRating, parseLetterGrade, parseOriginalScore — imported from scripts/lib/score-parsers.js

// getBestScore — core logic imported from ./lib/rebuild-helpers as _getBestScoreCore.
// This wrapper passes module-level stats/flagForHumanReview and adds extra stat tracking.
function getBestScore(data, siblingRating = null) {
  const result = _getBestScoreCore(data, { stats, flagForHumanReview, siblingRating });

  // Extra stat tracking (not part of core scoring logic):
  // Borderline rave detection, bwwScore-LLM divergence
  if (result && result.source === 'llmScore' && data.llmScore) {
    // Thumb-vs-LLM disagreement is flagged inside the core P1 path
    // (aggregatorThumbCheck, BRO-4287) so it is queued exactly once.
    // bwwScore-LLM divergence stat
    if (data.bwwScore != null) {
      const bwwNorm = data.bwwScore * 10;
      if (Math.abs(bwwNorm - data.llmScore.score) > 30) {
        stats.bwwScoreLlmConflicts = (stats.bwwScoreLlmConflicts || 0) + 1;
      }
    }
    // Borderline rave detection
    if (data.llmScore.score >= 78 && data.llmScore.score <= 82 && data.llmScore.confidence !== 'low') {
      stats.borderlineRaves = (stats.borderlineRaves || 0) + 1;
      const dtliUp = data.dtliThumb && normalizeThumb(data.dtliThumb) === 'Up';
      const bwwUp = data.bwwThumb && normalizeThumb(data.bwwThumb) === 'Up';
      const bwwHigh = data.bwwScore != null && data.bwwScore >= 8;
      const corroboratingSignals = (dtliUp ? 1 : 0) + (bwwUp ? 1 : 0) + (bwwHigh ? 1 : 0);
      if (corroboratingSignals >= 2) {
        flagForHumanReview(data, 'borderline-rave',
          `LLM=${data.llmScore.score} (high conf), thumbs/bwwScore suggest rave. Calibration shows 62% of true raves score 78-82.`);
        stats.borderlineRavesFlagged = (stats.borderlineRavesFlagged || 0) + 1;
      }
    }
  }

  // bwwInternalConflicts stat (thumb vs score direction mismatch)
  if (data.bwwThumb && data.bwwScore != null) {
    const bwwThumbNorm = normalizeThumb(data.bwwThumb);
    const bwwScoreDir = data.bwwScore >= 7 ? 'positive' : data.bwwScore <= 3 ? 'negative' : 'neutral';
    if (bwwScoreDir !== 'neutral') {
      const thumbDir = bwwThumbNorm === 'Up' ? 'positive' : bwwThumbNorm === 'Down' ? 'negative' : 'neutral';
      if (thumbDir !== 'neutral' && thumbDir !== bwwScoreDir) {
        stats.bwwInternalConflicts = (stats.bwwInternalConflicts || 0) + 1;
      }
    }
  }

  return result;
}

// scoreToBucket, scoreToThumb — imported from ./lib/rebuild-helpers

// showsData/showById must be available whenever selectBestExcerpt() runs —
// including when this file is require()'d as a pure library by tests, which
// never reaches the "require.main !== module" CLI guard below. BRO-1397's
// former-cast guard reads showById[showId] from inside validateExcerpt(), so
// this can no longer be deferred to the CLI-only pipeline setup further down
// (previously fine since nothing exported depended on it — the other
// show*Map builders below still are CLI-only and unaffected).
const showsData = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
const showById = {};
for (const s of showsData.shows) {
  showById[s.id] = s;
}
// BRO-8229: allowCrossMarket/allowEarlyDate must never un-flag a strict class-A leak.
const isClassAContaminated = require('./lib/cross-market-contamination').makeClassAVeto(showsData.shows, parseDate);
const { shouldFlagClassALeak, shouldReleaseClassALeakFlag, CLASS_A_FLAG_REASON } = require('./lib/cross-market-contamination');

// priorRuns as every pre-window guard call in this file must see them
// (BRO-5333): an inheritReviews:false run that has its own sibling entry no
// longer exempts reviews dated inside its window, they belong on the sibling.
// One helper so the six evaluatePreWindowInclusion calls below cannot drift
// apart (scoring-delta.js replays it too). The CV-promotion and URL-path
// priorRuns checks still read show.priorRuns.
const preWindowPriorRunsCache = new Map();
function preWindowPriorRuns(showId) {
  if (!preWindowPriorRunsCache.has(showId)) {
    preWindowPriorRunsCache.set(showId, preWindowExemptPriorRuns(showById[showId], showsData.shows));
  }
  return preWindowPriorRunsCache.get(showId);
}

/**
 * The pullQuote a review row actually ships: selectBestExcerpt() plus the
 * post-selection rejections the rebuild applies (junk page chrome, wrapping
 * quotes, broken contractions). BRO-5798: the rebuild did this inline while
 * backfill-missing-pullquotes.js and the live-corpus test stopped at
 * selectBestExcerpt(), so they called a review "recoverable" when the rebuild
 * (correctly) discarded the excerpt (a "Cititour.com Review" chrome prefix,
 * a Swedish translated BWW page failing the English common-word check). One
 * function, so the three can never disagree again.
 */
function finalizePullQuote(data, showTitle, showStatus, opts = {}) {
  data._showStatus = showStatus;
  // BRO-7766: the rebuild's row build passes { settled: true }. Its per-file loop already migrated and re-tiered
  // this record (markPullQuoteSettled), so the copy + migrate + re-tier below would repeat the costliest work of
  // the rebuild. The shortcut holds only while every field is the value it had at that tier step: a later heal that
  // puts fullText back or sets a tier (showNotMentioned clears, wrong-author stubs) sends the record down the full path.
  if (opts.settled === true && isPullQuoteSettled(data)) { stats.pullQuoteSettled = (stats.pullQuoteSettled || 0) + 1; return finishPullQuote(selectBestExcerpt({ ...data }, showTitle, opts)); }
  if (opts.settled === true) stats.pullQuoteResettled = (stats.pullQuoteResettled || 0) + 1;
  // BRO-7505: the rebuild migrates a file (applyScoreRelevantMigrations: garbageFullText recovery etc.) BEFORE it
  // reaches here. Applied here too, on a copy, so callers holding an un-migrated file (backfill, live-data test)
  // get the same answer without re-implementing the step. Idempotent for the rebuild's already-migrated data.
  // Every pre-quote step added to the rebuild belongs in this function, never in a caller (BRO-6439 / BRO-7127).
  // Not for a wrong-author file: the rebuild deleted its untrusted fullText after migrating, and recovering
  // garbageFullText here would put that text back into the quote.
  const migrated = { ...data };
  pullQuotePrelude(migrated);
  return finishPullQuote(selectBestExcerpt(migrated, showTitle, opts));
}

/**
 * The steps finalizePullQuote runs before selectBestExcerpt, on the copy it is given (mutates it). Its own function so
 * the BRO-7766 field probe (tests/unit/rebuild-settled-pullquote.test.mjs) watches exactly this code: a step added
 * here is probed, and a field it touches that PULL_QUOTE_TIER_FIELDS leaves out fails that test.
 */
function pullQuotePrelude(rec) {
  pullQuoteMigrationPrelude(rec);
  // BRO-8084: the rebuild re-tiers a file (tier, signals, paywall override, reason) before it reaches here, and
  // selectBestExcerpt reads those to decide whether a truncated body is quotable. Same step here for every file, so
  // backfill / the live-data test see the rebuild's answer (an in-window hard-paywall capture included). Idempotent in the rebuild.
  applyTierResultInMemory(rec, classifyTierWriteBack(rec).tierResult);
}
/** The migration half of pullQuotePrelude (the wrong-author check reads the record before the migration changes it). */
function pullQuoteMigrationPrelude(rec) {
  if (!isFullTextWrongAuthorActive(rec)) applyScoreRelevantMigrations(rec);
  else require('./lib/legacy-web-search').removeInventedText(rec); // BRO-10533
}

/** The post-selection rejections, shared by the full and the settled path of finalizePullQuote. */
function finishPullQuote(raw) {
  if (raw && isJunkExcerpt(raw)) return null;
  const quote = normalizeQuoteWrapping(repairStrayOpeningQuotes(raw && decodeHtmlEntities(raw))); // BRO-9064
  // Reject quotes ending with broken contractions (truncated at HTML entity boundaries)
  if (quote && /(^|\s)(he|she|it|we|they|who|wasn|wouldn|couldn|didn|don|isn|aren|won|haven|hasn|shouldn|mustn|weren|hadn|I)['\u2019]$/.test(quote)) {
    return null;
  }
  // A quote cut off on a comma or colon is a fragment ("... and a decent,"), never a finished thought.
  if (quote && /[,:;]\s*$/.test(quote)) return null;
  return quote;
}

// BRO-7766: every record field the full path's prelude (isFullTextWrongAuthorActive, applyScoreRelevantMigrations,
// classifyTierWriteBack, applyTierResultInMemory) reads or writes. Measured with a Proxy over the whole review-texts
// corpus (85,978 files), plus the migration's aggregator-branch fields. tests/unit/rebuild-settled-pullquote.test.mjs
// re-runs that probe and fails when the prelude touches a field missing here.
const PULL_QUOTE_TIER_FIELDS = Object.freeze([
  '_authorMismatch', 'aggregatorStars', 'allowCrossMarket', 'allowEarlyDate', 'bwwExcerpt', 'category', 'contentTier',
  'contentTierReason', 'corroboratedComplete', 'criticName', 'dtliExcerpt', 'fetchMethod', 'firstSeenAt', 'fullText', 'fullTextRecoveredFrom',
  'fullTextTrimmed', 'fullTextWrongAuthor', 'garbageFullText', 'garbageFullTextNote', 'garbageReason',
  'humanReviewedWrongProduction', 'inventedTextRemoved', 'isFullReview', 'lboRoundupExcerpt', 'manualContentTier', 'metaExcerpt',
  'misattributedFullText', 'multiShowSplitChild', 'multiShowSplitParent', 'nycTheatreExcerpt', 'originalScore', 'originalScoreNormalized',
  'originalScoreSource', 'outletId', 'playbillVerdictExcerpt', 'publishDate', 'scoreSource', 'showNotMentioned',
  'showScoreExcerpt', 'source', 'sourceMethod', 'sources', 'stagedoorExcerpt', 'textQuality', 'textStatus', 'theStageExcerpt',
  'theatreReviewsExcerpt', 'tierReason', 'truncationSignals', 'url', 'westEndTheatreExcerpt', 'wrongFullText',
  'wrongProduction', 'wrongProductionAutoCleared', 'wrongProductionCleared', 'wrongProductionManualClear',
  'wrongProductionOverride', 'wrongShow', 'wrongShowManualClear', 'wrongShowOverride', 'wrongShowReason',
]);
// The subset pullQuoteMigrationPrelude reads or writes (same Proxy probe, same test).
const PULL_QUOTE_MIGRATION_FIELDS = new Set([
  '_authorMismatch', 'aggregatorStars', 'criticName', 'dtliExcerpt', 'fullText', 'fullTextRecoveredFrom', 'fullTextWrongAuthor',
  'garbageFullText', 'garbageFullTextNote', 'garbageReason', 'inventedTextRemoved', 'misattributedFullText', 'originalScore', 'originalScoreNormalized',
  'originalScoreSource', 'outletId', 'scoreSource', 'showNotMentioned', 'showScoreExcerpt', 'source', 'sources', 'wrongProduction', 'wrongShow', 'wrongShowReason',
]);
// The values of those fields as the per-file tier step left them. isPullQuoteSettled() is true only while each one
// is still the same value (=== , and present or absent as before), so a later heal that puts fullText back
// (showNotMentioned clears) or sets a tier (wrong-author stubs) sends finalizePullQuote down the full path.
const _pullQuoteSettledAt = new WeakMap();
// The same fields as the per-file migration left them. A heal between the migration and the tier step (one that
// deletes a wrongShowReason which had blocked garbageFullText recovery, say) would make the full path's second
// migration do something the first did not, so such a record is never marked settled.
const _pullQuoteMigratedAt = new WeakMap();
function markPullQuoteMigrated(data) { _pullQuoteMigratedAt.set(data, snapshotTierFields(data)); }
function snapshotTierFields(data) {
  const snap = new Array(PULL_QUOTE_TIER_FIELDS.length);
  for (let i = 0; i < PULL_QUOTE_TIER_FIELDS.length; i++) {
    const k = PULL_QUOTE_TIER_FIELDS[i];
    snap[i] = Object.prototype.hasOwnProperty.call(data, k) ? data[k] : _ABSENT;
  }
  return snap;
}
function sameTierFields(data, snap, onlyFields) {
  for (let i = 0; i < PULL_QUOTE_TIER_FIELDS.length; i++) {
    const k = PULL_QUOTE_TIER_FIELDS[i];
    if (onlyFields && !onlyFields.has(k)) continue;
    const now = Object.prototype.hasOwnProperty.call(data, k) ? data[k] : _ABSENT;
    if (now !== snap[i]) return false;
  }
  return true;
}
function markPullQuoteSettled(data) {
  const migratedSnap = _pullQuoteMigratedAt.get(data);
  if (!migratedSnap || !sameTierFields(data, migratedSnap, PULL_QUOTE_MIGRATION_FIELDS)) { _pullQuoteSettledAt.delete(data); return; }
  _pullQuoteSettledAt.set(data, snapshotTierFields(data));
}
const _ABSENT = Symbol('absent');
function isPullQuoteSettled(data) {
  const snap = _pullQuoteSettledAt.get(data);
  return !!snap && sameTierFields(data, snap);
}

// ---------------------------------------------------------------------------
// Require-as-a-library escape hatch (2026-08-01).
//
// Everything above this line is imports and pure functions; everything below is
// the rebuild pipeline as top-level module code (it reads shows.json, walks
// review-texts and WRITES reviews.json — see the --help warning above and
// memory/feedback_local_rebuild_stale_clone_hazard.md).
//
// Without this, excerpt selection could not be exercised outside a full
// production rebuild, so the pull-quote guards had no way to be tested against
// the real cascade (CLAUDE.md §15 — never copy logic into a test file). A
// top-level `return` is legal in CommonJS (Node wraps modules in a function),
// so requiring this file yields the pure helpers and runs NOTHING.
//
// Running the script normally (`node scripts/rebuild-all-reviews.js`) leaves
// require.main === module, so the pipeline below executes exactly as before.
module.exports = {
  selectBestExcerpt,
  finalizePullQuote,
  markPullQuoteSettled,
  markPullQuoteMigrated,
  isPullQuoteSettled,
  pullQuotePrelude,
  pullQuoteMigrationPrelude,
  PULL_QUOTE_TIER_FIELDS,
  PULL_QUOTE_MIGRATION_FIELDS,
  extractExcerptFromFullText,
  // BRO-925: exposed so scripts/rebuild-all-reviews.test.mjs can exercise the
  // per-file exclusion logging (logExclusion buffers into stats.byShow[id]
  // .exclusions; getBestScore's null path now calls it) without running the
  // full pipeline — see the escape-hatch note above.
  getBestScore,
  logExclusion,
  stats,
};
if (require.main !== module) return;

// BRO-7766: resolve lazy relative require()s once per calling module (~14s of a
// full rebuild). Below the guard so importers of this file keep the stock require.
require('./lib/require-memo').installRequireMemo();

// BRO-7296 grandfather set: built here, below the require guard, so importing this file for its
// helpers stays cheap (BRO-7523: building it at import cost ~7s and timed out the BRO-5428 tests).
// Still runs before anything in the pipeline rewrites reviews.json.
const CV_WP_BUILD_GATE_MODE = (process.env.CV_WP_BUILD_GATE || 'enforce').toLowerCase();
let cvWpGrandfather = null;
if (CV_WP_BUILD_GATE_MODE !== 'off') {
  try {
    cvWpGrandfather = cvWpBuildGate.buildGrandfatherSet(JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8')).reviews, cvWpNorm());
    if (cvWpGrandfather.size === 0) cvWpGrandfather = null;
    // Dry-run only (scripts/dryrun-cv-wp-build-gate.js): pretend nothing is live, to count the whole lifetime backlog.
    if (cvWpGrandfather && process.env.CV_WP_BUILD_GATE_GRANDFATHER === 'off') cvWpGrandfather = new Set();
  } catch (e) { cvWpGrandfather = null; }
  if (!cvWpGrandfather) console.warn('⚠️  CV wrongProduction build gate (BRO-7296): no previous reviews.json rows to grandfather against, gate is OFF this run');
}

// Main execution
console.log('=== REBUILDING ALL REVIEWS ===\n');
console.log('NOTE: Reviews without valid scores are EXCLUDED (no default of 50)\n');

// Rebuild-pause guard (Schmigadoon 2026 Bug #12).
// If a manual opening-night edit has set a tombstone, exit cleanly BEFORE any
// reads or writes. This prevents a concurrent rebuild from overwriting a
// hand-edited reviews.json during the 10am broadcast window.
// Bypass with --ignore-pause if the tombstone is stale and you know what
// you're doing. Tombstone format + write-side CLI: scripts/pause-rebuild.js.
if (!process.argv.includes('--ignore-pause') && isRebuildPaused()) {
  const entry = readRebuildPause();
  console.log('⏸  REBUILD PAUSED by opening-night manual-edit tombstone');
  console.log(`   File:      ${REBUILD_PAUSE_PATH}`);
  console.log(`   Reason:    ${entry.reason || '(none given)'}`);
  console.log(`   Paused by: ${entry.pausedBy || '(unknown)'}`);
  console.log(`   Paused at: ${entry.pausedAt || '(unknown)'}`);
  console.log(`   Until:     ${entry.until.toISOString()}`);
  console.log('');
  console.log('   Clear:   node scripts/pause-rebuild.js --clear');
  console.log('   Bypass:  node scripts/rebuild-all-reviews.js --ignore-pause');
  console.log('');
  console.log('Exiting cleanly (exit 0) so CI does not alert — pause is intentional.');
  process.exit(0);
}

// Load show dates and status for production-date guard
// (showsData/showById are declared above the require-as-a-library boundary now.)
const showDateMap = {};
const showOpeningDateMap = {};  // showId -> opening date only (NOT previewsStartDate) — for publishDate fallback
const showClosingDateMap = {};
const showStatusMap = {};
const showTitleMap = {};
const showCategoryMap = {};  // showId -> category (e.g., 'west-end', 'broadway')
const showTimeZoneMap = {};  // BRO-7890: showId -> IANA zone of the show (market, or a regional show's city), for publishDate days
const showLongRunWE = new Set();  // WE shows with openingDate before 2015 — skip pre-opening guard
const showCreativeTeamIndex = {};  // showId -> Set of lowercase creative team names
const skipCrossShowDupeIds = new Set(showsData.shows.filter(s => s._skipCrossShowDupe).map(s => s.id));
for (const s of showsData.shows) {
  // MIN of preview/previews/opening (see earliestShowDate) so an out-of-order
  // stale date can't push the date-guard window later than opening and mis-flag
  // a genuine review filed around opening (Three Houses inverted-date bug).
  const earliest = earliestShowDate(s);
  if (earliest) showDateMap[s.id] = new Date(earliest);
  if (s.openingDate) showOpeningDateMap[s.id] = new Date(s.openingDate);
  if (s.closingDate && s.status === 'closed') showClosingDateMap[s.id] = new Date(s.closingDate);
  showStatusMap[s.id] = s.status;
  showTitleMap[s.id] = s.title;
  showCategoryMap[s.id] = s.category || 'broadway';
  showTimeZoneMap[s.id] = require('./lib/local-date').tzForShow(s);
  // Long-run WE shows: decades of valid reviews → 90-day pre-opening guard
  // shouldn't apply and CV shouldn't flag wide publishDate ranges. The
  // classifier lives in scripts/lib/long-runner-registry.js so content-verifier
  // can reuse it. See WE long-runner CV hardening card (issue #3).
  if (isLongRunningProduction(s)) {
    showLongRunWE.add(s.id);
  }
  showCreativeTeamIndex[s.id] = new Set();
  if (s.creativeTeam) {
    for (const m of s.creativeTeam) {
      if (m.name) showCreativeTeamIndex[s.id].add(m.name.toLowerCase().trim());
    }
  }
}

// Build URL-year cross-production guard for multi-production shows
// Pattern: review URL contains a year clearly closer to a sibling production = wrong directory
const multiProdYearGuard = buildMultiProdYearGuard(showsData.shows);
{
  const guardedCount = Object.keys(multiProdYearGuard).length;
  if (guardedCount > 0) {
    console.log(`URL-year cross-production guard active for ${guardedCount} multi-production shows`);
  }
}

// Build director cross-check lookup for multi-production shows
// Pattern: reviews in OLDER production dirs mentioning NEWER production's director = wrong production
// Builder lives in lib/prior-run-sibling.js (testable); it exempts a newer entry that declares
// this one as a priorRuns run: same production, same director (BRO-4759, Kramer/Fauci).
const multiProdDirectorGuard = buildMultiProdDirectorGuard(showsData.shows);
{
  const guardedShows = Object.keys(multiProdDirectorGuard).length;
  if (guardedShows > 0) {
    console.log(`Director cross-check guard active for ${guardedShows} multi-production shows\n`);
  }
}

// Multi-production (revival) title index for the dateless-revival guard.
// A show id is "multi-production" when its base title (same normalization as
// the director cross-check guard above) has ≥2 productions in shows.json — the
// regime where a prior production's reviews can be mis-linked to this dir. The
// dateless-revival guard (pre-opening pass below) uses this to decide whether a
// review LACKING any usable date should be held as suspect contamination.
const multiProductionTitleIds = new Set();
{
  const baseTitle = (t) => String(t || '').replace(/\s*\(.*?\)/g, '').replace(/:\s.*$/, '').trim().toLowerCase();
  const titleGroups = {};
  for (const s of showsData.shows) {
    const base = baseTitle(s.title);
    if (!base) continue;
    (titleGroups[base] = titleGroups[base] || []).push(s.id);
  }
  for (const ids of Object.values(titleGroups)) {
    if (ids.length >= 2) ids.forEach(id => multiProductionTitleIds.add(id));
  }
}

// Get all show directories (filter out orphan dirs that don't match any show in shows.json)
const validShowIds = new Set(showsData.shows.map(s => s.id));
// Stamped BEFORE the review-texts scan starts and written to reviews.json
// _meta.reviewTextsScannedAt: audit-outlet-registry.js --strict uses it as
// "has any rebuild seen this file yet?" (BRO-4401). _meta.lastUpdated is
// stamped at the END of a run, so a file that landed mid-run would look
// older than the rebuild that never saw it.
const reviewTextsScannedAt = new Date().toISOString();
// A scoped (--show=) run also loads the target's declared earlier-run entries, so the
// reviews it would inherit (BRO-4759) show up in the diagnostic instead of silently missing.
const SHOW_FILTER_IDS = (() => {
  if (!SHOW_FILTER) return null;
  const ids = new Set([SHOW_FILTER]);
  const target = showsData.shows.find(s => s.id === SHOW_FILTER);
  if (target) for (const { sibling } of findPriorRunSiblings(target, showsData.shows)) ids.add(sibling.id);
  return ids;
})();
// BRO-4786: shows under an opening-night lane lease are not rebuilt here (the lane writes their
// reviews.json rows by key). Their rows are carried over unchanged from the existing reviews.json
// just before the aggregate write below, so the file never loses a leased show.
const leaseGuard = require('./lib/opening-night-lane/lease-guard');
// BRO-4806: a lane review (provenance block + productionVerified:"aggregator") is never excluded by the corpus guards
// named in trust-model LANE_BYPASSED_GUARDS. Every gate below calls this one predicate, never re-derives it.
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const { laneRowSource } = require('./lib/opening-night-lane/trust-model'); // BRO-6623
// BRO-7766: the lease file stays out of the row-cache manifest (rebuild-row-cache SIGNATURE_CARRIED_INPUTS): the
// loop's only answer from it is leasedShowIds, which each show's signature carries ('leased' / 'absent').
if (!SHOW_FILTER) leaseGuard.syncIfMissing(); // a CI job that skipped the lease-sync action must not read "nothing leased" (2026-11-17); --show= runs are diagnostic and skip every aggregate write (per-file normalization pre-passes, BRO-7684 excerpt containment included, still write that show's files; see the --show= note above)
const leasedShowIds = new Set(leaseGuard.leasedShowIds());
if (leasedShowIds.size) console.log(`Opening-night lease: not rebuilding ${[...leasedShowIds].join(', ')}; existing rows carried over`);
const showDirs = listShowDirs(reviewTextsDir)
  .filter(f => !SHOW_FILTER_IDS || SHOW_FILTER_IDS.has(f))
  .filter(f => !leasedShowIds.has(f))
  .filter(f => {
    const fullPath = path.join(reviewTextsDir, f);
    // Skip symlinks to avoid processing the same directory twice
    if (fs.lstatSync(fullPath).isSymbolicLink()) return false;
    if (!fs.statSync(fullPath).isDirectory()) return false;
    // Skip orphaned review directories (show was renamed/merged/deleted)
    if (!validShowIds.has(f)) {
      console.warn(`  Skipping orphaned review directory: ${f}`);
      logExclusion("skippedOrphanDirs", f, "-", null, { reason: "show dir not in shows.json" });
      stats.skippedOrphanDirs = (stats.skippedOrphanDirs || 0) + 1;
      return false;
    }
    return true;
  });

console.log(`Found ${showDirs.length} show directories\n`);

const allReviews = [];
// Built row -> its review-text filename, for passes that exclude a row after the
// file loop (BRO-4954 prior-run supersede) and must still log which file it was.
const reviewSourceFile = new WeakMap();

// Load failed-fetches map for incompleteReason classification
// REBUILD_FAILED_FETCHES_PATH (verify-incremental-rebuild.js only): read a scratch copy, so the verifier can churn
// it without writing into the private review-texts checkout (BRO-7766).
const failedFetchesPath = process.env.REBUILD_FAILED_FETCHES_PATH || path.join(reviewTextsDir, 'failed-fetches.json');
// BRO-7766: read untracked; in-loop readers use hotInputs.failedFetchFor(), which records the entry each show used.
try {
  const n = hotInputs.loadFailedFetches(failedFetchesPath);
  console.log(`Loaded ${n} failed-fetch entries for incompleteReason classification`);
} catch (e) {
  console.log(`Warning: Could not load failed-fetches.json: ${e.message}`);
}

// Cross-show URL dedup: detect when the same review URL exists in multiple show directories.
// When a URL appears in two shows, the show whose opening year is closest to the review's
// publish date (or URL year) gets priority. The other is flagged wrongProduction.
//
// Delegates to canonicalizeUrlForDedup (scripts/lib/review-guards.js) so the tracking-param
// registry stays in one place — any outlet-specific tracking params added there
// (?triedRedirect, ?gaa_at, etc.) are stripped here too. Locally strips the
// scheme + www. prefix for the cross-show Map key shape callers already expect.
function normalizeUrlForDedup(url) {
    if (!url) return null;
    const canon = canonicalizeUrlForDedup(url);
    if (!canon) return null;
    return canon.replace(/^https?:\/\//, '').replace(/^www\./, '');
}
const crossShowUrlIndex = new Map();
// Every show a URL is filed under, flagged files included (crossShowUrlIndex
// skips flagged files). Used so a stale-flag self-heal never releases a copy
// of a review that is also filed under another production of the same title.
const urlShowIdsAll = new Map();
// Null-URL aggregator-relay guard (audit S6-T1, BRO-4204): (normalized
// title → market → critic) → publishDates of every review file, flagged files
// included, across the same walk. The main loop's cross-market area asks it
// whether a URL-less Theatre Record / aggregator relay on a NYC-market show
// is the same critic's review of the London same-title production (or vice
// versa) — the one signal a URL-less file still carries. Built here, beside
// crossShowUrlIndex, so the corpus is read once.
const crossMarketCriticIndexEntries = [];
const foreignShowIdsByDir = new Map(); // BRO-8503 row cache: dir -> other show ids its files name in showId
{
  for (const sid of showDirs) {
    const sDir = path.join(reviewTextsDir, sid);
    if (skipCrossShowDupeIds.has(sid)) { // _skipCrossShowDupe: test shows excluded from index
      // Still record foreign showIds for the row cache (their showNotMentioned branch reads that show).
      for (const f of fs.readdirSync(sDir).filter(x => x.endsWith('.json'))) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(sDir, f), 'utf8'));
          if (d && typeof d.showId === 'string' && d.showId && d.showId !== sid) {
            if (!foreignShowIdsByDir.has(sid)) foreignShowIdsByDir.set(sid, new Set());
            foreignShowIdsByDir.get(sid).add(d.showId);
          }
        } catch { /* malformed: the dir digest still covers it */ }
      }
      continue;
    }
    const showYear = showDateMap[sid] ? showDateMap[sid].getFullYear() : null;
    for (const f of fs.readdirSync(sDir).filter(x => x.endsWith('.json'))) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(sDir, f), 'utf8'));
        if (d && typeof d.showId === 'string' && d.showId && d.showId !== sid) {
          if (!foreignShowIdsByDir.has(sid)) foreignShowIdsByDir.set(sid, new Set());
          foreignShowIdsByDir.get(sid).add(d.showId);
        }
        if (showById[sid] && d.criticName && d.publishDate) {
          crossMarketCriticIndexEntries.push({ showId: sid, file: f, criticName: d.criticName, publishDate: d.publishDate, show: showById[sid] });
        }
        const allNorm = normalizeUrlForDedup(d.url);
        if (allNorm) {
          if (!urlShowIdsAll.has(allNorm)) urlShowIdsAll.set(allNorm, new Set());
          urlShowIdsAll.get(allNorm).add(sid);
        }
        // BRO-5245: a wrongShow file a person cleared ships, so it belongs in this index.
        if (d.wrongProduction || (d.wrongShow && !wrongShowExplicitlyCleared(d))) continue;
        const norm = allNorm;
        if (!norm) continue;
        const existing = crossShowUrlIndex.get(norm);
        // BRO-4431: split sections of one multi-show article share its URL.
        const splitGroup = multiShowSplitGroup(d, sid);
        if (existing && existing.showId !== sid) {
          if (!existing.conflicts) existing.conflicts = [];
          existing.conflicts.push({ showId: sid, file: f, showYear, splitGroup });
        } else if (!existing) {
          crossShowUrlIndex.set(norm, { showId: sid, file: f, showYear, splitGroup, conflicts: [] });
        }
      } catch { /* skip unreadable files */ }
    }
  }
  let conflictCount = 0;
  for (const [, entry] of crossShowUrlIndex) {
    if (entry.conflicts.length > 0) conflictCount++;
  }
  if (conflictCount > 0) {
    console.log(`Cross-show URL dedup: found ${conflictCount} URLs shared across multiple shows`);
  }
}
const crossMarketCriticIndex = buildCrossMarketCriticIndex(crossMarketCriticIndexEntries, parseDate);
console.log(`Cross-market critic index: ${crossMarketCriticIndex.size} (title, market, critic) keys from ${crossMarketCriticIndexEntries.length} dated files`);
crossMarketCriticIndexEntries.length = 0;

// Cross-show fullText fingerprint map: detect when the same scraped text appears under different shows
// Key: SHA-256 hash of full cleaned text (avoids false positives from shared boilerplate prefixes)
const crossShowFingerprints = new Map();

// OB→Broadway transfer guard: when an OB show transfers to Broadway, flag OB review files
// that share URLs with the Broadway directory. The critic typically updates the same URL
// for the Broadway run, so the OB copy is superseded. Without this, the OB file claims
// the URL in the crossShowUrlIndex and blocks the Broadway version.
{
  let transferFlagged = 0;
  let transferReleased = 0;
  // Build title→shows map for transfer detection
  const showsByTitle = new Map();
  const showsData = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
  for (const s of showsData.shows) {
    const normTitle = s.title.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!showsByTitle.has(normTitle)) showsByTitle.set(normTitle, []);
    showsByTitle.get(normTitle).push(s);
  }

  for (const [, group] of showsByTitle) {
    if (group.length < 2) continue;
    const obShows = group.filter(s => s.category === 'off-broadway');
    const bwShows = group.filter(isBroadwayCategory);
    if (obShows.length === 0 || bwShows.length === 0) continue;

    // BRO-4192: collect URLs of VALID Broadway copies only (not a misfiled
    // OB-era review sitting in the Broadway dir, not a flagged record), and
    // clear stale ob-broadway-transfer flags on in-run OB reviews whose URL no
    // longer has a valid Broadway twin. The flag used to be sticky, so a
    // corrected Broadway dir never released the OB original (cats-the-jellicle-
    // ball-off-broadway-2024 lost its NYT Critic's Pick this way).
    const validBwUrlsByShow = new Map();
    const allValidBwUrls = new Set();
    for (const bw of bwShows) {
      const bwDir = path.join(reviewTextsDir, bw.id);
      const urls = new Set();
      if (fs.existsSync(bwDir)) {
        for (const f of fs.readdirSync(bwDir).filter(x => isReviewTextFile(x))) {
          try {
            const d = JSON.parse(fs.readFileSync(path.join(bwDir, f), 'utf8'));
            if (isValidBroadwayCopy(d, bw)) {
              const n = normalizeUrlForDedup(d.url);
              if (n) { urls.add(n); allValidBwUrls.add(n); }
            }
          } catch {}
        }
      }
      validBwUrlsByShow.set(bw.id, urls);
    }
    for (const ob of obShows) {
      const obDir = path.join(reviewTextsDir, ob.id);
      if (!fs.existsSync(obDir)) continue;
      for (const f of fs.readdirSync(obDir).filter(x => isReviewTextFile(x))) {
        try {
          const fp = path.join(obDir, f);
          const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const norm = d.url ? normalizeUrlForDedup(d.url) : null;
          if (!shouldClearStaleObTransfer(d, !!(norm && allValidBwUrls.has(norm)), ob) || isClassAContaminated(d, ob)) continue; // BRO-8231
          const wasNote = d.wrongProductionNote || d.wrongProductionReason;
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: ob-broadway-transfer released — no valid Broadway copy shares the URL and the review is dated inside ${ob.id}'s run (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete d.wrongProductionNote;
          delete d.wrongProductionReason;
          if (isStaleScoreInput(d, ob, fp)) {
            markRescoreNeeded(d, 'wrongProduction false-positive cleared (stale ob-broadway-transfer)');
          }
          if (safeWriteReview(fp, d, { force: true })?.wrote !== false) transferReleased++;
        } catch {}
      }
    }

    for (const bw of bwShows) {
      // Only flag if Broadway show has opened (status !== 'previews')
      if (bw.status === 'previews') continue;
      const bwDir = path.join(reviewTextsDir, bw.id);
      if (!fs.existsSync(bwDir)) continue;

      const bwUrls = validBwUrlsByShow.get(bw.id) || new Set();

      // Flag matching OB files
      for (const ob of obShows) {
        const obDir = path.join(reviewTextsDir, ob.id);
        if (!fs.existsSync(obDir)) continue;
        for (const f of fs.readdirSync(obDir).filter(x => isReviewTextFile(x))) {
          try {
            const fp = path.join(obDir, f);
            const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (d.wrongProduction || d.wrongProductionManualClear) continue;
            if (!d.url) continue;
            if (shouldSkipWrongProductionAudit(d)) continue; // [GUARD:OB-BW-TRANSFER]
            if (laneBypasses(d, 'wrongProduction', ob || {})) continue; // BRO-4806: never flag a lane review
            const norm = normalizeUrlForDedup(d.url);
            if (norm && bwUrls.has(norm)) {
              // [GUARD:OB-BW-TRANSFER-483] INSIDE the URL match, not before it.
              // Before it, this skipped the shared-URL test itself for every
              // awaiting-refetch OB record and counted each one as "withheld"
              // even when no Broadway twin existed — inflating the counter and
              // widening the behaviour change past the records it is meant to
              // cover (ship-check finding, 2026-08-14).
              if (skipStaleFlagWrite(d)) continue;
              d.wrongProduction = true;
              invalidateWrongProductionAutoClear(d);
              d.wrongProductionReason = 'ob-broadway-transfer';
              d.wrongProductionNote = `OB review superseded by Broadway transfer ${bw.id} (shared URL)`;
              if (safeWriteReview(fp, d)?.wrote !== false) transferFlagged++;
            }
          } catch {}
        }
      }
    }
  }
  if (transferFlagged > 0) {
    console.log(`OB→Broadway transfer guard: flagged ${transferFlagged} OB reviews with shared URLs`);
  }
  if (transferReleased > 0) {
    console.log(`OB→Broadway transfer guard: released ${transferReleased} stale ob-broadway-transfer flags (BRO-4192)`);
  }
}

// Pre-opening guard pass: flag reviews published 90+ days before a show's earliest date
// as wrongProduction. Runs on ALL shows regardless of status — a 2019 review filed under
// a 2026 remount is wrong whether the show is in previews, open, or closed.
//
// Production-continuity exemption (Phase 1, 2026-04-29): when a show declares a
// priorRuns[] window and the review's publishDate falls inside it, the review
// is legitimate coverage of an earlier run of THIS production (workshop →
// mainstage transfer, return engagement). Skip the flag — and auto-clear any
// stale flag on the same file from a prior rebuild run.
{
  let preOpenFlagged = 0;
  let preOpenHeld = 0;
  let priorRunSkipped = 0;
  let priorRunAutoCleared = 0;
  let datelessRevivalFlagged = 0;
  let priorRunRepublishFlagged = 0;
  let republishedEarlierYearFlagged = 0;
  let otherProductionUrlFlagged = 0;
  let wrongCityHubFlagged = 0;
  let classASiblingRunFlagged = 0;
  let wrongCityHubReleased = 0;
  let flagOutranksClearHealed = 0;
  let datelessRevivalAutoCleared = 0;
  let collectedBeforePreviewsFlagged = 0;
  let collectedBeforePreviewsAutoCleared = 0;
  let staleDateGuardAutoCleared = 0;
  let anticipatoryGraceAutoCleared = 0;
  let awaitingRefetchSkipped = 0;
  for (const sid of showDirs) {
    const showEarliest = showDateMap[sid];
    if (!showEarliest) continue;
    // Long-run WE shows (opened before 2015) — skip the pre-opening GUARDS.
    // A 2004 Stage review of Phantom is perfectly valid for a show running since 1986.
    // The priorRuns/tourLegs auto-clear below still runs for them (BRO-9311): flag-wrong-production-by-date.js
    // has no long-runner skip, so it flags these shows' first-run reviews, and skipping the
    // whole loop here meant a priorRuns window declared later never released them
    // (every West End show that opened before 2015 is a "long runner" by that rule).
    const longRunSkipsGuards = !preOpeningPassScope(true, showLongRunWE.has(sid)).guards;
    const showRecord = showById[sid];
    const sDir = path.join(reviewTextsDir, sid);
    for (const f of fs.readdirSync(sDir).filter(x => x.endsWith('.json'))) {
      try {
        const fp = path.join(sDir, f);
        const d = JSON.parse(fs.readFileSync(fp, 'utf8'));

        // BRO-5000: a plan/human flag set AFTER a script's clear must take effect. The clear
        // markers (ManualClear/Override*) otherwise keep the review counted (An Oak Tree, Time Out).
        if (humanFlagOutranksScriptClear(d)) {
          invalidateWrongProductionAutoClear(d);
          const sc = retractScriptWrongProductionClear(d);
          if (sc.retracted.length) {
            console.log(`  [FLAG-OUTRANKS-CLEAR] ${sid}/${f}: retracted script clear (${sc.retracted.length} markers)`);
            if (safeWriteReview(fp, d)?.wrote !== false) flagOutranksClearHealed++;
          }
        }

        // Resolve a usable review date once (parsed publishDate, else a precise
        // date in the URL). extractDateFromUrl handles /YYYY/MM/DD/, Guardian
        // /YYYY/mon/DD/, compact YYYYMMDD and YYYY-MM-DD — a superset of the old
        // contiguous-only match, so date-bearing URLs like
        // theguardian.com/stage/2017/nov/12/ now resolve and the dated guards
        // below can flag them even post-opening. We require a FULL YYYY-MM-DD
        // (never the bare year or a month-only YYYY-MM): a year defaults to
        // July 1st and a month to the 1st, and that imprecision tripped the
        // 90-day window on genuine reviews near a month boundary (74 FPs in the
        // Class B audit 2026-04-12; a month-only blogspot date mis-flagged a
        // real Bright Star review 2026-06-17).
        // Shared by the dateless-revival auto-clear/guard and the dated
        // pre-opening guard further down.
        // LLM-guessed dates never sole basis for a stamp (BRO-4473)
        // BRO-4855: shared with scoring-delta.js's replay (same effective date).
        const reviewDate = resolveGuardReviewDate(d, showRecord);

        // Dateless-revival auto-clear: our HOLD (set below) is provisional —
        // strip it the moment the review gains a usable date (the dated guard
        // then re-decides; long runners skip the guards, so this release is
        // not run for them either) or a human overrides. Runs before the wrongProduction
        // short-circuit so a held file can recover.
        if (!longRunSkipsGuards && shouldAutoClearDatelessRevival(d, { hasUsableDate: !!reviewDate, show: showRecord, classA: isClassAContaminated(d, showRecord) })) {
          const wasNote = d.wrongProductionNote || d.wrongProductionReason || '(no marker)';
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: dateless-revival hold released (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete d.wrongProductionNote;
          if (d.wrongProductionReason === 'dateless-revival') delete d.wrongProductionReason;
          // Card #1902: a wrongProduction clear can un-exclude a file that
          // was already scored before the flag went on. isStaleScoreInput
          // gates on assignedScore + isScoreable, so a never-scored file or
          // one that's still non-includable (wrongShow etc.) is untouched.
          if (isStaleScoreInput(d, showRecord, fp)) {
            markRescoreNeeded(d, 'wrongProduction false-positive cleared (dateless-revival)');
          }
          if (safeWriteReview(fp, d, { force: true })?.wrote !== false) datelessRevivalAutoCleared++;
          // Fall through — file may still need the dated pre-opening guard.
        }

        // Collected-before-previews auto-clear (BRO-4855): same provisional
        // contract as the dateless-revival hold above. The predicate re-runs the
        // guard on the CURRENT record + show and releases once it no longer
        // fires (date arrived, priorRuns/tourLegs declared, preview date fixed).
        if (!longRunSkipsGuards && shouldAutoClearCollectedBeforePreviews(d, { hasUsableDate: !!reviewDate, show: showRecord, classA: isClassAContaminated(d, showRecord) })) {
          const wasNote = d.wrongProductionNote || d.wrongProductionReason || '(no marker)';
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: collected-before-previews hold released (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete d.wrongProductionNote;
          if (d.wrongProductionReason === COLLECTED_BEFORE_PREVIEWS_REASON) delete d.wrongProductionReason;
          if (isStaleScoreInput(d, showRecord, fp)) {
            markRescoreNeeded(d, 'wrongProduction false-positive cleared (collected-before-previews)');
          }
          if (safeWriteReview(fp, d, { force: true })?.wrote !== false) collectedBeforePreviewsAutoCleared++;
          // Fall through — file may still need the dated pre-opening guard.
        }

        // Production-continuity auto-clear: strip stale Pre-opening/Date guard
        // flags on files whose publishDate now falls inside a priorRuns window.
        // Respects manual reasons + high-confidence CV (mirrors URL-year auto-clear).
        // Also strips the auto-set wrongProductionReason values written by date
        // setters (e.g. collect-review-texts.js anticipatory gate's
        // "anticipatory_pre_opening_post"); ALL operator-set reasons are protected.
        if ((shouldAutoClearWrongProductionPriorRun(d, showRecord) || shouldAutoClearWrongProductionTourLeg(d, showRecord)) && !isClassAContaminated(d, showRecord)) { // BRO-8231
          const wasNote = d.wrongProductionNote || d.wrongProductionReason || '(no marker)';
          // BRO-2841: read BEFORE the note is deleted below (the predicate keys on it).
          const wasAdjudicatedTour = isAdjudicatedTourVerdict(d);
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: priorRuns/tourLegs covers publishDate (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete d.wrongProductionNote;
          // Strip auto-set wrongProductionReason values (anticipatory ingest gate
          // exact match + CV-promoted prefixes). Operator-set reasons are
          // protected — shouldAutoClearWrongProductionPriorRun would have already
          // refused to clear if reason was operator-set.
          const reason = d.wrongProductionReason || '';
          if (reason === 'anticipatory_pre_opening_post') {
            delete d.wrongProductionReason;
            delete d.wrongProductionDetail;
            delete d.wrongProductionDetectedAt;
            delete d.wrongProductionDetectedBy;
            delete d.anticipatoryGateOutletCategory;
            delete d.anticipatoryGateDaysBeforeOpening;
            restoreParkedFullText(d, { keepIfCvWrongProduction: true }); // BRO-8324: put the parked body back
          } else if (reason.startsWith('CV-promoted:') || reason.startsWith('CV-low-but-strong-signal:')) {
            delete d.wrongProductionReason;
          } else if (wasAdjudicatedTour) {
            // BRO-2841: see supersedeAdjudicatedTourVerdict (marker cleanup +
            // allowTourSignal so the tour guard/adjudicator cannot flap).
            supersedeAdjudicatedTourVerdict(d);
          }
          // Card #1902: see the dateless-revival auto-clear above — same gate.
          if (isStaleScoreInput(d, showRecord, fp)) {
            markRescoreNeeded(d, 'wrongProduction false-positive cleared (priorRuns/tourLegs)');
          }
          if (safeWriteReview(fp, d, { force: true })?.wrote !== false) priorRunAutoCleared++;
          // Fall through — don't skip, file may still need other guards
        }

        // Long-runners stop here: the priorRuns/tourLegs clear above applies, the
        // provisional-hold releases above and the guards below do not (a release
        // relies on the dated guard to re-decide, which long runners skip).
        if (longRunSkipsGuards) continue;

        // Stale dated pre-opening guard auto-clear: the dated guard below
        // short-circuits on d.wrongProduction, so a flag set when the review had
        // a bad/old date is NEVER re-evaluated after the date is corrected
        // (adjudication / re-scrape). Re-run the dated guard on the CURRENT
        // reviewDate; if the date now sits inside the show's valid window the
        // original basis is gone — clear the stale flag. Only the dated guard's
        // own flag is matched (note prefix `Pre-opening guard:`); operator / CV /
        // dateless-revival / manual flags are never touched. 145 genuine reviews
        // recovered 2026-06-28 (e.g. all-my-sons-west-end-2025 Guardian/Arifa
        // Akbar, held by a long-gone 2025-07-01 date).
        if (reviewDate && d.wrongProduction === true &&
            isDatedGuardNote(d.wrongProductionNote) &&
            !d.wrongProductionManualClear && !humanClearsWrongProduction(d) &&
            !d.allowEarlyDate) {
          // Current run only: a date inside a priorRun/tourLeg is cleared by
          // the prior-run block above, which refuses operator reasons and
          // high-confidence CV wrongArticle. Letting evaluateDateGuard's
          // show.priorRuns fallback clear it here would bypass those refusals.
          const dgDecision = evaluateDateGuard({ pubDate: reviewDate, show: showRecord, outletId: d.outletId, priorRuns: null, tourLegs: null });
          // Belt and braces: a priorRuns window marked inheritReviews:false is
          // never a reason to clear (BRO-5285).
          const nowInWindow = dgDecision.flag === false && !isWithinOptOutPriorRun(reviewDate, showRecord?.priorRuns);
          if (shouldAutoClearStaleDateGuard(d, { nowInWindow }) && !isClassAContaminated(d, showRecord)) { // BRO-8231
            const wasNote = d.wrongProductionNote;
            d.wrongProduction = false;
            d.wrongProductionAutoCleared = `rebuild: dated pre-opening guard re-evaluated in-window (was: ${wasNote})`;
            d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
            delete d.wrongProductionNote;
            if (isStaleScoreInput(d, showRecord, fp)) markRescoreNeeded(d, 'wrongProduction false-positive cleared (stale dated pre-opening guard)');
            if (safeWriteReview(fp, d, { force: true })?.wrote !== false) staleDateGuardAutoCleared++;
            // Fall through — file may still need other guards (duplicateOf etc.)
          }
        }

        // Stale anticipatory-gate auto-clear (BRO-39): collect-review-texts.js's
        // ingest gate never re-runs on an already-flagged file, so a file flagged
        // while the show's category lookup fell through to the 2-day Broadway
        // default (or before an openingDate correction landed) can carry a
        // permanently stale anticipatory_pre_opening_post flag even though the
        // SAME gate, re-run today with the show's CURRENT category/openingDate,
        // no longer rejects it. Both reviewDate AND showOpeningDateMap[sid] are
        // null-guarded — isAnticipatoryPreviewPost short-circuits rejected:false
        // on either a missing publishDate OR a missing openingDate, which would
        // be exactly backwards here. showEarliest (used to gate this whole loop)
        // is NOT a substitute: earliestShowDate() falls back to previewsStartDate
        // when openingDate is null, so a still-in-previews show with no confirmed
        // opening would otherwise silently read as "not rejected" and every
        // anticipatory flag on it would auto-clear regardless of actual date
        // proximity — showOpeningDateMap is the openingDate-ONLY map built
        // above for exactly this kind of publishDate-vs-real-opening comparison.
        // Also mirrors the stale-date-guard block's manual/human-override gate
        // just above, so an operator's explicit call is never overridden.
        if (reviewDate && showOpeningDateMap[sid] && d.wrongProduction === true &&
            d.wrongProductionReason === 'anticipatory_pre_opening_post' &&
            !d.wrongProductionManualClear && !humanClearsWrongProduction(d) &&
            !d.allowEarlyDate) {
          const anticipRecheck = isAnticipatoryPreviewPost(
            reviewDate.toISOString().slice(0, 10),
            showOpeningDateMap[sid].toISOString().slice(0, 10),
            d.outletId,
            {
              category: showRecord && showRecord.category,
              previewsStartDate: showRecord && showRecord.previewsStartDate, // BRO-8324
              url: d.url, // BRO-8471: regional review-slug grace
              text: d.fullText || d.wrongFullText, // same order as collect-review-texts.js
              showVenue: showRecord && showRecord.venue,
              // BRO-2828: humanReviewedEarlyPublish is the documented operator
              // opt-out for the anticipatory gate, but this recheck used to
              // drop it, so the opt-out could not clear a flag from here. The
              // only other exit was collect-review-texts.js's wrong_content
              // URL-recovery cleanup, which now honors the same field and
              // therefore no longer deletes the flag indiscriminately — so
              // without this line an operator setting the flag would have no
              // path to clear it at all.
              humanReviewedEarlyPublish: d.humanReviewedEarlyPublish === true,
            }
          );
          if (shouldAutoClearAnticipatoryGrace(d, { stillRejected: anticipRecheck.rejected }) && !isClassAContaminated(d, showRecord)) { // BRO-8231
            const wasDetail = d.wrongProductionDetail || '(no detail)';
            d.wrongProduction = false;
            d.wrongProductionAutoCleared = `rebuild: anticipatory gate re-evaluated in-grace (was: ${wasDetail})`;
            d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
            delete d.wrongProductionReason;
            delete d.wrongProductionDetail;
            delete d.wrongProductionDetectedAt;
            delete d.wrongProductionDetectedBy;
            delete d.anticipatoryGateOutletCategory;
            delete d.anticipatoryGateDaysBeforeOpening;
            restoreParkedFullText(d, { keepIfCvWrongProduction: true }); // BRO-8324: put the parked body back
            if (isStaleScoreInput(d, showRecord, fp)) {
              markRescoreNeeded(d, 'wrongProduction false-positive cleared (anticipatory grace re-evaluated)');
            }
            if (safeWriteReview(fp, d, { force: true })?.wrote !== false) anticipatoryGraceAutoCleared++;
            // Fall through — file may still need other guards
          }
        }

        // Prior-run republish self-release (BRO-4641): our flag is body-text-derived, so it
        // lifts when the detector no longer matches (refetched body, or the show gained
        // a declared priorRuns window). Manual/human decisions are never touched.
        if (shouldReleasePriorRunRepublish(d, showRecord) && !isClassAContaminated(d, showRecord)) { // BRO-8231
          const wasNote = d.wrongProductionNote;
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: prior-run republish no longer detected (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete d.wrongProductionNote;
          delete d.wrongProductionReason;
          if (isStaleScoreInput(d, showRecord, fp)) markRescoreNeeded(d, 'wrongProduction cleared (prior-run republish no longer detected)');
          safeWriteReview(fp, d, { force: true });
          console.log(`  [PRIOR-RUN-REPUBLISH-RELEASED] ${sid}/${f}`);
        }
        // Other-production url self-release (BRO-5015): same contract as above.
        if (shouldReleaseOtherProductionUrl(d, showRecord) && !isClassAContaminated(d, showRecord)) { // BRO-8231
          const wasNote = d.wrongProductionNote;
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: other-production url no longer detected (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete d.wrongProductionNote;
          delete d.wrongProductionReason;
          if (isStaleScoreInput(d, showRecord, fp)) markRescoreNeeded(d, 'wrongProduction cleared (other-production url no longer detected)');
          safeWriteReview(fp, d, { force: true });
          console.log(`  [OTHER-PRODUCTION-URL-RELEASED] ${sid}/${f}`);
        }

        // BRO-8473: lift our own wrong_city_hub flag once the show's city and the url's BWW hub agree again.
        if (shouldReleaseWrongCityHub(d, showRecord) && !isClassAContaminated(d, showRecord)) {
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: BWW hub / outlet country now matches the show city (was: ${d.wrongProductionNote || d.wrongProductionDetail || WRONG_CITY_HUB_REASON})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          for (const k of ['wrongProductionNote', 'wrongProductionReason', 'wrongProductionDetail', 'wrongProductionDetectedAt', 'wrongProductionDetectedBy']) delete d[k];
          restoreParkedFullText(d, { keepIfCvWrongProduction: true, source: WRONG_CITY_HUB_REASON }); // the ingest gate parked the body
          if (isStaleScoreInput(d, showRecord, fp)) markRescoreNeeded(d, 'wrongProduction cleared (BWW hub / outlet country matches show city)');
          if (safeWriteReview(fp, d, { force: true })?.wrote !== false) wrongCityHubReleased++;
        }

        // BRO-8229: lift our own class-A sibling-run flag once the file is no longer class A.
        const caRelease = isClassAContaminated.classify(d, showRecord);
        if (shouldReleaseClassALeakFlag(d, { classA: caRelease.isClassA, computable: caRelease.thisDiff != null, held: isWrongProductionHeld(d) })) {
          const wasNote = d.wrongProductionNote;
          d.wrongProduction = false;
          d.wrongProductionAutoCleared = `rebuild: no longer a class-A sibling-run review (was: ${wasNote})`;
          d.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          for (const k of ['wrongProductionNote', 'wrongProductionReason', 'wrongProductionSiblingId']) delete d[k];
          if (isStaleScoreInput(d, showRecord, fp)) markRescoreNeeded(d, 'wrongProduction cleared (no longer class-A sibling-run)');
          safeWriteReview(fp, d, { force: true });
          console.log(`  [CLASS-A-SIBLING-RUN-RELEASED] ${sid}/${f}`);
        }

        if (d.wrongProduction || d.wrongShow) continue;

        // Records mid-URL-correction are NOT evidence: the body has not been
        // refetched, so publishDate may still describe the OLD article. Both
        // guards below derive a flag from that date, producing exactly the
        // state audit-stale-flag-after-url-correction.js reports. NOTE: that
        // sweep never cleared anything, and its `--fix` drain was deleted on
        // 2026-08-14 — a match there is usually a CORRECT flag, so the loop it
        // used to close was drain(by hand)→rebuild→re-flag, not gate→re-flag.
        //
        // scripts/flag-wrong-production-by-date.js got this skip on 2026-08-13
        // and the gate STILL came back red hours later, because this file
        // carries its own inline copy of the same decision (notes
        // `Pre-opening guard:` / `Dateless revival guard:`). Same predicate,
        // imported — not re-implemented — so the two cannot drift apart again.
        // shouldWithholdStaleExclusionFlag, not the bare predicate: this line
        // predates the shared helper and kept the two-policies-for-one-invariant
        // split the helper exists to end (ship-check finding, 2026-08-14). An
        // operator-cleared record now falls through to the manual-clear
        // handling below rather than being skipped here.
        // Gates every content-independent wrongProduction guard below shares.
        const wpAuditOpen = !d.wrongProductionCleared && !humanClearsWrongProduction(d) && !shouldSkipWrongProductionAudit(d) && !laneHolds(d, 'wrongProduction');
        // BRO-5015 other-production url guard (flag path); urlOnly skips the
        // publishDate-reading class-G rule for a file whose date is known stale.
        const flagOtherProductionUrl = (rec, opts) => {
          const sig = detectOtherProductionUrl(rec, showRecord, opts);
          if (!sig) return false;
          console.log(`  [OTHER-PRODUCTION-URL] ${sid}/${f}: ${sig.signal} — ${sig.detail}`);
          rec.wrongProduction = true;
          invalidateWrongProductionAutoClear(rec);
          rec.wrongProductionReason = OTHER_PRODUCTION_URL_REASON;
          rec.wrongProductionNote = `Other-production url guard: ${sig.detail}`;
          if (safeWriteReview(fp, rec)?.wrote !== false) otherProductionUrlFlagged++;
          return true;
        };
        // BRO-8473: a BWW regional review whose city hub (/palm-springs/article/...) is outside the show's region
        // belongs to another production. Url-only, so it applies to files mid-URL-correction too.
        if (wpAuditOpen) {
          const cityHub = shouldFlagWrongCityHub(d, showRecord);
          if (cityHub.flag) {
            console.log(`  [WRONG-CITY-HUB] ${sid}/${f}: ${cityHub.detail}`);
            d.wrongProduction = true;
            invalidateWrongProductionAutoClear(d);
            d.wrongProductionReason = WRONG_CITY_HUB_REASON;
            d.wrongProductionNote = `Wrong-city hub guard: ${cityHub.detail}`;
            if (safeWriteReview(fp, d)?.wrote !== false) wrongCityHubFlagged++;
            continue;
          }
        }
        // BRO-8229 (flag side): a strict class-A leak (dated next to a same-title sibling
        // run's opening, >180d from this one's) is that sibling's review. No date guard
        // sees it when this show's own window is open-ended or wrong, so it stayed live
        // until a human moved it while the zero-tolerance audit gate sat red (5 of 9
        // incidents, Nov-Dec 2026). Runs before the refetch/reroute/allowEarlyDate skips
        // below on purpose: none of them approves showing another run's review.
        {
          const ca = isClassAContaminated.classify(d, showRecord);
          // isIncludableForRebuild last (costly, and only reached for class-A files): an already
          // excluded file is shown to no one, same rule as the audit's class-A count.
          if (shouldFlagClassALeak(d, { classA: ca.isClassA, laneHeld: laneHolds(d, 'wrongProduction'), humanCleared: humanClearsWrongProduction(d), dateUnreliable: shouldWithholdStaleExclusionFlag(d), declaredRunHasPage: ca.declaredRunHasPage })
              && isIncludableForRebuild(d, showRecord, fp)) {
            const note = `Class-A sibling-run guard: review ${d.publishDate} is ${Math.round(ca.thisDiff)}d from this production's opening but ${Math.round(ca.sibDiff)}d from ${ca.sibId}'s — that run's review`;
            console.log(`  [CLASS-A-SIBLING-RUN] ${sid}/${f}: ${note}`);
            retractScriptWrongProductionClear(d); // BRO-9676: a prior-run clear is superseded; no-op without one
            d.wrongProduction = true;
            invalidateWrongProductionAutoClear(d);
            d.wrongProductionReason = CLASS_A_FLAG_REASON;
            d.wrongProductionNote = note;
            if (ca.sibId) d.wrongProductionSiblingId = ca.sibId;
            if (safeWriteReview(fp, d)?.wrote !== false) classASiblingRunFlagged++;
            continue;
          }
        }
        if (shouldWithholdStaleExclusionFlag(d)) {
          // The withhold exists because publishDate may describe the OLD article.
          // The url's own signals do not read publishDate, and a url-swapped file
          // with no refetched body is exactly where a prior production's url
          // lands (la-traviata 2026, BRO-5015), so they still apply here.
          if (wpAuditOpen && !d.routedFromShowId && !d.allowEarlyDate && !d.wrongProductionManualClear
            && flagOtherProductionUrl(d, { urlOnly: true })) continue;
          awaitingRefetchSkipped++; continue;
        }
        // routedFromShowId: already rerouted — publish date reflects the original show's era
        if (d.routedFromShowId) continue;
        // allowEarlyDate bypasses all date-based flagging
        if (d.allowEarlyDate) continue;
        // Respect manual clears UNLESS publishDate is >365 days before the show's
        // earliest date — a prior-production review is wrong regardless of manual override.
        // Threshold raised from 180→365 and requires publishDate specifically (no URL fallback)
        // because the 180-day threshold combined with URL-extracted dates caused false overrides.
        // BRO-7085: a SCRIPT's clear (sweep verdict) still faces the republish-marker guard below
        // (An Oak Tree: in-window republish date + script ManualClear exited here before it ran).
        const republishOpen = republishGuardOpen(d, { auditOpen: wpAuditOpen, laneHeld: laneHolds(d, 'wrongProduction') });
        const retractScriptClearForRepublish = () => { if (!wpAuditOpen) retractScriptWrongProductionClear(d); };
        let republishOnly = false;
        if (d.wrongProductionManualClear) {
          let mcReviewDate = parseDate(d.publishDate);
          if (!mcReviewDate || (showEarliest - mcReviewDate) <= 365 * 86400000) {
            if (!(republishOpen && !wpAuditOpen)) continue;
            republishOnly = true;
          }
          // Extreme date mismatch (>1 year with reliable publishDate) — override manual clear
        }
        // Prior-run republish guard (BRO-4641): body text says the review is of an
        // EARLIER production (e.g. "based on the 2025 performance at the Asylum
        // Theater") even though the page was republished with an in-window date.
        // Runs regardless of reviewDate: the date guards cannot see this.
        // lane-guarded: wpAuditOpen includes laneHolds(d, 'wrongProduction')
        if (republishOpen) {
          const republish = detectPriorRunRepublish({ text: d.fullText, show: showRecord });
          if (republish.flag) {
            console.log(`  [PRIOR-RUN-REPUBLISH] ${sid}/${f}: ${republish.reason} — "${republish.evidence}"`);
            retractScriptClearForRepublish();
            d.wrongProduction = true;
            invalidateWrongProductionAutoClear(d);
            d.wrongProductionReason = 'prior-run-republish';
            d.wrongProductionNote = `Prior-run republish guard: ${republish.reason} — "${republish.evidence}"`;
            if (safeWriteReview(fp, d)?.wrote !== false) priorRunRepublishFlagged++;
            continue;
          }
          // BRO-5015: the url itself proves another production (a /2022/ path on a
          // 2026 run, a timeout.com/london page on a NYC show). The date guards below
          // trust publishDate, which a url swap or republish can stamp with the
          // current run's date.
          if (wpAuditOpen && flagOtherProductionUrl(d)) continue;
          // BRO-5000: a page that says outright it was written in an earlier year
          // ("This review is from 2025") on a show with no declared run in that year.
          const earlier = evaluateRepublishedReview({ fullText: d.fullText, show: showRecord, publishDate: d.publishDate });
          if (earlier.exclude) {
            console.log(`  [REPUBLISHED-EARLIER-YEAR] ${sid}/${f}: "${earlier.snippet}"`);
            retractScriptClearForRepublish();
            d.wrongProduction = true;
            invalidateWrongProductionAutoClear(d);
            d.wrongProductionReason = earlier.reason;
            d.wrongProductionNote = `Republished-page guard: "${earlier.snippet}" names ${earlier.markerYear}, before this production's first date`;
            if (safeWriteReview(fp, d)?.wrote !== false) republishedEarlierYearFlagged++;
            continue;
          }
        }
        if (republishOnly) continue; // a script-cleared record gets only the republish checks above
        // (reviewDate resolved above, shared with the dateless-revival auto-clear.
        // YYYY-only URL fallback intentionally omitted: a year alone defaults to
        // July 1st — too imprecise for the pre-window guard, caused 74 false positives
        // in the Class B audit 2026-04-12. Only YYYYMMDD is specific enough.)
        // Pre-window flag pass — shared predicate with the inclusion pass
        // (evaluatePreWindowInclusion). Category-agnostic on purpose: 60d before
        // the earliest show date is implausible for every market, and the 21d/35d
        // standalone flagger (flag-wrong-production-by-date.js) stays the
        // fine-grained layer with its own UK grace machinery.
        if (reviewDate && !d.wrongProductionCleared && !humanClearsWrongProduction(d) && !shouldSkipWrongProductionAudit(d)) {
          const preWindow = evaluatePreWindowInclusion({
            pubDate: reviewDate,
            showEarliest,
            isFlexCategory: true,
            priorRuns: showRecord && preWindowPriorRuns(sid),
            tourLegs: showRecord && showRecord.tourLegs,
          });
          // Production-continuity skip: review falls inside a declared priorRuns window
          if (preWindow.reason === 'prior-run window') {
            priorRunSkipped++;
            continue;
          }
          if (preWindow.exclude && laneHolds(d, 'wrongProduction')) continue;
          if (preWindow.exclude) {
            // Current-run corroboration guard (care-west-end-2026 misparse
            // incident 2026-07-11): Theatre Record archiving this review under
            // an in-window month contradicts the early date — likely a
            // misparsed publishDate. HOLD the auto-flag: the review stays live (BRO-9550: no person reviews it).
            // rebuildPreWindowHold, not bare strength === 'strong': cv-affirms-
            // production alone holds only inside the 180-day line, same rule as
            // flag-wrong-production-by-date.js (BRO-4884). Without it a 2018
            // review 3084d early stayed unflagged every rebuild (BRO-5877).
            const { hold, corrob } = rebuildPreWindowHold({ review: d, show: showRecord });
            if (hold) {
              console.log(`  [PRE-OPENING-HELD] ${sid}/${f}: date ${reviewDate.toISOString().split('T')[0]} pre-window but current-run corroboration [${corrob.signals.join(', ')}] — kept live (the date is treated as misparsed), NOT auto-flagged`);
              preOpenHeld++;
            } else {
              console.log(`  [PRE-OPENING] ${sid}/${f}: review ${reviewDate.toISOString().split('T')[0]} is ${preWindow.threshold}+ days before show ${showEarliest.toISOString().split('T')[0]}${corrob.strength === 'weak' ? ` (weak corroboration: ${corrob.signals.join(', ')} — verify live date if this outlet matters)` : ''}`);
              d.wrongProduction = true;
              invalidateWrongProductionAutoClear(d);
              d.wrongProductionNote = `Pre-opening guard: pre-window date — review dated ${reviewDate.toISOString().split('T')[0]} is ${preWindow.threshold}+ days before show starts ${showEarliest.toISOString().split('T')[0]}`;
              if (safeWriteReview(fp, d)?.wrote !== false) preOpenFlagged++;
            }
          }
        } else if (!reviewDate && !d.wrongProductionCleared && !humanClearsWrongProduction(d) && !shouldSkipWrongProductionAudit(d)) {
          // Dateless-revival guard: a review with NO usable date escapes every
          // dated guard above and defaults to includable. On a multi-production
          // (revival) title that has NOT yet opened, that is necessarily a
          // mis-linked prior-production review — critics have not filed for the
          // current production yet (CV cannot rescue — it false-confirms same-
          // title prior productions; see feedback_llm_verifier_hallucinates).
          // HOLD it as wrongProduction; the flag persists past the open flip and
          // the auto-clear above releases it the moment a usable date or human
          // override arrives.
          const verdict = evaluateDatelessRevivalGuard({
            hasUsableDate: false,
            isMultiProductionTitle: multiProductionTitleIds.has(sid),
            show: showRecord,
          });
          if (verdict.flag && !laneHolds(d, 'wrongProduction')) {
            console.log(`  [DATELESS-REVIVAL] ${sid}/${f}: no usable date on not-yet-opened multi-production title`);
            d.wrongProduction = true;
            invalidateWrongProductionAutoClear(d);
            d.wrongProductionReason = 'dateless-revival';
            d.wrongProductionNote = `Dateless revival guard: no publishDate on multi-production title that has not yet opened — unverified production (show starts ${showEarliest.toISOString().split('T')[0]})`;
            if (safeWriteReview(fp, d)?.wrote !== false) datelessRevivalFlagged++;
          } else if (!verdict.flag && !laneHolds(d, 'wrongProduction')) {
            // Collected-before-previews guard (BRO-4855): the dateless-revival
            // hold above only covers multi-production titles. On ANY title, a
            // dateless review we first saw before the production's first
            // preview cannot be a review of it (Two Girls 2026 carried four
            // School Girls excerpts first seen 6 days before previews). Holds
            // regardless of open status; released by the auto-clear above.
            const cbp = shouldFlagCollectedBeforePreviews(d, { hasUsableDate: false, show: showRecord });
            if (cbp.flag) {
              console.log(`  [COLLECTED-BEFORE-PREVIEWS] ${sid}/${f}: dateless, first seen ${cbp.firstSeen}, before first preview ${cbp.anchor}`);
              d.wrongProduction = true;
              invalidateWrongProductionAutoClear(d);
              d.wrongProductionReason = COLLECTED_BEFORE_PREVIEWS_REASON;
              d.wrongProductionNote = `${COLLECTED_BEFORE_PREVIEWS_NOTE_PREFIX}: no publishDate and first seen ${cbp.firstSeen}, before this production's first preview ${cbp.anchor} — review of another staging`;
              if (safeWriteReview(fp, d)?.wrote !== false) collectedBeforePreviewsFlagged++;
            }
          }
        }
      } catch { /* skip unreadable */ }
    }
  }
  if (preOpenFlagged > 0) {
    console.log(`Pre-opening guard: flagged ${preOpenFlagged} reviews as wrongProduction\n`);
  }
  if (awaitingRefetchSkipped > 0) {
    console.log(`Pre-opening guard: skipped ${awaitingRefetchSkipped} reviews awaiting URL-correction refetch (publishDate describes the old article)\n`);
  }
  if (preOpenHeld > 0) {
    console.log(`Pre-opening guard: HELD ${preOpenHeld} reviews (current-run corroboration contradicts the date, so they stay live)\n`);
  }
  if (flagOutranksClearHealed > 0) {
    console.log(`Flag-outranks-clear: retracted a script clear on ${flagOutranksClearHealed} reviews a later plan flagged\n`);
  }
  if (classASiblingRunFlagged > 0) {
    console.log(`Class-A sibling-run guard: flagged ${classASiblingRunFlagged} (review dated with a same-title sibling run, BRO-8229)\n`);
  }
  if (wrongCityHubFlagged > 0 || wrongCityHubReleased > 0) {
    console.log(`Wrong-city hub guard: flagged ${wrongCityHubFlagged}, released ${wrongCityHubReleased} (BWW hub outside the show's region)\n`);
  }
  if (otherProductionUrlFlagged > 0) {
    console.log(`Other-production url guard: flagged ${otherProductionUrlFlagged} reviews whose url proves another production\n`);
  }
  if (republishedEarlierYearFlagged > 0) {
    console.log(`Republished-page guard: flagged ${republishedEarlierYearFlagged} reviews that name an earlier year\n`);
  }
  if (priorRunRepublishFlagged > 0) {
    console.log(`Prior-run republish guard: flagged ${priorRunRepublishFlagged} reviews of an earlier production\n`);
  }
  if (datelessRevivalFlagged > 0) {
    console.log(`Dateless-revival guard: held ${datelessRevivalFlagged} dateless reviews on recent revival titles\n`);
  }
  if (datelessRevivalAutoCleared > 0) {
    console.log(`Dateless-revival guard: auto-cleared ${datelessRevivalAutoCleared} reviews (date/override arrived)\n`);
  }
  if (collectedBeforePreviewsFlagged > 0) {
    console.log(`Collected-before-previews guard: held ${collectedBeforePreviewsFlagged} dateless reviews first seen before their show's first preview\n`);
  }
  if (collectedBeforePreviewsAutoCleared > 0) {
    console.log(`Collected-before-previews guard: auto-cleared ${collectedBeforePreviewsAutoCleared} reviews (date/priorRuns/override arrived)\n`);
  }
  if (priorRunAutoCleared > 0) {
    console.log(`Pre-opening guard: auto-cleared ${priorRunAutoCleared} reviews via priorRuns window\n`);
  }
  if (priorRunSkipped > 0) {
    console.log(`Pre-opening guard: skipped ${priorRunSkipped} reviews via priorRuns window\n`);
  }
  if (staleDateGuardAutoCleared > 0) {
    console.log(`Pre-opening guard: auto-cleared ${staleDateGuardAutoCleared} stale flags (date corrected, now in-window)\n`);
  }
  if (anticipatoryGraceAutoCleared > 0) {
    console.log(`Pre-opening guard: auto-cleared ${anticipatoryGraceAutoCleared} stale anticipatory-gate flags (re-evaluated in-grace)\n`);
  }
  stats.preOpeningFlagged = preOpenFlagged;
  stats.priorRunAutoCleared = priorRunAutoCleared;
  stats.priorRunSkipped = priorRunSkipped;
  stats.datelessRevivalFlagged = datelessRevivalFlagged;
  stats.datelessRevivalAutoCleared = datelessRevivalAutoCleared;
  stats.collectedBeforePreviewsFlagged = collectedBeforePreviewsFlagged;
  stats.collectedBeforePreviewsAutoCleared = collectedBeforePreviewsAutoCleared;
  stats.staleDateGuardAutoCleared = staleDateGuardAutoCleared;
  stats.anticipatoryGraceAutoCleared = anticipatoryGraceAutoCleared;
}

// Stale --unknown filename cleanup: when a file is named --unknown but its critic was enriched,
// rename it to match the enriched critic name. If a named file already exists, merge unique fields
// from the --unknown file into it and delete the stale --unknown file. This prevents duplicate
// entries in validate-review-texts.js (which keys on JSON criticName, not filename).
{
  let renamedCount = 0, mergedCount = 0, errorCount = 0, skippedFlaggedCount = 0, skippedLockedCount = 0, skippedProtectedCount = 0, skippedSameUrlCount = 0;
  for (const sid of showDirs) {
    const sDir = path.join(reviewTextsDir, sid);
    const unknownFiles = fs.readdirSync(sDir).filter(f => f.endsWith('.json') && f.includes('--unknown'));
    for (const f of unknownFiles) {
      try {
        const filePath = path.join(sDir, f);
        const d = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const critic = (d.criticName || '').trim();
        if (!critic || critic.toLowerCase() === 'unknown' || critic.toLowerCase() === 'unnamed') continue;
        // Critic was enriched — filename is stale
        const outletId = normalizeOutletCanonical(d.outletId || d.outlet);
        const expectedFilename = generateReviewFilename(outletId, critic);
        if (expectedFilename === f) continue; // Already correct (shouldn't happen but guard)
        const expectedPath = path.join(sDir, expectedFilename);
        if (fs.existsSync(expectedPath)) {
          // Named file exists — merge unique fields from --unknown, then delete it.
          // Guarded: an exclusion-flagged source never folds into an unflagged
          // target (totoro contamination, Notion 39b637c5-416f-815e), and a
          // source a person cleared is never deleted (BRO-5130) — leave it.
          const existingData = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
          const mergeResult = mergeUniqueReviewFields(existingData, d);
          if (mergeResult.action === 'skip-protected-source') { skippedProtectedCount++; continue; }
          if (mergeResult.action !== 'merged') { skippedFlaggedCount++; continue; }
          if (mergeResult.changed) {
            writeReviewOrThrow(expectedPath, existingData);
          }
          // Clear any sibling files that point at this file via duplicateOf —
          // otherwise the audit-duplicate-of-url-mismatch CI gate flags them
          // as sibling-missing and Data Validation fails until --fix runs.
          cascadeClearDuplicateRefs(sDir, f, { show: showById[sid] });
          fs.unlinkSync(filePath);
          mergedCount++;
        } else {
          // No named file — rename through the write guard (moves the
          // llm-score sidecar, refuses sparse-hidden targets) and repoint
          // sibling duplicate pointers at the old name (2026-09-29 ship-check:
          // a raw rename left broken_duplicate_ref siblings).
          renameAndRepoint(makeDirIO(sDir, false), f, expectedFilename, d, sid);
          renamedCount++;
        }
      } catch (e) {
        if (e.code === 'LOCKED') { skippedLockedCount++; continue; } // _locked refused the rename
        if (e.code === 'SAME_URL') { skippedSameUrlCount++; continue; } // BRO-3557: url already filed under another name; dedup keeps one
        errorCount++;
        console.warn(`  [stale-unknown] Error processing ${sid}/${f}: ${e.message}`);
      }
    }
  }
  if (renamedCount > 0 || mergedCount > 0 || skippedFlaggedCount > 0 || skippedLockedCount > 0 || skippedProtectedCount > 0) {
    console.log(`Stale --unknown cleanup: ${renamedCount} renamed, ${mergedCount} merged+deleted, ${skippedFlaggedCount} flagged tombstones left in place${skippedProtectedCount ? `, ${skippedProtectedCount} human-cleared kept` : ''}${skippedLockedCount ? `, ${skippedLockedCount} skipped (_locked)` : ''}${errorCount ? `, ${errorCount} errors` : ''}`);
  }
  stats.staleUnknownSkippedProtected = skippedProtectedCount;
  stats.staleUnknownSkippedLocked = skippedLockedCount;
  stats.staleUnknownSkippedSameUrl = skippedSameUrlCount;
  stats.staleUnknownRenamed = renamedCount;
  stats.staleUnknownMerged = mergedCount;
  stats.staleUnknownSkippedFlagged = skippedFlaggedCount;
}

// Stale outlet-mismatch cleanup: when a file's outlet prefix doesn't match the outletId in JSON
// (e.g., timeout--critic.json but outletId is "timeout-london" due to URL-based resolution),
// rename or merge into the correctly-named file.
// Uses fresh readdirSync per directory (not cached from Pass 1) to see renamed files correctly.
//
// Excludes BLOCKLIST_FILENAME (_blocklist.json): that sidecar is
// {urls:[...]} metadata (scripts/lib/poller-blocklist.js), not a review, so
// it has neither outletId/outlet nor criticName. Without this guard,
// normalizeOutletCanonical(undefined) returns the literal string 'unknown'
// (never falsy), so the `!jsonOutlet` short-circuit below never fires for
// it; fileOutlet becomes the whole filename ('_blocklist.json', since there's
// no '--' to split on), the two never match, and the file gets renamed to
// unknown--unknown.json — exactly the BRO-1011 regression (midnight-at-the
// -never-get-west-end-2026 / trainspotting-the-musical-west-end-2026,
// 2026-08-22): a "Rebuild Reviews (Fast)" run silently undid a prior manual
// fix that had restored the correct _blocklist.json filename.
//
// URL edition first (2026-09-29): a name-derived outletId can disagree with a
// path-split edition URL (timeout.com/london filed as "timeout"). The JSON
// outletId + outlet are rewritten before the rename/merge below, which is
// keyed on the JSON outletId: renaming alone would be flipped back next run,
// and scoring would keep reading the wrong edition's tier.
//
// Flagged tombstones (2026-09-29): a misnamed exclusion-flagged source is
// refused by mergeUniqueReviewFields and used to stay forever. It is now
// deleted when flaggedTombstoneDecision says nothing can be lost (target
// excluded for the same URL, source excluded today, no operator assertion,
// sibling pointers repointed to the target first).
//
// The pass lives in scripts/lib/outlet-mismatch-heal.js (runOutletMismatchCleanup)
// so scripts/heal-outlet-mismatch.js can apply it to the corpus on its own.
{
  const r = runOutletMismatchCleanup({ reviewTextsDir, showDirs, showById });
  const { renamedCount, mergedCount, errorCount, skippedFlaggedCount, editionFixedCount, tombstoneDeletedCount, skippedLockedCount } = r;
  if (renamedCount > 0 || mergedCount > 0 || skippedFlaggedCount > 0 || editionFixedCount > 0 || tombstoneDeletedCount > 0 || skippedLockedCount > 0) {
    console.log(`Stale outlet-mismatch cleanup: ${editionFixedCount} URL-edition outletId fixes, ${renamedCount} renamed, ${mergedCount} merged+deleted, ${tombstoneDeletedCount} flagged tombstones deleted, ${skippedFlaggedCount} flagged tombstones left in place${skippedLockedCount ? `, ${skippedLockedCount} skipped (_locked)` : ''}${errorCount ? `, ${errorCount} errors` : ''}`);
  }
  stats.staleOutletSkippedLocked = skippedLockedCount;
  stats.staleOutletEditionFixed = editionFixedCount;
  stats.staleOutletTombstonesDeleted = tombstoneDeletedCount;
  stats.staleOutletRenamed = renamedCount;
  stats.staleOutletMerged = mergedCount;
  stats.staleOutletSkippedFlagged = skippedFlaggedCount;
}

// BRO-7684: a bylineless, url-less aggregator quote that sits inside another
// outlet's fullText (>=85% trigram containment) is that review filed under the
// wrong outlet. Flag it here, no LLM, so it never counts as a second review
// while it waits for the weekly detect-cross-outlet-duplicates.js. Runs on every
// rebuild, so a quote whose sibling fullText arrives later is caught then too.
// Persisted (same fields as the detector) so explainExclusion and every other
// reader agree; the main loop's crossOutletDuplicate gate then excludes it.
{
  const { excerptContainmentFlags, applyExcerptContainmentFlag } = require('./lib/cross-outlet-group');
  let excerptContainmentFlagged = 0;
  let excerptContainmentHeld = 0;
  for (const sid of showDirs) {
    const sDir = path.join(reviewTextsDir, sid);
    let entries;
    try {
      entries = fs.readdirSync(sDir).filter(x => isReviewTextFile(x)).map((file) => {
        try { return { file, data: JSON.parse(fs.readFileSync(path.join(sDir, file), 'utf8')) }; } catch { return null; }
      }).filter(Boolean);
    } catch { continue; }
    if (entries.length < 2) continue;
    // Same probe the crossOutletDuplicate gate's cycle check uses: a keeper the rebuild would drop never absorbs a quote.
    const isKeeperIncludable = (d, f) => isIncludableForRebuild(d, showById[sid], path.join(sDir, f), { ignoreCrossOutletDuplicate: true });
    const { flags, held } = excerptContainmentFlags(entries, { isKeeperIncludable });
    for (const h of held) {
      excerptContainmentHeld++;
      console.log(`  [EXCERPT CONTAINMENT HELD] ${sid}/${h.primaryFile} holds quotes credited to ${h.outlets.length} outlets (${h.files.join(', ')})${h.alreadyFlagged.length ? `; already flagged: ${h.alreadyFlagged.join(', ')}` : ''} — roundup-shaped, new quotes not flagged; check isRoundupArticle`);
    }
    for (const flag of flags) {
      const entry = entries.find(e => e.file === flag.file);
      const r = safeWriteReview(path.join(sDir, flag.file), applyExcerptContainmentFlag({ ...entry.data }, sid, flag));
      if (r && r.wrote !== false) {
        excerptContainmentFlagged++;
        console.log(`  [EXCERPT CONTAINMENT] ${sid}/${flag.file}: ${flag.containment}% inside ${flag.primaryFile} — flagged crossOutletDuplicate`);
      }
    }
  }
  if (excerptContainmentFlagged > 0) console.log(`Excerpt-containment pre-pass: flagged ${excerptContainmentFlagged} bylineless quote(s) as cross-outlet copies`);
  if (excerptContainmentHeld > 0) console.log(`Excerpt-containment pre-pass: held ${excerptContainmentHeld} roundup-shaped keeper group(s) (not flagged)`);
  stats.excerptContainmentFlagged = excerptContainmentFlagged;
  stats.excerptContainmentHeld = excerptContainmentHeld;
}

// URL-domain mismatch guard: detect reviews where URL domain doesn't match outlet's registered domain.
// Audit-only — logs mismatches but does NOT write wrongUrl to files. The wrongUrl flag should be
// applied by a dedicated script (e.g., audit-wrong-urls.js) after human review, not during rebuild.
// This prevents rebuild from permanently flagging files based on incomplete domain alias coverage.
{
  const { OUTLET_DOMAINS, REGISTRY_DOMAIN_ALIASES } = require('./lib/url-discovery');
  const { domainMatchesExpected } = require('./lib/scraper');
  const EXEMPT_URL_DOMAINS = new Set(['newspapers.com']);
  const EXEMPT_OUTLET_IDS = new Set(['ap', 'reuters', 'upi']);
  let domainMismatchDetected = 0;
  for (const sid of showDirs) {
    const sDir = path.join(reviewTextsDir, sid);
    for (const f of fs.readdirSync(sDir).filter(x => isReviewTextFile(x))) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(sDir, f), 'utf8'));
        if (d.wrongUrl || d.wrongShow || d.wrongProduction || d.duplicateOf) continue;
        if (!d.url || !d.outletId) continue;
        const outletId = (d.outletId || '').toLowerCase();
        if (EXEMPT_OUTLET_IDS.has(outletId)) continue;
        const expectedDomain = OUTLET_DOMAINS[outletId];
        if (!expectedDomain) continue;
        let urlDomain;
        try {
          urlDomain = new URL(d.url).hostname.replace(/^www\./, '');
        } catch { continue; }
        if (EXEMPT_URL_DOMAINS.has(urlDomain)) continue;
        if (urlDomain.endsWith('.blogspot.com') && urlDomain.includes(outletId.replace(/-/g, ''))) continue;
        if (domainMatchesExpected(expectedDomain.replace(/^www\./, ''), urlDomain)) continue;
        domainMismatchDetected++;
      } catch { /* skip unreadable */ }
    }
  }
  if (domainMismatchDetected > 0) {
    console.log(`URL-domain audit: ${domainMismatchDetected} reviews have mismatched URL domains (audit-only, not flagged)\n`);
  }
  stats.domainMismatchDetected = domainMismatchDetected;
}

// KNOWN_SYNDICATION_PAIRS imported from ./lib/syndication-pairs (Pattern Card #6)

// === PRE-PASS: Promote contentVerification flags to top-level on ALL files ===
// This runs before the main loop so flags are set even on upcoming/duplicate files
// that the main loop skips. The reason string prevents the auto-clear from overriding.
{
  let cvPromoted = 0;
  for (const sid of showDirs) {
    const sDir = path.join(reviewTextsDir, sid);
    const sCat = showCategoryMap[sid] || 'broadway';
    let files;
    try { files = fs.readdirSync(sDir).filter(x => isReviewTextFile(x)); } catch { continue; }
    for (const f of files) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(sDir, f), 'utf8'));
        const cv = d.contentVerification;
        if (!cv) continue;
        // BRO-4806: the CV pre-pass persists wrongProduction/wrongShow flags; never onto a lane review.
        if (laneBypasses(d, 'wrongProduction', showById[sid] || {})) continue;
        // Schmigadoon 2026-04-21 bypass: CV rows with confidence='low' AND explicit
        // "completely different show" markers are treated as eligible for promotion.
        // The temporal override downgraded them, but the CV.issues evidence is definitive.
        const cvLowButStrong = cv.confidence === 'low'
          && cv.wrongProduction === true
          && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
        if (cv.confidence !== 'high' && cv.confidence !== 'medium' && !cvLowButStrong) continue;
        // Staleness check
        let stale = false;
        if (d.textFetchedAt && cv.verifiedAt) {
          if (new Date(d.textFetchedAt).getTime() > new Date(cv.verifiedAt).getTime()) stale = true;
        }
        if (!stale && cv.contentHash && d.fullText) {
          const h = cvContentHash(d.fullText);
          if (cv.contentHash !== h) stale = true;
        }
        // EXCEPTION: never skip staleness for high-confidence wrongArticle findings
        // that name a DIFFERENT SHOW (hasStrongDifferentShowSignal) — that judgment
        // is stable across a refetch (we re-fetch the same URL, which yields the same
        // wrong page). Found in WE pre-Reddit-launch audit (2026-04-10): Matilda was
        // rendering a TimeOut Paddington review at 100, Harry Potter rendering a David
        // Lan play, etc. Narrowed 2026-08 (task #1404): wrongArticle also fires for
        // "this is a preview/interview, not a review" — an articleType classification
        // that is NOT stable across a refetch (a truncated first fetch reads as a
        // preview; the full body reads as a review). Trusting that verdict through
        // staleness silently suppressed 133 reviews with a stale hash and no
        // different-show evidence at all — see audit-stale-cv-hash.js.
        const trustWrongArticleDespiteStale = cv.wrongArticle === true && cv.confidence === 'high'
          && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
        if (stale && !trustWrongArticleDespiteStale) continue;
        let promoted = false;
        // Balusters CLASS 1 generalization (2026-04-22): CV.wrongProduction is advisory
        // when (a) the ensemble scored this file with confidence AND (b) CV itself is
        // medium-confidence (not high) AND (c) this is NOT the cvLowButStrong path
        // (strong "different show" markers in issues/reasoning still promote).
        // High-conf CV continues to promote — that's the hard venue/tour/prior-production
        // signal. Medium-conf CV vs confident ensemble = ensemble wins.
        const ppEnsembleSaysReview = hasHighConfidenceLlmScore(d);
        const ppCvWpAdvisory = ppEnsembleSaysReview && cv.confidence !== 'high' && !cvLowButStrong;
        // BRO-5805: a body that names most of THIS show's listed cast is about this show's production, so a CV
        // wrong-production / wrong-show / film-TV verdict is advisory, whatever its confidence (the verifier has
        // no cast list and reads scrape chrome). Same carve-out shape as the ones above. Only a low-confidence
        // verdict backed by a strong "different show" signal (cvLowButStrong) still promotes. Not-a-review
        // verdicts are untouched: naming the cast shows which show a text is about, not that it is a review.
        const ppOwnShowEvidence = !cvLowButStrong && ownShowTextEvidence(d.fullText, showById[sid]).strong;
        // Production-continuity gate (Phase 1): operator-declared priorRuns trumps
        // CV's wrongProduction (CV identifies a different venue/run, which is
        // exactly what priorRuns IS for). Skip promotion — operator-trust over CV.
        const ppInPriorRun = isWithinPriorRun(d.publishDate, showById[sid]?.priorRuns);
        // Same gate for a declared tourLegs window (current-production continuity
        // at a different venue stop, not a distinct earlier production).
        const ppInTourLeg = isWithinTourLeg(d.publishDate, showById[sid]?.tourLegs);
        // Festival-venue carve-out (R&J Delacorte 2026-06-15): a stale CV row whose
        // wrongProduction is purely a "Delacorte/Shakespeare-in-the-Park is not an
        // Off-Broadway venue" objection must not be promoted. New CV writes already
        // clear it at verify time; this protects rows verified before the fix.
        // Gated (ship-check P0, 2026-06-16): only suppress (a) when the review is
        // in THIS show's own run window — never on reasoning text alone — and (b)
        // when it is NOT the cvLowButStrong path, so the Schmigadoon EBT "different
        // show" strong-signal promotion is preserved.
        // BRO-6716: also covers the Off-Broadway "not Broadway" category quibble.
        const ppVenueCarveout = cvWrongProductionIsVenueCarveout(cv, showById[sid], d.publishDate, cvLowButStrong);
        // BRO-7894: the promotion decision is the shared cvWrongProductionPromotion (the
        // lifetime sweep reads the same function); the pp* booleans above feed only the stats.
        if (cvWrongProductionPromotion(d, showById[sid], { cvLowButStrong, laneHolds: laneHolds(d, 'wrongProduction') }).promote) {
          // [GUARD:CV-PRE-PASS] DoaS Apr 9-10 #10: was the source of the bug.
          d.wrongProduction = true;
          invalidateWrongProductionAutoClear(d);
          const promotionPath = cvLowButStrong ? 'CV-low-but-strong-signal' : 'CV-promoted';
          d.wrongProductionReason = d.wrongProductionReason || `${promotionPath}: ${(cv.reasoning || '').substring(0, 200)}`;
          promoted = true;
          if (cvLowButStrong) {
            stats.cvLowStrongSignalPromoted = (stats.cvLowStrongSignalPromoted || 0) + 1;
          }
        } else if (cv.wrongProduction === true && ppVenueCarveout) {
          stats.cvWrongProductionVenueCarveout = (stats.cvWrongProductionVenueCarveout || 0) + 1;
        } else if (cv.wrongProduction === true && (ppInPriorRun || ppInTourLeg)) {
          stats.cvWrongProductionPriorRunSuppressed = (stats.cvWrongProductionPriorRunSuppressed || 0) + 1;
        } else if (cv.wrongProduction === true && ppCvWpAdvisory) {
          stats.cvWrongProductionAdvisory = (stats.cvWrongProductionAdvisory || 0) + 1;
        } else if (cv.wrongProduction === true && ppOwnShowEvidence) {
          stats.cvWrongProductionOwnShowEvidence = (stats.cvWrongProductionOwnShowEvidence || 0) + 1;
        }
        const wpConf = cv.confidence || 'medium';
        const skipLondon = isLondonMarket(sCat) && isUkOutletUrl(d.url) && wpConf !== 'high';
        // Balusters postmortem CLASS 1: If the ensemble scored this with confidence, CV.wrongArticle
        // is advisory, not blocking. Don't promote to wrongShow.
        const ensembleSaysReview = hasHighConfidenceLlmScore(d);
        // #651 (tao-of-glass/times-uk--richard-morrison): cv.wrongArticle means
        // "this content is NOT a review at all" (interview/preview/news per the
        // content-verifier prompt) — a category distinct from wrongShow, which
        // means "this IS a review, but of the wrong production." Promoting
        // wrongArticle to wrongShow puts the exclusion in the wrong flag family:
        // a manual wrongShowManualClear can't clear it, and the file reads as
        // "wrong production" when it's actually "not a review." Only route to
        // wrongShow when CV ALSO flagged wrongProduction (genuinely a review,
        // just of a different production) — pure non-review content routes to
        // the isNonReview/rejectionReason family instead.
        // BRO-6233: routing (nonReview / wrongShow / advisory) is cvWrongArticlePromotion, shared with
        // the upcoming-show pass below and scoring-delta.js's replay.
        // BRO-4429: verdict formed from the 2500-char head of a longer article is advisory.
        const cvPartialWindow = isCvVerdictFromPartialWindow(cv, d.fullText, d);
        if (cvPartialWindow && cv.wrongArticle === true) stats.cvPartialWindowAdvisory = (stats.cvPartialWindowAdvisory || 0) + 1;
        // BRO-6225: an advisory verdict newer than the score holds the file out until the ensemble re-reads it.
        if (cvPartialWindow && queueRescoreForCvPartialWindow(d, showById[sid], path.join(sDir, f))) {
          stats.cvPartialWindowRescoreQueued = (stats.cvPartialWindowRescoreQueued || 0) + 1;
          try { safeWriteReview(path.join(sDir, f), d); } catch {}
        }
        const cvRoute = cvWrongArticlePromotion(d, cv, { cvPartialWindow, skipLondon, laneHolds: (g) => laneHolds(d, g) });
        if (cvRoute === 'nonReview') {
          // CV outlet-style override (S3-T5): defer for known long-biographical
          // outlets when the text is substantive + opinionated. The CV pass false-positives
          // on Vulture/NY Sun/NYSR/NYT long-biographical leads. flaggedForReview surfaces
          // these to humanReview rather than auto-promoting.
          if (shouldDeferCvWrongShow(d)) {
            d.flaggedForReview = true;
            d.flagReason = 'cv-promotion-deferred';
            stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
            try { safeWriteReview(path.join(sDir, f), d); } catch {}
          } else {
            d.isNonReview = true;
            if (d.nonReviewSelfHealed) { d.nonReviewSelfHealed = null; d.nonReviewSelfHealReason = null; }
            d.rejectionReason = d.rejectionReason || 'not_a_review';
            d.isNonReviewReason = d.isNonReviewReason || `CV-promoted (not a review): ${(cv.reasoning || '').substring(0, 200)}`;
            promoted = true;
          }
        } else if (cvRoute === 'wrongShow') {
          // Both flags true: genuinely a review, just of a different production — wrongShow family.
          if (shouldDeferCvWrongShow(d)) {
            d.flaggedForReview = true;
            d.flagReason = 'cv-promotion-deferred';
            stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
            try { safeWriteReview(path.join(sDir, f), d); } catch {}
          } else {
            d.wrongShow = true;
            d.wrongShowReason = d.wrongShowReason || `CV-promoted: ${(cv.reasoning || '').substring(0, 200)}`;
            invalidateWrongShowAutoClear(d); // BRO-3225: re-flag must invalidate a still-fresh auto-clear stamp
            promoted = true;
          }
        } else if (cvRoute === 'advisory') {
          stats.cvWrongArticleAdvisory = (stats.cvWrongArticleAdvisory || 0) + 1;
        }
        if (cv.isFilmTv === true && !ensembleSaysReview && !ppOwnShowEvidence && d.wrongShow !== true && !wrongShowCleared(d) && !skipLondon && !d.allowEarlyDate && !d.allowCrossMarket && !laneHolds(d, 'wrongProduction')) {
          if (shouldDeferCvWrongShow(d)) {
            d.flaggedForReview = true;
            d.flagReason = 'cv-promotion-deferred';
            stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
            try { safeWriteReview(path.join(sDir, f), d); } catch {}
          } else {
            d.wrongShow = true;
            d.wrongShowReason = d.wrongShowReason || `CV-promoted (film/TV): ${(cv.reasoning || '').substring(0, 200)}`;
            invalidateWrongShowAutoClear(d); // BRO-3225: re-flag must invalidate a still-fresh auto-clear stamp
            promoted = true;
          }
        }
        if (promoted) {
          d.contentVerificationPromoted = `rebuild: promoted from contentVerification (${cv.verifiedBy}, ${cv.confidence})`;
          try { safeWriteReview(path.join(sDir, f), d); } catch {}
          cvPromoted++;
        }
      } catch { /* skip malformed */ }
    }
  }
  if (cvPromoted > 0) console.log(`  CV pre-pass: promoted ${cvPromoted} contentVerification flags`);
}

const { wholeShowSkipReason } = require('./lib/scored-absent');
const fpMemo = createFingerprintMemo();

// BRO-8503: per-show row cache. A show whose inputs (its files after the pre-passes above, its shows.json entry,
// and those of every linked show) match the last saved run is replayed from the cache instead of re-processed;
// every pass after this loop still runs over all rows. See scripts/lib/rebuild-row-cache.js for what is checked.
const loopStartedAt = Date.now();
const rowCache = rowCacheLib.createRowCache({
  mode: SHOW_FILTER ? 'off' : undefined,
  tracker: rowCacheTracker,
  reviewTextsDir,
  fileOf: (r) => reviewSourceFile.get(r) || null,
  // Every rowCacheEffect('<name>', ...) call needs its handler here (tests/unit/rebuild-row-cache.test.mjs checks).
  effects: { exclusion: exclusionSideEffects },
});
const fpRecorder = rowCacheLib.createFingerprintRecorder(crossShowFingerprints);
if (rowCache.enabled) rowCacheEffect = (name, args) => rowCache.effect(name, args);
let rowCacheGlobalKey = null;
const rowCacheSig = new Map();
const rowCacheLinks = new Map();
if (rowCache.enabled) {
  const { normalizeTitleKey } = require('./lib/cross-market-guard');
  const titleKeyOf = new Map();
  const titleGroups = new Map();
  for (const s of showsData.shows) {
    const k = normalizeTitleKey(s.title || '');
    titleKeyOf.set(s.id, k);
    if (!titleGroups.has(k)) titleGroups.set(k, []);
    titleGroups.get(k).push(s.id);
  }
  const priorLinks = new Map();
  const addLink = (a, b) => { if (!priorLinks.has(a)) priorLinks.set(a, new Set()); priorLinks.get(a).add(b); };
  for (const s of showsData.shows) for (const { sibling } of findPriorRunSiblings(s, showsData.shows)) { addLink(s.id, sibling.id); addLink(sibling.id, s.id); }
  // URL-year reroutes read (and write) a sibling production's folder; link the guard's
  // siblings explicitly so this holds even where its title grouping differs from ours.
  for (const [id, g] of Object.entries(multiProdYearGuard)) for (const sib of g.siblings || []) { addLink(id, sib.id); addLink(sib.id, id); }
  // The director guard (buildMultiProdDirectorGuard) and multiProductionTitleIds group by the looser baseTitle()
  // (drops "(...)" and ": subtitle"), so "Hamlet" and "Hamlet: The Revival" interact without sharing a title key.
  const { baseTitle: priorRunBaseTitle } = require('./lib/prior-run-sibling');
  const baseGroups = new Map();
  for (const s of showsData.shows) {
    const b = priorRunBaseTitle(s);
    if (!b) continue;
    if (!baseGroups.has(b)) baseGroups.set(b, []);
    baseGroups.get(b).push(s.id);
  }
  for (const ids of baseGroups.values()) if (ids.length > 1) for (const a of ids) for (const b of ids) if (a !== b) addLink(a, b);
  // A file naming another show (data.showId) reads that show's entry (showNotMentioned keyword check).
  for (const [id, others] of foreignShowIdsByDir) for (const o of others) addLink(id, o);
  const urlPartners = new Map();
  for (const ids of urlShowIdsAll.values()) {
    if (ids.size < 2) continue;
    for (const a of ids) for (const b of ids) if (a !== b) { if (!urlPartners.has(a)) urlPartners.set(a, new Set()); urlPartners.get(a).add(b); }
  }
  const dirDigest = new Map();
  const digestOf = (id) => { if (!dirDigest.has(id)) dirDigest.set(id, rowCacheLib.digestShowDir(path.join(reviewTextsDir, id))); return dirDigest.get(id); };
  const entryOf = (id) => JSON.stringify(showById[id] || null);
  const gfKeys = (id) => (cvWpGrandfather ? [...cvWpGrandfather].filter(k => k.startsWith(`${id}::`)).sort().join('\n') : String(cvWpGrandfather === null ? 'null' : 'empty'));
  for (const id of showDirs) {
    const links = rowCacheLib.linkedShows(id, { titleGroups, titleKeyOf, priorLinks, urlPartners });
    rowCacheLinks.set(id, links);
    const parts = [digestOf(id), entryOf(id), gfKeys(id), leasedShowIds.has(id) ? 'leased' : ''];
    for (const l of links) parts.push(`${l}:${digestOf(l)}:${entryOf(l)}:${leasedShowIds.has(l) || !showDirs.includes(l) ? 'absent' : ''}`);
    rowCacheSig.set(id, rowCacheLib.sha1(parts.join('\u0001')));
  }
  // Only what no per-show signature can carry: the UTC day (date-window guards) and the SKIP list (it gates the
  // cross-show indexes for every show). The show list and run order are NOT here: each show's signature already
  // holds its own entry and those of every show it is linked to, and run order only matters between linked
  // shows, whose relative order is fixed (sorted dirs). Keeping them global threw away every show whenever
  // any show was added or retitled, which on production meant every run (BRO-8503). Guard: rebuild-row-cache.test.mjs.
  rowCacheGlobalKey = {
    day: new Date().toISOString().slice(0, 10),
    skipCrossShowDupe: [...skipCrossShowDupeIds].sort(),
    // Live cross-show excerpt suppression reads every show's title (null in dry run, the default).
    crossShowTitles: rowCacheLib.crossShowTitlesPart(CROSS_SHOW_DRY_RUN, CROSS_SHOW_DRY_RUN ? null : require('./lib/excerpt-validation').getMatchableTitles()),
  };
  rowCache.load(rowCacheGlobalKey);
}
const rowCacheShared = {
  stats: () => stats,
  humanReviewQueue: () => humanReviewQueue,
  humanOverridesOutsideBand: () => humanOverridesOutsideBand,
  soloVerdictHoldLog: () => soloVerdictHoldLog,
  skippedReviews: () => skippedReviews,
  outletShowCategoriesRaw: () => outletShowCategoriesRaw,
  outletMarketShowsRaw: () => outletMarketShowsRaw,
  awaitingRefetchFlagSkipped: () => awaitingRefetchFlagSkipped,
};
const setRowCacheShared = (name, value) => {
  if (name === 'awaitingRefetchFlagSkipped') awaitingRefetchFlagSkipped = value;
  else throw new Error(`row cache: ${name} cannot be reassigned`);
};
const processShowBody = (showId) => {
  // Skip Broadway shows in previews — they haven't opened yet, all reviews are wrong-production
  // Off-Broadway and West End shows commonly get reviewed during previews, so don't skip them
  const showCat = showCategoryMap[showId] || 'broadway';
  // BRO-7945: one decision shared with the scored-absent guard (wholeShowSkipReason), so the guard can name the skip.
  const wholeShowSkip = wholeShowSkipReason({ status: showStatusMap[showId], category: showCategoryMap[showId] });
  if (wholeShowSkip === 'skippedPreviewsShows') {
    logExclusion("skippedPreviewsShows", showId, "-", null, { reason: "Broadway show in previews — not yet opened" });
    stats.skippedPreviewsShows = (stats.skippedPreviewsShows || 0) + 1;
    return;
  }

  // Skip shows in "upcoming" status across all markets — no valid reviews can exist yet
  // BUT: still promote contentVerification flags on upcoming shows so flags are ready when show opens
  if (wholeShowSkip === 'skippedUpcomingShows') {
    const upcomingDir = path.join(reviewTextsDir, showId);
    try {
      const upcomingFiles = fs.readdirSync(upcomingDir).filter(f => f.endsWith('.json'));
      for (const uf of upcomingFiles) {
        try {
          const ud = JSON.parse(fs.readFileSync(path.join(upcomingDir, uf), 'utf8'));
          const ucv = ud.contentVerification;
          if (!ucv || (ucv.confidence !== 'high' && ucv.confidence !== 'medium')) continue;
          let promoted = false;
          // Balusters CLASS 1: ensemble-scored reviews defeat CV's wrongArticle/wrongProduction
          // when CV is medium-confidence (high-conf CV still wins).
          const uEnsembleSaysReview = hasHighConfidenceLlmScore(ud);
          const uCvWpAdvisory = uEnsembleSaysReview && ucv.confidence !== 'high';
          // Production-continuity gate (Phase 1): when the operator has declared
          // a priorRun window covering this review's publishDate, CV's wrongProduction
          // is a known false positive (CV identifies an earlier production at a
          // different venue, which is exactly what priorRuns IS for). Skip
          // promotion — operator-trust over CV.
          const uInPriorRun = isWithinPriorRun(ud.publishDate, showById[showId]?.priorRuns);
          // Same gate for a declared tourLegs window.
          const uInTourLeg = isWithinTourLeg(ud.publishDate, showById[showId]?.tourLegs);
          // BRO-7894: shared promotion gate (incl. BRO-6716 venue + BRO-5805 own-cast vetoes). Low
          // confidence never reaches here, so cvLowButStrong is false on this path.
          if (cvWrongProductionPromotion(ud, showById[showId], { cvLowButStrong: false, laneHolds: laneHolds(ud, 'wrongProduction') }).promote) {
            // [GUARD:CV-PRE-PASS-UPCOMING]
            ud.wrongProduction = true;
            invalidateWrongProductionAutoClear(ud);
            ud.wrongProductionReason = `CV-promoted: ${(ucv.reasoning || '').substring(0, 200)}`;
            promoted = true;
          } else if (ucv.wrongProduction === true && (uInPriorRun || uInTourLeg)) {
            stats.cvWrongProductionPriorRunSuppressed = (stats.cvWrongProductionPriorRunSuppressed || 0) + 1;
          } else if (ucv.wrongProduction === true && uCvWpAdvisory) {
            stats.cvWrongProductionAdvisory = (stats.cvWrongProductionAdvisory || 0) + 1;
          }
          // #651: pure non-review (wrongArticle without wrongProduction) routes to
          // isNonReview, not wrongShow — see the matching non-upcoming pass above.
          // BRO-6233: same routing helper as the main pre-pass (this path never applied skipLondon).
          const uCvPartialWindow = isCvVerdictFromPartialWindow(ucv, ud.fullText, ud);
          // BRO-6233: the same BRO-6225 rescore hook as the main pre-pass. Files the main pass
          // skipped (stale CV) reach this one, so the hook has to run here too.
          if (uCvPartialWindow && queueRescoreForCvPartialWindow(ud, showById[showId], path.join(upcomingDir, uf))) {
            stats.cvPartialWindowRescoreQueued = (stats.cvPartialWindowRescoreQueued || 0) + 1;
            try { safeWriteReview(path.join(upcomingDir, uf), ud); } catch (e) {}
          }
          const uCvRoute = cvWrongArticlePromotion(ud, ucv, { cvPartialWindow: uCvPartialWindow, laneHolds: (g) => laneHolds(ud, g) });
          if (uCvRoute === 'nonReview') {
            // CV outlet-style override (S3-T5 followup): defer for known long-biographical
            // outlets even on upcoming-show path. Long-biographical previews share the same
            // FP class as opening-day reviews (e.g., NY Sun biographical lead on an upcoming show).
            if (shouldDeferCvWrongShow(ud)) {
              ud.flaggedForReview = true;
              ud.flagReason = 'cv-promotion-deferred';
              stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
              try { safeWriteReview(path.join(upcomingDir, uf), ud); } catch (e) {}
            } else {
              ud.isNonReview = true;
              if (ud.nonReviewSelfHealed) { ud.nonReviewSelfHealed = null; ud.nonReviewSelfHealReason = null; }
              ud.rejectionReason = ud.rejectionReason || 'not_a_review';
              ud.isNonReviewReason = `CV-promoted (not a review): ${(ucv.reasoning || '').substring(0, 200)}`;
              promoted = true;
            }
          } else if (uCvRoute === 'wrongShow') {
            if (shouldDeferCvWrongShow(ud)) {
              ud.flaggedForReview = true;
              ud.flagReason = 'cv-promotion-deferred';
              stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
              try { safeWriteReview(path.join(upcomingDir, uf), ud); } catch (e) {}
            } else {
              ud.wrongShow = true;
              ud.wrongShowReason = `CV-promoted: ${(ucv.reasoning || '').substring(0, 200)}`;
              invalidateWrongShowAutoClear(ud); // BRO-3225: re-flag must invalidate a still-fresh auto-clear stamp
              promoted = true;
            }
          } else if (uCvRoute === 'advisory') {
            stats.cvWrongArticleAdvisory = (stats.cvWrongArticleAdvisory || 0) + 1;
          }
          if (promoted) {
            ud.contentVerificationPromoted = `rebuild: promoted from contentVerification (${ucv.verifiedBy}, ${ucv.confidence})`;
            stats.contentVerificationPromoted = (stats.contentVerificationPromoted || 0) + 1;
            try { safeWriteReview(path.join(upcomingDir, uf), ud); } catch (e) {}
          }
        } catch { /* skip malformed */ }
      }
    } catch { /* no dir */ }
    logExclusion("skippedUpcomingShows", showId, "-", null, { reason: "Show in 'upcoming' status — no valid reviews yet", status: showStatusMap[showId] });
    stats.skippedUpcomingShows = (stats.skippedUpcomingShows || 0) + 1;
    return;
  }

  const showDir = path.join(reviewTextsDir, showId);
  // '_'-prefixed files (BLOCKLIST_FILENAME) are sidecars, not reviews: reading them here stamped tier fields into them.
  const allJsonFiles = fs.readdirSync(showDir).filter(f => f.endsWith('.json') && !f.startsWith('_'));

  // Memoized sibling loader for the duplicateOf cycle walk below — one read per
  // basename per rebuild pass, shared across every file's circular-tiebreak check
  // in this show dir (mirrors the audit script's per-showDir `load` cache).
  const _dupCycleCache = {};
  const _loadDupCycleSibling = (name) => {
    if (Object.prototype.hasOwnProperty.call(_dupCycleCache, name)) return _dupCycleCache[name];
    try {
      _dupCycleCache[name] = parseReviewFileText(fs.readFileSync(path.join(showDir, name), 'utf8'));
    } catch {
      _dupCycleCache[name] = null;
    }
    return _dupCycleCache[name];
  };

  // Pre-read sort metadata once per file (avoids O(N log N) repeated reads in comparator)
  const sortMeta = new Map();
  // Byline recovery (card #190): every file's {outletId, url, criticName, fullText,
  // flagged} record, collected during this same read pass so recoverBylinesForShow
  // can see EVERY sibling — including ones later excluded (wrongProduction/invalid) —
  // which the main filtering loop below would otherwise make invisible to each other.
  const bylineRecoveryRecords = [];
  for (const f of allJsonFiles) {
    // isUnknown is filename-derived (not dependent on parse succeeding) so a
    // corrupt/unparseable file still sorts by its on-disk naming, matching the
    // pre-#1406 behavior for the parse-failure fallback path below.
    const meta = { isDupe: 0, isVerified: 1, isBylineUnattested: 1, hasEnsemble: 1, isOutletAsCritic: 0, hasScore: 0, isUnknown: /unknown|unnamed/i.test(f) ? 1 : 0 };
    try {
      const d = parseReviewFileText(fs.readFileSync(path.join(showDir, f), 'utf8'));
      meta.isDupe = (d.isDuplicate || d.duplicateOf || d.duplicateTextOf) ? 1 : 0;
      // BRO-5398: a placeholder byline ("Time Out", "The Reviews Hub - London")
      // is no more a named critic than "Unknown" is, so it sorts after the
      // person-bylined files and the placeholder-twin dedup below sees the
      // named copy first.
      if (isPlaceholderBylineFor(d.criticName, d.outletId || d.outlet)) meta.isUnknown = 1;
      if (d.theatreRecordUrl && !isTrByline(d.criticName, showById[showId]?.title)) meta.isUnknown = 1;
      meta.isVerified = d.contentVerification?.isValid ? 0 : 1;
      meta.hasEnsemble = d.ensembleData ? 0 : 1;
      meta.isBylineUnattested = isBylineAttestedInText(d.criticName, d.fullText) ? 0 : 1; // BRO-4911
      meta.isGuessedByline = d.source === 'web-search' ? 1 : 0; // BRO-5401
      // Dedup tiebreak (task #1406): does this file carry a score that the
      // real getBestScore() pipeline would actually use? Calling the core
      // helper directly (no stats/flagForHumanReview) keeps this side-effect
      // free — see compareFilesForDedupPriority's doc comment for why this
      // must match getBestScore's own scoreStatus short-circuit rather than
      // a looser "has some score field" check. applyScoreRelevantMigrations
      // mirrors (in-memory only) the aggregator-score + garbageFullText
      // migrations the main loop below performs and writes to disk — without
      // it, a file whose only path to a score is one of those migrations
      // would sort as unscored here even though it WILL score once the main
      // loop's own copy of this migration runs on it (adversarial ship-check
      // finding, task #1406 follow-up).
      applyScoreRelevantMigrations(d);
      meta.hasScore = _getBestScoreCore(d) !== null ? 1 : 0;
      // Detect outlet-as-critic files (e.g., nydailynews--new-york-daily-news.json)
      // so they sort AFTER real-critic files, ensuring the existing outlet-as-critic
      // dedup mechanism (line ~1873) fires correctly
      if (d.criticName) {
        const rawCritic = d.criticName.toLowerCase().trim();
        const rawOutletId = (d.outletId || '').toLowerCase().trim();
        const rawOutlet = (d.outlet || '').toLowerCase().trim();
        const displayName = (getOutletDisplayName(normalizeOutletCanonical(d.outletId || d.outlet)) || '').toLowerCase().trim();
        if (rawCritic === rawOutletId || rawCritic === rawOutlet || rawCritic === displayName ||
            rawCritic === displayName.replace(/^the\s+/, '')) {
          meta.isOutletAsCritic = 1;
        }
      }
      bylineRecoveryRecords.push({
        file: f,
        outletId: normalizeOutletCanonical(d.outletId || d.outlet),
        url: d.url,
        criticName: d.criticName,
        scored: meta.hasScore === 1, // BRO-5104
        fullText: d.fullText,
        // filePath is required here: omitting it makes isIncludableForRebuild
        // treat EVERY duplicateOf file as excluded (explainExclusion's
        // conservative no-filePath fallback), which would wrongly mark a real,
        // currently-scored duplicateOf-cycle-recovered file "flagged" — hiding
        // it from the gate-5 collision check below and letting a recovered name
        // collide with it undetected (adversarial review finding, card #190).
        flagged: !isIncludableForRebuild(d, showById[showId], path.join(showDir, f)),
        wrongShowFlag: !!(d.wrongProduction || d.wrongShow || d.isNonReview || d.contentVerification?.wrongProduction === true || d.suspectedMisattribution === true || d.fullTextWrongAuthor || d.wrongAttribution), // BRO-9044: a twin the pipeline distrusts never lends its name
      });
    } catch { /* defaults are conservative */ }
    sortMeta.set(f, meta);
  }

  // BRO-5104: url-less roundup rows whose byline has a word glued on front
  // ("Brenner Helen Shaw") twin a full row at the same outlet; dropped below.
  const gluedBylineLosers = findGluedBylineTwins(bylineRecoveryRecords);

  // Read-only lookup: file -> recoverable criticName, used ONLY at reviews.json
  // emission time (see the `review.criticName` build below) to display the real
  // byline for a scored "Unknown" file when a same-URL sibling (often flagged
  // wrongProduction/invalid and therefore excluded from scoring) already carries
  // it. Never written back to the source JSON file — renaming outlet--unknown.json
  // on disk is what caused the #27 incident (giant-2026/wsj: once the scored file
  // and its flagged twin shared name+URL, the rebuild's own rename/dedup collapse
  // let the flagged twin win and DROPPED the scored review entirely). Uses the
  // display-only recovery variant (skips the write-path's clean-source gate) —
  // safe here specifically because this never touches the source file, so the
  // name+URL collision that gate exists to prevent can't happen. See
  // recoverDisplayBylinesForShow's doc comment in byline-recovery.js.
  // Deterministic order matters here: recoverDisplayBylinesForShow's collision
  // guard decides which of two colliding recoveries survives based on the order
  // it sees them in, and bylineRecoveryRecords is otherwise built straight from
  // fs.readdirSync — unordered and OS-dependent (code-review finding, card #190
  // follow-up). Sort a copy by filename so the same show dir always resolves
  // the same way regardless of platform or readdir order.
  const recoveredNameByFile = new Map(
    recoverDisplayBylinesForShow(
      [...bylineRecoveryRecords].sort((a, b) => a.file.localeCompare(b.file)),
      { attestedByRegistry: registryAttestsCriticAtOutlet } // BRO-9044
    ).map((r) => [r.file, r.recoveredName])
  );

  // Sort: prefer higher-quality files first for dedup tiebreaking (first-seen wins)
  // Priority: non-duplicate > scored > named (not Unknown) > non-outlet-as-critic >
  // verified > byline-attested > ensemble-scored > alphabetical. See compareFilesForDedupPriority's
  // doc comment (task #1406) for why "scored" outranks "named".
  allJsonFiles.sort((a, b) => {
    const am = sortMeta.get(a), bm = sortMeta.get(b);
    return compareFilesForDedupPriority({ file: a, ...am }, { file: b, ...bm });
  });
  // BRO-5901: a file whose fate depends on another file's (a syndicated
  // secondary on its primary, an unknown-outlet shadow on the named-outlet
  // copy) is processed after it, so the decision below can use what was
  // really emitted instead of guessing from the file on disk.
  // BRO-10476: the same name the known-syndication rule below will use.
  const dedupMetaByFile = new Map(bylineRecoveryRecords.map(r => [r.file, { criticName: publishedCritic(r.criticName, outletRegistry.outlets[r.outletId], isPlaceholderBylineFor(r.criticName, r.outletId)), outletKey: r.outletId, url: r.url, showDir }]));
  // BRO-10319: a copy whose original may drop out follows it, so the copy gates below know whether that one shipped.
  const files = orderWithCopies(allJsonFiles, (f, list) => [
    ...primaryFilesFor(f, dedupMetaByFile.get(f), list, { show: showById[showId] }),
    ...unknownOutletShadowTargets(f, list),
  ], (f) => originalsToWaitFor(_loadDupCycleSibling(f) || {}, showId, _loadDupCycleSibling));

  // Preserve any exclusions already buffered for this showId (e.g. a prior
  // skippedPreviewsShows/skippedUpcomingShows logExclusion call for the same
  // id) instead of clobbering the array logExclusion() lazily creates.
  stats.byShow[showId] = { files: files.length, reviews: 0, skipped: 0, exclusions: (stats.byShow[showId] && stats.byShow[showId].exclusions) || [] };
  stats.totalFiles += files.length;

  // Track seen outlet+critic combinations to avoid duplicates
  const seenKeys = new Set();
  // Track seen URLs per outlet to avoid same-URL duplicates with different critic names
  const seenUrlsByOutlet = new Map();
  // Track seen URLs globally (cross-outlet) to catch same URL filed under different outlets
  const seenUrlsGlobal = new Map();
  // Track content fingerprints per outlet to catch same text under different critic names
  const seenFingerprintsByOutlet = new Map();
  // Track content fingerprints globally (cross-outlet) to catch same article under different outlet variations
  const seenFingerprintsGlobal = new Map();
  // Same-outlet aggregator-excerpt claims for records with no usable fullText (BRO-6628 item 4)
  const seenExcerptFingerprints = new Map();
  const seenTheatreRecordPages = new Map();
  // Kept named-critic output entries per outlet (with their source fullText),
  // so the unknown-critic dedup below can hand a dropped Unknown twin's URL
  // to the URL-less named copy of the SAME review (decideUnknownTwinUrlCarry).
  const keptNamedByOutlet = new Map();
  // Hand a dropped twin's URL to a kept, URL-less entry (url only — never
  // score/text/flags) and register it so URL dedup sees it as kept.
  const applyTwinUrlCarry = (target, url, outletKeyForUrl, fromLabel, statKey) => {
    target.review.url = url;
    const carriedUrl = canonicalizeUrlForDedup(url);
    const owner = { file: target.file, critic: (target.review.criticName || '').toLowerCase().trim() };
    seenUrlsByOutlet.set(`${outletKeyForUrl}|${carriedUrl}`, owner);
    seenUrlsGlobal.set(carriedUrl, owner);
    stats[statKey] = (stats[statKey] || 0) + 1;
    console.log(`  [TWIN URL CARRY:${statKey}] ${fromLabel} -> ${target.file}: ${url}`);
  };

  // BRO-5901: dedup claims are only kept by files that are emitted. A file
  // that wins dedup and then dies at a later gate (contamination,
  // skippedNoScore) gives its claims back and is recorded as released, so the
  // next copy in priority order can still ship.
  const ledger = createClaimLedger();
  const processedFiles = new Set();
  const emittedFiles = new Set();
  const releasedFiles = new Set();
  const shadowedFiles = new Set(); // unsigned files that gave way to another critic at their outlet (BRO-10319)
  const unscoredFiles = new Set(); // dropped only for having no score (BRO-10319)
  const keptCopies = new Set();
  const emittedCritics = new Map(); // the byline each emitted row shows, which can differ from the file's
  const outletKeyOf = (d) => normalizeOutletCanonical((d && (d.outletId || d.outlet)) || '');
  // original: a file name or a stored pointer. A pointer into another show's folder is never "gone": its fate is unknown here.
  const originalGone = (data, original, file) => {
    const [name] = copyOriginals({ duplicateOf: original }, showId);
    const outletKey = outletKeyOf(data);
    if (!name || !originalIsGone({
      data, original: name, sameOutlet: !outletKey || outletKey === 'unknown' || outletKey === outletKeyOf(_loadDupCycleSibling(name)),
      emitted: emittedFiles, shadowed: shadowedFiles, unscored: unscoredFiles,
      shown: () => [...emittedFiles].map((f) => ({ f, d: { ...(_loadDupCycleSibling(f) || {}), criticName: emittedCritics.get(f) } })),
    })) return false;
    if (!keptCopies.has(file)) {
      keptCopies.add(file);
      stats.copyKeptOriginalGone = (stats.copyKeptOriginalGone || 0) + 1;
      console.log(`  [COPY KEPT] ${showId}/${file}: ${name}, which it copies, is not on the page`);
    }
    return true;
  };

  files.forEach(file => {
    processedFiles.add(file);
    ledger.begin();
    try {
      const filePath = path.join(showDir, file);
      const rawContent = fs.readFileSync(filePath, 'utf8');

      // Guard: git merge conflict markers. A bad rebase committing markers must
      // not silently drop the review from the site (deep-heat-rivalry
      // thestage--unknown.json, 2026-09-25): read one valid side in memory
      // (parseAgreeingConflictedReview: only when both sides agree on every non-operational field) and list it loudly in
      // the CORRUPTED summary every run until a person resolves it:
      // safeWriteReview refuses to overwrite a conflict-marked file, so the
      // rebuild never "repairs" it by persisting one side. When the sides
      // disagree (or don't parse) the file is skipped, as before.
      let data;
      if (/^<{7}\s|^={7}$|^>{7}\s/m.test(rawContent)) {
        if (!stats.corruptedFiles) stats.corruptedFiles = [];
        const resolved = parseAgreeingConflictedReview(rawContent);
        if (!resolved) {
          console.error(`  [CORRUPTED] ${showId}/${file}: contains git merge conflict markers — SKIPPING`);
          logExclusion("skippedCorrupted", showId, file, null, { reason: "git merge conflict markers in file" });
          stats.skippedCorrupted = (stats.skippedCorrupted || 0) + 1;
          stats.corruptedFiles.push(`${showId}/${file}`);
          return;
        }
        console.error(`  [CONFLICT-MARKERS] ${showId}/${file}: read the "${resolved.side}" side in memory — FIX THE FILE`);
        stats.conflictReadInMemory = (stats.conflictReadInMemory || 0) + 1;
        stats.corruptedFiles.push(`${showId}/${file} (conflict markers; read "${resolved.side}" side in memory)`);
        data = resolved.data;
      } else {
        data = JSON.parse(rawContent);
      }

      // Region-backfill evidence (BRO-133) — record BEFORE any skip/exclusion check
      // below so an outlet whose reviews are currently excluded still contributes
      // to its own region inference. See outletShowCategoriesRaw's declaration above.
      //
      // Reject wrong-production evidence except the region guard's own circular
      // assumption. Otherwise a newly registered London blog on a .com domain
      // loses its evidence before reaching the three-show inference threshold.
      {
        const rawOutletForCategory = (data.outletId || data.outlet || '').toLowerCase();
        const cat = showCategoryMap[showId];
        if (rawOutletForCategory && cat) {
          const trustworthy = isReviewContentTrustworthy(data);
          const market = regionEvidenceMarket({
            trustworthy,
            trustworthyApartFromWrongProduction: isReviewContentTrustworthy({ ...data, wrongProduction: false }),
            category: cat,
            isLondonMarket,
            review: data,
            urlIsUk: !!data.url && isUkOutletUrl(data.url),
          });
          // normalizeOutletCanonical matches the key allReviews/newOutlets register
          // brand-new outlets under (line ~2015); OUTLET_CANONICAL_ID_MAP resolves
          // ALIASES back to an already-registered outlet's actual registry key.
          // NOTE: this runs before the timeout→timeout-london URL-based correction and
          // the unknown→resolved-critic outlet fill further down this loop (codex
          // review) — a 'timeout' or 'unknown' file's evidence can undercount toward
          // the corrected outlet. Low-impact: it's a missed-evidence gap (self-heals
          // over later runs as other files accrue), not a wrong-region stamp, and
          // 'unknown' is never itself a registry id that needs backfilling.
          const canonicalOutletForCategory = normalizeOutletCanonical(rawOutletForCategory);
          const canonicalId = OUTLET_CANONICAL_ID_MAP[canonicalOutletForCategory]
            || OUTLET_CANONICAL_ID_MAP[rawOutletForCategory] || canonicalOutletForCategory;
          if (trustworthy || market === 'london') {
            (outletShowCategoriesRaw[canonicalId] = outletShowCategoriesRaw[canonicalId] || new Set()).add(cat);
          }
          if (market) {
            const ev = (outletMarketShowsRaw[canonicalId] = outletMarketShowsRaw[canonicalId] || { london: new Set(), nyc: new Set() });
            ev[market].add(showId);
          }
        }
      }

      // Auto-migrate aggregator-sourced originalScore → aggregatorStars, and
      // recover review text from garbageFullText when fullText is missing.
      // Shared with the sortMeta prepass above (applyScoreRelevantMigrations,
      // task #1406) so both passes see the identical migrated score/text
      // state — see that function's doc comment for why a prepass/main-loop
      // mismatch here silently reintroduces a same-URL-dedup score-drop.
      //
      // Aggregator migration MUST run BEFORE every skip check (wrongProduction,
      // duplicateOf, isNotReview, etc.) because contaminated files are usually
      // flagged with one of those, which would skip the migration via early
      // return otherwise. Pure data normalization — runs on every file
      // regardless of whether it contributes to the final score.
      // See memory/feedback_aggregator_score_guard.md.
      // NEVER recover garbage text from 404/error pages — they contain
      // content from other reviews (e.g., NYSR 404 pages include star ratings
      // for unrelated reviews) — handled inside applyScoreRelevantMigrations.
      const migrationResult = applyScoreRelevantMigrations(data);
      markPullQuoteMigrated(data); // BRO-7766: what markPullQuoteSettled compares against
      if (migrationResult.aggregatorMigrated) {
        try {
          safeWriteReview(filePath, data, { force: true });
          stats.migratedAggregatorScore = (stats.migratedAggregatorScore || 0) + 1;
        } catch (e) {
          console.warn('  Failed to write back aggregator-score migration:', file, e.message);
        }
      }
      if (migrationResult.garbageRecovered) {
        stats.recoveredFromGarbage = (stats.recoveredFromGarbage || 0) + 1;
      }

      // Clear stale ensembleData: if llmMetadata.model is not an ensemble model,
      // the ensembleData is from a prior scoring pass and no longer matches the current score.
      // This prevents stale ensemble metadata from affecting scoring priority decisions.
      if (data.ensembleData && data.llmMetadata?.model && !data.llmMetadata.model.startsWith('ensemble:')) {
        delete data.ensembleData;
        stats.staleEnsembleCleared = (stats.staleEnsembleCleared || 0) + 1;
      }

      // BRO-6716: legacy wrongShow flags no current writer would set. Class B: a
      // CV "not a review" verdict an older rebuild filed as wrongShow (the
      // promotion now routes it to isNonReview). Class C: a "Generic homepage
      // URL" collector verdict on a URL that points at one article. Class C2: a
      // bulk-remediation "title not found" verdict the current body disproves. Runs before
      // the tier re-check below so a healed file is re-tiered in this pass.
      // wrongShowReason is removed so the stale-CV fallback cannot re-promote it.
      {
        const urlFiledUnderOtherShow = data.url
          ? (urlShowIdsAll.get(normalizeUrlForDedup(data.url)) || new Set()).size > 1 : false;
        let healKind = null;
        if (isMisFamilyCvPromotedWrongShow(data, { cvIsStale: computeCvIsStale(data), urlFiledUnderOtherShow })) healKind = 'cv-nonreview-misfamily';
        else if (isStaleGenericHomepageWrongShow(data, showById[showId], { urlFiledUnderOtherShow })) healKind = 'generic-homepage-legacy';
        else if (isStaleBulkTitleWrongShow(data, showById[showId], { urlFiledUnderOtherShow })) healKind = 'bulk-title-legacy';
        if (healKind) {
          data.wrongShowSelfHealed = true;
          data.wrongShowSelfHealReason = `BRO-6716 ${healKind}: cleared legacy wrongShow (${String(data.wrongShowReason || '').slice(0, 120)})`;
          data.wrongShow = false;
          delete data.wrongShowReason;
          if (data.incompleteReason === 'wrong_content') { delete data.incompleteReason; delete data.incompleteDetail; }
          stats.legacyWrongShowHealed = (stats.legacyWrongShowHealed || 0) + 1;
          if (isStaleScoreInput(data, showById[showId], filePath)) markRescoreNeeded(data, `BRO-6716 ${healKind} wrongShow heal`);
          try { safeWriteReview(filePath, data); } catch (e) {}
        }
      }

      // Reclassify contentTier as safety net (in case collect-review-texts missed it)
      // Also write back to source file if tier changed (prevents stale classifications)
      {
        // BRO-4334: keep a collector paywall truncation (hard-paywall partial
        // text) instead of resetting it to 'complete' on every rebuild.
        // BRO-3238: classifyTierWriteBack also reports a reason-only change.
        const { tierResult, tierChanged, reasonOnlyChanged } = classifyTierWriteBack(data);
        // Mirror the write-back in memory so this rebuild's excerpt selection sees the same tier, signals,
        // textStatus and reason the next one will (ship-check P2, BRO-4334; BRO-8084).
        applyTierResultInMemory(data, tierResult);
        markPullQuoteSettled(data); // BRO-7766: finalizePullQuote may skip its own migrate + re-tier while this holds
        if (tierChanged) {
          try {
            const sourceData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            sourceData.contentTier = tierResult.contentTier;
            sourceData.contentTierReason = tierResult.tierReason;
            sourceData.wordCount = tierResult.wordCount;
            if (tierResult.paywallOverride) {
              // keep legacy fields consistent with the truncated tier
              sourceData.textStatus = 'truncated';
              sourceData.textQuality = 'truncated';
              sourceData.isFullReview = false;
            }
            safeWriteReview(filePath, sourceData, { force: true });
            stats.reclassifiedTiers = (stats.reclassifiedTiers || 0) + 1;
          } catch (writeErr) {
            // Non-fatal: source file write failure doesn't block rebuild
          }
        } else if (reasonOnlyChanged) {
          // BRO-3238: same tier, stale reason text (an older classifier's
          // wording). Only the reason is changed here; safeWriteReview still
          // applies its usual at-write corrections, as on every rebuild
          // write. The in-memory record now takes the new reason this run too (applyTierResultInMemory, BRO-8084);
          // the file converges to the same state either way.
          try {
            const sourceData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            sourceData.contentTierReason = tierResult.tierReason;
            safeWriteReview(filePath, sourceData, { force: true });
            stats.resyncedTierReasons = (stats.resyncedTierReasons || 0) + 1;
          } catch (writeErr) {
            // Non-fatal, same as the tier write-back above
          }
        }
      }

      // Classify incompleteReason
      {
        const reviewId = `${showId}/${file}`;
        const reasonResult = classifyIncompleteReason(data, hotInputs.failedFetchFor(reviewId));
        const oldReason = data.incompleteReason;
        if (reasonResult) {
          data.incompleteReason = reasonResult.incompleteReason;
          data.incompleteDetail = reasonResult.incompleteDetail;
        } else {
          delete data.incompleteReason;
          delete data.incompleteDetail;
        }
        if (oldReason !== data.incompleteReason) {
          try {
            const sourceData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (reasonResult) {
              sourceData.incompleteReason = reasonResult.incompleteReason;
              sourceData.incompleteDetail = reasonResult.incompleteDetail;
            } else {
              delete sourceData.incompleteReason;
              delete sourceData.incompleteDetail;
            }
            safeWriteReview(filePath, sourceData, { force: true });
          } catch (writeErr) { /* Non-fatal */ }
        }
      }

      // Shared with scoring-delta so circular recovery and inherited flags cannot drift.
      if (data.duplicateOf) {
        const dupe = duplicateOfExclusion(data, filePath, {
          readSibling: _loadDupCycleSibling,
          fileCount: allJsonFiles.length,
          referenceExcluded: (refData, refPath) => {
            if (!isIncludableForRebuild(refData, showById[showId], refPath)) return true;
            if (!refData.publishDate || !showDateMap[showId] || refData.allowEarlyDate) return false;
            return evaluatePreWindowInclusion({
              pubDate: parseDate(refData.publishDate),
              showEarliest: showDateMap[showId],
              isFlexCategory: showCat === 'off-broadway' || isLondonMarket(showCat),
              priorRuns: preWindowPriorRuns(showId),
              tourLegs: showById[showId]?.tourLegs,
            }).exclude;
          },
          referenceIsCopy: (ref, refPath) => duplicateOfRefIsCopy(ref, showById[showId], refPath, data),
          inheritedFlag: (d, ref, refPath) => duplicateOfInheritedFlag(d, ref, showById[showId], refPath),
        });
        if (dupe.recovered && dupe.refExcluded) stats.dupeRefExcludedRecovered = (stats.dupeRefExcludedRecovered || 0) + 1;
        if (dupe.reason && !(dupe.reason === 'skippedDuplicateOf' && originalGone(data, data.duplicateOf, file))) {
          const details = dupe.reason === 'skippedDuplicateOfInheritedFlag'
            ? { inheritedFrom: data.duplicateOf, inheritedReason: dupe.inheritedReason } : undefined;
          logExclusion(dupe.reason, showId, file, data, details);
          stats[dupe.reason] = (stats[dupe.reason] || 0) + 1;
          return;
        }
        stats.circularDuplicateRecovered = (stats.circularDuplicateRecovered || 0) + 1;
      }

      // Skip files flagged as duplicate text of another review (same content, different critic)
      // Set by collect-review-texts.js content fingerprinting
      // But only if the referenced file exists, is NOT also flagged, AND wouldn't be excluded
      // by other guards. Otherwise both the original and the "duplicate" get silently dropped.
      if (data.duplicateTextOf) {
        const refPath = path.join(showDir, data.duplicateTextOf);
        let refAlsoDupe = false;
        let refWouldBeExcluded = false;
        let staleFlag = false;
        let refTextDisowned = false;
        let isCircular = false;
        let circularSameText = false;
        let nCycle = null; // BRO-5907: a longer cycle entered through duplicateTextOf
        // Task #1256 — same inheritance rule as the duplicateOf block above,
        // ported here (ship-check finding: this sibling field had the
        // identical unpatched "any exclusion reason on the reference =
        // recovery" bug). Set only inside the try block; stays null on a
        // missing/corrupt refPath.
        let refInheritedFlag = null;
        try {
          const refData = JSON.parse(fs.readFileSync(refPath, 'utf8'));
          // Mirrors the duplicateOf block's BRO-2317 narrowing above: refAlsoDupe
          // checks ONLY refData.duplicateOf, never refData.duplicateTextOf — see
          // that block's comment for the full incident.
          refAlsoDupe = !!refData.duplicateOf;
          refTextDisowned = refData.fullTextWrongAuthor === true;
          isCircular = refData.duplicateTextOf === file || refData.duplicateOf === file;
          // Same-URL is a strictly stronger same-article signal than the fingerprint
          // and must count as circularSameText too — mirrors the duplicateOf block
          // above (see its comment for why the fingerprint alone is fragile to
          // scrape-artifact prefixes on just one copy).
          const sameUrl = !!(data.url && refData.url && data.url === refData.url);
          if (isCircular && data.fullText && refData.fullText) {
            const a = computeContentFingerprint(data.fullText);
            const b = computeContentFingerprint(refData.fullText);
            circularSameText = !!(a && b && a === b) || sameUrl;
          } else if (isCircular && sameUrl) {
            circularSameText = true;
          }
          if (!isCircular) nCycle = cycleTiebreakFor(file, data, _loadDupCycleSibling, allJsonFiles.length, computeContentFingerprint);
          // Check if reference would be excluded by later guards
          refWouldBeExcluded = !isIncludableForRebuild(refData, showById[showId], refPath);
          if (!refWouldBeExcluded && refData.publishDate && showDateMap[showId] && !refData.allowEarlyDate) {
            // Same predicate as the duplicateOf replica above — the two duplicate
            // paths must agree on whether a reference is excluded or recovery
            // depends on which duplicate field happened to be set.
            const preWindow = evaluatePreWindowInclusion({
              pubDate: parseDate(refData.publishDate),
              showEarliest: showDateMap[showId],
              isFlexCategory: showCat === 'off-broadway' || isLondonMarket(showCat),
              priorRuns: preWindowPriorRuns(showId),
              tourLegs: showById[showId]?.tourLegs,
            });
            if (preWindow.exclude) refWouldBeExcluded = true;
          }
          if (refWouldBeExcluded) stats.dupeRefExcludedRecovered = (stats.dupeRefExcludedRecovered || 0) + 1;
          // Verify fingerprints still match — flag may be stale after text re-fetch or deletion
          if (!data.fullText) {
            // fullText was deleted (e.g., wrong attribution) — duplicateTextOf is stale
            staleFlag = true;
          } else if (!refAlsoDupe && !refWouldBeExcluded && data.fullText && refData.fullText) {
            const thisFp = computeContentFingerprint(data.fullText);
            const refFp = computeContentFingerprint(refData.fullText);
            if (thisFp && refFp && thisFp !== refFp) {
              staleFlag = true;
            }
          }
          refInheritedFlag = duplicateOfInheritedFlag(data, refData, showById[showId], refPath);
        } catch {
          refAlsoDupe = true; // Reference file missing — stale flag
        }
        // Decision ladder shared with the tests (duplicate-of-exclusion.js).
        // A mutual same-text pair (A.duplicateTextOf=B, B.duplicateTextOf=A)
        // or a longer same-text cycle (BRO-5907) keeps exactly one member:
        // skipping every member as a plain duplicate dropped the review
        // (BRO-5261 S11: the Times review of Stranger Things: The First
        // Shadow, clive-davis <-> dominic-maxwell, was off the site).
        // Inherited flags: same content-wrongness-vs-structural-exclusion
        // distinction as the duplicateOf block above; staleFlag already
        // handles "content genuinely diverged".
        const dtoReason = duplicateTextOfDecision({
          staleFlag, refTextDisowned, refAlsoDupe, refExcluded: refWouldBeExcluded, isCircular, circularSameText,
          refInheritedFlag, file, target: data.duplicateTextOf, nCycle,
        });
        if (staleFlag) {
          // Texts no longer match — flag is stale, let this file through
          stats.staleDuplicateTextCleared = (stats.staleDuplicateTextCleared || 0) + 1;
        } else if (dtoReason === 'skippedDuplicateTextInheritedFlag') {
          logExclusion("skippedDuplicateTextInheritedFlag", showId, file, data, { inheritedFrom: data.duplicateTextOf, inheritedReason: refInheritedFlag });
          stats.skippedDuplicateTextInheritedFlag = (stats.skippedDuplicateTextInheritedFlag || 0) + 1;
          return;
        } else if (dtoReason === 'skippedDuplicateText' && !originalGone(data, data.duplicateTextOf, file)) {
          logExclusion("skippedDuplicateText", showId, file, data);
          stats.skippedDuplicateText = (stats.skippedDuplicateText || 0) + 1;
          return;
        } else if (dtoReason === 'skippedCircularDuplicateTiebreak') {
          logExclusion("skippedCircularDuplicateTiebreak", showId, file, data);
          stats.skippedCircularDuplicateTiebreak = (stats.skippedCircularDuplicateTiebreak || 0) + 1;
          return;
        } else if (dtoReason && dtoReason !== 'skippedDuplicateText') {
          throw new Error(`duplicateTextOfDecision returned an unhandled reason: ${dtoReason}`);
        } else {
          // Circular (kept side), ref excluded, or stale pointer — let through
          if (nCycle && nCycle.inCycle && nCycle.sameText) stats.dupTextNCycleSurvivor = (stats.dupTextNCycleSurvivor || 0) + 1;
          stats.circularDuplicateRecovered = (stats.circularDuplicateRecovered || 0) + 1;
        }
      }

      // Auto-clear wrongProduction on WE/OB files set by the URL-year standalone guard
      // These are false positives — WE/OB shows transfer from other venues, so URL years mismatch legitimately
      // Note: uses showCat (outer scope, line 1334) because showCategory is declared later in this callback
      // Delegates to the named predicate (task #1193) — was inline-only and untested/unreplayed
      // by scoring-delta.js; shouldAutoClearWrongProductionUrlYear existed but was dead code.
      // BRO-8591: also self-heals flags whose year came from the show's own title
      // ("URL contains year 1972" on the show "1972"), in every market.
      const wpUrlYearIsTitleYear = urlYearNoteIsShowTitleYear(data.wrongProductionNote, showById[showId], data.url);
      if (data.wrongProduction === true && data.wrongProductionNote && data.wrongProductionNote.includes('URL contains year')
          && (isLondonMarket(showCat) || showCat === 'off-broadway' || wpUrlYearIsTitleYear)) {
        // Shared with the UK-URL auto-clear below — includes the high-confidence
        // non-review articleType block (Times Sam Ryder interview, 2026-07-08).
        const wpCvBlocksClear = cvBlocksUkWrongProductionAutoClear(data.contentVerification);
        // Same listing-page carve-out as the UK-URL auto-clear below: a /shows/
        // aggregate/listing page is not a dated review, so a URL-year mismatch on
        // it is not a clearable false positive (cousin of the theo-bosanquet
        // /shows/ stub, 2026-07-05).
        const wpIsShowListingUrl = !!data.url && (/(?:whatsonstage|broadwayworld)\.com\/shows?\//i.test(data.url)
          || require('./lib/cross-production-guards').isEvergreenListingUrl(data.url));
        if (shouldAutoClearWrongProductionUrlYear(data, {
          isLondonOrOffBroadway: isLondonMarket(showCat) || showCat === 'off-broadway',
          urlYearIsShowTitleYear: wpUrlYearIsTitleYear,
          cvBlocksClear: wpCvBlocksClear,
          isShowListingUrl: wpIsShowListingUrl,
          classA: isClassAContaminated(data, showById[showId]), // BRO-8231
        })) {
          data.wrongProduction = false;
          data.wrongProductionAutoCleared = wpUrlYearIsTitleYear
            ? `rebuild: URL year is part of the show title (was: ${data.wrongProductionNote})`
            : `rebuild: WE/OB exempt from URL-year guard (was: ${data.wrongProductionNote})`;
          data.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
          delete data.wrongProductionNote;
          stats.wrongProdWEOBAutoCleared = (stats.wrongProdWEOBAutoCleared || 0) + 1;
          if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, 'wrongProduction false-positive cleared (WE/OB URL-year exempt)');
          try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
          // Fall through — don't skip
        }
      }

      // Promote contentVerification flags to top-level if not already set
      // (contentVerification may be set by a different pipeline than the one that creates the file)
      // IMPORTANT: Skip promotion if contentVerification is stale — i.e., the fullText was
      // fetched AFTER verification ran. The verification was done on old/bad content.
      //
      // Schmigadoon 2026-04-21 bypass: CV rows with confidence='low' AND explicit
      // "completely different show" markers in issues/reasoning (e.g., EBT-as-Schmigadoon)
      // are also promoted. The temporal override downgraded them to 'low' but the
      // evidence is definitive, not a subtle LLM FP. hasStrongDifferentShowSignal
      // identifies those rows.
      const cvLowButStrong = data.contentVerification
        && data.contentVerification.confidence === 'low'
        && data.contentVerification.wrongProduction === true
        && hasStrongDifferentShowSignal(data.contentVerification.issues, data.contentVerification.reasoning);
      // BRO-4806: no CV promotion (wrongProduction / wrongShow / non-review / film-TV flags, persisted to the lane file
      // below) onto a lane review; the gates further down stand down for it, and a flag on disk would mislead every
      // reader that does not call laneBypasses.
      if (data.contentVerification && (data.contentVerification.confidence === 'high' || data.contentVerification.confidence === 'medium' || cvLowButStrong)
          && !laneBypasses(data, 'wrongProduction', showById[showId] || {})) {
        const cv = data.contentVerification;

        // Staleness check: if text was fetched after verification, skip promotion
        let cvIsStale = false;
        if (data.textFetchedAt && cv.verifiedAt) {
          const fetchedAt = new Date(data.textFetchedAt).getTime();
          const verifiedAt = new Date(cv.verifiedAt).getTime();
          if (fetchedAt > verifiedAt) {
            cvIsStale = true;
            stats.staleContentVerificationSkippedPromotion = (stats.staleContentVerificationSkippedPromotion || 0) + 1;
          }
        }

        // Staleness guard 2: if verification was done on different content than current fullText,
        // skip promotion. The verifier may have re-scraped the URL and gotten a different page.
        if (!cvIsStale && cv.contentHash && data.fullText) {
          const currentHash = cvContentHash(data.fullText);
          if (cv.contentHash !== currentHash) {
            cvIsStale = true;
            stats.contentHashMismatchSkippedPromotion = (stats.contentHashMismatchSkippedPromotion || 0) + 1;
          }
        }

        // EXCEPTION (mirrors pre-pass): high-confidence wrongArticle naming a
        // DIFFERENT SHOW is trusted even on stale CV — re-fetching the same URL
        // almost always gives the same wrong page. Narrowed (task #1404) to
        // require hasStrongDifferentShowSignal: a bare wrongArticle verdict can
        // also mean "preview/interview, not a review", which is NOT stable across
        // a refetch and must not bypass the staleness guard. See pre-pass comment
        // above and audit-stale-cv-hash.js.
        const trustWrongArticleDespiteStale = cv.wrongArticle === true && cv.confidence === 'high'
          && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
        if (cvIsStale && trustWrongArticleDespiteStale) {
          cvIsStale = false;
        }

        let promoted = false;
        if (!cvIsStale) {
          // Only promote wrongProduction if:
          // 1. Not already flagged, no override/manual clear
          // 2. LLM confidence is high or medium (skip low — likely temporal proximity override)
          //    EXCEPTION: low confidence + strong "different show" markers in issues/reasoning
          //    still promote — that's definitive evidence, not a subtle FP near opening.
          const wpConfidence = cv.confidence || 'medium';
          const isHighMediumConfidence = wpConfidence === 'high' || wpConfidence === 'medium';
          const promotionEligibleConfidence = isHighMediumConfidence || cvLowButStrong;
          // Balusters CLASS 1 generalization (2026-04-22): ensemble-confident file + medium-conf
          // CV → advisory for BOTH wrongArticle and wrongProduction. High-conf CV still
          // promotes. cvLowButStrong still promotes for wrongProduction.
          const ensembleSaysReview = hasHighConfidenceLlmScore(data);
          const cvWpAdvisory = ensembleSaysReview && wpConfidence !== 'high' && !cvLowButStrong;
          // Production-continuity gate (Phase 1): when the operator has declared
          // a priorRun window covering this review's publishDate, CV's
          // wrongProduction is a known false positive (CV identifies an earlier
          // production at a different venue, which is exactly what priorRuns IS
          // for). Skip promotion — operator-trust over CV.
          const cvInPriorRun = isWithinPriorRun(data.publishDate, showById[showId]?.priorRuns);
          // Same gate for a declared tourLegs window.
          const cvInTourLeg = isWithinTourLeg(data.publishDate, showById[showId]?.tourLegs);
          // BRO-7894: shared promotion gate, same function as the pre-pass and the lifetime sweep
          // (BRO-6716 venue + BRO-5805 own-cast vetoes included).
          if (promotionEligibleConfidence
              && cvWrongProductionPromotion(data, showById[showId], { cvLowButStrong, laneHolds: laneHolds(data, 'wrongProduction') }).promote) {
            // [GUARD:CV-MAIN-LOOP]
            data.wrongProduction = true;
            invalidateWrongProductionAutoClear(data);
            const promotionPath = cvLowButStrong ? 'CV-low-but-strong-signal' : 'CV-promoted';
            data.wrongProductionReason = `${promotionPath}: ${(cv.reasoning || '').substring(0, 200)}`;
            promoted = true;
            if (cvLowButStrong) {
              stats.cvLowStrongSignalPromoted = (stats.cvLowStrongSignalPromoted || 0) + 1;
            }
          } else if (cv.wrongProduction === true && (cvInPriorRun || cvInTourLeg)) {
            stats.cvWrongProductionPriorRunSuppressed = (stats.cvWrongProductionPriorRunSuppressed || 0) + 1;
          } else if (cv.wrongProduction === true && cvWpAdvisory) {
            stats.cvWrongProductionAdvisory = (stats.cvWrongProductionAdvisory || 0) + 1;
          }
          // Skip London/UK auto-promotion UNLESS LLM confidence is high (high-confidence
          // wrongArticle means the fetched text is genuinely for a different show/venue)
          const skipWsForLondon = isLondonMarket(showCat) && isUkOutletUrl(data.url) && wpConfidence !== 'high';
          const cvPartialWindow = isCvVerdictFromPartialWindow(cv, data.fullText, data);
          if (cvPartialWindow) stats.cvPartialWindowAdvisory = (stats.cvPartialWindowAdvisory || 0) + 1;
          // #651 mirror (BRO-4429): the pre-pass routes a pure not-a-review
          // verdict (wrongArticle without wrongProduction) to the isNonReview
          // family; this loop still promoted it to wrongShow as well, so a
          // human clear of one flag left the other. Only a review of a
          // different production (both flags) is wrongShow here, and neither
          // family is promoted over a human clear.
          const cvFamily = cvWrongArticleFamily(cv) || (cvArticleTypeNonReview(cv) && !cvArticleTypeVerdictIsPartialWindow(cv, data) ? 'nonReview' : null);
          if (cvFamily === 'wrongShow' && !cvPartialWindow && !ensembleSaysReview && data.wrongShow !== true && !wrongShowCleared(data) && !skipWsForLondon && !data.allowEarlyDate && !data.allowCrossMarket && !laneHolds(data, 'wrongProduction')) {
            // CV outlet-style override (S3-T5): defer wrongShow for known long-biographical
            // outlets when the text is substantive + opinionated. The CV pass false-positives
            // on Vulture/NY Sun/NYSR/NYT long-biographical leads. flaggedForReview surfaces
            // these to humanReview rather than auto-promoting.
            if (shouldDeferCvWrongShow(data)) {
              data.flaggedForReview = true;
              data.flagReason = 'cv-promotion-deferred';
              stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
              try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
            } else {
              data.wrongShow = true;
              data.wrongShowReason = `CV-promoted: ${(cv.reasoning || '').substring(0, 200)}`;
              invalidateWrongShowAutoClear(data); // BRO-3225: re-flag must invalidate a still-fresh auto-clear stamp
              promoted = true;
            }
          } else if (cvFamily === 'nonReview' && cvWrongArticlePromotion(data, cv, { cvPartialWindow, skipLondon: skipWsForLondon, laneHolds: (g) => laneHolds(data, g) }) === 'nonReview') {
            // Pure not-a-review verdict: same family as the pre-pass.
            if (shouldDeferCvWrongShow(data)) {
              data.flaggedForReview = true;
              data.flagReason = 'cv-promotion-deferred';
              stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
              try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
            } else {
              data.isNonReview = true;
              if (data.nonReviewSelfHealed) { data.nonReviewSelfHealed = null; data.nonReviewSelfHealReason = null; }
              data.rejectionReason = data.rejectionReason || 'not_a_review';
              data.isNonReviewReason = data.isNonReviewReason || `CV-promoted (not a review): ${(cv.reasoning || '').substring(0, 200)}`;
              promoted = true;
            }
          } else if (cv.wrongArticle === true && (ensembleSaysReview || cvPartialWindow)) {
            stats.cvWrongArticleAdvisory = (stats.cvWrongArticleAdvisory || 0) + 1;
          }
          if (cv.isFilmTv === true && !ensembleSaysReview && data.wrongShow !== true && !wrongShowCleared(data) && !skipWsForLondon && !data.allowEarlyDate && !data.allowCrossMarket && !laneHolds(data, 'wrongProduction')) {
            if (shouldDeferCvWrongShow(data)) {
              data.flaggedForReview = true;
              data.flagReason = 'cv-promotion-deferred';
              stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
              try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
            } else {
              data.wrongShow = true;
              data.wrongShowReason = `CV-promoted (film/TV): ${(cv.reasoning || '').substring(0, 200)}`;
              invalidateWrongShowAutoClear(data); // BRO-3225: re-flag must invalidate a still-fresh auto-clear stamp
              promoted = true;
            }
          }
          if (promoted) {
            data.contentVerificationPromoted = `rebuild: promoted from contentVerification (${cv.verifiedBy}, ${cv.confidence})`;
            stats.contentVerificationPromoted = (stats.contentVerificationPromoted || 0) + 1;
            try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
          }
        }

        // Fallback: if cv is stale but wrongShowReason explicitly describes a wrong article,
        // promote wrongShow anyway. The wrongShowReason was set by the collector LLM and
        // describes the actual content mismatch — staleness of the verification timestamp
        // doesn't invalidate the finding if the text is still wrong.
        // BRO-8135: not when a fresh clean CV on the same verdict window cleared it (predicate in review-guards).
        if (cvIsStale && shouldPromoteViaStaleCvReasonFallback(data)) {
          // CV outlet-style override (S3-T5 followup): defer for long-biographical
          // outlets even on the stale-CV fallback path. The wrongShowReason itself
          // is a CV-derived signal, so the same FP class applies.
          if (shouldDeferCvWrongShow(data)) {
            data.flaggedForReview = true;
            data.flagReason = 'cv-promotion-deferred';
            stats.cvPromotionDeferred = (stats.cvPromotionDeferred || 0) + 1;
            try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
          } else if (!laneHolds(data, 'wrongProduction')) {
            data.wrongShow = true;
            data.contentVerificationPromoted = `rebuild: promoted via wrongShowReason fallback (stale cv)`;
            invalidateWrongShowAutoClear(data); // BRO-3225: re-flag must invalidate a still-fresh auto-clear stamp
            stats.contentVerificationPromoted = (stats.contentVerificationPromoted || 0) + 1;
            try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
          }
        }

        // Self-heal one-directional CV promotion: an earlier pass set
        // wrongProduction=true from contentVerification, but the CURRENT
        // (non-stale, high/medium-confidence) CV record says wrongProduction=false.
        // Provenance-gated to CV-sourced flags only, so date/ensemble/tour flags
        // are untouched. Root cause of the R&J Shakespeare-in-the-Park NYSR drop
        // (2026-06-15) — see isStaleCvPromotedWrongProduction in review-guards.js.
        if (isStaleCvPromotedWrongProduction(data, cvIsStale) && !isClassAContaminated(data, showById[showId])) { // BRO-8231
          data.wrongProduction = false;
          // Deliberately NOT setting wrongProductionManualClear — that is a
          // human-override-equivalent that bypasses future wrong-production
          // audits, so a rare bad self-heal would become permanently protected
          // (codex review 2026-06-15). A plain self-heal marker keeps the file
          // SELF-CORRECTING: if a later high-confidence CV pass legitimately
          // flips wrongProduction back to true, promotion re-fires normally.
          data.wrongProductionSelfHealed = true;
          data.wrongProductionSelfHealReason = `current CV (${cv.verifiedBy || 'cv'}, ${cv.confidence}) says wrongProduction=false + confident ensemble score — cleared stale CV-promoted flag`;
          stats.cvStaleWrongProductionSelfHealed = (stats.cvStaleWrongProductionSelfHealed || 0) + 1;
          // Card #1905 (cousin of #1902): this clear can un-exclude a file
          // that was already scored before the flag went on — same shape as
          // the dateless-revival/priorRuns sites #1902 wired.
          if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) {
            markRescoreNeeded(data, 'wrongProduction CV self-heal cleared a stale promotion');
          }
          try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        }

        // Self-heal one-directional CV promotion (BRO-168): an earlier pass set
        // wrongShow=true + contentVerificationPromoted from contentVerification,
        // but the CURRENT (non-stale, high-confidence) CV record affirms this IS
        // a valid review of the right show. Root cause of the girl-interrupted
        // (task #1021) and 23-file corpus backlog — see isStaleCvPromotedWrongShow
        // in review-guards.js.
        if (isStaleCvPromotedWrongShow(data, cvIsStale)) {
          data.wrongShow = false;
          // Deliberately NOT setting wrongShowManualClear — same reasoning as the
          // wrongProduction self-heal above: that's a human-override-equivalent
          // that would permanently bypass future wrongShow audits, so a rare bad
          // self-heal would become permanently protected. A plain self-heal
          // marker keeps the file SELF-CORRECTING.
          data.wrongShowSelfHealed = true;
          data.wrongShowSelfHealReason = `current CV (${cv.verifiedBy || 'cv'}, ${cv.confidence}) says isValid/not-wrong — cleared stale CV-promoted wrongShow flag`;
          stats.cvStaleWrongShowSelfHealed = (stats.cvStaleWrongShowSelfHealed || 0) + 1;
          // Card #1905 (cousin of #1902): same rescore-staleness gate as the
          // wrongProduction self-heal above.
          if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) {
            markRescoreNeeded(data, 'wrongShow CV self-heal cleared a stale promotion');
          }
          try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        }
        // BRO-10208: same for the non-review family. A CV promotion flagged it, a later CV says it is a review.
        if (isStaleCvPromotedNonReview(data)) {
          // false / null, not delete: merge-mode restore resurrects a deleted field (#1624). No nonReviewManualClear,
          // which would bar a later legitimate promotion.
          data.isNonReview = false;
          data.isNonReviewReason = null;
          if (data.rejectionReason === 'not_a_review') data.rejectionReason = null;
          data.nonReviewSelfHealed = true;
          data.nonReviewSelfHealReason = `current CV (${cv.verifiedBy || 'cv'}, ${cv.confidence}) says it is a review — cleared stale CV-promoted not-a-review flag`;
          stats.cvStaleNonReviewSelfHealed = (stats.cvStaleNonReviewSelfHealed || 0) + 1;
          // The incompleteReason pass above ran while the flag was still set.
          if (data.incompleteReason === 'non_review') {
            const reasonResult = classifyIncompleteReason(data, hotInputs.failedFetchFor(`${showId}/${file}`));
            data.incompleteReason = reasonResult ? reasonResult.incompleteReason : null;
            data.incompleteDetail = reasonResult ? reasonResult.incompleteDetail : null;
          }
          // A score older than the current body read a different page.
          const scoredAt = Date.parse((data.llmMetadata && data.llmMetadata.scoredAt) || '');
          if ((data.llmScore && scoredAt < Date.parse(data.textFetchedAt || ''))
              || isStaleScoreInput(data, showById[showId], path.join(showDir, file))) {
            markRescoreNeeded(data, 'non-review CV self-heal cleared a stale promotion');
          }
          try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        }
      }

      // BRO-6716 heals below read only the stored record, not the CV confidence, so
      // they run outside the high/medium-CV block (a low-confidence CV row was skipped).
      // BRO-6716: heal a persisted wrongProduction that came from a CV verdict the
      // venue/category carve-out now neutralises (old prompts flagged correct
      // Off-Broadway reviews as "Off-Broadway, not Broadway"). See
      // isVenueCarveoutPersistedWrongProduction in review-guards.js.
      // Also heals a CV-promoted flag the BRO-5805 own-cast rule would now refuse
      // (isOwnCastEvidencePersistedWrongProduction): same settle-and-retier path.
      const wpHealKind = isVenueCarveoutPersistedWrongProduction(data, showById[showId]) ? 'venue-carveout'
        : isOwnCastEvidencePersistedWrongProduction(data, showById[showId]) ? 'own-cast' : null;
      if (wpHealKind && !isClassAContaminated(data, showById[showId])) { // BRO-8231
        data.wrongProduction = false;
        data.wrongProductionSelfHealed = true;
        data.wrongProductionSelfHealReason = wpHealKind === 'venue-carveout'
          ? 'CV wrongProduction was a venue/category objection on this show\'s own run (BRO-6716 carve-out) — cleared'
          : 'CV wrongProduction contradicted by the body naming this show\'s own cast, dated at its opening (BRO-5805 rule, BRO-6716 heal) — cleared';
      // collect-review-texts parks a wrong-production body in wrongFullText; put it back
      // so safeWriteReview's stale-wrong-content-tier retier can classify it.
        restoreParkedFullText(data);
        // The tier safety net and incompleteReason pass above ran while the flag was
        // still set (and on the parked text). Redo both now so this pass writes the
        // settled record; otherwise the next rebuild changes it again (ship-check P1).
        {
          const { tierResult } = classifyTierWriteBack(data);
          data.contentTier = tierResult.contentTier;
          data.contentTierReason = tierResult.tierReason;
          if (tierResult.wordCount != null) data.wordCount = tierResult.wordCount;
          const reasonResult = classifyIncompleteReason(data, hotInputs.failedFetchFor(`${showId}/${file}`));
          if (reasonResult) {
            data.incompleteReason = reasonResult.incompleteReason;
            data.incompleteDetail = reasonResult.incompleteDetail;
          } else {
            data.incompleteReason = null;
            data.incompleteDetail = null;
          }
        }
        if (wpHealKind === 'venue-carveout') stats.cvVenueCarveoutWrongProductionHealed = (stats.cvVenueCarveoutWrongProductionHealed || 0) + 1;
        else stats.cvOwnCastWrongProductionHealed = (stats.cvOwnCastWrongProductionHealed || 0) + 1;
        if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) {
          markRescoreNeeded(data, wpHealKind === 'own-cast' ? 'wrongProduction own-cast heal' : 'wrongProduction venue carve-out heal');
        }
        try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
      }

      // BRO-6716: same quibble from the ensemble scoreability check. The original
      // rejection is kept under rejectionSelfHealed for the audit trail.
      if (isEnsembleCategoryQuibbleRejection(data, showById[showId])) {
        data.rejectionSelfHealed = {
          rejectionReason: data.rejectionReason, rejectedAt: data.rejectedAt || null,
          rejectedBy: data.rejectedBy, rejectionReasoning: data.rejectionReasoning || null,
          rejectionAgreeCount: data.rejectionAgreeCount ?? null,
          why: 'ensemble wrong_production was an Off-Broadway-not-Broadway category objection on this show\'s own run (BRO-6716)',
        };
        delete data.rejectionReason; delete data.rejectedAt; delete data.rejectedBy; delete data.rejectionReasoning;
        if (data.rejectionAgreeCount != null) data.rejectionAgreeCount = null;
        stats.ensembleCategoryRejectionHealed = (stats.ensembleCategoryRejectionHealed || 0) + 1;
        if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) {
          markRescoreNeeded(data, 'ensemble category-quibble rejection heal');
        }
        try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
      }

      // Skip wrong-production reviews (e.g., off-Broadway reviews filed under Broadway show)
      // OVERRIDE: If wrongProduction was set by cross-market guard ("US outlet reviewing London show")
      // but the URL is actually a UK domain, clear it — the guard was wrong.
      // Also clears stale flags (no note, "US-only" script) on UK/dual-market outlets with London URLs.
      // BUT: Never auto-clear if the review date is more than PRE_WINDOW_DAYS before the show's earliest date —
      // that's a genuine wrong-production, not a cross-market false positive.
      if (data.wrongProduction === true && !data.wrongProductionOverride && isLondonMarket(showCat) && data.url) {
        const wpNote = data.wrongProductionNote || '';
        // Only auto-clear cross-market, US-only, or stale no-note flags — NOT legitimate
        // "Same URL exists", "Pre-opening guard", or "days before show opened" flags
        const isStructuralFlag = isStructuralWrongProductionNote(wpNote);
        // Date-aware guard: if review predates the show's earliest date by more than
        // the pre-window threshold, it's genuinely from a prior production — do NOT
        // auto-clear regardless of URL domain (kept aligned with PRE_WINDOW_DAYS so a
        // pre-window file can't auto-clear here and immediately re-flag below)
        let isDateMismatch = false;
        if (data.publishDate && showDateMap[showId]) {
          const reviewDate = parseDate(data.publishDate);
          if (reviewDate && (showDateMap[showId] - reviewDate) > PRE_WINDOW_DAYS * 86400000) {
            isDateMismatch = true;
          }
        }
        // Everything below is skipped entirely for structural-flag/date-mismatch
        // files — preserves the original short-circuit (matters because the try
        // block below parses data.url with `new URL()`, which throws on malformed
        // URLs; no need to pay that cost or risk on a file that can't clear anyway).
        if (!isStructuralFlag && !isDateMismatch) {
          // Compute outlet early for wrongProduction override check
          const earlyRawOutlet = (data.outletId || data.outlet || '').toLowerCase();
          const earlyCanonicalOutlet = normalizeOutletCanonical(earlyRawOutlet);
          const earlyOutletIsUkSide = outletIsUkSideSelfHealRegion(
            outletRegionMap, earlyCanonicalOutlet, earlyRawOutlet
          );
          const outletIsDualOrUk = DUAL_MARKET_OUTLETS.has(earlyCanonicalOutlet) || earlyOutletIsUkSide;
          // A UK-side registry region is as strong a signal as a UK URL: the cross-market
          // flagger only fires when the region is outside UK_SIDE_REGIONS, so a UK-side
          // outlet carrying this flag means the region was backfilled AFTER flagging (or
          // the flag is a dangling remnant of an interrupted clear). UK blogs on .com
          // domains (liamodell.com, jonathanbaz.com, timeout.com/london, newstatesman.com)
          // never satisfy isUkUrl, so without this the flag can never self-heal.
          //
          // Reads UK_SELF_HEAL_REGIONS from cross-market-guard rather than testing
          // `=== 'london'` inline: BRO-591 synced the FLAGGING side to UK_SIDE_REGIONS and
          // left this CLEARING side hardcoded to 'london', which stranded region 'uk'
          // outlets (New Statesman) under a false "US outlet reviewing London show" flag
          // with no path back. Dual-market outlets stay deliberately excluded — their
          // wrongProduction flags can be genuine same-title other-market reviews — which
          // is why UK_SELF_HEAL_REGIONS is UK_SIDE_REGIONS minus 'dual'.
          const outletIsLondonRegion = earlyOutletIsUkSide;
          try {
            const hostname = new URL(data.url).hostname || '';
            // Use venue-classification's isUkOutletUrl for consistency (handles US outlet exclusions)
            const isUkUrl = isUkOutletUrl(data.url);
            // BUT: Do NOT auto-clear if contentVerification explicitly confirmed wrongProduction
            // (e.g., touring/outdoor production reviewed by UK outlet) or if manual reason is set.
            // ALSO: Do NOT auto-clear if cv flagged wrongArticle (review is about a completely
            // different show) — that's the bug found in WE pre-Reddit-launch audit (2026-04-10).
            // Matilda was rendering a TimeOut Paddington review at 100/100, etc.
            const cvBlocksClear = cvBlocksUkWrongProductionAutoClear(data.contentVerification);
            // A show-LISTING / aggregate page (whatsonstage.com/shows/…,
            // broadwayworld.com/shows/…) is NOT a dated critic review — a UK
            // URL on it is not evidence of THIS production. Auto-clearing wp
            // here re-scored a Birmingham-Rep whatsonstage /shows/ aggregate
            // stub (4/5) on the Regent's Park Midsummer (2026-07-05). Reviews
            // live at /news/ (WOS) and /article/ (BWW); /shows/ is a listing.
            const isShowListingUrl = /(?:whatsonstage|broadwayworld)\.com\/shows?\//i.test(data.url)
              || require('./lib/cross-production-guards').isEvergreenListingUrl(data.url);
            // shouldAutoClearWrongProductionUkDualMarket also checks ensemble
            // consensus + URL-rewrite staleness internally (#1156/#1162) — no
            // ctx needed for those since they only read `data`.
            if (shouldAutoClearWrongProductionUkDualMarket(data, {
              isLondonMarketShow: isLondonMarket(showCat),
              showEarliestDate: showDateMap[showId],
              isUkUrl,
              outletIsDualOrUk,
              outletIsLondonRegion,
              outletIsInternationalTrade: !!(internationalTradeOutlets
                && (internationalTradeOutlets.has(earlyCanonicalOutlet) || internationalTradeOutlets.has(earlyRawOutlet))),
              isDateMismatch,
              isShowListingUrl,
              cvBlocksClear,
              classA: isClassAContaminated(data, showById[showId]), // BRO-8231
            })) {
              const clearedTradeFlag = (data.wrongProductionNote || '').startsWith('Cross-market: US outlet')
                && !!(internationalTradeOutlets
                  && (internationalTradeOutlets.has(earlyCanonicalOutlet) || internationalTradeOutlets.has(earlyRawOutlet)));
              delete data.wrongProduction;
              delete data.wrongProductionNote;
              // Name the region actually matched. Hardcoding 'london' here stamped a
              // false reason onto every region:'uk' outlet the clearing side now
              // covers, and this string is the only durable record of WHY a flag was
              // removed — the note itself is deleted just above.
              const clearedRegion = outletRegionMap[earlyCanonicalOutlet]
                || outletRegionMap[earlyRawOutlet] || 'unknown';
              data.wrongProductionAutoCleared = isUkUrl
                ? `rebuild: UK URL on London show (${hostname})`
                : clearedTradeFlag
                  ? `rebuild: international trade outlet on London show (${earlyCanonicalOutlet})`
                  : `rebuild: registry region '${clearedRegion}' outlet on London show (${earlyCanonicalOutlet})`;
              // At-stamp required: the push-time restore only honors FRESH
              // auto-clears (review-write-guard.js _freshWrongProductionAutoClear)
              data.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
              if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, 'wrongProduction false-positive cleared (UK/London region outlet)');
              try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
              stats.wrongProductionAutoCleared = (stats.wrongProductionAutoCleared || 0) + 1;
            }
          } catch {}
        }
      }
      // Reverse of the block above: a stale "Cross-market: London outlet" flag on a
      // Broadway / off-Broadway show, written before the outlet became dual-market
      // (observer.com / NY Observer: 182 files). Only the outlet's own primary,
      // non-UK domain clears; UK Observer files on theguardian.com or with no URL
      // keep their flag. Decision lives in wrong-production-autoclear.js.
      if (data.wrongProduction === true && !data.wrongProductionOverride && data.url
          && (showCat === 'broadway' || showCat === 'off-broadway')
          && (data.wrongProductionNote || '').startsWith('Cross-market: London outlet')) {
        try {
          const revRawOutlet = (data.outletId || data.outlet || '').toLowerCase();
          const revCanonical = normalizeOutletCanonical(revRawOutlet);
          // Alias-aware lookup, as the evidence collector does: the registry key
          // is the canonical id, which a raw alias does not normalize to.
          const revId = OUTLET_CANONICAL_ID_MAP[revCanonical] || OUTLET_CANONICAL_ID_MAP[revRawOutlet] || revCanonical;
          const revInfo = (outletRegistry.outlets || {})[revId] || {};
          const revDual = DUAL_MARKET_OUTLETS.has(revCanonical) || DUAL_MARKET_OUTLETS.has(revRawOutlet)
            || DUAL_MARKET_OUTLETS.has(revId);
          const revHost = (new URL(data.url).hostname || '').toLowerCase().replace(/^www\./, '');
          const revPrimary = String(revInfo.domain || '').toLowerCase().replace(/^www\./, '');
          let revDateMismatch = false;
          if (data.publishDate && showDateMap[showId]) {
            const rd = parseDate(data.publishDate);
            if (rd && (showDateMap[showId] - rd) > PRE_WINDOW_DAYS * 86400000) revDateMismatch = true;
          }
          if (shouldAutoClearStaleLondonOutletCrossMarket(data, {
            isNycMarketShow: true,
            outletIsDualMarket: revDual,
            outletRegionNotLondon: outletRegionExplicitlyNotLondon(revInfo),
            urlOnOutletPrimaryDomain: !!revPrimary && (revHost === revPrimary || revHost.endsWith('.' + revPrimary)),
            isUkUrl: isUkOutletUrl(data.url) || /\.(co|org)\.uk$/.test(revHost),
            isDateMismatch: revDateMismatch,
            isShowListingUrl: require('./lib/cross-production-guards').isEvergreenListingUrl(data.url),
            cvBlocksClear: cvBlocksUkWrongProductionAutoClear(data.contentVerification),
            inOwnProductionWindow: isInOwnWindowByDateOrUrlYear(showById[showId], data.publishDate, data.url, isReviewWithinOwnProductionWindow),
            urlFiledUnderOtherShow: ((urlShowIdsAll.get(normalizeUrlForDedup(data.url)) || new Set()).size > 1),
            classA: isClassAContaminated(data, showById[showId]), // BRO-8231
          })) {
            delete data.wrongProduction;
            delete data.wrongProductionNote;
            // Distinct stamp for the BRO-5896 path so audit-london-outlet-flags.js
            // can count the NYC reviews a corrected region released.
            data.wrongProductionAutoCleared = revDual
              ? `rebuild: dual-market outlet on its own US domain (${revHost})`
              : `rebuild: non-London region outlet on its own domain (${revHost})`;
            data.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
            if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, revDual ? 'wrongProduction false-positive cleared (dual-market outlet US domain)' : 'wrongProduction false-positive cleared (non-London region outlet)');
            try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
            stats.wrongProductionAutoCleared = (stats.wrongProductionAutoCleared || 0) + 1;
          }
        } catch {}
      }
      // Self-heal (BRO-6496): clear a URL-path flag that only the show's own title
      // caused ("/review-london-assurance" on London Assurance), then let the
      // URL-path guard further down re-judge the file with title masking.
      if (data.url && data.wrongProduction && !data.wrongProductionOverride
          && typeof data.wrongProductionNote === 'string' && data.wrongProductionNote.startsWith('URL-path cross-market:')) {
        try {
          const healPath = new URL(data.url).pathname.toLowerCase();
          const healMarket = data.wrongProductionNote.includes('London indicator') ? 'uk' : 'us';
          const healTitle = showById[showId] && showById[showId].title;
          if (healTitle
              && !isClassAContaminated(data, showById[showId]) // BRO-8231
              && urlPathOppositeMarketIndicator({ urlPath: healPath, oppositeMarket: healMarket })
              && !urlPathOppositeMarketIndicator({ urlPath: healPath, oppositeMarket: healMarket, showTitle: healTitle })) {
            const wasNote = data.wrongProductionNote;
            delete data.wrongProduction;
            delete data.wrongProductionNote;
            data.wrongProductionAutoCleared = `rebuild: URL-path indicator was the show title (was: ${wasNote})`;
            data.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
            if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, 'wrongProduction false-positive cleared (URL-path matched show title)');
            try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
            stats.wrongProductionAutoCleared = (stats.wrongProductionAutoCleared || 0) + 1;
          }
        } catch (e) { /* ignore malformed URLs */ }
      }
      // allowEarlyDate/allowCrossMarket override wrongProduction — user explicitly approved the review.
      // EXCEPT: if there's an explicit wrongProductionReason (manual flag, audit-driven, CV-promoted)
      // OR contentVerification confirms wrongProduction with high confidence, keep the flag. Cross-market
      // contamination flags set by audit-review-contamination.js were getting stripped here, leaving
      // contamination unflagged on the next rebuild. See scripts/lib/wrong-production-autoclear.js.
      if (data.wrongProduction === true && (data.allowCrossMarket || data.allowEarlyDate) && isClassAContaminated(data, showById[showId])) {
        stats.classAVetoedAutoClear = (stats.classAVetoedAutoClear || 0) + 1; // BRO-8229: bypass flag kept off a sibling-run leak
      }
      if (shouldAutoClearWrongProduction(data, { classA: isClassAContaminated(data, showById[showId]) })) {
        delete data.wrongProduction;
        delete data.wrongProductionNote;
        const reason = data.allowCrossMarket ? 'allowCrossMarket' : 'allowEarlyDate';
        // BRO-720: date-only auto-reasons are now clearable here; strip the stale
        // companion fields like the priorRuns auto-clear does.
        if (isDateOnlyAutoReason(data.wrongProductionReason)) {
          delete data.wrongProductionReason;
          delete data.wrongProductionDetail;
          delete data.wrongProductionDetectedAt;
          delete data.wrongProductionDetectedBy;
          delete data.anticipatoryGateOutletCategory;
          delete data.anticipatoryGateDaysBeforeOpening;
        }
        data.wrongProductionAutoCleared = `rebuild: ${reason} bypasses wrongProduction`;
        data.wrongProductionAutoClearedAt = new Date().toISOString().split('T')[0];
        if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, `wrongProduction false-positive cleared (${reason})`);
        try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
        stats.wrongProductionAutoCleared = (stats.wrongProductionAutoCleared || 0) + 1;
      }
      // Nuclear guard: if manual clear is set, force wrongProduction=false regardless
      // of what earlier passes may have done in memory.
      // humanReviewedWrongProduction===false means "human verified this IS the correct production"
      // — equivalent to wrongProductionManualClear but used by opening-night correction sessions.
      if (data.wrongProductionManualClear || data.wrongProductionOverride || humanClearsWrongProduction(data)) {
        data.wrongProduction = false;
      }
      const laneOk = (guard) => laneBypasses(data, guard, showById[showId] || {});
      // BRO-7050: log every file a lone classifier verdict would have hidden (the hold itself lives in
      // review-guards.js soloVerdictHeld, read by the vetoes the gates below already call).
      for (const svKind of ['nonReview', 'wrongProduction', 'wrongShow', 'rejection']) {
        const sv = soloVerdictHeld(data, svKind);
        if (!sv.held) continue;
        soloVerdictHoldLog.push({ showId, file, outletId: data.outletId || null, kind: svKind,
          classifiers: sv.families, listedBy: sv.listedBy, scored: sv.scored });
        stats.singleVerdictHeld = (stats.singleVerdictHeld || 0) + 1;
      }
      if (data.wrongProduction === true && !laneOk('wrongProduction')) {
        if (data.wrongProductionManualClear || data.wrongProductionOverride || humanClearsWrongProduction(data)) {
          console.log(`  [NUCLEAR GUARD FAILURE] ${showId}/${file}: wrongProduction=true despite manual clear — FORCING false`);
          data.wrongProduction = false;
        } else if (cvFlagVetoedInWindow(data, showById[showId], 'wrongProduction', {
          urlFiledUnderOtherShow: (urlShowIdsAll.get(normalizeUrlForDedup(data.url)) || new Set()).size > 1,
        })) {
          // In-window + slug-match veto (audit S6-T4, BRO-4204): a CV-promoted /
          // classifier wrongProduction on a review whose URL slug names the
          // show, published inside the production's own run window, is a
          // low-confidence flag — fall through instead of excluding. The flag
          // stays on disk (this is a read of the guard, not a clear); the
          // canonical rule is review-guards.js cvFlagVetoedInWindow, mirrored
          // in explainExclusion and scoring-delta.js.
          console.log(`  [IN-WINDOW VETO] ${showId}/${file}: CV/classifier wrongProduction treated as low-confidence (URL slug names the show, publishDate inside the run window) — not excluded`);
          stats.wrongProductionInWindowVetoed = (stats.wrongProductionInWindowVetoed || 0) + 1;
        } else {
          logExclusion("skippedWrongProduction", showId, file, data);
          stats.skippedWrongProduction = (stats.skippedWrongProduction || 0) + 1;
          return;
        }
      }

      // BRO-7296: the verifier says wrong production and nothing human cleared it (a rebuild auto-clear STRING
      // never counts), so a row that would newly ship is held here, not at email time. Rows already live are
      // grandfathered. Same per-file decision as opening-night cv-wrongproduction-unhandled.
      if (cvWpGrandfather && data.contentVerification && data.contentVerification.wrongProduction === true) {
        const cvWpBlk = cvWpBuildGate.decideCvWrongProductionHold(data, showById[showId], {
          showId, filePath: path.join(showDir, file), grandfather: cvWpGrandfather, normalizers: cvWpNorm(),
          carveouts: {
            lane: laneOk('wrongProduction'),
            advisory: hasHighConfidenceLlmScore(data) && data.contentVerification.confidence !== 'high'
              && !hasStrongDifferentShowSignal(data.contentVerification.issues, data.contentVerification.reasoning),
            venueCarveout: cvWrongProductionIsVenueCarveout(data.contentVerification, showById[showId], data.publishDate, false),
            ownCast: ownShowTextEvidence(data.fullText, showById[showId]).strong,
          },
        });
        if (cvWpBlk.hold) {
          if (CV_WP_BUILD_GATE_MODE === 'advisory') {
            stats.cvWrongProductionBuildGateWouldHold = (stats.cvWrongProductionBuildGateWouldHold || 0) + 1;
            console.log(`  [CV-WP-BUILD-GATE advisory] ${showId}/${file}: would hold | outlet=${data.outletId || ''} critic=${data.criticName || ''} url=${data.url ? 'y' : 'n'} liveShowOutlet=${cvWpGrandfather.has(`${showId}::oc::${cvWpNorm().outlet(data.outletId)}::${cvWpNorm().critic(data.criticName) || ''}`) ? 'y' : 'n'}`);
          } else {
            logExclusion("skippedCvWrongProductionHeld", showId, file, data);
            stats.skippedCvWrongProductionHeld = (stats.skippedCvWrongProductionHeld || 0) + 1;
            return;
          }
        }
      }

      // BRO-4890: a production cancelled before it ever opened has no reviews
      // (whos-afraid-of-virginia-woolf-2020 carried a counted 2005 review), and a
      // row known only from a search hit with no url and no stored text has
      // nothing to check. Same predicates as explainExclusion(); runs after the wrongProduction auto-clear branches above, so only the reason label differs, never the include decision. Rows added after this loop get the same gates from admitPostLoopRows (BRO-4919).
      // BRO-2453: one shared decision (review-guards decideEarlyFileExclusion) for the four
      // early gates above; literal logExclusion keys kept so scoring-delta's site detector sees them.
      const earlyExclusion = decideEarlyFileExclusion(data, showById[showId]);
      if (earlyExclusion) {
        if (earlyExclusion.statKey === "skippedCancelledBeforeOpening") logExclusion("skippedCancelledBeforeOpening", showId, file, data);
        else if (earlyExclusion.statKey === "skippedUnverifiableWebSearchRow") logExclusion("skippedUnverifiableWebSearchRow", showId, file, data);
        else if (earlyExclusion.statKey === "skippedPreviewFirstLookPiece") logExclusion("skippedPreviewFirstLookPiece", showId, file, data);
        else if (earlyExclusion.statKey === "skippedCombinedReviewOfOtherMemberOnly") logExclusion("skippedCombinedReviewOfOtherMemberOnly", showId, file, data);
        else throw new Error("unknown early-exclusion statKey " + earlyExclusion.statKey);
        stats[earlyExclusion.statKey] = (stats[earlyExclusion.statKey] || 0) + 1;
        return;
      }

      // Pre-opening temporal gate: never-opened shows (announced/upcoming/
      // previews) cannot carry reviews published long before their own previews
      // window. Hard gate because the async wrongProduction classifier is
      // best-effort — Benjamin Button OB (2026-07-21) had 2 of 5 title-matched
      // 2023 London reviews slip through it and get scored. Canonical logic
      // (priorRuns + manual-clear overrides) lives in review-guards.
      if (isPrematureReviewForUnopenedShow(data, showById[showId])) {
        logExclusion("skippedPrematurePreOpening", showId, file, data);
        stats.skippedPrematurePreOpening = (stats.skippedPrematurePreOpening || 0) + 1;
        return;
      }

      // Auto-reject reviews with blocked URLs (ticket pages, aggregators, social media)
      // This catches URLs that slipped through gather-reviews before the isBlockedReviewUrl guard
      // was added. Uses the same domain-filters.js shared with gather-reviews;
      // isBlockedReviewRecord is the exact predicate explainExclusion's
      // 'blockedReviewUrl' mirror calls (BRO-5273).
      if (isBlockedReviewRecord(data)) {
        logExclusion("skippedBlockedUrl", showId, file, data);
        stats.skippedBlockedUrl = (stats.skippedBlockedUrl || 0) + 1;
        return;
      }

      // BRO-2403: critic's personal site reposting their staff-outlet review
      if (require('./lib/personal-repost-sites').personalRepostParent(data)) {
        logExclusion("skippedPersonalRepost", showId, file, data);
        stats.skippedPersonalRepost = (stats.skippedPersonalRepost || 0) + 1;
        return;
      }

      // Named non-review URL shape on an unvetted SERP record (ticket/listing
      // page, news item). Same predicate as explainExclusion, which until
      // 2026-09-25 was the ONLY place it ran, so it never reached reviews.json.
      // Placed here, same order as explainExclusion and before any branch
      // below that writes flags back to disk.
      if (isNamedNonReviewUrlRecord(data)) {
        logExclusion("skippedNamedNonReviewUrl", showId, file, data);
        stats.skippedNamedNonReviewUrl = (stats.skippedNamedNonReviewUrl || 0) + 1;
        return;
      }
      // BRO-7210: a submit-review-form record whose URL the form itself refuses
      // (same predicate as explainExclusion's submissionRefusedUrl branch).
      if (isRefusedSubmissionUrlRecord(data)) {
        logExclusion("skippedSubmissionRefusedUrl", showId, file, data);
        stats.skippedSubmissionRefusedUrl = (stats.skippedSubmissionRefusedUrl || 0) + 1;
        return;
      }

      // BRO-3135: body-less file whose star was inherited from an aggregator
      // roundup, with no venue/cast evidence it belongs to THIS production.
      // Same predicate as explainExclusion.
      if (isBodylessAggregatorScoreUncorroborated(data, showById[showId])) {
        logExclusion("skippedBodylessAggregatorScore", showId, file, data);
        stats.skippedBodylessAggregatorScore = (stats.skippedBodylessAggregatorScore || 0) + 1;
        return;
      }

      // Skip wrong-show reviews (review content is for a different show)
      // OVERRIDE: If this is a London show AND the review URL is from a UK/major outlet domain,
      // the wrongShow flag is often a false positive from LLM classification —
      // UK outlets reviewing London shows rarely cover anything else.
      //
      // The policy lives in shouldAutoClearWrongShowUkUrl (wrong-production-autoclear.js),
      // NOT inline here. Until 2026-08-09 this file carried a hand-written copy of it while
      // the lib function had 8 unit tests and ZERO production callers — so those tests proved
      // nothing about what actually ran, and the guard added to one copy could never reach the
      // other. That is the same two-copies-of-one-policy trap this tracker keeps finding
      // (memory: includability predicates must be canonical). Calling the lib is what makes its
      // new ensemble guard live: a unanimous ensemble wrong_show verdict now outranks the
      // domain heuristic instead of the other way round (tracker #2 / task #1146).
      // Also do NOT auto-clear when the fetched text predates a later URL correction
      // (origin/main, task #1146) — the same class, arriving from the other side of this merge.
      let wsDateMismatch = false;
      if (data.publishDate && showDateMap[showId]) {
        const wsReviewDate = parseDate(data.publishDate);
        if (wsReviewDate && (showDateMap[showId] - wsReviewDate) > PRE_WINDOW_DAYS * 86400000) {
          wsDateMismatch = true;
        }
      }
      if (shouldAutoClearWrongShowUkUrl(data, {
        isLondonMarketShow: isLondonMarket(showCat),
        isUkOutletUrl: isUkOutletUrl(data.url),
        dateMismatchOver90d: wsDateMismatch,
        urlSlugNamesOtherShow: reviewSlugNamesDifferentShow(data.url, showById[showId] && showById[showId].title),
      })) {
        delete data.wrongShow;
        delete data.wrongShowNote;
        data.wrongShowAutoCleared = `rebuild: UK/major outlet URL on London show`;
        // At-stamp required (BRO-3225): the push-time restore only honors FRESH
        // auto-clears (review-write-guard.js _freshWrongShowAutoClear) — mirrors
        // the wrongProductionAutoClearedAt discipline this file already follows
        // for the sibling field (see ~line 2937).
        data.wrongShowAutoClearedAt = new Date().toISOString().split('T')[0];
        if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, 'wrongShow false-positive cleared (UK/major outlet URL)');
        try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
        stats.wrongShowAutoCleared = (stats.wrongShowAutoCleared || 0) + 1;
      }
      // allowEarlyDate/allowCrossMarket override wrongShow — user explicitly approved this review.
      // EXCEPT: if there's an explicit wrongShowReason (manual/audit/CV-promoted) OR contentVerification
      // confirms wrongArticle with high confidence, keep the flag. See scripts/lib/wrong-production-autoclear.js.
      if (shouldAutoClearWrongShow(data)) {
        delete data.wrongShow;
        delete data.wrongShowNote;
        delete data.wrongShowReason;
        const reason = data.allowCrossMarket ? 'allowCrossMarket' : 'allowEarlyDate';
        data.wrongShowAutoCleared = `rebuild: ${reason} bypasses wrongShow`;
        data.wrongShowAutoClearedAt = new Date().toISOString().split('T')[0];
        if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, `wrongShow false-positive cleared (${reason})`);
        try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
        stats.wrongShowAutoCleared = (stats.wrongShowAutoCleared || 0) + 1;
      }
      if (data.wrongShow === true && wrongShowExplicitlyCleared(data)) {
        // BRO-4317: a clear aimed at this flag (wrongShowManualClear /
        // wrongShowOverride) admits the file, as explainExclusion already did.
        stats.wrongShowClearAdmitted = (stats.wrongShowClearAdmitted || 0) + 1;
      } else if (data.wrongShow === true && !laneOk('wrongProduction')) {
        if (cvFlagVetoedInWindow(data, showById[showId], 'wrongShow', {
          urlFiledUnderOtherShow: (urlShowIdsAll.get(normalizeUrlForDedup(data.url)) || new Set()).size > 1,
        })) {
          // In-window + slug-match veto (audit S6-T4): same rule as the
          // wrongProduction gate above, for CV-promoted / classifier wrongShow.
          console.log(`  [IN-WINDOW VETO] ${showId}/${file}: CV/classifier wrongShow treated as low-confidence (URL slug names the show, publishDate inside the run window) — not excluded`);
          stats.wrongShowInWindowVetoed = (stats.wrongShowInWindowVetoed || 0) + 1;
        } else {
          logExclusion("skippedWrongShow", showId, file, data);
          stats.skippedWrongShow = (stats.skippedWrongShow || 0) + 1;
          return;
        }
      }

      // Outlet-domain mismatch (task #1926, paranormal-activity-2026
      // incident): the file's outletId is a REGISTERED outlet (e.g. vulture,
      // T1 weight 1.0) but data.url's host doesn't match that outlet's own
      // registered domain/domainAliases — an operator-supplied outletId
      // (submit-review-form / audit-aggregator-gap auto-ingest) borrowing a
      // registered outlet's tier without the review actually being that
      // outlet's own content. Recomputed fresh every run (not gated on the
      // stored domainUnvalidated flag, which can go stale — see
      // scripts/lib/outlet-domain-validation.js docstring). This inline check
      // is what actually stops the real double-count; explainExclusion() in
      // review-guards.js mirrors it for the ~35 audit/monitoring call sites
      // but is NOT itself the scoring-corpus gate (see the isNonReview note
      // just below for the same "this loop is the enforcement, not the
      // mirror" pattern).
      if (explainOutletDomainMismatch(data, outletRegistry)) {
        logExclusion("skippedOutletDomainUnvalidated", showId, file, data);
        stats.skippedOutletDomainUnvalidated = (stats.skippedOutletDomainUnvalidated || 0) + 1;
        return;
      }

      // Skip fabricated entries (URLs fabricated by web-search LLM, confirmed dead via HTTP check)
      if (data.fabricatedEntry === true) {
        logExclusion("skippedFabricated", showId, file, data);
        stats.skippedFabricated = (stats.skippedFabricated || 0) + 1;
        return;
      }

      // Skip non-review entries (scraper misidentified content as a review)
      if (data.isNotReview === true && !laneOk('nonReview')) {
        logExclusion("skippedNotReview", showId, file, data);
        stats.skippedNotReview = (stats.skippedNotReview || 0) + 1;
        return;
      }

      // Skip scraper garbage (scraper identified content as non-review material)
      // BUT allow through if review has a valid score from aggregator data (excerpts + assignedScore)
      if (data.incompleteReason === 'scraper_garbage' && !laneOk('scraperGarbage')) {
        const hasAggregatorScore = (data.assignedScore && data.assignedScore >= 1 && data.assignedScore <= 100)
          || (data.originalScore && parseOriginalScore(data.originalScore, data.outletId) !== null)
          || (data.aggregatorStars && parseOriginalScore(data.aggregatorStars, data.outletId) !== null);
        const hasExcerpt = hasAnyExcerpt(data);
        if (!hasAggregatorScore && !hasExcerpt) {
          logExclusion("skippedScraperGarbage", showId, file, data);
          stats.skippedScraperGarbage = (stats.skippedScraperGarbage || 0) + 1;
          return;
        }
      }

      // Shared with recovery verification so scraper artifacts are not reported as missing reviews.
      const relativeUrl = resolveRelativeReviewUrl(data.url);
      if (relativeUrl.exclude) {
        logExclusion("skippedInvalidUrl", showId, file, data);
        stats.skippedInvalidUrl = (stats.skippedInvalidUrl || 0) + 1;
        return;
      }
      if (relativeUrl.url !== data.url) {
        data.url = relativeUrl.url;
        try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        stats.fixedRelativeUrl = (stats.fixedRelativeUrl || 0) + 1;
      }

      // Cross-show URL dedup: if this URL also exists in another show's directory,
      // flag the copy that's farther from its show's opening year as wrongProduction.
      // Catches aggregator contamination (e.g., ShowScore listing 2013 Broadway reviews
      // on a 2026 Off-Broadway page with the same title).
      if (data.url && !data.wrongProduction && !data.allowEarlyDate && !skipCrossShowDupeIds.has(showId) && !laneOk('wrongProduction')) {
        const norm = normalizeUrlForDedup(data.url);
        const entry = norm ? crossShowUrlIndex.get(norm) : null;
        if (entry && entry.conflicts.length > 0) {
          // Sibling sections of the same split multi-show article are not
          // competing copies (BRO-4431); every other copy still is.
          const mySplitGroup = multiShowSplitGroup(data, showId);
          const allCopies = [{ showId: entry.showId, showYear: entry.showYear, splitGroup: entry.splitGroup },
            ...entry.conflicts.map(c => ({ showId: c.showId, showYear: c.showYear, splitGroup: c.splitGroup }))]
            .filter(c => !isMultiShowSplitSibling(mySplitGroup, c.splitGroup));
          const myYear = showDateMap[showId] ? showDateMap[showId].getFullYear() : null;
          let reviewYear = null;
          if (data.publishDate) {
            const m = data.publishDate.match(/\b((?:19|20)\d\d)\b/);
            if (m) reviewYear = parseInt(m[1]);
          }
          if (!reviewYear && data.url) {
            const m = data.url.match(/(?:[\/\-_.])((?:19|20)\d\d)(?:[\/\-_.]|$)/);
            if (m) reviewYear = parseInt(m[1]);
          }
          if (reviewYear && myYear) {
            // BRO-7815: a long run owns the reviews written while it played
            // (Broadway Beautiful 2014-2019 keeps a 2018 revisit; the 2015 West
            // End transfer does not). Opening-year distance breaks ties.
            // A combined review or roundup legitimately sits under several
            // shows; it keeps the opening-year rule, not the run comparison.
            const multiShowArticle = data.isCombinedReview === true || data.isRoundupArticle === true;
            const myFit = { openYear: myYear, run: multiShowArticle ? null : showRunYears(showById[showId]) };
            for (const other of allCopies) {
              if (other.showId === showId || !other.showYear) continue;
              if (otherFitsReviewYearBetter(reviewYear, myFit, { openYear: other.showYear, run: multiShowArticle ? null : showRunYears(showById[other.showId]) })) {
                if (shouldSkipCrossShowUrlFlag(data)) continue; // [GUARD:CROSS-SHOW-URL-DATED] honors manual-clear + CV-verified-correct
                console.log(`  [CROSS-SHOW URL] ${showId}/${file}: URL year ${reviewYear} closer to ${other.showId} (${other.showYear}) than ${showId} (${myYear})`);
                logExclusion("skippedCrossShowUrl", showId, file, data);
                stats.skippedCrossShowUrl = (stats.skippedCrossShowUrl || 0) + 1;
                if (!skipStaleFlagWrite(data)) { // [GUARD:CROSS-SHOW-URL-DATED-483]
                  data.wrongProduction = true;
                  invalidateWrongProductionAutoClear(data);
                  data.wrongProductionNote = `Same URL exists in ${other.showId} which is closer to review year ${reviewYear}`;
                  safeWriteReview(path.join(showDir, file), data);
                }
                return;
              }
            }
          }
          // Dateless shows (openingDate null) lose to any dated show with the same URL.
          // Without a date, we can't verify the review belongs to this show.
          if (!myYear && reviewYear) {
            for (const other of allCopies) {
              if (other.showId === showId || !other.showYear) continue;
              if (shouldSkipCrossShowUrlFlag(data)) continue; // [GUARD:CROSS-SHOW-URL-DATELESS] honors manual-clear + CV-verified-correct
              console.log(`  [CROSS-SHOW URL] ${showId}/${file}: dateless show loses to ${other.showId} (${other.showYear}) for URL year ${reviewYear}`);
              logExclusion("skippedCrossShowUrl", showId, file, data);
              stats.skippedCrossShowUrl = (stats.skippedCrossShowUrl || 0) + 1;
              if (!skipStaleFlagWrite(data)) { // [GUARD:CROSS-SHOW-URL-DATELESS-483]
                data.wrongProduction = true;
                invalidateWrongProductionAutoClear(data);
                data.wrongProductionNote = `Dateless show — same URL exists in dated show ${other.showId} (${other.showYear})`;
                safeWriteReview(path.join(showDir, file), data);
              }
              return;
            }
          }
        }
      }

      // Evergreen listing / tickets / venue pages are NOT reviews — exclude them
      // from reviews.json regardless of flags. Previously isEvergreenListingUrl
      // only gated the wrongProduction AUTO-CLEAR paths, so an unflagged listing
      // page with scraped booking copy (westendtheatre.com show pages on
      // NYSM/Dinosaur World/Crocodile, WOS /shows/ aggregate stubs) sat as a
      // scoreable "review". Manual overrides win: a human-scored file is trusted.
      // Audit S1-T0 (BRO-4204): the same gate also honours the host-scoped
      // listing-page shapes in non-review-url-patterns.js (Talkin' Broadway's
      // review index, London Theatre Hub / WhatsOnStage / BroadwayWorld /
      // TheaterMania /shows/ pages, bare hosts) that explainExclusion returns
      // 'listingPageUrl' for — this loop does not delegate to explainExclusion,
      // so without this line a scored show page still reached reviews.json.
      // listingPageUrlManualClear: true is the human hatch for a genuine review
      // whose only URL on file is the outlet's show page.
      if (data.url && !data.humanReviewScore && !data.manualContentTier
          && (require('./lib/cross-production-guards').isEvergreenListingUrl(data.url)
            || (data.listingPageUrlManualClear !== true
              && require('./lib/non-review-url-patterns').listingPageUrlReason(data.url)))) {
        logExclusion("skippedListingPage", showId, file, data);
        stats.skippedListingPage = (stats.skippedListingPage || 0) + 1;
        return;
      }

      // Cross-market guard: skip reviews where outlet market doesn't match show market
      // Only isDualMarket outlets (NYT, Variety, Guardian, FT, etc.) and London-region
      // outlets can score West End shows. T1/T2 exemption was removed because US T1/T2
      // outlets (WSJ, Vulture, EW, etc.) don't review WE — their reviews in WE dirs are
      // Broadway leaks from aggregator scrapers. See March 2026 contamination audit.
      const showCategory = showCategoryMap[showId] || 'broadway';
      const rawOutlet = (data.outletId || data.outlet || '').toLowerCase();
      let canonicalOutlet = normalizeOutletCanonical(rawOutlet);

      // Auto-correct timeout → timeout-london based on URL path (systemic fix for shared-domain outlet)
      if (canonicalOutlet === 'timeout' && data.url) {
        try {
          const urlPath = new URL(data.url).pathname.toLowerCase();
          const urlHost = new URL(data.url).hostname.toLowerCase();
          if (urlPath.startsWith('/london') || urlHost.endsWith('.co.uk')) {
            data.outletId = 'timeout-london';
            data.outlet = 'Time Out London';
            if (data.wrongProduction && data.wrongProductionNote && data.wrongProductionNote.includes('US outlet "timeout"') && !isClassAContaminated(data, showById[showId])) { // BRO-8231
              delete data.wrongProduction;
              delete data.wrongProductionNote;
              dropWrongProductionProvenance(data);
              if (isStaleScoreInput(data, showById[showId], path.join(showDir, file))) markRescoreNeeded(data, 'wrongProduction false-positive cleared (timeout → timeout-london)');
            }
            try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
            canonicalOutlet = 'timeout-london';
            stats.autoFixedTimeoutLondon = (stats.autoFixedTimeoutLondon || 0) + 1;
          }
        } catch (e) {}
      }

      // Null-URL aggregator-relay guard (audit S6-T1, BRO-4204). Both
      // region guards below skip dual-market outlets, and every URL-based
      // guard is a no-op on a URL-less file — which is exactly what a
      // Theatre Record relay is. Nine 2026-04 West End "Romeo and Juliet"
      // relays (Marmion, Hemming, Saville, Davis …) scored the Delacorte
      // show this way. The classifier (lib/cross-market-guard.js) flags a
      // URL-less relay on a dual-market outlet when the same critic reviewed
      // the same-title production in the OTHER market within days and this
      // show's own run window does not contain the date. Human clears win
      // (shouldSkipWrongProductionAudit: manual clear / override /
      // humanReviewedWrongProduction:false / allowCrossMarket; plus
      // allowEarlyDate like the neighbouring guards). Exclusion + log only —
      // no disk write, same as the listing-page gate above.
      if (!data.url && !data.allowEarlyDate && !shouldSkipWrongProductionAudit(data) && !laneOk('tourCrossMarket')) {
        const relaySibling = findSiblingInOtherMarket(crossMarketCriticIndex, {
          show: showById[showId], criticName: data.criticName, publishDate: data.publishDate,
        }, { parseDate });
        const relayVerdict = classifyDualMarketNullUrl({
          hasUrl: !!data.url,
          outletIsDualMarket: DUAL_MARKET_OUTLETS.has(canonicalOutlet) || DUAL_MARKET_OUTLETS.has(rawOutlet),
          siblingInOtherMarket: relaySibling,
          source: data.source,
        });
        if (relayVerdict.shouldFlag) {
          logExclusion("crossMarketNullUrlRelay", showId, file, data, {
            reason: relayVerdict.reason,
            source: data.source,
            sibling: relaySibling ? `${relaySibling.showId}/${relaySibling.file}` : undefined,
          });
          stats.crossMarketNullUrlRelay = (stats.crossMarketNullUrlRelay || 0) + 1;
          if (!stats.crossMarketDetails) stats.crossMarketDetails = [];
          stats.crossMarketDetails.push({ showId, outlet: rawOutlet, file, direction: 'null-url-relay', sibling: relaySibling ? `${relaySibling.showId}/${relaySibling.file}` : null });
          return;
        }
      }

      if (isLondonMarket(showCategory) && !data.allowEarlyDate && !data.allowCrossMarket && !laneOk('tourCrossMarket')
          && !DUAL_MARKET_OUTLETS.has(canonicalOutlet) && !DUAL_MARKET_OUTLETS.has(rawOutlet)) {
        // [GUARD:CROSS-MARKET-CV-OVERRIDE] / [GUARD:CROSS-MARKET-US-ON-LONDON] — decision
        // logic lives in lib/cross-market-guard.js (BRO-254) so it's unit-testable against
        // the real outlet registry; this call site just applies the verdict + side effects.
        const crossMarketVerdict = evaluateForwardCrossMarketGuard({
          outletRegionMap,
          registeredOutletIds: REGISTERED_OUTLET_IDS,
          internationalTradeOutlets,
          canonicalOutlet,
          rawOutlet,
          url: data.url,
          contentVerification: data.contentVerification,
          reviewDate: data.publishDate ? parseDate(data.publishDate) : null,
          priorRuns: showById[showId] && showById[showId].priorRuns,
        });
        if (crossMarketVerdict.shouldFlag) {
          // Mark file permanently so future rebuilds skip it faster (line 1507) and it's visible on disk
          if (!data.wrongProduction && !shouldSkipWrongProductionAudit(data) && !skipStaleFlagWrite(data)) {
            data.wrongProduction = true;
            invalidateWrongProductionAutoClear(data);
            data.wrongProductionNote = crossMarketVerdict.reason;
            try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
          }
          logExclusion("skippedCrossMarket", showId, file, data);
          stats.skippedCrossMarket = (stats.skippedCrossMarket || 0) + 1;
          if (!stats.crossMarketDetails) stats.crossMarketDetails = [];
          stats.crossMarketDetails.push({ showId, outlet: rawOutlet, file });
          return;
        }
      }

      // Same gate as the recovery verifier, including lane, prior-run and CV exemptions.
      const reverseCrossMarket = reverseCrossMarketExclusion({
        data, show: showById[showId], canonicalOutlet, rawOutlet,
        outletRegionMap, dualMarketOutlets: DUAL_MARKET_OUTLETS,
      });
      if (reverseCrossMarket.exclude) {
        if (!data.wrongProduction && !shouldSkipWrongProductionAudit(data) && !skipStaleFlagWrite(data)) {
          // [GUARD:CROSS-MARKET-LONDON-ON-OTHER]
          data.wrongProduction = true;
          invalidateWrongProductionAutoClear(data);
          data.wrongProductionNote = `Cross-market: London outlet "${rawOutlet}" reviewing ${showCategory} show`;
          try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        }
        logExclusion("skippedCrossMarket", showId, file, data);
        stats.skippedCrossMarket = (stats.skippedCrossMarket || 0) + 1;
        if (!stats.crossMarketDetails) stats.crossMarketDetails = [];
        stats.crossMarketDetails.push({ showId, outlet: rawOutlet, file, direction: 'london→broadway', urlFallback: reverseCrossMarket.urlIsUK });
        return;
      }

      // BRO-7291 class 3: a city-hub regional show's review that is about the same title at another theatre
      // in another state (come-from-away-north: a Sharon Playhouse, CT review filed under North Shore, MA).
      // 0 false positives across 6,662 hub reviews (both hits were the real cases).
      // A human clear (wrongProductionManualClear / Override / allowCrossMarket) keeps the review, as at every sibling guard.
      const regionalVenue = shouldSkipWrongProductionAudit(data) ? null : regionalVenueMismatch(data, showById[showId]);
      if (regionalVenue) {
        if (!data.wrongProduction && !skipStaleFlagWrite(data)) {
          // [GUARD:REGIONAL-VENUE-MISMATCH]
          data.wrongProduction = true;
          invalidateWrongProductionAutoClear(data);
          data.wrongProductionNote = `Regional venue mismatch: text names ${regionalVenue.venue} (${regionalVenue.state}) ${regionalVenue.mentions}x, never ${showById[showId].venue}`;
          try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        }
        logExclusion("skippedRegionalVenue", showId, file, data);
        stats.skippedRegionalVenue = (stats.skippedRegionalVenue || 0) + 1;
        return;
      }

      // BRO-8455 item 1: a URL-less NYC Theatre / NYSR roundup excerpt on a regional or tour row is the New York
      // run of the same title. Excluded in the build (the file is left as is; a pending-fix plan removes it).
      if (isNycRoundupExcerptOnLocalShow(data, showById[showId])) {
        logExclusion("skippedRegionalRoundupExcerpt", showId, file, data);
        stats.skippedRegionalRoundupExcerpt = (stats.skippedRegionalRoundupExcerpt || 0) + 1;
        return;
      }

      // [GUARD:CROSS-MARKET-LATE-DUAL-UK] BRO-5429: the reverse guard above exempts
      // dual-market outlets outright, so a UK national's review of a LONDON
      // production filed under a Broadway id stayed live (chicago-1996: Daily
      // Mail 1997 of the Adelphi Chicago, scored 78). Date is the signal: a UK
      // critic covers a Broadway production at its opening. Note prefix is not
      // the "Cross-market: London outlet" one the reverse self-heal clears.
      if (!data.wrongProduction && !shouldSkipWrongProductionAudit(data)
          && !data.allowEarlyDate && !laneOk('tourCrossMarket')
          && (DUAL_MARKET_OUTLETS.has(canonicalOutlet) || DUAL_MARKET_OUTLETS.has(rawOutlet))
          && evaluateLateDualMarketUkOnBroadway({
            show: showById[showId],
            publishDate: data.publishDate,
            outletIsUkRegion: outletIsUkMarketRegion(outletRegionMap, canonicalOutlet, rawOutlet),
            outletIsDualMarket: true,
            url: data.url,
          }).shouldFlag) {
        if (!skipStaleFlagWrite(data)) {
          data.wrongProduction = true;
          invalidateWrongProductionAutoClear(data);
          data.wrongProductionNote = `Late UK review: dual-market outlet "${rawOutlet}" dated ${data.publishDate}, long after this Broadway opening (a London production of the same title)`;
          try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
        }
        logExclusion("skippedCrossMarket", showId, file, data);
        stats.skippedCrossMarket = (stats.skippedCrossMarket || 0) + 1;
        if (!stats.crossMarketDetails) stats.crossMarketDetails = [];
        stats.crossMarketDetails.push({ showId, outlet: rawOutlet, file, direction: 'late-dual-uk→broadway' });
        return;
      }

      // URL-path cross-market guard: catch Broadway reviews assigned to WE shows
      // (and vice versa) even from dual-market outlets. The outlet may cover both markets,
      // but a URL containing "-broadway-review" or "on-broadway" is reviewing a specific production.
      // Excludes broadwayworld.com (outlet domain, not a production indicator).
      // [GUARD:URL-PATH-CROSS-MARKET] outer guard covers both inner sites
      if (data.url && !data.wrongProduction && !shouldSkipWrongProductionAudit(data) && !data.allowEarlyDate && !data.allowCrossMarket && !laneOk('tourCrossMarket')) {
        try {
          const urlObj = new URL(data.url);
          const hostname = urlObj.hostname.replace(/^www\./, '');
          const urlPath = urlObj.pathname.toLowerCase();
          const urlPathGuardReviewDate = data.publishDate ? parseDate(data.publishDate) : null;
          const urlPathGuardPriorRuns = showById[showId] && showById[showId].priorRuns;
          if (urlPathGuardTreatsShowAsUk(showCategory, showById[showId] && showById[showId].venue) && hostname !== 'broadwayworld.com' && !hostname.endsWith('.broadwayworld.com')) {
            // WE (or UK regional, BRO-5790) show but URL path contains Broadway production indicators
            const urlPathImpliesBroadway = urlPathOppositeMarketIndicator({ urlPath, oppositeMarket: 'us', showTitle: showById[showId] && showById[showId].title });
            // priorRuns exemption (card #1532, 3rd cousin of BRO-222/#1528): a review
            // in-window for a declared US priorRun (e.g. a Chicago tryout before this
            // West End run) legitimately carries Broadway/tour URL-path text.
            const urlPathVerdict = evaluateUrlPathCrossMarketGuard({
              urlPathImpliesOppositeMarket: urlPathImpliesBroadway,
              oppositeMarket: 'us',
              reviewDate: urlPathGuardReviewDate,
              priorRuns: urlPathGuardPriorRuns,
            });
            if (urlPathVerdict.shouldFlag) {
              if (!skipStaleFlagWrite(data)) { // [GUARD:URL-PATH-CROSS-MARKET-483]
                data.wrongProduction = true;
                invalidateWrongProductionAutoClear(data);
                data.wrongProductionNote = `URL-path cross-market: "${urlPath}" contains Broadway/tour indicator on London show`;
                try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
              }
              logExclusion("skippedUrlPathCrossMarket", showId, file, data);
              stats.skippedUrlPathCrossMarket = (stats.skippedUrlPathCrossMarket || 0) + 1;
              return;
            }
          } else if ((showCategory === 'broadway' || showCategory === 'off-broadway')
                     && hostname !== 'broadwayworld.com' && !hostname.endsWith('.broadwayworld.com')) {
            // Broadway show but URL path contains West End production indicators
            const urlPathImpliesLondon = urlPathOppositeMarketIndicator({ urlPath, oppositeMarket: 'uk', showTitle: showById[showId] && showById[showId].title });
            // priorRuns exemption (card #1532): a review in-window for a declared UK
            // priorRun (e.g. a West End run before an Off-Broadway transfer)
            // legitimately carries West-End/London URL-path text.
            const urlPathVerdict = evaluateUrlPathCrossMarketGuard({
              urlPathImpliesOppositeMarket: urlPathImpliesLondon,
              oppositeMarket: 'uk',
              reviewDate: urlPathGuardReviewDate,
              priorRuns: urlPathGuardPriorRuns,
            });
            if (urlPathVerdict.shouldFlag) {
              if (!skipStaleFlagWrite(data)) { // [GUARD:URL-PATH-CROSS-MARKET-483]
                data.wrongProduction = true;
                invalidateWrongProductionAutoClear(data);
                data.wrongProductionNote = `URL-path cross-market: "${urlPath}" contains London indicator on Broadway show`;
                try { safeWriteReview(path.join(showDir, file), data); } catch (e) {}
              }
              logExclusion("skippedUrlPathCrossMarket", showId, file, data);
              stats.skippedUrlPathCrossMarket = (stats.skippedUrlPathCrossMarket || 0) + 1;
              return;
            }
          }
        } catch (e) { /* ignore malformed URLs */ }
      }

      // Skip pre-opening reviews (published before show opened — wrong production)
      // Broadway: PRE_WINDOW_DAYS_BROADWAY (14d) grace period (preview coverage).
      // Off-Broadway/West End: PRE_WINDOW_DAYS (60d, tightened from 90d — card
      // 386637c5) — thresholds + priorRuns exemption live in
      // scripts/lib/date-guard.js evaluatePreWindowInclusion (shared with the
      // duplicate-reference replica above and the scoring-delta sim).
      // Long-run WE shows (opened before 2015): skip this guard entirely — decades of valid reviews.
      // Reviews with allowEarlyDate: true bypass all date checks.
      // routedFromShowId: already rerouted — publish date reflects the original show's era
      // priorRuns: review falls inside a declared earlier-run window (Phase 1 production-continuity)
      if (data.publishDate && showDateMap[showId] && !data.allowEarlyDate && !data.routedFromShowId && !showLongRunWE.has(showId)) {
        // parseDate (not new Date()) — new Date() silently returns Invalid
        // Date for ordinal-suffix dates ("January 26th, 2023", as written by
        // some scraper paths), which evaluatePreWindowInclusion then treats
        // as "no date info" and never excludes. Same bug class as the
        // DATE GUARD fix below (task #1, 2026-08-23) — this guard runs
        // earlier in the pipeline and has the identical parsing gap.
        const pubDate = parseDate(guardPublishDate(data, showById[showId]).publishDate); // BRO-4473
        const openDate = showDateMap[showId];
        const preWindow = evaluatePreWindowInclusion({
          pubDate,
          showEarliest: openDate,
          isFlexCategory: showCategory === 'off-broadway' || isLondonMarket(showCategory),
          priorRuns: preWindowPriorRuns(showId),
          tourLegs: showById[showId]?.tourLegs,
        });
        if (preWindow.exclude) {
          // Current-run corroboration guard: strong contradiction (Theatre
          // Record month inside the run window) means the early date is likely
          // a misparse (care-west-end-2026 incident 2026-07-11). HOLD the
          // permanent wrongProduction flag (recovery = just fix publishDate,
          // no 8-field manual-clear ceremony) but still EXCLUDE from this
          // rebuild — a mis-attached TR URL on a genuine prior-run review must
          // not ship into scores silently. Surfacing: exclusion log here +
          // validate-data CHECK 0 hard-errors unflagged >180d-early reviews,
          // except a flagger-held one, which warns (BRO-5030; the CV-override
          // branch below is scored, so it stays an error).
          // BRO-5877: past the 180-day line cv-affirms-production alone neither
          // holds nor includes (rebuildPreWindowHold, BRO-4884); the review is
          // excluded and flagged like any other pre-window date.
          const { hold: holdIncl, corrob: corrobIncl } = rebuildPreWindowHold({ review: data, show: showById[showId] });
          if (holdIncl) {
            // cv-affirms-production is a direct read of the fetched fullText
            // confirming this IS the current production (unlike the TR-month/
            // roundup-excerpt signals, which only contradict the date via a
            // possibly mis-attached URL and can't vouch for the content
            // itself) — safe to include rather than hold (#651, Tender
            // artsdesk--unknown.json: publishDate misparsed as "May 1st,
            // 2026", CV's own reasoning confirms the review is from 2026-07-22).
            if (corrobIncl.signals.includes('cv-affirms-production')) {
              console.log(`  [PRE-OPENING-CV-OVERRIDE] ${showId}/${file}: date ${data.publishDate} pre-window but contentVerification affirms this production — included`);
            } else {
              console.log(`  [PRE-OPENING-HELD] ${showId}/${file}: date ${data.publishDate} pre-window but current-run corroboration [${corrobIncl.signals.join(', ')}] — excluded, NOT flagged; verify live date + fix publishDate`);
              logExclusion("heldPreOpeningCorroboration", showId, file, data, { signals: corrobIncl.signals.join(',') });
              stats.preOpeningHeld = (stats.preOpeningHeld || 0) + 1;
              return;
            }
          } else {
            console.log(`  [PRE-OPENING] ${showId}/${file}: published ${preWindow.daysBefore} days before opening (${data.publishDate} vs ${openDate.toISOString().split('T')[0]})`);
            logExclusion("skippedPreOpening", showId, file, data);
            stats.skippedPreOpening = (stats.skippedPreOpening || 0) + 1;
            // Also flag the source file for future reference
            if (!data.wrongProduction && !shouldSkipWrongProductionAudit(data) && !skipStaleFlagWrite(data)) {
              // [GUARD:DAYS-BEFORE-OPENED]
              data.wrongProduction = true;
              invalidateWrongProductionAutoClear(data);
              data.wrongProductionNote = `Review published ${preWindow.daysBefore} days before show opened — pre-window date (>${preWindow.threshold}d), likely reviewing a different production`;
              safeWriteReview(path.join(showDir, file), data);
            }
            return;
          }
        }
      }

      // Skip non-reviews (profiles, interviews, previews, features, news articles).
      // isNonReviewDemotedByFreshCV (#1255): a stale isNonReview flag (mostly
      // gemini classify-non-reviews.js) can be outranked by a LATER, high-
      // confidence contentVerification pass that affirms articleType='review'
      // — this inline check is the actual scoring-corpus enforcement (it does
      // NOT delegate to isIncludableForRebuild), so the demotion has to be
      // applied here too, not just in review-guards.js/is-scoreable.js.
      if (!laneOk('nonReview') && ((data.isNonReview === true && !isNonReviewDemotedByFreshCV(data)) || data.nonReviewFlag === true || data.nonReviewContent === true)) {
        logExclusion("skippedNonReview", showId, file, data);
        stats.skippedNonReview = (stats.skippedNonReview || 0) + 1;
        return;
      }

      // Skip syndicated duplicates (same critic, different outlet, same review text)
      // Flagged by scripts/detect-syndicated-duplicates.js
      // BRO-7327: canonical predicate (a self-pointing syndicatedPrimaryFile is ignored, BRO-4891).
      if (isSyndicatedDuplicateActive(data, filePath)) {
        logExclusion("skippedSyndicated", showId, file, data);
        stats.skippedSyndicated = (stats.skippedSyndicated || 0) + 1;
        return;
      }

      // BRO-7327: a stub (truncated/excerpt) primary yields to a complete secondary copy.
      // Mirrors explainExclusion; the secondary's shield (hasLiveSyndicationPrimary) agrees.
      if (hasFullerSecondary(showDir, file, data, { show: showById[showId] })) {
        logExclusion("skippedSyndicated", showId, file, data);
        stats.skippedSyndicated = (stats.skippedSyndicated || 0) + 1;
        return;
      }

      // Runtime known-syndication dedup — catches unflagged secondary copies.
      // e.g. Chris Jones publishes in Chicago Tribune (primary) AND NY Daily News (secondary).
      // If primary file exists for this show, skip the secondary even without file-level flag.
      {
        const outletSynd = normalizeOutletCanonical(data.outletId || data.outlet || '');
        const criticSynd = (publishedCritic(data.criticName, outletRegistry.outlets[outletSynd], isPlaceholderBylineFor(data.criticName, outletSynd)) || '').toLowerCase().trim();
        const syndPrimaries = getSyndicationPrimariesInDir(criticSynd, outletSynd, files, normalizeOutletCanonical, { show: showById[showId] });
        if (syndPrimaries.length) {
          // Skip the secondary only if a primary copy actually ships. Primaries
          // are processed first (orderAfterDependencies above), so this is
          // their real fate: a flagged primary (OB theatermania flagged while
          // Broadway whatsonstage is the real review) or one that died at a
          // later gate such as skippedNoScore (BRO-5901, paranormal-activity-2026
          // Tribune/NYDN) no longer takes the secondary down with it.
          const shield = syndicationShieldDecision({
            primaryFiles: primaryFilesFor(file, { criticName: criticSynd, outletKey: outletSynd }, files, { show: showById[showId] }),
            processed: processedFiles,
            emitted: emittedFiles,
            released: releasedFiles,
            fallback: (prims) => hasLiveSyndicationPrimary(showDir, syndPrimaries, criticSynd, { fileNames: prims }),
          });
          if (shield.basis === 'fallback') stats.syndicationShieldFallback = (stats.syndicationShieldFallback || 0) + 1;
          if (shield.skip) {
            logExclusion("skippedSyndicated", showId, file, data);
            stats.skippedSyndicated = (stats.skippedSyndicated || 0) + 1;
            return;
          }
        }
      }

      // BRO-7416: a headtopics/newsbreak copy whose byline names an outlet defers to that outlet's file (same shield
      // as the per-critic rule above, so rebuild and explainExclusion agree when the primary dies at a later gate).
      if (isBylinelessPortalOutlet(normalizeOutletCanonical(data.outletId || data.outlet || ''))) {
        const primFiles = bylinelessPortalPrimaryFiles(files, { criticName: data.criticName, fileName: file, url: data.url, showDir }, normalizeOutletCanonical);
        const shield = syndicationShieldDecision({
          primaryFiles: primFiles,
          processed: processedFiles,
          emitted: emittedFiles,
          released: releasedFiles,
          fallback: (prims) => hasLiveBylinelessPortalPrimary(showDir, prims, { portalDate: data.publishDate }),
        });
        if (shield.basis === 'fallback') stats.syndicationShieldFallback = (stats.syndicationShieldFallback || 0) + 1;
        if (shield.skip) {
          logExclusion("skippedSyndicated", showId, file, data);
          stats.skippedSyndicated = (stats.skippedSyndicated || 0) + 1;
          return;
        }
      }

      // Skip cross-outlet duplicates (different critic, same text across outlets)
      // Flagged by scripts/detect-cross-outlet-duplicates.js
      // BRO-5265: a mutual 2-cycle keeps exactly one copy (same helper and probe as
      // explainExclusion in review-guards.js); every other flagged row is skipped.
      if (data.crossOutletDuplicate === true && require('./lib/cross-outlet-cycle').excludeAsCrossOutletCopy(
        data, filePath,
        (d, p) => !isIncludableForRebuild(d, showById[showId], p, { ignoreCrossOutletDuplicate: true }),
      ) && !(copyOriginals({ crossOutletDuplicate: true, crossOutletPrimaryFile: data.crossOutletPrimaryFile }, showId).some((o) => originalGone(data, o, file)))) {
        logExclusion("skippedCrossOutletDupe", showId, file, data);
        stats.skippedCrossOutletDupe = (stats.skippedCrossOutletDupe || 0) + 1;
        return;
      }

      // Handle reviews where fullText is from wrong author but excerpts may be valid
      // Soft flag: keeps excerpts, distrusts fullText. Set by apply-audit-flags.js or collect-review-texts.js
      if (isFullTextWrongAuthorActive(data)) {
        delete data.fullText;
        delete data.assignedScore;
        delete data.ensembleData;
        const hasExcerpt = hasAnyExcerpt(data);
        // Respect a human contentTier override (the only direct contentTier setter
        // that bypassed classifyContentTier's manualContentTier check). Mirrors the
        // wrongProduction setter-guard discipline (shouldSkipWrongProductionAudit):
        // a committed manual override must never be silently downgraded. Piece 3.
        if (!data.manualContentTier) data.contentTier = hasExcerpt ? 'excerpt' : 'stub';
        if (!hasExcerpt) {
          logExclusion("skippedFullTextWrongAuthor", showId, file, data);
          stats.skippedFullTextWrongAuthor = (stats.skippedFullTextWrongAuthor || 0) + 1;
          return;
        }
        stats.fullTextWrongAuthorKeptAsExcerpt = (stats.fullTextWrongAuthorKeptAsExcerpt || 0) + 1;
        // Falls through — included as excerpt-only review
      }

      // Skip reviews flagged as wrong author attribution (hard block — both fullText AND excerpts are bad)
      // Flagged by detect-syndicated-duplicates.js author mismatch scanner
      if (data.wrongAttribution === true) {
        logExclusion("skippedWrongAttribution", showId, file, data);
        stats.skippedWrongAttribution = (stats.skippedWrongAttribution || 0) + 1;
        return;
      }

      // Skip reviews flagged as suspected misattribution by critic-registry guard
      // (critic at an outlet outside their known affiliation, and not a freelancer).
      // Defensive override: stale flag where current registry would no longer fire
      // (Notion 34e637c5-416f-81b8 — Susannah Clapp/guardian etc.).
      if (data.suspectedMisattribution === true && !isLikelyStaleSuspectedMisattribution(data, getCriticRegistry())) {
        logExclusion("skippedSuspectedMisattribution", showId, file, data);
        stats.skippedSuspectedMisattribution = (stats.skippedSuspectedMisattribution || 0) + 1;
        return;
      }

      // Garbage review guard: skip reviews where critic name matches a creative team member
      // of the SAME show (indicates scraped cast/crew info, not a real review)
      const criticLower = (data.criticName || '').toLowerCase().trim();
      if (criticLower && showCreativeTeamIndex[showId]?.has(criticLower)) {
        console.log(`  [CREATIVE-AS-CRITIC] ${showId}/${file}: critic "${data.criticName}" is a creative team member`);
        logExclusion("skippedGarbage", showId, file, data);
        stats.skippedGarbage = (stats.skippedGarbage || 0) + 1;
        return;
      }

      // Garbage outlet guard: skip reviews with sentence-fragment outlet names.
      // Registry short-circuit (task #1846): a review whose outletId is
      // EXACTLY a registered outlet id/alias can't be a BWW-parser
      // sentence-fragment artifact — nobody hand-registers
      // "was-along-for-the-ride" as an outlet. Without this, the "^a |^an "
      // branch below false-positives on real registered outlets that happen
      // to start with an article, e.g. "A Youngish Perspective" and
      // "A Younger Theatre" (both live UK theatre blogs, confirmed silently
      // dropped from reviews.json for multiple shows).
      // Deliberately EXACT match against REGISTERED_OUTLET_IDS, not
      // normalizeOutletCanonical() — that helper also does fuzzy
      // concatenated-slug prefix matching (e.g. "variety-frank-rizzo" →
      // "variety", for outlet+critic-glued outletIds), which would let a
      // garbage outletId that merely STARTS WITH a registered id/alias
      // (e.g. a hypothetical "a-youngish-perspective-something") slip past
      // this guard too (Codex ship-check finding, task #1846 follow-up).
      const outlet = (data.outlet || '').trim();
      const isRegisteredOutlet = REGISTERED_OUTLET_IDS.has((data.outletId || '').toLowerCase().trim());
      if (
        !isRegisteredOutlet && (
          outlet.length > 50 ||
          /^(is |has |the show |a |an |in her |in his |but |with |and |does |proves |keeps |left |enjoying |are )/i.test(outlet) ||
          (/^[a-z]+-[a-z]+-[a-z]+-[a-z]+-[a-z]+/.test(data.outletId || '') && !data.url)
        )
      ) {
        console.log(`  [GARBAGE-OUTLET] ${showId}/${file}: outlet "${outlet.substring(0, 60)}" is suspicious`);
        logExclusion("skippedGarbage", showId, file, data);
        stats.skippedGarbage = (stats.skippedGarbage || 0) + 1;
        return;
      }

      // Blocklisted outlet IDs: scraping artifacts that are never valid outlets
      const BLOCKED_OUTLET_IDS = new Set(['advertisement', 'sponsored', 'promoted', 'ad', 'promo']);
      const rawOutletId = (data.outletId || '').toLowerCase();
      if (BLOCKED_OUTLET_IDS.has(rawOutletId)) {
        console.log(`  [BLOCKED-OUTLET] ${showId}/${file}: outletId "${rawOutletId}" is a scraping artifact`);
        logExclusion("skippedGarbage", showId, file, data);
        stats.skippedGarbage = (stats.skippedGarbage || 0) + 1;
        return;
      }

      // Date-based wrong-production guard: skip reviews published implausibly
      // long before previews/opening. Broadway reviews are embargoed until
      // opening night; anything much earlier is likely wrong-production.
      // Reviews with allowEarlyDate: true bypass this (e.g., out-of-town tryouts).
      // Delegates to the canonical evaluatePreWindowInclusion (date-guard.js) —
      // the SAME predicate the duplicate-reference recovery pass already uses
      // (see ~line 2334) — instead of a second, drifted copy of this policy.
      // Before this fix, London/OWE shows were given a blanket bypass
      // (`!isLondonMarket(showCategory)`) instead of the priorRuns/tourLegs
      // check the comment above it claimed to apply — so a West End show with
      // NO declared priorRuns had no ceiling at all: a stale aggregator
      // fallback re-attached a Jan-2023 date to Anansi the Spider's Aug-2026
      // Regent's Park run (1297 days off) and it scored anyway. Shows that
      // legitimately carry earlier-run reviews (Abigail's Party's 2024
      // Stratford East run) stay covered via the declared priorRuns window;
      // shows without one now get the same 60-day flex threshold as
      // off-Broadway instead of an open-ended pass. See BRO task #1 (2026-08-23).
      if (data.publishDate && showDateMap[showId] && !data.allowEarlyDate) {
        // parseDate (not new Date()) — matches the sibling checks at ~2728/2867
        // in this file. Plain `new Date()` silently fails on ordinal-suffix
        // dates ("January 26th, 2023", as stored by this exact scraper path),
        // returning Invalid Date and skipping the guard entirely regardless of
        // market — a second way the Anansi review escaped this check.
        const pubDate = parseDate(guardPublishDate(data, showById[showId]).publishDate); // BRO-4473
        if (pubDate && !isNaN(pubDate.getTime())) {
          const preWindow = evaluatePreWindowInclusion({
            pubDate,
            showEarliest: showDateMap[showId],
            isFlexCategory: showCategory === 'off-broadway' || isLondonMarket(showCategory),
            priorRuns: preWindowPriorRuns(showId),
            tourLegs: showById[showId]?.tourLegs,
          });
          // BRO-7945: the earlier pre-opening guard (above) already let a review through when contentVerification
          // affirms THIS production ([PRE-OPENING-CV-OVERRIDE]); this second copy of the same predicate had no such
          // carve-out and dropped it anyway (a-christmas-story timeout--david-cote). Same decision, one source.
          const cvAffirmsPreWindow = preWindow.exclude && (() => {
            const h = rebuildPreWindowHold({ review: data, show: showById[showId] });
            return h.hold && h.corrob.signals.includes('cv-affirms-production');
          })();
          if (preWindow.exclude && !cvAffirmsPreWindow) {
            console.log(`  [DATE GUARD] ${showId}/${file}: published ${data.publishDate}, show opens ${showDateMap[showId].toISOString().split('T')[0]} (${preWindow.daysBefore}d before, threshold ${preWindow.threshold}d)`);
            if (!stats.suspectedWrongProduction) stats.suspectedWrongProduction = [];
            stats.suspectedWrongProduction.push({
              showId, file, outlet: data.outletId || data.outlet,
              critic: data.criticName, publishDate: data.publishDate,
              daysBefore: preWindow.daysBefore, score: data.assignedScore
            });
            logExclusion("skippedDateMismatch", showId, file, data);
            stats.skippedDateMismatch = (stats.skippedDateMismatch || 0) + 1;
            return;
          }
        }
      }

      // Post-closing date guard: skip reviews published >6 months after show closed
      // These are likely from revivals, off-Broadway productions, or tours
      // Reviews with allowLateDate: true bypass this (e.g., retrospective pieces)
      // Uses URL-extracted dates (reliable) + publishDate only when it's a proper ISO/dated format
      // Skips unreliable bulk-import dates like "April 22, 2014" that don't correlate with actual review dates
      // Pure decision shared with explainExclusion: review-guards evaluateLateDateGuard (BRO-3179).
      {
        const late = evaluateLateDateGuard(data, showById[showId]);
        if (late.exclude) {
          const { effectiveDate, closingDate, monthsAfter, dateSource } = late;
          console.log(`  [LATE DATE GUARD] ${showId}/${file}: ${dateSource}=${effectiveDate.toISOString().split('T')[0]}, show closed ${closingDate.toISOString().split('T')[0]} (${Math.round(monthsAfter)} months after)`);
          if (!stats.suspectedLateReviews) stats.suspectedLateReviews = [];
          stats.suspectedLateReviews.push({
            showId, file, outlet: data.outletId || data.outlet,
            critic: data.criticName, effectiveDate: effectiveDate.toISOString().split('T')[0],
            closingDate: closingDate.toISOString().split('T')[0],
            monthsAfter: Math.round(monthsAfter), score: data.assignedScore,
            dateSource,
          });
          logExclusion("skippedLateDateMismatch", showId, file, data);
          stats.skippedLateDateMismatch = (stats.skippedLateDateMismatch || 0) + 1;
          return;
        }
      }

      // URL-year cross-production guard for multi-production shows
      // If a review's URL or publish date contains a year clearly closer to a sibling
      // production, REROUTE it to the sibling's directory instead of dropping it.
      // Pure decision: pickRerouteTarget() in scripts/lib/review-guards.js (with tests).
      // Bypass: wrongProductionManualClear, wrongProductionOverride, allowEarlyDate, allowLateDate, routedFromShowId
      // routedFromShowId: file was already rerouted to this directory by a prior rebuild — don't re-evaluate
      // Pure decision (bypass flags, lane, run window, pickRerouteTarget) shared
      // with explainExclusion: review-guards evaluateUrlYearGuard (BRO-3179).
      // laneOk kept at the call site too, so the lane-bypass pin test sees it here.
      const urlYear = laneOk('wrongProduction') ? null : evaluateUrlYearGuard(data, showById[showId], multiProdYearGuard[showId]);
      if (urlYear) {
        const { decision, detectedYear, yearSource } = urlYear;
        const guard = multiProdYearGuard[showId];
        if (decision.action === 'reroute') {
          const targetShowId = decision.targetShowId;
          const targetDir = path.join(reviewTextsDir, targetShowId);
          const targetPath = path.join(targetDir, file);
          const sourcePath = path.join(showDir, file);
          // Collision: target already has a file with this slug. Drop in this case
          // (matches old behavior — never overwrite an existing review).
          if (fs.existsSync(targetPath)) {
            console.log(`  [REROUTE COLLISION] ${showId}/${file}: target ${targetShowId}/${file} exists, dropping (${yearSource}=${detectedYear})`);
            stats.rerouteCollisionDropped = (stats.rerouteCollisionDropped || 0) + 1;
            logExclusion("skippedUrlYearMismatch", showId, file, data);
            stats.skippedUrlYearMismatch = (stats.skippedUrlYearMismatch || 0) + 1;
            return;
          }
          let targetWritten = false;
          try {
            if (!fs.existsSync(targetDir)) {
              // BRO-5791: never mint a review folder for an id shows.json lacks.
              const knownShowIds = showById;
              if (!knownShowIds[targetShowId]) throw new Error(`reroute target ${targetShowId} not in shows.json`);
              fs.mkdirSync(targetDir, { recursive: true });
            }
            // Re-read source fresh to avoid clobbering concurrent updates, then stamp
            // routing metadata so future rebuilds have an audit trail.
            const sourceData = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
            sourceData.showId = targetShowId;
            sourceData.routedFromShowId = showId;
            sourceData.routedReason = `${yearSource}=${detectedYear} closer to ${targetShowId} (${decision.targetYear}) than ${showId} (${guard.showYear})`;
            sourceData.routedAt = new Date().toISOString();
            writeReviewOrThrow(targetPath, sourceData);
            targetWritten = true;
            fs.unlinkSync(sourcePath);
            console.log(`  [REROUTE] ${showId}/${file} → ${targetShowId}/${file} (${yearSource}=${detectedYear}, dist ${decision.distance})`);
            stats.reroutedToSibling = (stats.reroutedToSibling || 0) + 1;
          } catch (e) {
            console.warn(`  [REROUTE FAIL] ${showId}/${file} → ${targetShowId}: ${e.message} — falling back to drop`);
            // If we wrote the target but the source unlink failed, roll back the
            // target to avoid leaving a duplicate file in two directories.
            if (targetWritten) {
              try { fs.unlinkSync(targetPath); } catch { /* best-effort rollback */ }
            }
            stats.rerouteFailedDropped = (stats.rerouteFailedDropped || 0) + 1;
            logExclusion("skippedUrlYearMismatch", showId, file, data);
            stats.skippedUrlYearMismatch = (stats.skippedUrlYearMismatch || 0) + 1;
          }
          // Skip processing this file in the current rebuild — it now lives at
          // the sibling directory and will be picked up next rebuild (or this one,
          // if the sibling sorts later alphabetically).
          // silent-return-ok: relocation, not an exclusion. On success the file now belongs to the sibling show ([REROUTE] + stats.reroutedToSibling); the collision and failure paths log skippedUrlYearMismatch. Guard: scoring-delta-silent-return.test.mjs (BRO-2453).
          return;
        }
      }

      // Standalone URL-year guard for dateless reviews (systematic cross-production prevention)
      // Aggregator sources (serp-discovery, bww-roundup, dtli, playbill-verdict) match by title only.
      // When they scrape reviews for "Heathers" or "The Other Place", they may pull reviews from
      // prior productions (2014, 2013, etc.) and file them under the new show directory.
      // These reviews typically have NO publishDate. The URL often contains the actual review year.
      // If URL year is >2 years from show opening, flag as wrongProduction.
      // This guard is independent of multiProdYearGuard (doesn't require sibling productions in DB).
      // WE/OB exempt: they commonly transfer from fringe/regional, so URL years mismatch legitimately
      // [GUARD:URL-YEAR-STANDALONE] outer-block guard
      // routedFromShowId: already rerouted — URL year reflects the original show, not a mismatch
      if (!data.publishDate && data.url && showDateMap[showId] && !data.wrongProduction
          && !shouldSkipWrongProductionAudit(data) && !data.allowEarlyDate
          && !data.routedFromShowId && !laneOk('wrongProduction')
          && !isLondonMarket(showCategory) && showCategory !== 'off-broadway') {
        const showYear = showDateMap[showId].getFullYear();
        // Extract years from URL bounded by path separators, hyphens, underscores, dots, or string end.
        // BRO-8591: a year in the show's own title ("1972", "Summer, 1976") is the
        // title in the slug, not the article's year, so it is skipped.
        {
          const urlYears = urlYearsExcludingTitle(data.url, showById[showId], { min: 1950, max: maxPlausibleYear({ atLeast: 2030 }) });
          const tourRun = showById[showId]?.market === 'tour' ? showRunYears(showById[showId]) : null;
          const closestYear = urlYearFarFromShow(urlYears, showYear, tourRun);
          if (closestYear !== null) {
            console.log(`  [URL-YEAR STANDALONE] ${showId}/${file}: URL year ${closestYear}, show year ${showYear} — likely wrong production`);
            logExclusion("skippedUrlYearStandalone", showId, file, data);
            stats.skippedUrlYearStandalone = (stats.skippedUrlYearStandalone || 0) + 1;
            // [GUARD:URL-YEAR-STANDALONE-483] The seventh site. Found by
            // ship-check AFTER the other six shipped — its trigger is
            // `!data.publishDate`, which is the exact shape of the 204
            // never-fetched aggregator stubs in the awaiting-refetch set, so
            // it was the likeliest of all of them to re-redden the gate.
            if (!skipStaleFlagWrite(data)) {
              data.wrongProduction = true;
              invalidateWrongProductionAutoClear(data);
              data.wrongProductionNote = `URL contains year ${closestYear} but show opens in ${showYear} — likely review of different production`;
              safeWriteReview(path.join(showDir, file), data);
            }
            return;
          }
        }
      }

      // Director cross-check for multi-production shows
      // If a review in an OLDER production's directory mentions a NEWER production's director,
      // it's almost certainly filed under the wrong show (validated pattern, zero false positives)
      // routedFromShowId: already rerouted — text may reference original show's era, skip re-evaluation
      // Pure decision shared with explainExclusion: review-guards evaluateDirectorGuard (BRO-3179).
      {
        const dirHit = laneOk('wrongProduction') ? null : evaluateDirectorGuard(data, showById[showId], multiProdDirectorGuard[showId]);
        if (dirHit) {
          console.log(`  [DIRECTOR GUARD] ${showId}/${file}: mentions director "${dirHit.dirName}" from newer production ${dirHit.newerId}`);
          logExclusion("skippedDirectorMismatch", showId, file, data);
          stats.skippedDirectorMismatch = (stats.skippedDirectorMismatch || 0) + 1;
          return;
        }
      }

      // Handle fullTextWrongAuthor at second guard point too
      if (isFullTextWrongAuthorActive(data)) {
        delete data.fullText;
        delete data.assignedScore;
        delete data.ensembleData;
        const hasExcerpt = hasAnyExcerpt(data);
        // Respect a human contentTier override (the only direct contentTier setter
        // that bypassed classifyContentTier's manualContentTier check). Mirrors the
        // wrongProduction setter-guard discipline (shouldSkipWrongProductionAudit):
        // a committed manual override must never be silently downgraded. Piece 3.
        if (!data.manualContentTier) data.contentTier = hasExcerpt ? 'excerpt' : 'stub';
        if (!hasExcerpt) {
          logExclusion("skippedFullTextWrongAuthor", showId, file, data);
          stats.skippedFullTextWrongAuthor = (stats.skippedFullTextWrongAuthor || 0) + 1;
          return;
        }
        // Falls through — included as excerpt-only
      }

      // Skip misattributed reviews (LLM-hallucinated critic/outlet combos)
      if (data.wrongAttribution === true) {
        logExclusion("skippedWrongAttribution", showId, file, data);
        stats.skippedWrongAttribution = (stats.skippedWrongAttribution || 0) + 1;
        return;
      }

      // Skip suspected misattributions (critic-registry guard).
      // Defensive override: stale flag where current registry would no longer fire.
      if (data.suspectedMisattribution === true && !isLikelyStaleSuspectedMisattribution(data, getCriticRegistry())) {
        logExclusion("skippedSuspectedMisattribution", showId, file, data);
        stats.skippedSuspectedMisattribution = (stats.skippedSuspectedMisattribution || 0) + 1;
        return;
      }

      // Skip reviews with explicit rejection reason (garbage text, OCR junk, etc.)
      // Exception: a markup-based star score (wos-star-images, guardian-star-svg, ...)
      // never read the rejected prose, so a not_a_review/garbage_text verdict on the
      // prose doesn't taint it — BRO-2282, John Proctor Is the Villain WE
      // whatsonstage--sarah-crompton.json: cookie-consent boilerplate got the fullText
      // rejected as garbage_text, but wos-star-images had already read 5/5 stars off
      // the page's own <img> markup. Mirrors explainExclusion's identical carve-out in
      // review-guards.js — see hasStructuralStarScore there for the full rationale.
      if (isRejectedByReasonExclusion(data) && !laneOk('wrongProduction')) {
        logExclusion("skippedRejectionReason", showId, file, data);
        stats.skippedRejectionReason = (stats.skippedRejectionReason || 0) + 1;
        return;
      }

      // Skip roundup articles — only when explicitly flagged via isRoundupArticle.
      // NOTE: Do NOT auto-skip based on URL patterns like BWW review-roundup URLs.
      // Many reviews are SOURCED from roundup pages but have individual critic/outlet
      // attribution and should count as original reviews.
      // Defensive override: stale flag on a substantial individual review (long
      // fullText + isFullReview + non-roundup URL) is treated as wrong. Notion 34e637c5.
      // isRoundupPageAsReview covers unflagged roundup pages — the flag setter is
      // enrichment-gated and fast_path rebuilds shipped 4 live roundup entries (2026-07-09).
      const roundupPageAsReview = !laneOk('roundupUrlSwap') && isRoundupPageAsReview(data);
      if (roundupPageAsReview && data.isRoundupArticle !== true) {
        // Persist so validate-data / verify-review-recovery / scoring agree with
        // this exclusion instead of counting it as a silent gap forever.
        data.isRoundupArticle = true;
        data.roundupNote = 'inclusion-gate: roundup page ingested as review (isRoundupPageAsReview)';
        try { safeWriteReview(path.join(showDir, file), data, { force: true }); } catch (e) {}
        stats.autoFlaggedRoundup = (stats.autoFlaggedRoundup || 0) + 1;
      }
      if ((data.isRoundupArticle === true && !isLikelyStaleRoundupFlag(data) && !laneOk('roundupUrlSwap')) || roundupPageAsReview) {
        logExclusion("skippedRoundup", showId, file, data);
        stats.skippedRoundup = (stats.skippedRoundup || 0) + 1;
        return;
      }

      // Skip reviews rejected by LLM ensemble Step 0 (wrong_show, wrong_production, not_a_review, garbage)
      if (data.rejectedBy && Array.isArray(data.rejectedBy) && data.rejectedBy.length >= 2 && !laneOk('wrongProduction')) {
        logExclusion("skippedLlmRejected", showId, file, data);
        stats.skippedLlmRejected = (stats.skippedLlmRejected || 0) + 1;
        return;
      }

      // Canonical exclusion signal: rejectedAt timestamp is set by llm-scoring when the ensemble
      // rejects a review (wrong_production, wrong_show, not_a_review, garbage_text). Unlike
      // rejectionReason (which clear-failure-flags erases when text is substantial) and
      // rejectedBy (which is often a single-string from the scoreability check rather than an
      // array), rejectedAt is never cleared except by a successful re-scrape in
      // collect-review-texts.js line 4247. Without this guard, the Vulture FILM review of
      // Hamlet (rejected 2026-04-20 as wrong_production) slipped back into reviews.json after
      // clear-failure-flags nulled its rejectionReason.
      if (isRejectedAtExclusion(data) && !laneOk('wrongProduction')) {
        logExclusion("skippedRejectedAt", showId, file, data);
        stats.skippedRejectedAt = (stats.skippedRejectedAt || 0) + 1;
        return;
      }

      // BRO-6190: body is a registration-wall stub (Telegraph sign-up form), not a review.
      if (isRegistrationWallStubExclusion(data)) {
        logExclusion("skippedRegistrationWallStub", showId, file, data);
        stats.skippedRegistrationWallStub = (stats.skippedRegistrationWallStub || 0) + 1;
        return;
      }

      // Skip reviews where LLM reasoning indicates wrong content (error pages, press releases, etc.)
      // Guard: If we already have a humanReviewScore OR a numeric llmScore.score, the LLM did NOT
      // refuse to score — so the regex below is inappropriate. It was originally added to catch
      // cases where the LLM refused entirely and only wrote prose ("this is a press release").
      // Balusters 2026 (David Cote) hit this: LLM reasoning quoted the critic verbatim
      // ("The critic explicitly states 'This is not a review'"), regex matched the QUOTED phrase,
      // review silently excluded despite valid humanReviewScore=63. See postmortem-balusters.
      const reasoning = data.llmScore?.reasoning || '';
      const hasScore = Number.isFinite(data.humanReviewScore) || Number.isFinite(data.llmScore?.score);
      if (!hasScore && reasoning && !laneOk('nonReview') && /\b(error page|error message|website error|search result|not a review|press release|announcement rather than|reality TV|Bachelor in Paradise)\b/i.test(reasoning)) {
        logExclusion("skippedWrongContent", showId, file, data);
        stats.skippedWrongContent = (stats.skippedWrongContent || 0) + 1;
        return;
      }

      // Skip reviews where show title was never mentioned AND there are no aggregator excerpts
      // Reviews with valid excerpts from DTLI/BWW/ShowScore are likely legitimate even without title match
      if (data.showNotMentioned === true) {
        // Safety net: if fullText (or wrongFullText from collect-review-texts nulling) mentions
        // the show, clear the stale flag. collect-review-texts.js moves fullText → wrongFullText
        // when it sets showNotMentioned, so we must check both fields.
        const textToCheck = (data.fullText && data.fullText.length > 300) ? data.fullText
          : (data.wrongFullText && data.wrongFullText.length > 300) ? data.wrongFullText
          : null;
        if (textToCheck) {
          // Use real show title from shows.json if available (ID-derived titles miss hyphenated names like "Boeing-Boeing")
          const realTitle = showTitleMap && showTitleMap[data.showId || showId];
          const idTitle = (data.showId || showId || '').replace(/-\d{4}$/, '').replace(/-/g, ' ').toLowerCase();
          const showTitle = realTitle ? realTitle.toLowerCase() : idTitle;
          const shortTitle = showTitle.replace(/^the /, '').replace(/ musical$/, '');
          // Comma-subtitle fallback ("beaches, a new musical" → "beaches"). Opening-night
          // reviews for subtitled shows nearly always mention the short title only.
          const commaIdx = showTitle.indexOf(',');
          const commaShort = commaIdx > 0 ? showTitle.slice(0, commaIdx).trim() : '';
          const textLower = textToCheck.substring(0, 5000).toLowerCase();
          // Shared variants (scripts/lib/show-title-variants.js) add punctuation folding
          // and curated short names ("Phantom" for The Phantom of the Opera, BRO-4584).
          // A short name is weaker evidence than the full title ("Phantom" is all over
          // Love Never Dies reviews), so it never overrides a wrongArticle verdict.
          if ((showTitle.length >= 4 && textLower.includes(showTitle)) || (shortTitle.length >= 5 && textLower.includes(shortTitle)) || (commaShort.length >= 4 && textLower.includes(commaShort))
              || (realTitle && !(data.contentVerification && data.contentVerification.wrongArticle === true)
                  && textMentionsShowTitle(textToCheck.substring(0, 5000), realTitle))) {
            data.showNotMentioned = false;
            delete data._showNotMentionedDiscoveryAttempted;
            // Restore fullText from wrongFullText if it was nulled out
            if (!data.fullText && data.wrongFullText && !hasLiveWrongProductionVerdict(data)) { // BRO-8324
              data.fullText = data.wrongFullText;
              delete data.wrongFullText;
            }
            stats.showNotMentionedAutoCleared = (stats.showNotMentionedAutoCleared || 0) + 1;
            // Write fix back to source file — re-read from disk to avoid overwriting
            // fields (e.g. fullText) that may have been updated by a concurrent process
            try {
              const sourceData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
              sourceData.showNotMentioned = false;
              delete sourceData._showNotMentionedDiscoveryAttempted;
              if (!sourceData.fullText && sourceData.wrongFullText && !hasLiveWrongProductionVerdict(sourceData)) { // BRO-8324
                sourceData.fullText = sourceData.wrongFullText;
                delete sourceData.wrongFullText;
              }
              safeWriteReview(filePath, sourceData, { force: true });
            } catch (e) { console.warn('  Failed to write back showNotMentioned fix:', filePath, e.message); }
          }
        }

        // Second auto-clear: LLM previously verified content as valid but heuristic still set
        // showNotMentioned (happens when word count < 200 prevents LLM from running during
        // collect-review-texts). Trust the prior LLM verification BUT verify the wrongFullText
        // actually mentions a show keyword first — LLMs hallucinate isValid:true on garbage
        // pages (browser-update prompts, paywall walls, sidebar lists, wrong-show content)
        // and a naive auto-restore would re-introduce the bad data.
        if (data.showNotMentioned === true) {
          const cv = data.contentVerification;
          if (cv && cv.verifiedBy && cv.verifiedBy.startsWith('llm:') && cv.isValid === true && !cv.wrongArticle && data.wrongFullText) {
            // Final-mile keyword check: wrongFullText must mention something distinctive
            // about this show (title word, lead actor surname, director surname, or venue word).
            // Catches LLM hallucinations where verifiedBy=llm:gemini, isValid=true, but the
            // actual text is sidebar junk / wrong-show content / browser-update prompts.
            // See scripts/lib/review-guards.js for the shared implementation + tests.
            const show = showsData.shows.find(s => s.id === (data.showId || showId));
            const kwCheck = checkLlmVerificationAgainstKeywords(show, data.wrongFullText, cv);
            const matchedKeyword = kwCheck && kwCheck.passed ? kwCheck.matchedKeyword : null;

            if (matchedKeyword) {
              data.showNotMentioned = false;
              delete data._showNotMentionedDiscoveryAttempted;
              if (!data.fullText && data.wrongFullText && !hasLiveWrongProductionVerdict(data)) { // BRO-8324
                data.fullText = data.wrongFullText;
                delete data.wrongFullText;
              }
              stats.showNotMentionedCvCleared = (stats.showNotMentionedCvCleared || 0) + 1;
              try {
                const sourceData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                sourceData.showNotMentioned = false;
                delete sourceData._showNotMentionedDiscoveryAttempted;
                if (!sourceData.fullText && sourceData.wrongFullText && !hasLiveWrongProductionVerdict(sourceData)) { // BRO-8324
                  sourceData.fullText = sourceData.wrongFullText;
                  delete sourceData.wrongFullText;
                }
                safeWriteReview(filePath, sourceData, { force: true });
              } catch (e) { console.warn('  Failed to write back showNotMentioned CV fix:', filePath, e.message); }
            } else {
              // LLM verified valid but content fails keyword check — likely an LLM hallucination.
              // Leave showNotMentioned set; the file stays out of scoring until re-collected.
              stats.showNotMentionedCvSkippedHallucination = (stats.showNotMentionedCvSkippedHallucination || 0) + 1;
            }
          }
        }

        if (data.showNotMentioned === true) {
          const hasExcerpt = hasAnyExcerpt(data);
          // Allow through if review has an aggregator-provided star rating (e.g. from WET roundup)
          // even when scraped text was paywall junk that didn't mention the show
          const hasOriginalScore = (data.originalScore && parseOriginalScore(data.originalScore, data.outletId) !== null)
            || (data.aggregatorStars && parseOriginalScore(data.aggregatorStars, data.outletId) !== null);
          if (!hasExcerpt && !hasOriginalScore && !laneOk('headlineBackstop')) {
            logExclusion("skippedShowNotMentioned", showId, file, data);
            stats.skippedShowNotMentioned = (stats.skippedShowNotMentioned || 0) + 1;
            return;
          }
          stats.showNotMentionedWithExcerpts = (stats.showNotMentionedWithExcerpts || 0) + 1;
        }
      }

      // BRO-5104 — glued-byline twin (see lib/glued-byline-twin.js): same outlet,
      // no url, same article, byline = a kept row's name with extra leading words.
      if (gluedBylineLosers.has(file)) {
        logExclusion("skippedGluedBylineTwin", showId, file, data, { twinOf: gluedBylineLosers.get(file) });
        stats.skippedGluedBylineTwin = (stats.skippedGluedBylineTwin || 0) + 1;
        console.log(`  [GLUED-BYLINE TWIN] ${showId}/${file}: "${data.criticName}" is ${gluedBylineLosers.get(file)} with extra leading words (skipping)`);
        return;
      }

      // (runs before the fingerprint registration so a loser never claims the winner's fingerprint)
      // Cross-show + within-show duplicate text detection.
      // Same fullText fingerprint = same review. Catches:
      //   - Cross-show contamination (review for show A filed under show B)
      //   - Within-show misattribution (same Vulture review filed under multiple critic names)
      // Within-show wins go to the file with the better critic attribution: prefer files
      // without "(Pt. 2)" / "unknown" / lowercased typo variants in the critic name.
      //
      // allowCrossShowDuplicate: true is a manual carve-out for genuine repertory
      // productions where one critic files a single joint article covering two shows
      // (e.g. twelfth-night-2013 / richard-iii-2013, Mark Rylance's Globe rep season at
      // the Belasco — same URL/text legitimately belongs to both). Without it, whichever
      // show's directory is processed first (alphabetical showDirs order) wins the
      // fingerprint and the other show's identical, equally-legitimate copy is silently
      // dropped as "cross-show contamination" (2026-07-22, rebuild-regression.json).
      if (data.fullText && data.fullText.length > 200 && !skipCrossShowDupeIds.has(showId) && !data.allowCrossShowDuplicate) {
        // BRO-7744: memoized across runs (scripts/lib/fingerprint-memo.js); null = too short to fingerprint.
        const fp = fpMemo.fingerprint(data.fullText);
        if (fp) {
          const existing = fpRecorder.get(fp); // BRO-8503: recorded for the row cache
          if (existing && existing.showId !== showId && !skipCrossShowDupeIds.has(existing.showId)
            && !isJointCombinedCopy(data, showId, existing.copies || [existing], showById[showId])) { // BRO-4305: joint multi-show article copies all count
            logExclusion("skippedCrossShowDupe", showId, file, data);
            stats.skippedCrossShowDupe = (stats.skippedCrossShowDupe || 0) + 1;
            if (!stats.crossShowDupeDetails) stats.crossShowDupeDetails = [];
            stats.crossShowDupeDetails.push(`${showId}/${file} duplicates ${existing.showId}/${existing.file}`);
            return;
          }
          if (existing && existing.showId === showId && !originalGone(data, existing.file, file)) {
            // Within-show duplicate. Skip the second one — but if the kept copy
            // is the URL-less named twin (e.g. a Theatre Record copy processed
            // first) and THIS copy carries the outlet's own URL, carry the url
            // (only the url) exactly as the unknown-critic dedup below does.
            // Without this, identical twins exited here and bypassed the carry.
            if (data.url) {
              const dupOutletKey = normalizeOutletCanonical(data.outletId || data.outlet);
              const keptCandidates = keptNamedByOutlet.get(dupOutletKey) || [];
              const carry = decideDuplicateTwinUrlCarry({
                url: data.url,
                fullText: data.fullText,
                data,
                urlOwnedByOutlet: outletOwnsUrlDomain(dupOutletKey, data.url),
                urlAlreadyKept: seenUrlsGlobal.has(canonicalizeUrlForDedup(data.url)),
              }, keptCandidates.map(k => ({ url: k.review.url, fullText: k.fullText, file: k.file })), existing.file);
              if (carry.carry) applyTwinUrlCarry(keptCandidates[carry.index], carry.url, dupOutletKey, `${showId}/${file}`, 'duplicateTwinUrlCarried');
            }
            logExclusion("skippedWithinShowDupe", showId, file, data);
            stats.skippedWithinShowDupe = (stats.skippedWithinShowDupe || 0) + 1;
            if (!stats.withinShowDupeDetails) stats.withinShowDupeDetails = [];
            stats.withinShowDupeDetails.push(`${showId}/${file} duplicates ${showId}/${existing.file}`);
            return;
          }
          if (!existing || existing.showId === showId) { // same show here: the earlier owner is not on the page (BRO-10319)
            fpRecorder.set(fp, { showId, file, url: data.url, isCombinedReview: data.isCombinedReview, combinedWith: data.combinedWith });
          } else if (existing.showId !== showId && data.isCombinedReview === true) {
            // Kept joint sibling: later copies compare against every sibling, not just the first (BRO-4305).
            fpRecorder.pushCopy(fp, existing, { showId, file, url: data.url, isCombinedReview: true, combinedWith: data.combinedWith });
          }
        }
      }

      // Critic-registry outlet resolution: when a review has an "unknown" outlet but the
      // critic is in the registry with a known primaryOutlet, resolve the outlet before dedup.
      // This fixes Show-Score shadow entries where no known-outlet file exists in the directory.
      const rawOutletKey = normalizeOutletCanonical(data.outletId || data.outlet);
      const rawCriticKey = normalizeCriticCanonical(data.criticName || 'unknown');
      if (/^(unknown|unnamed)$/.test(rawOutletKey) && !/^(unknown|unnamed)$/.test(rawCriticKey)) {
        const registryEntry = criticRegistry && criticAffiliation(rawCriticKey); // tracked, counts excluded (BRO-8543)
        if (registryEntry && registryEntry.primaryOutlet && !registryEntry.isFreelancer) {
          const resolvedOutlet = registryEntry.primaryOutlet;
          const resolvedDisplayName = getOutletDisplayName(resolvedOutlet);
          console.log(`  [REGISTRY RESOLVE] ${showId}/${file}: unknown → ${resolvedOutlet} (${resolvedDisplayName}) via critic ${rawCriticKey}`);
          data.outletId = resolvedOutlet;
          data.outlet = resolvedDisplayName;
          stats.resolvedUnknownOutlet = (stats.resolvedUnknownOutlet || 0) + 1;
          if (!stats.resolvedUnknownOutletDetails) stats.resolvedUnknownOutletDetails = [];
          stats.resolvedUnknownOutletDetails.push(`${showId}/${file}: unknown → ${resolvedOutlet}`);
        }
      }

      // Byline-from-text resolution: outlets whose critic never appears in scrapable
      // metadata but is printed as the first line of the article body (Plays
      // International: "<Name> in the West End ★★★★☆ <date>"). Must run BEFORE the
      // defaultCritic fill — the fill misattributed 30/31 PI reviews to the outlet's
      // defaultCritic (Louise Penn report, 2026-08-03).
      {
        const oid = normalizeOutletCanonical(data.outletId || data.outlet);
        const crit = (data.criticName || '').trim().toLowerCase();
        // Outlets whose article prints the real critic while the page/CMS credits a shared account
        // (South London: "writes Lizzie Paul" under the staff user "Michael Holland"): the printed
        // credit replaces a stored name that disagrees with it, not just a missing one.
        const printedName = printedBylineOverride(oid, data.fullText, data.url, (!crit || crit === 'unknown' || crit === 'unnamed') ? null : data.criticName);
        if (printedName && normalizeCriticCanonical(printedName) !== normalizeCriticCanonical(data.criticName || 'unknown')) {
          data.criticName = printedName;
          stats.resolvedBylineFromText = (stats.resolvedBylineFromText || 0) + 1;
        } else if (!crit || crit === 'unknown' || crit === 'unnamed' || crit === 'ri-admin' || isPlaceholderByline(data.criticName, data.outlet, { defaultCritic: (outletRegistry.outlets[oid] || {}).defaultCritic })) {
          const parsed = extractBylineFromText(oid, data.fullText, { showTitle: showById[showId] && showById[showId].title });
          // An Unknown file at an outlet that already has a DIFFERENT named critic in
          // this show collapses into it in the unknown-critic dedup below. Naming it
          // from its text would turn it into a second scored review at that outlet
          // (heart-wall-west-end-2026: a misfiled London Theatre Reviews text under
          // london-theatre beside Julia Rank). Named files sort first, so seenKeys
          // already holds them here.
          const parsedKey = parsed && parsed.known ? normalizeCriticCanonical(parsed.name) : null;
          const otherNamedAtOutlet = parsedKey && otherNamedCriticAtOutlet(seenKeys, oid, parsedKey);
          if (parsed && parsed.known && !otherNamedAtOutlet) {
            data.criticName = parsed.name;
            stats.resolvedBylineFromText = (stats.resolvedBylineFromText || 0) + 1;
          }
        }
      }

      // Default-critic resolution: when critic is unknown/missing and the outlet has a
      // defaultCritic in the registry (single-author outlets), use it. This must run before
      // dedup so the resolved critic name participates in deduplication.
      // multiAuthor=true outlets opt out of this fill-in — see scripts/lib/critic-fill-rules.js
      // and the The Recs / Celebrity Autobiography 2026-05-20 incident.
      {
        const oid = normalizeOutletCanonical(data.outletId || data.outlet);
        const crit = (data.criticName || '').trim().toLowerCase();
        // BRO-9989: the site's own name is no critic either ("Interested Bystander" on 69 live reviews).
        if (needsDefaultCriticFill(crit, isPlaceholderBylineFor(data.criticName, oid))) {
          const outletEntry = outletRegistry.outlets[oid];
          // Same outlet-split guard as the text-byline fill above (BRO-3919
          // ship-check cousin): never name an Unknown file into a second critic
          // at an outlet that already has a different named critic in this show.
          if (shouldFillDefaultCritic(outletEntry)
              && !otherNamedCriticAtOutlet(seenKeys, oid, normalizeCriticCanonical(outletEntry.defaultCritic))) {
            data.criticName = outletEntry.defaultCritic;
            stats.resolvedDefaultCritic = (stats.resolvedDefaultCritic || 0) + 1;
          }
        }
      }

      // Session 3 #13 — critic mis-attribution canonicalization at rebuild time.
      // Without this, existing review files written BEFORE the gather-reviews-side
      // canonicalization landed (e.g., Rocky Horror 2026-04-23 cote-notices--david-finkle.json)
      // carry wrong critic names and the dedup's multi-critic-allow guard (bothNamed &&
      // differentPeople → allowed) lets them through as distinct critics. Running
      // canonicalization here ensures both the file written by the old BWW extractor AND
      // the file written by the new path converge on the same critic name before dedup.
      {
        const oid = normalizeOutletCanonical(data.outletId || data.outlet);
        if (data.criticName) {
          const canon = canonicalizeCritic(oid, data.criticName);
          if (canon.canonicalized) {
            data.criticName = canon.name;
            stats.canonicalizedCriticAtRebuild = (stats.canonicalizedCriticAtRebuild || 0) + 1;
          }
        }
      }

      // Create deduplication key — use canonical normalization to catch merged outlets
      const outletKey = normalizeOutletCanonical(data.outletId || data.outlet);
      const criticKey = normalizeCriticCanonical(data.criticName || 'unknown');
      const dedupKey = `${outletKey}|${criticKey}`;
      // Skip exact duplicates (keep first occurrence)
      if (seenKeys.has(dedupKey)) {
        logExclusion("skippedDuplicate", showId, file, data, { reason: "exact outlet/critic match" });
        stats.skippedDuplicate++;
        return;
      }

      // Unknown-critic dedup: if incoming critic is "unknown"/"unnamed" and a named critic
      // already exists at this outlet, skip the unknown entry. This prevents BWW roundup entries
      // (which have null critic → "unknown") from coexisting with named critic entries at the
      // same outlet, which would give that outlet double weight in composite scores.
      // Files are sorted so named critics come before "unknown" — named critic wins.
      if (/^(unknown|unnamed)$/.test(criticKey)) {
        let namedCriticExists = false;
        for (const existingKey of seenKeys) {
          const [existingOutlet, existingCritic] = existingKey.split('|');
          if (existingOutlet === outletKey && !/^(unknown|unnamed)$/.test(existingCritic)) {
            namedCriticExists = true;
            break;
          }
        }
        if (namedCriticExists) {
          // URL carry (2026-09-24): Theatre Record ingest used to write a
          // URL-less named file beside a URL-bearing Unknown twin of the same
          // review; dropping the twin here left the kept entry with url:null
          // (27 rows / 22 shows). Carry ONLY the url — never score/text/flags —
          // and only onto a URL-less kept entry proven to be the same article.
          if (data.url) {
            const keptCandidates = keptNamedByOutlet.get(outletKey) || [];
            const carry = decideUnknownTwinUrlCarry({
              url: data.url,
              fullText: data.fullText,
              data,
              urlOwnedByOutlet: outletOwnsUrlDomain(outletKey, data.url),
              urlAlreadyKept: seenUrlsGlobal.has(canonicalizeUrlForDedup(data.url)),
            }, keptCandidates.map(k => ({ url: k.review.url, fullText: k.fullText })));
            if (carry.carry) applyTwinUrlCarry(keptCandidates[carry.index], carry.url, outletKey, `${showId}/${file}`, 'unknownTwinUrlCarried');
          }
          logExclusion("skippedUnknownCriticDedup", showId, file, data);
          shadowedFiles.add(file);
          stats.skippedUnknownCriticDedup = (stats.skippedUnknownCriticDedup || 0) + 1;
          return;
        }
      }

      // BRO-5398 — placeholder-byline twin: a file whose byline is the outlet's
      // own name or a desk label ("Time Out", "The Reviews Hub - London") is the
      // same article as a person-bylined review already kept at this outlet.
      // Dropped only with verbatim-text proof (bylineless pieces beside a named
      // critic's different review are legitimate at multi-critic outlets).
      if (!/^(unknown|unnamed)$/.test(criticKey) && isPlaceholderBylineFor(data.criticName, data.outletId || data.outlet)) {
        const twin = decidePlaceholderBylineTwin(data.fullText,
          (keptNamedByOutlet.get(outletKey) || []).map(k => ({ fullText: k.fullText, hasPersonByline: !!k.review.criticName })));
        if (twin.drop) {
          const keptFile = (keptNamedByOutlet.get(outletKey) || [])[twin.index] || null;
          // Same URL carry as the Unknown-critic twin: only the url, only onto a
          // URL-less kept entry proven (verbatim text) to be the same article.
          if (data.url) {
            const keptCandidates = keptNamedByOutlet.get(outletKey) || [];
            const carry = decideUnknownTwinUrlCarry({
              url: data.url,
              fullText: data.fullText,
              data,
              urlOwnedByOutlet: outletOwnsUrlDomain(outletKey, data.url),
              urlAlreadyKept: seenUrlsGlobal.has(canonicalizeUrlForDedup(data.url)),
            }, keptCandidates.map(k => ({ url: k.review.url, fullText: k.fullText })));
            if (carry.carry) applyTwinUrlCarry(keptCandidates[carry.index], carry.url, outletKey, `${showId}/${file}`, 'unknownTwinUrlCarried');
          }
          logExclusion("skippedPlaceholderBylineTwin", showId, file, data, { twinOf: keptFile && keptFile.file, reason: twin.reason });
          stats.skippedPlaceholderBylineTwin = (stats.skippedPlaceholderBylineTwin || 0) + 1;
          console.log(`  [PLACEHOLDER-BYLINE TWIN] ${showId}/${file}: "${data.criticName}" is a placeholder byline; same article as ${keptFile && keptFile.file} (skipping)`);
          return;
        }
      }

      // BRO-5398 sweep — same article under a second critic name at the same
      // outlet (20 live pairs: one piece, two bylines, double outlet weight).
      // Near-identical prose (>=90% of the shorter text) is the proof; the
      // better-ranked file was kept first (priority sort above).
      // A file under the outlet's defaultCritic is left to the fingerprint block's
      // swap-to-default below (ship-check): dropping it here would bypass that rule.
      const incomingIsDefaultCritic = (() => {
        const entry = outletRegistry.outlets[outletKey];
        return shouldFillDefaultCritic(entry) && normalizeCriticCanonical(entry.defaultCritic) === criticKey;
      })();
      if (!/^(unknown|unnamed)$/.test(criticKey) && data.fullText && !incomingIsDefaultCritic) {
        const sameArticle = decideSameArticleNamedTwin(data.fullText, keptNamedByOutlet.get(outletKey) || []);
        if (sameArticle.drop) {
          const keptFile = (keptNamedByOutlet.get(outletKey) || [])[sameArticle.index] || null;
          // No URL carry here (unlike the placeholder/Unknown twins): the dropped copy
          // names a different person, and the kept entry must not gain a link to an
          // article credited to someone else.
          logExclusion("skippedSameArticleNamedTwin", showId, file, data, { twinOf: keptFile && keptFile.file, reason: sameArticle.reason });
          stats.skippedSameArticleNamedTwin = (stats.skippedSameArticleNamedTwin || 0) + 1;
          console.log(`  [SAME-ARTICLE TWIN] ${showId}/${file}: "${data.criticName}" has near-identical text to ${keptFile && keptFile.file} at ${outletKey} (skipping)`);
          return;
        }
      }

      // Unknown-outlet dedup: if the outlet is "unknown" but a file from a real outlet
      // exists for this same critic in this show's directory, skip the unknown entry.
      // This catches Show-Score shadow entries (e.g., unknown--samuel-l-leiter.json) when
      // a real outlet file exists (e.g., theater-life--samuel-l-leiter.json).
      // We check the directory (not seenKeys) because the known-outlet file may have been
      // filtered by other guards (e.g., duplicateOf).
      if (/^(unknown|unnamed)$/.test(outletKey) && !/^(unknown|unnamed)$/.test(criticKey)) {
        const criticSuffix = `--${criticKey}.json`;
        // BRO-5901: a known-outlet file that won dedup and then died at a
        // later gate (released) no longer shields; one dropped earlier (e.g.
        // duplicateOf) or not yet processed still does.
        const knownOutletFileExists = shadowShieldDecision({
          targets: files.filter(f => f !== file && f.endsWith(criticSuffix) && !(/^(unknown|unnamed)--/.test(f))),
          released: releasedFiles,
        });
        if (knownOutletFileExists) {
          console.log(`  [UNKNOWN-OUTLET DEDUP] ${showId}/${file}: critic ${criticKey} has known-outlet file in directory (skipping)`);
          logExclusion("skippedUnknownOutletDedup", showId, file, data);
          stats.skippedUnknownOutletDedup = (stats.skippedUnknownOutletDedup || 0) + 1;
          return;
        }
      }

      // Outlet-as-critic dedup: if the critic name matches the outlet name, this is likely
      // a scraper that couldn't extract the real critic name. Skip if a real named critic
      // already exists at this outlet.
      if (data.criticName) {
        const rawCritic = data.criticName.toLowerCase().trim();
        const rawOutlet = (data.outlet || '').toLowerCase().trim();
        const rawOutletId = (data.outletId || '').toLowerCase().trim();
        const displayName = (getOutletDisplayName(outletKey) || '').toLowerCase().trim();
        const isCriticSameAsOutlet = rawCritic === rawOutlet || rawCritic === rawOutletId || rawCritic === displayName || criticKey === outletKey;

        if (isCriticSameAsOutlet) {
          let namedCriticExists = false;
          for (const existingKey of seenKeys) {
            const [existingOutlet, existingCritic] = existingKey.split('|');
            if (existingOutlet === outletKey && existingCritic !== criticKey && !/^(unknown|unnamed)$/.test(existingCritic)) {
              namedCriticExists = true;
              break;
            }
          }
          if (namedCriticExists) {
            logExclusion("skippedOutletAsCriticDedup", showId, file, data);
            stats.skippedOutletAsCriticDedup = (stats.skippedOutletAsCriticDedup || 0) + 1;
            return;
          }
        }
      }

      // First-name prefix dedup: "jesse" at "nytimes" matches "jessegreen" at "nytimes"
      // This catches files like nytimes--jesse.json vs nytimes--jesse-green.json
      let prefixDuplicate = false;
      for (const existingKey of seenKeys) {
        const [existingOutlet, existingCritic] = existingKey.split('|');
        if (existingOutlet !== outletKey) continue;
        if (criticKey.length >= 3 && existingCritic.startsWith(criticKey)) {
          // Incoming is shorter name (e.g., "jesse"), existing is full name — skip incoming
          prefixDuplicate = true;
          break;
        }
        if (existingCritic.length >= 3 && criticKey.startsWith(existingCritic)) {
          // Incoming is full name (e.g., "jessegreen"), existing is shorter — keep incoming, but don't remove existing
          // The existing shorter-name entry is already in the output; this is a rare edge case.
          // For now, skip the incoming to avoid duplicates. The file-level dedup in gather-reviews.js
          // is the primary defense; this is a safety net.
          prefixDuplicate = true;
          break;
        }
      }
      if (prefixDuplicate) {
        logExclusion("skippedDuplicate", showId, file, data, { reason: "critic name prefix match" });
        stats.skippedDuplicate++;
        return;
      }

      ledger.addClaim(seenKeys, dedupKey);

      // URL dedup: same URL at same outlet under different critic names
      if (data.url) {
        // Canonicalize: lowercase host, strip fragment + tracking params, drop trailing slash.
        // Non-tracking query params are preserved (some legacy CMS outlets use them as
        // article IDs). See scripts/lib/review-guards.js canonicalizeUrlForDedup — shared
        // across rebuild / gather / SERP / llm-extractor for consistent dedup behavior.
        // Rocky Horror 2026-04-23: ?triedRedirect=true let Cote Notices ship twice.
        const normalizedUrl = canonicalizeUrlForDedup(data.url);
        // Use canonical outletId for URL dedup
        const urlOutletKey = normalizeOutletCanonical(data.outletId || data.outlet);
        const urlDedupKey = `${urlOutletKey}|${normalizedUrl}`;
        const currentCritic = (data.criticName || '').toLowerCase().trim();
        if (seenUrlsByOutlet.has(urlDedupKey)) {
          const winner = seenUrlsByOutlet.get(urlDedupKey);
          // Allow through if BOTH files have different named critics — multi-critic pages
          // (e.g., Daily Mail dual reviews, NYT multiple critics, Variety rotating reviewers).
          // Content fingerprint dedup downstream catches cases where the text is identical.
          const bothNamed = currentCritic && currentCritic !== 'unknown' &&
                            winner.critic && winner.critic !== 'unknown';
          const differentPeople = bothNamed && currentCritic !== winner.critic;
          // Fuzzy critic dedup — catch typo-variant duplicates (Isabella Biedenahrn vs
          // Biedenharn, Marilyn vs Marylin Stasio, etc.) that the strict-equality check
          // above treats as distinct critics. Audit 2026-04-24 found 18 such pairs in
          // live data. Levenshtein ≤ 2 with min-length ≥ 6 is tight enough not to
          // collapse legitimate different critics (Ben Brantley vs Charles Isherwood
          // are edit-distance >> 2).
          const fuzzySame = differentPeople && areSameCriticFuzzy(currentCritic, winner.critic);
          if (differentPeople && !fuzzySame) {
            stats.allowedMultiCriticUrl = (stats.allowedMultiCriticUrl || 0) + 1;
          } else {
            // Files are sorted scored-first, then real critic names before "unknown"
            // (compareFilesForDedupPriority, task #1406) — first wins.
            // Fuzzy-matched typo-duplicates also fall through here.
            if (fuzzySame) {
              stats.skippedFuzzyCriticDuplicate = (stats.skippedFuzzyCriticDuplicate || 0) + 1;
              console.log(`  [FUZZY-CRITIC DEDUP] ${showId}/${file}: ${data.criticName} ≈ ${winner.critic} at ${urlOutletKey} (keeping ${winner.file})`);
            }
            logExclusion("skippedDuplicateUrl", showId, file, data);
            stats.skippedDuplicateUrl = (stats.skippedDuplicateUrl || 0) + 1;
            return;
          }
        } else {
          ledger.setClaim(seenUrlsByOutlet, urlDedupKey, { file, critic: currentCritic });
        }

        // Cross-outlet URL dedup: same URL filed under different outlets (e.g., unknown + nytimes)
        // Files are sorted scored-first, then real outlet/critic names before "unknown"
        // (compareFilesForDedupPriority, task #1406) — first wins
        // Also allow through if both have different named critics (same multi-critic logic)
        if (seenUrlsGlobal.has(normalizedUrl)) {
          const globalWinner = seenUrlsGlobal.get(normalizedUrl);
          const bothNamedGlobal = currentCritic && currentCritic !== 'unknown' &&
                                  globalWinner.critic && globalWinner.critic !== 'unknown';
          const differentPeopleGlobal = bothNamedGlobal && currentCritic !== globalWinner.critic;
          // Fuzzy check mirrors the same-outlet path — typo duplicates across the
          // cross-outlet index should also collapse (rare but possible).
          const fuzzySameGlobal = differentPeopleGlobal && areSameCriticFuzzy(currentCritic, globalWinner.critic);
          if (differentPeopleGlobal && !fuzzySameGlobal) {
            stats.allowedMultiCriticUrlCrossOutlet = (stats.allowedMultiCriticUrlCrossOutlet || 0) + 1;
          } else {
            if (fuzzySameGlobal) {
              stats.skippedFuzzyCriticDuplicateCrossOutlet = (stats.skippedFuzzyCriticDuplicateCrossOutlet || 0) + 1;
            }
            logExclusion("skippedCrossOutletDuplicateUrl", showId, file, data);
            stats.skippedCrossOutletDuplicateUrl = (stats.skippedCrossOutletDuplicateUrl || 0) + 1;
            return;
          }
        } else {
          ledger.setClaim(seenUrlsGlobal, normalizedUrl, { file, critic: currentCritic });
        }
      }

      // Content fingerprint dedup: same review text at same outlet under different critic names
      // Belt-and-suspenders: catches duplicates even if duplicateTextOf flag was never set
      // Files are pre-sorted by quality (non-duplicate, verified, ensemble-scored first)
      // so first-seen is the preferred file.
      //
      // Single-author-outlet swap rule: when a fingerprint collision occurs at an outlet
      // with outlet.defaultCritic set, prefer the file whose criticName matches the default
      // critic. Defense-in-depth against cross-aggregator mis-attribution that URL dedup +
      // static CRITIC_CANONICAL_MAP miss (e.g., an outlet-registry-defaulting file beats a
      // randomly-attributed first-in file with the same text).
      if (data.fullText && data.fullText.length >= 100) {
        const fingerprint = computeContentFingerprint(data.fullText);
        if (fingerprint) {
          const outletKey2 = normalizeOutletCanonical(data.outletId || data.outlet);
          const fpKey = `${outletKey2}|${fingerprint}`;
          const outletEntry = outletRegistry.outlets[outletKey2];
          // multiAuthor=true outlets opt out of FINGERPRINT SWAP-TO-DEFAULT too —
          // see scripts/lib/critic-fill-rules.js. Otherwise a rotating-byline outlet
          // would still get its winner swapped to whichever incoming critic matches
          // the registry's defaultCritic.
          const defaultCritic = shouldFillDefaultCritic(outletEntry) ? outletEntry.defaultCritic : null;
          const defaultCriticKey = defaultCritic ? normalizeCriticCanonical(defaultCritic) : null;
          const incomingCriticKey = normalizeCriticCanonical(data.criticName || 'unknown');

          if (seenFingerprintsByOutlet.has(fpKey)) {
            const winnerRec = seenFingerprintsByOutlet.get(fpKey);
            const winnerFile = typeof winnerRec === 'string' ? winnerRec : winnerRec.file;
            const winnerCriticKey = typeof winnerRec === 'string' ? null : winnerRec.criticKey;
            // Swap-to-default: if the outlet has a defaultCritic and the incoming file's
            // critic matches it while the winner's doesn't, swap them. Incoming becomes the
            // winner; the prior winner is dropped. This is the proactive fix that the
            // existing post-hoc `detect-syndicated-duplicates.js` pass doesn't deliver.
            if (defaultCriticKey &&
                incomingCriticKey === defaultCriticKey &&
                winnerCriticKey && winnerCriticKey !== defaultCriticKey) {
              console.log(`  [FINGERPRINT SWAP-TO-DEFAULT] ${showId}/${file}: critic matches defaultCritic "${defaultCritic}" — replacing prior winner ${winnerFile}`);
              // Log the drop of the prior winner so the audit trail survives.
              logExclusion("skippedFingerprintDedupSwapped", showId, winnerFile, null, {
                reason: `swapped for ${file} (critic matches outlet.defaultCritic)`,
              });
              stats.swappedFingerprintToDefault = (stats.swappedFingerprintToDefault || 0) + 1;
              ledger.setClaim(seenFingerprintsByOutlet, fpKey, { file, criticKey: incomingCriticKey });
              // Don't `return` — let the incoming file flow through to output below.
            } else {
              console.log(`  [FINGERPRINT DEDUP] ${showId}/${file}: same text as ${winnerFile} at ${outletKey2} (keeping ${winnerFile})`);
              logExclusion("skippedFingerprintDedup", showId, file, data);
              stats.skippedFingerprintDedup = (stats.skippedFingerprintDedup || 0) + 1;
              return;
            }
          } else {
            ledger.setClaim(seenFingerprintsByOutlet, fpKey, { file, criticKey: incomingCriticKey });
          }

          // Cross-outlet fingerprint dedup: same article filed under different outlet names
          if (seenFingerprintsGlobal.has(fingerprint)) {
            const winnerRec = seenFingerprintsGlobal.get(fingerprint);
            const winnerFile = typeof winnerRec === 'string' ? winnerRec : winnerRec.file;
            console.log(`  [CROSS-OUTLET FINGERPRINT DEDUP] ${showId}/${file}: same text as ${winnerFile} (keeping ${winnerFile})`);
            logExclusion("skippedCrossOutletFingerprintDedup", showId, file, data);
            stats.skippedCrossOutletFingerprintDedup = (stats.skippedCrossOutletFingerprintDedup || 0) + 1;
            return;
          }
          ledger.setClaim(seenFingerprintsGlobal, fingerprint, { file, criticKey: incomingCriticKey });
        }
      }

      // BRO-6628 item 4: excerpt-only records (no fullText, often no url) carry no fullText
      // fingerprint and no URL to dedup on, so a byline-mangled twin (independent--bcaitlin-hornik
      // vs --caitlin-hornik, same bwwExcerpt) double-counted. Same outlet + same aggregator excerpt
      // = same review; first-seen (quality-sorted) wins.
      {
        const excerptDup = checkExcerptDuplicate(data, normalizeOutletCanonical(data.outletId || data.outlet), file, seenExcerptFingerprints, (m, k, v) => ledger.setClaim(m, k, v));
        if (excerptDup.duplicateOf) {
          console.log(`  [EXCERPT FINGERPRINT DEDUP] ${showId}/${file}: same aggregator excerpt as ${excerptDup.duplicateOf} at ${data.outletId || data.outlet} (keeping ${excerptDup.duplicateOf})`);
          logExclusion("skippedExcerptFingerprintDedup", showId, file, data);
          stats.skippedExcerptFingerprintDedup = (stats.skippedExcerptFingerprintDedup || 0) + 1;
          return;
        }
      }

      // BRO-10092: OCR modes can disagree on the byline and text prefix of
      // the same review. Compare the body within the same outlet/page.
      {
        const duplicate = checkTheatreRecordDuplicate({ ...data, showId }, outletKey, file, seenTheatreRecordPages,
          (m, k, v) => ledger.setClaim(m, k, v));
        if (duplicate.duplicateOf) {
          logExclusion('skippedTheatreRecordDuplicate', showId, file, data, { duplicateOf: duplicate.duplicateOf });
          stats.skippedTheatreRecordDuplicate = (stats.skippedTheatreRecordDuplicate || 0) + 1;
          return;
        }
      }

      // BRO-5901: this file has won every dedup check. From here on, any drop
      // (contamination, skippedNoScore, a thrown error) gives the claims back.
      ledger.arm();

      // CONTAMINATION SAFETY NET: Check fullText for tour/film signals on reviews
      // that haven't been through the LLM ensemble's Step 0 rejection check.
      // Only checks reviews with text fetched after our 2026-02-13 corpus audit
      // to avoid flooding the queue with legitimate reviews that mention tours/films.
      // The LLM ensemble already catches these for reviews it scores (v5.2+ Step 0).
      // This catches reviews that bypass the LLM (excerpt-only, pre-v5.2, unscored).
      const CONTAMINATION_AUDIT_CUTOFF = process.env.CONTAMINATION_AUDIT_CUTOFF || '2026-02-13T00:00:00Z';
      if (data.fullText && data.textFetchedAt && data.textFetchedAt > CONTAMINATION_AUDIT_CUTOFF && !data.rejectedBy && !laneOk('tourCrossMarket')) {
        const introText = data.fullText.slice(0, 600);

        // Tour detection (skip tour-stop shows where touring is expected)
        // Auto-exclude: flagged reviews are excluded from reviews.json, not just audited.
        // Override: add "allowTourSignal": true to the review-text JSON to force inclusion.
        // type:'special' shows (concert/arena engagements — see isSpecialEngagementVenue)
        // are ALSO exempt: their reviews routinely and correctly describe the production
        // itself as "touring" (Les Mis Arena Concert Spectacular @ Radio City, 2026-07-30 —
        // theatermania's review opens "This star-studded touring production..." which is
        // accurate, not contamination from a different sit-down production).
        // category:'tour' shows (national tours, BRO-4211) are the touring production,
        // so tour wording in their reviews is expected, not contamination.
        if (!data.allowTourSignal && showStatusMap[showId] !== 'tour-stop' && showById[showId]?.type !== 'special' && showById[showId]?.category !== 'tour') {
          const tourCheck = isTourReviewExcerpt(introText, tourContextForShow(showById[showId]) || { currentShowId: showId, currentShowTitle: showTitleMap[showId] });
          if (tourCheck.isTourReview) {
            // BRO-9400: a review already flagged wrongProduction is settled (and excluded); don't queue it daily.
            if (data.wrongProduction !== true) flagForHumanReview(data, 'possible-tour-fulltext',
              `Tour signal in fullText intro: ${tourCheck.signal}`);
            logExclusion("skippedTourContamination", showId, file, data);
            stats.skippedTourContamination = (stats.skippedTourContamination || 0) + 1;
            return;
          }
        }

        // Film/TV detection (2+ film/streaming keywords, 0 theater keywords)
        // Auto-exclude: separate from tour detection — allowTourSignal does NOT bypass this.
        // Override: add "allowFilmSignal": true to the review-text JSON to force inclusion.
        if (!data.allowFilmSignal) {
          const filmCheck = isFilmTvReview(introText);
          if (filmCheck.isFilmTv) {
            if (data.wrongProduction !== true) flagForHumanReview(data, 'possible-film-tv-fulltext', // BRO-9400, as tour above
              `Film/TV signals in fullText intro: ${filmCheck.signals.join(', ')}`);
            logExclusion("skippedFilmTvContamination", showId, file, data);
            stats.skippedFilmTvContamination = (stats.skippedFilmTvContamination || 0) + 1;
            return;
          }
        }
      }

      // ROUNDUP URL DETECTION: Auto-flag reviews whose URL matches known roundup patterns.
      // Roundup pages aggregate multiple outlets' ratings — they are not individual reviews.
      // Guard: skip files where isRoundupArticle was manually cleared (shouldSkipRoundupAudit).
      if (data.url && !data.isRoundupArticle && !shouldSkipRoundupAudit(data) && !laneOk('roundupUrlSwap')) {
        const roundupCheck = isRoundupUrl(data.url);
        // Quoting hosts (WOS, Playbill) aggregate OTHER outlets' critics: only the
        // host's own outletId is page-as-review; a different outletId is a review
        // SOURCED from the roundup and must stay unflagged (ship-check 2026-07-10).
        const sourcedFromQuotingRoundup = roundupCheck.isRoundup
          && isQuotingRoundupHostUrl(data.url) && !isRoundupPageAsReview(data);
        if (roundupCheck.isRoundup && !sourcedFromQuotingRoundup && !laneHolds(data, 'roundupUrlSwap')) {
          data.isRoundupArticle = true;
          data.roundupNote = roundupCheck.reason;
          stats.autoFlaggedRoundup = (stats.autoFlaggedRoundup || 0) + 1;
          // Don't return — roundup reviews can still be scored, but the flag
          // prevents them from being treated as individual outlet reviews in display
        }
      }

      // VENUE MISMATCH DETECTION: Flag when review URL mentions a venue that doesn't
      // match the show's actual venue (e.g., URL says "national-theatre" but show is WE).
      // This catches reviews of pre-transfer/try-out runs filed under the WE production.
      if (data.url && !data.wrongProduction) {
        const showObj = showsData.shows.find(s => s.id === showId);
        const showVenue = showObj && showObj.venue;
        const showCat = showCategoryMap[showId] || 'broadway';
        const venueCheck = isVenueMismatch(data.url, showVenue, showCat);
        // BRO-9400: once the model vote (settle-live-wrong-production.js) or a person's earlier ruling has answered
        // "which production" for this body, stop re-queueing it; the vote's flag, if any, excludes the review itself.
        if (venueCheck.isMismatch && !venueQuestionSettled(data)) {
          flagForHumanReview(data, 'venue-url-mismatch', venueCheck.reason);
          stats.venueMismatchFlags = (stats.venueMismatchFlags || 0) + 1;
        }
      }

      // EXCERPT CROSS-VALIDATION: If fullText is COMPLETE and long, check that
      // aggregator excerpts share distinctive words with this review. Mismatched
      // excerpts (from wrong critic) happen when aggregators show one excerpt per
      // outlet but we have multiple critics at the same outlet (e.g., 2 NYT reviews).
      // REPORT ONLY — too many false positives from truncated fullTexts to auto-null.
      if (data.fullText && data.fullText.length >= 800 &&
          data.contentTier === 'complete' && data.textStatus === 'complete') {
        const ftWords = new Set(data.fullText.toLowerCase().match(/\b[a-z]{5,}\b/g) || []);
        const excerptFields = ['dtliExcerpt', 'showScoreExcerpt']; // excerpt-subset-ok: report-only check, the two aggregators that quote one critic per outlet
        for (const field of excerptFields) {
          if (data[field] && data[field].length >= 50) {
            const exWords = (data[field].toLowerCase().match(/\b[a-z]{5,}\b/g) || []);
            if (exWords.length < 5) continue;
            const matchCount = exWords.filter(w => ftWords.has(w)).length;
            const matchRate = matchCount / exWords.length;
            // If <20% of distinctive excerpt words appear in fullText,
            // the excerpt is likely from a different critic's review
            if (matchRate < 0.20) {
              stats.excerptMismatches = (stats.excerptMismatches || 0) + 1;
              if (!stats.excerptMismatchDetails) stats.excerptMismatchDetails = [];
              stats.excerptMismatchDetails.push({
                path: `${showId}/${file}`,
                field,
                matchRate: Math.round(matchRate * 100) + '%',
                excerptSnippet: data[field].substring(0, 80)
              });
            }
          }
        }
      }

      // CHECK: Flag reviews that SHOULD have LLM scores but don't
      // These have scorable text but were never run through LLM scoring
      const scorableText = data.fullText || getExcerpts(data)[0] || '';
      const hasScorableText = scorableText.length >= 100;
      const hasLlmScore = data.llmScore && data.llmScore.score;

      if (hasScorableText && !hasLlmScore) {
        stats.unscoredWithText.push({
          path: showId + '/' + file,
          textLength: scorableText.length,
          hasThumb: !!(data.dtliThumb || data.bwwThumb)
        });
      }

      // Inject show category for market-aware scoring decisions
      data._showCategory = showCategoryMap[showId] || 'broadway';

      // Get best score - returns null if no valid score
      // BRO-6078: no rating of its own -> clamp against the same-URL twin's rating.
      // BRO-8245: also the copy the dedup above drops and carries only the URL from (dedupProof: the same predicates).
      const siblingRating = siblingRatingForClamp(file, data, allJsonFiles, _loadDupCycleSibling, canonicalizeUrlForDedup, detectBandFromReviewFile, areSameCriticFuzzy,
        { outletKey: normalizeOutletCanonical, isPlaceholderByline: isPlaceholderBylineFor, sameText: textsShareVerbatimPassage, namedMinCoverage: SAME_ARTICLE_MIN_COVERAGE,
          excluded: isExclusionFlagged, urlOwnedByOutlet: (outlet, u) => outletOwnsUrlDomain(normalizeOutletCanonical(outlet), u) });
      const scoreResult = getBestScore(data, siblingRating);

      if (scoreResult === null) {
        // Skip this review - no valid score. This used to be the one
        // exclusion path with zero audit trail (task #838 / BRO-925): every
        // OTHER skip in this loop calls logExclusion, this one only
        // incremented a counter — the Fear of 13 opening night (5 scored
        // reviews silently dropped) took ~30 min/file to debug via a manual
        // REBUILD_VERBOSE=1 rerun because nothing on disk said why.
        //
        // Surface-level signals only (no re-derivation of getBestScore's
        // ~15-branch priority chain — that logic lives in the critical-tier
        // scripts/lib/rebuild-helpers.js and this is deliberately just a
        // read of fields already on `data`) — enough to distinguish "no
        // scoring input existed" from "a single-model LLM score was
        // blocked pending ensemble" without a manual REBUILD_VERBOSE rerun.
        if (!data._urlChangedClear) unscoredFiles.add(file); // url-wipe-hold puts such a row back below
        logExclusion("skippedNoScore", showId, file, data, {
          hasOriginalScore: !!data.originalScore,
          hasAggregatorStars: !!data.aggregatorStars,
          hasLlmScore: !!(data.llmScore && data.llmScore.score),
          llmConfidence: (data.llmScore && data.llmScore.confidence) || undefined,
          hasEnsemble: !!data.ensembleData,
          hasAssignedScore: !!data.assignedScore,
          hasBucket: !!data.bucket,
          hasThumb: !!(data.dtliThumb || data.bwwThumb || data.thumb),
          scoreStatus: data.scoreStatus || undefined,
        });
        stats.skippedNoScore++;
        stats.byShow[showId].skipped++;
        skippedReviews.push({
          showId,
          file,
          outlet: data.outlet,
          critic: data.criticName
        });
        return;
      }

      const { score, source } = scoreResult;
      stats.scoreSources[source] = (stats.scoreSources[source] || 0) + 1;

      // BRO-4770: a hand override (P0b) that sits outside its critic's own star
      // band is usually a partial-read mistake (slam-frank Culture Sauce).
      // Warn only: the override still wins, the score is untouched.
      if (source === 'human-review') {
        const outside = humanScoreOutsideStarBand(data, score);
        if (outside) {
          stats.humanOverrideOutsideStarBand = (stats.humanOverrideOutsideStarBand || 0) + 1;
          humanOverridesOutsideBand.push(`${showId}/${file} humanReviewScore=${score} vs ${outside.starsRaw} (band ${outside.floor}-${outside.ceiling})`);
        }
      }

      // Warn if file's showId disagrees with directory (data integrity issue)
      if (data.showId && data.showId !== showId) {
        console.log(`  [SHOW-ID MISMATCH] ${showId}/${file}: file claims showId=${data.showId} — using directory showId`);
        stats.showIdMismatches = (stats.showIdMismatches || 0) + 1;
      }

      // Build review object — normalize outletId to canonical form
      // ALWAYS use directory showId — file's showId field is unreliable (can be stale from cross-production flagging)
      const canonicalOutletId = normalizeOutletCanonical(data.outletId || data.outlet);
      const originalRating = displayedOriginalRating(source, data);
      const ensembleVerdict = verdictAppliesToSource(source)
        ? constrainStarVerdict(parseVerdictTierId(data.ensembleData?.modelAgreement), ratingForVerdict(data, originalRating)) : null;
      const review = {
        showId,
        outletId: canonicalOutletId,
        outlet: (getOutletDisplayName(canonicalOutletId) || data.outlet || data.outletId || 'Unknown').replace(/\s{2,}/g, ' '),
        assignedScore: score,
        scoreSource: source,
        // S6-T6: both aggregator thumbs disagree with the v6 verdict by two
        // buckets — the verdict ships, and the adjudication queue (reason
        // 'both-thumbs-disagree-with-llm' in needs-human-review.json) gets it.
        ...(scoreResult.needsAdjudication ? { needsAdjudication: true } : {}),
        bucket: scoreToBucket(score),
        thumb: scoreToThumb(score),
        // Normalize URL-as-critic-name (scraper captured the byline href, not
        // the text — e.g. "https://www.nytimes.com/by/laura-collins-hughes").
        // Derives a clean name from the slug, or null when unresolvable.
        // Byline recovery (card #190): when this file scored as "Unknown", prefer
        // the real name a same-URL sibling carries (recoveredNameByFile, built
        // above from ALL siblings including excluded ones). Display-only — never
        // written back to the source JSON file.
        //
        // S7-T2 (2026 data audit): the resolved byline then goes through
        // displayCriticName() — the ONE call site for the critic string the
        // site (src/lib/data-reviews.ts) and the mobile JSON
        // (generate-mobile-show-details.js) show. It canonicalizes typo
        // variants (critic-name-fixes.json, CRITIC_ALIASES) and returns null
        // for a byline that is not a person ("Archive", "Unknown", an outlet's
        // own name, "Written by"), so no consumer keeps a name map of its own
        // and no placeholder gets a critic page. tests/unit/
        // rebuild-display-critic-name-call-site.test.mjs pins this as the only
        // call in the file.
        criticName: (() => {
          // BRO-9049: a placeholder byline ("Editorial Staff") on a file whose slug names a registry-attested critic.
          // A same-URL sibling's name wins; the filename prefix must be this outlet; and the name must not collide
          // with another live review at the same outlet (post-processing collapses (show, outlet, critic) twins).
          let slugName = recoveredNameByFile.get(file) ? null
            : nameFromPlaceholderSlug(file, data.criticName, data.outlet, canonicalOutletId, registryAttestsCriticAtOutlet);
          if (slugName) {
            const prefix = file.slice(0, file.indexOf('--'));
            const fold = (n) => String(n || '').trim().toLowerCase();
            const myUrl = canonicalReviewUrl(data.url);
            if (prefix !== canonicalOutletId && normalizeOutletCanonical(prefix) !== canonicalOutletId) slugName = null;
            else if (bylineRecoveryRecords.some((r) => r.file !== file && !r.flagged && r.outletId === canonicalOutletId &&
              fold(r.criticName) === fold(slugName) && canonicalReviewUrl(r.url) !== myUrl)) slugName = null;
          }
          const resolved = slugName
            ? { name: slugName, recovered: true, fromSlug: true }
            : resolveCriticName(normalizeCriticName(data.criticName), recoveredNameByFile.get(file));
          if (resolved.fromSlug) {
            stats.bylineRecoveredFromSlug = (stats.bylineRecoveredFromSlug || 0) + 1;
          } else if (resolved.recovered) {
            stats.bylineRecoveredFromSibling = (stats.bylineRecoveredFromSibling || 0) + 1;
          }
          const registryEntry = outletRegistry.outlets[canonicalOutletId];
          const display = displayCriticName(
            resolved.name,
            getOutletDisplayName(canonicalOutletId) || data.outlet || null,
            registryEntry ? { id: canonicalOutletId, ...registryEntry } : undefined
          );
          if (display === null && resolved.name && !/^unknown$/i.test(resolved.name)) {
            stats.placeholderCriticDropped = (stats.placeholderCriticDropped || 0) + 1;
          }
          return display;
        })(),
        // BRO-3366: a winner with no URL inherits its duplicateOf loser's URL.
        // BRO-7841: an outlet-pulled review (url 404s) keeps its text and score but publishes no link.
        url: require('./lib/review-url-dead').publishedUrl(data, inheritUrlFromDuplicateLosers(file, data, allJsonFiles, _loadDupCycleSibling)),
        publishDate: normalizePublishDate(data.publishDate, { timeZone: showTimeZoneMap[showId], url: data.url }) || (() => {
          // Backfill when source file has no publishDate (BRO-4252: article-id URL digits lose to a later text date)
          const urlDate = resolveBackfillPublishDate(data);
          if (urlDate && urlDate.date) {
            if (urlDate.source === 'text-over-url-compact') stats.textDateBackfills = (stats.textDateBackfills || 0) + 1;
            else stats.urlDateBackfills = (stats.urlDateBackfills || 0) + 1;
            // Validate: if extracted date year is before show opens, log warning
            if (showDateMap[showId]) {
              const showYear = showDateMap[showId].getFullYear();
              const extractedYear = parseInt(urlDate.date.substring(0, 4));
              if (extractedYear < showYear - 1) {
                console.log(`  [URL-DATE SUSPECT] ${showId}/${file}: ${urlDate.source === 'text-over-url-compact' ? 'text' : 'URL'} date ${urlDate.date} is before show opens ${showYear} (${urlDate.source})`);
                if (!stats.urlDateSuspect) stats.urlDateSuspect = [];
                stats.urlDateSuspect.push({ showId, file, urlDate: urlDate.date, showYear, source: urlDate.source });
              }
            }
            return urlDate.date;
          }
          // NO opening-date fallback — see memory/feedback_no_opening_date_fallback.md
          // Stamping the show's opening date on undated reviews would mask wrong-production
          // issues (e.g., a tour review would look like a legitimate Broadway review).
          // Honest state: leave undated if no verifiable source found.
          return null;
        })(),
        // The critic's rating, only when it drove or anchored the score (never when it wasn't used for scoring).
        originalRating: displayedOriginalRating(source, data),
        pullQuote: finalizePullQuote(data, showTitleMap[showId], showStatusMap[showId], { settled: true, score }),
        dtliThumb: data.dtliThumb || null,
        bwwThumb: data.bwwThumb || null,
        contentTier: data.contentTier || 'none',
        // BRO-6369: surface the human cross-market approval so validate-data's reverse check agrees with the rebuild guard.
        ...(data.allowCrossMarket === true ? { allowCrossMarket: true } : {}),
        // Ensemble scoring metadata (for confidence analysis + auditing)
        ...(data.ensembleData ? {
          scoreDelta: data.ensembleData.scoreDelta || 0,
          modelAgreement: data.ensembleData.modelAgreement || null,
          // BRO-6686: the critic's verdict (ensemble majority bucket) for the breakdown bar; only where the score is the ensemble's (stars, adjudicated and human scores keep their band).
          ...(ensembleVerdict ? { verdict: ensembleVerdict } : {}),
          needsReview: data.ensembleData.needsReview || false,
          // Emergency flag: 1-of-N models succeeded — excluded from compositeScore by engine.ts
          ...(data.ensembleData.singleModelEmergency ? { singleModelEmergency: true } : {}),
        } : {}),
        ...(data.llmScore ? {
          scoreConfidence: data.llmScore.confidence || null,
        } : {}),
        // BRO-4806: a lane review scored from a paywalled aggregator thumb/stars carries scoreConfidence:'low' on its
        // file (trust-model buildLaneReview). Keep it on the row: low wins over any llmScore confidence, and it is
        // never promoted. Ordinary reviews are untouched.
        ...(laneOk('scraperGarbage') && data.scoreConfidence === 'low' ? { scoreConfidence: 'low' } : {}),
        // BRO-6623: keep how the lane found this review (aggregator roundup vs outlet index). The lane never writes
        // dtliThumb/bwwThumb, so broadcast-readiness.js reads this as the Broadway aggregator signal after a rebuild.
        ...((src) => (src ? { laneSource: src } : {}))(laneRowSource(data, showById[showId] || {}))
      };

      // Sanitize display fields: decode HTML entities in outlet, pullQuote
      // (criticName is already display-clean — displayCriticName() decodes).
      if (review.outlet) review.outlet = decodeHtmlEntities(review.outlet);
      if (review.pullQuote) review.pullQuote = decodeHtmlEntities(review.pullQuote);

      // Critic's Pick is NYT-specific — only set when the review's URL is in
      // data/nyt-critics-picks.json (scraped from the NYT spotlight page).
      // Any non-NYT outlet carrying designation='Critics_Pick' is categorically
      // wrong (e.g. nyt-theater blog, newyorker) and gets cleared too.
      //
      // The previous regex-based auto-detection matched NYT site chrome (the
      // 'criticsPick' CSS class on every review page), producing ~10% false
      // positives — Fear of 13 / Helen Shaw 2026-04-15 was flagged despite not
      // being a pick. See memory/feedback_nyt_critics_pick_source.md.
      const isNytOutlet = review.outletId === 'nytimes' || (data.outletId || '').startsWith('nytimes');
      const desiredDesignation = (() => {
        if (isNytOutlet) {
          const pickUrl = review.url || data.url;
          return pickUrl && hotInputs.isNytCriticsPick(canonicalPickUrl(pickUrl)) ? 'Critics_Pick' : null;
        }
        // Non-NYT: clear Critics_Pick (FP from a legacy path); preserve anything else.
        if (data.designation === 'Critics_Pick') return null;
        return data.designation || null;
      })();
      review.designation = desiredDesignation;
      if ((data.designation || null) !== desiredDesignation) {
        try {
          const sourceData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          sourceData.designation = desiredDesignation;
          safeWriteReview(filePath, sourceData, { force: true });
        } catch (e) { /* read-only in CI */ }
      }

      // Outlet id vs URL host advisory (audit S7-T6, BRO-4204). The outlet id
      // comes from the aggregator's label, not the URL host, so a Time Out
      // review can be filed as NYT (every-brilliant-thing-2026 / Feldman).
      // Audit-only: the row gets outletHostMismatch:true and one advisory
      // line; nothing is excluded here (the scoped exclusion for
      // submit-review-form ingest stays explainOutletDomainMismatch above).
      // Wire services, newspapers.com / web.archive.org provenance and
      // dual-hosted brands (timeout.com serves timeout AND timeout-london)
      // are exempt inside the classifier. Live corpus 2026-09-28: 44 rows,
      // 29 with differing tiers, 0 on aggregator hosts.
      const hostMismatch = classifyOutletHostMismatch({ outletId: review.outletId, url: review.url }, outletRegistry);
      if (hostMismatch.mismatch) {
        review.outletHostMismatch = true;
        stats.outletHostMismatch = (stats.outletHostMismatch || 0) + 1;
        if (hostMismatch.tiersDiffer) stats.outletHostMismatchTierDiffers = (stats.outletHostMismatchTierDiffers || 0) + 1;
        console.log(`  [OUTLET-HOST-MISMATCH] ${showId}/${file}: outletId "${review.outletId}" (T${hostMismatch.outletTier}) but URL host ${hostMismatch.host} belongs to "${hostMismatch.hostOutletId}" (T${hostMismatch.hostOutletTier})${hostMismatch.tiersDiffer ? ' — tiers differ' : ''}`);
      }

      allReviews.push(review);
      reviewSourceFile.set(review, file);
      emittedFiles.add(file);
      emittedCritics.set(file, review.criticName);
      ledger.commit();
      if (!/^(unknown|unnamed)$/.test(criticKey)) {
        if (!keptNamedByOutlet.has(outletKey)) keptNamedByOutlet.set(outletKey, []);
        keptNamedByOutlet.get(outletKey).push({ review, fullText: data.fullText, file });
      }
      stats.byShow[showId].reviews++;
      stats.totalReviews++;

    } catch (e) {
      if (e instanceof SyntaxError) {
        console.error(`  [CORRUPTED] ${showId}/${file}: invalid JSON — ${e.message}`);
        logExclusion("skippedCorrupted", showId, file, null, { reason: "invalid JSON", error: e.message.substring(0, 200) });
        stats.skippedCorrupted = (stats.skippedCorrupted || 0) + 1;
        if (!stats.corruptedFiles) stats.corruptedFiles = [];
        stats.corruptedFiles.push(`${showId}/${file}`);
      } else {
        // Task #1846: this branch used to drop the file with NO logExclusion
        // call — an uncaught runtime exception anywhere in the per-file
        // processing above (a TypeError from an unexpected field shape, etc.)
        // silently excluded a fully-valid, fully-scored review with no
        // audit-trail reason at all ("not-logged" in review-count-match's
        // exclusion index, which can only report reasons that were logged).
        console.error(`  Error processing ${file}: ${e.message}`);
        logExclusion("skippedProcessingError", showId, file, null, { error: e.message.substring(0, 200) });
        stats.skippedProcessingError = (stats.skippedProcessingError || 0) + 1;
      }
    } finally {
      const undone = ledger.rollback();
      if (undone !== null) {
        releasedFiles.add(file);
        stats.dedupClaimsReleased = (stats.dedupClaimsReleased || 0) + 1;
        if (undone > 0) console.log(`  [DEDUP RELEASE] ${showId}/${file}: won dedup but was dropped later; ${undone} claim(s) released for the next copy`);
      }
    }
  });
};
showDirs.forEach(showId => rowCache.processShow(showId, rowCacheSig.get(showId), {
  run: () => processShowBody(showId),
  shared: rowCacheShared,
  setShared: setRowCacheShared,
  allReviews,
  onRow: (r, file) => { if (file) reviewSourceFile.set(r, file); },
  fp: fpRecorder,
}));
if (rowCache.enabled) {
  // A show whose files a pre-pass rewrote this run was hashed after the rewrite, but the indexes built before
  // the pre-passes saw the old bytes; it and its linked shows are saved next run instead.
  const unsafe = new Set();
  for (const id of rowCacheTracker.writtenShows) { unsafe.add(id); for (const l of rowCacheLinks.get(id) || []) unsafe.add(l); }
  const dropped = rowCache.drop(unsafe);
  // BRO-8543 (P2): this writes the cache file before the regression guards below. That is safe: entries are
  // input-signed, so a run a guard later fails leaves a cache that is still correct for its inputs, and
  // rebuild-fast.yml only uploads it ('Save row cache' needs steps.rebuild.outcome == 'success', pinned by
  // tests/unit/rebuild-fast-row-cache-wiring.test.mjs).
  if (rowCache.save(rowCacheGlobalKey)) console.log(`  [row-cache] ${rowCache.summary()}${dropped ? `; ${dropped} show(s) not saved (files rewritten this run)` : ''}`);
  // rebuild-fast.yml: show the hit/miss (and why) on the run page, not only in the log.
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Row cache: ${rowCache.summary()}\n\n`); } catch { /* summary is optional */ }
  }
  // BRO-7766: a data file discarding the whole cache went unnoticed for a week (replayed on 10 of 60 runs).
  // Advisory annotation only; the fix for a file named here is a per-show lookup (critic-registry-reads).
  const dataMiss = rowCache.discardedByData();
  if (dataMiss.length && process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::warning title=Row cache discarded by a data file (BRO-7766)::${dataMiss.join(', ')} changed since the cache was saved, so every show was rebuilt. If this repeats, route its in-loop reads through a per-show lookup (scripts/lib/critic-registry-reads.js defineLookup + readUntracked).`);
  }
}
console.log(`[timing] pre-passes ${((loopStartedAt - rebuildStartedAt) / 1000).toFixed(1)}s, show loop ${((Date.now() - loopStartedAt) / 1000).toFixed(1)}s (replayed ${rowCache.counts.replayed}, rebuilt ${rowCache.counts.rebuilt})`);
// A --show= run sees one show's reviews; saving would prune the memo to that subset. So would a run that replayed
// shows from the row cache (their fingerprints were never asked for).
if (!SHOW_FILTER && rowCache.counts.replayed === 0 && fpMemo.save()) console.log(`  [fp-memo] cross-show fingerprints: ${fpMemo.stats.hits} reused, ${fpMemo.stats.misses} computed (${fpMemo.cachePath})`);

// BRO-925: flush every show's buffered exclusions (populated by logExclusion
// above) to its own data/audit/rebuild-exclusions-{showId}.json. Runs before
// the --show= diagnostic early-exit below so a scoped run gets its file too;
// writeShowExclusionsFile no-ops (returns null) for shows with zero
// exclusions, so a full rebuild only creates files for shows worth looking at.
for (const [excludedShowId, showStats] of Object.entries(stats.byShow)) {
  if (showStats.exclusions && showStats.exclusions.length > 0) {
    writeShowExclusionsFile(excludedShowId, showStats.exclusions);
  }
}

// BRO-4919: rows added from here on (inherited, lease carry-over, lane floor, url-wipe hold, hand rows)
// never went through the per-file loop, so they get its early and other-production-url gates here.
const { screenPostLoopRows, OTHER_PRODUCTION_STAT_KEY } = require('./lib/post-loop-row-guard');
function screenRows(rows) {
  return screenPostLoopRows(rows, {
    showById,
    canonicalizeUrl: (u) => canonicalizeUrlForDedup(u) || u,
    urlGuardApplies: (sid) => preOpeningPassScope(showDateMap[sid], showLongRunWE.has(sid)).guards,
    loadRecords: (sid) => {
      const dir = path.join(reviewTextsDir, sid);
      if (!fs.existsSync(dir)) return [];
      const records = [];
      for (const f of fs.readdirSync(dir).filter(x => isReviewTextFile(x))) {
        try { records.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* unreadable file: no clear to read */ }
      }
      return records;
    },
  });
}
function admitPostLoopRows(rows, label) {
  const { kept, refused } = screenRows(rows);
  for (const { row, statKey, detail } of refused) {
    console.log(`  [POST-LOOP GATE] ${label}: not adding ${row.showId} ${row.outletId} (${row.criticName || 'unknown'}): ${detail} | ${row.url}`);
    // Literal key so the reason-class and scoring-delta site checks see it; the early gates reuse the loop's keys.
    if (statKey === OTHER_PRODUCTION_STAT_KEY) logExclusion("skippedPostLoopOtherProductionUrl", row.showId, '-', row, { addedBy: label, detail });
    else logExclusion(statKey, row.showId, '-', row, { addedBy: label, detail });
    stats[statKey] = (stats[statKey] || 0) + 1;
  }
  // The per-show audit files were flushed above, so re-flush the shows refused here.
  for (const sid of new Set(refused.map(x => x.row.showId))) {
    const showStats = stats.byShow[sid];
    if (showStats && showStats.exclusions && showStats.exclusions.length > 0) writeShowExclusionsFile(sid, showStats.exclusions);
  }
  return { kept, refused: refused.map(x => x.row) };
}

// BRO-4759: a returning production declares its earlier run on priorRuns. When that
// earlier run has its own show entry, carry its in-window reviews onto this entry —
// the majors reviewed the first run and do not re-review a return, so without this the
// returning entry scores on a handful of minor outlets. Runs before the dedup passes
// and the --show= exit below so both see the inherited reviews.
{
  const leasedReviews = leasedShowIds.size && !SHOW_FILTER && fs.existsSync(reviewsJsonPath)
    ? (JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8')).reviews || []).filter(r => leasedShowIds.has(r.showId))
    : [];
  const { inherited, links } = inheritPriorRunReviews(allReviews, showsData.shows, {
    canonicalizeUrl: canonicalizeUrlForDedup,
    // A leased row the carry-over below will refuse must not reach a returning entry by inheritance.
    leasedReviews: screenRows(leasedReviews).kept,
  });
  const admitted = admitPostLoopRows(inherited, 'prior-run inherit').kept;
  for (const r of admitted) allReviews.push(r);
  stats.priorRunInherited = admitted.length;
  for (const l of links) {
    console.log(`  [PRIOR-RUN INHERIT] ${l.newerId} <- ${l.olderId}: ${l.count} review(s)`);
  }
}

if (leasedShowIds.size && !SHOW_FILTER && fs.existsSync(reviewsJsonPath)) {
  const { kept: carried } = admitPostLoopRows((JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8')).reviews || []).filter(r => leasedShowIds.has(r.showId)), 'lease carry-over');
  // BRO-8679: a lane copy whose original is among the carried rows is not carried (the Opening Night Express and poller
  // rebuilds write lane rows through here; the lane's merge refuses the same copy at write time).
  const { presentPrimaryOf } = require('./lib/opening-night-lane/lane-copy-guard');
  const showRecordOf = new Map((showsData.shows || []).map(s => [s.id, s]));
  let carriedCopies = 0;
  for (const r of carried) {
    const p = presentPrimaryOf(r, [...carried, ...allReviews.filter(x => x.showId === r.showId)], { show: showRecordOf.get(r.showId) }); // any carried row: the rebuild drops a copy beside its original anyway, and a rebuilt lane row has lost its provenance block
    if (p) { carriedCopies++; console.log(`  [LEASE CARRY-OVER] dropped syndicated copy ${r.showId} ${r.outletId} (${r.criticName}): original ${p} is present`); continue; }
    allReviews.push(r);
  }
  console.log(`  [LEASE CARRY-OVER] ${carried.length - carriedCopies} existing review row(s) kept for leased show(s)`);
}

// BRO-7646: lane rows whose texts have not reached review-texts are kept even when this job never
// synced the lease file (fetch-guardian-reviews wiped 20 Fantasticks press-night rows this way).
if (!SHOW_FILTER && fs.existsSync(reviewsJsonPath)) {
  const { laneRowsToKeep } = require('./lib/opening-night-lane/lane-row-floor');
  const existing = JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8'));
  const floorRows = laneRowsToKeep(Array.isArray(existing) ? existing : (existing.reviews || []), allReviews, {
    shows: showsData.shows,
    leasedShowIds,
    canonicalUrl: (u) => canonicalizeUrlForDedup(u) || u,
    textFiles: (showId) => {
      const dir = path.join(reviewTextsDir, showId);
      if (!fs.existsSync(dir)) return [];
      const files = [];
      for (const f of fs.readdirSync(dir).filter(x => isReviewTextFile(x))) {
        try { const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (d) files.push({ url: d.url, outletId: d.outletId }); } catch { /* unreadable file: not a text for any review */ }
      }
      return files;
    },
  });
  const { kept } = admitPostLoopRows(floorRows, 'lane row floor');
  // BRO-8679: same invariant as the lease carry-over: a kept lane copy never sits beside its original.
  const { presentPrimaryOf: floorPrimaryOf } = require('./lib/opening-night-lane/lane-copy-guard');
  const floorShow = new Map((showsData.shows || []).map(s => [s.id, s]));
  for (let i = kept.length - 1; i >= 0; i--) {
    const p = floorPrimaryOf(kept[i], [...allReviews, ...kept], { show: floorShow.get(kept[i].showId) });
    if (p) { console.log(`  [LANE ROW FLOOR] dropped syndicated copy ${kept[i].showId} ${kept[i].outletId} (${kept[i].criticName}): original ${p} is present`); kept.splice(i, 1); }
  }
  for (const r of kept) allReviews.push(r);
  if (kept.length) console.log(`  [LANE ROW FLOOR] ${kept.length} lane review row(s) kept, texts not in review-texts yet: ${[...new Set(kept.map(r => r.showId))].join(', ')}`);
}

// BRO-4954: one review per outlet on a returning show, newest wins. An outlet that
// reviewed the return drops its earlier-run review(s), carried or filed here. Runs
// after the lease carry-over: a leased show's own folder is skipped above, so its
// current-run rows only arrive with the carry-over and must be present to supersede
// the rows just re-inherited. Rows filed on this show get a logged exclusion
// (priorRunSuperseded) so review-count-match does not read them as silent drops.
{
  const superseded = supersededPriorRunReviews(allReviews, showsData.shows);
  if (superseded.size) {
    const perShow = {};
    for (let i = allReviews.length - 1; i >= 0; i--) {
      const r = allReviews[i];
      if (!superseded.has(r)) continue;
      allReviews.splice(i, 1);
      perShow[r.showId] = (perShow[r.showId] || 0) + 1;
      const file = reviewSourceFile.get(r);
      if (file) logExclusion('priorRunSuperseded', r.showId, file, r);
    }
    for (const [sid, n] of Object.entries(perShow)) {
      console.log(`  [PRIOR-RUN SUPERSEDED] ${sid}: ${n} earlier-run review(s) replaced by the same outlet's review of this run`);
      // The per-show exclusions file was flushed above; rewrite it with these rows.
      const showStats = stats.byShow[sid];
      if (showStats && showStats.exclusions && showStats.exclusions.length > 0) {
        writeShowExclusionsFile(sid, showStats.exclusions);
      }
    }
  }
  stats.priorRunSuperseded = superseded.size;
}

if (SHOW_FILTER) {
  // Diagnostic mode: print what would be included/excluded and exit BEFORE
  // any AGGREGATE write (reviews.json, deploy watermark, outlet registry,
  // etc.) — this must never truncate the real multi-show reviews.json down
  // to one show. The target show's own review-text files may still have
  // been normalized above (stale-filename rename/merge, CV promotion) —
  // that's not new here, it's the same side effect a full rebuild always has.
  const built = allReviews.filter(r => r.showId === SHOW_FILTER).length;
  console.log(`\n--show=${SHOW_FILTER}: ${built} review(s) would be included (diagnostic mode — no reviews.json/aggregate write).`);
  process.exit(0);
}

// Sort reviews by showId, then outlet
allReviews.sort((a, b) => {
  if (a.showId !== b.showId) return a.showId.localeCompare(b.showId);
  return (a.outlet || '').localeCompare(b.outlet || '');
});

// BRO-7304: URL-WIPE HOLD. A canonical URL move clears a file's text and score until it is
// re-collected and re-scored; carry the previously-live row across that gap instead of
// dropping it from the site. Logic + conditions: scripts/lib/url-wipe-hold.js.
if (fs.existsSync(reviewsJsonPath) && process.env.URL_WIPE_HOLD_DISABLED !== 'true') {
  try {
    const { findUrlWipeHolds } = require('./lib/url-wipe-hold');
    const prevRows = JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8')).reviews || [];
    const { held: holdable, heldDetails: holdableDetails, skipped } = findUrlWipeHolds({
      previousRows: prevRows,
      newRows: allReviews,
      reviewTextsDir,
      skipShowIds: leasedShowIds,
      validShowIds,
      // Hold only files whose sole build-time exclusion was skippedNoScore (the wipe).
      onlyNoScoreExcluded: (sid, f) => {
        const ex = (stats.byShow[sid] && stats.byShow[sid].exclusions || []).filter(e => path.basename(String(e.file)) === f);
        return ex.length > 0 && ex.every(e => e.reason === 'skippedNoScore');
      },
    });
    const { kept: held } = admitPostLoopRows(holdable, 'url-wipe hold');
    const heldDetails = holdableDetails.filter((_, i) => held.includes(holdable[i])); // one detail per holdable row, same order
    const soon = heldDetails.filter(d => d.expiringSoon);
    if (soon.length) console.warn(`  ::warning::[URL-WIPE HOLD] ${soon.length} held review(s) expire within 24h and are still unscored; they will leave the site (${soon.slice(0, 5).map(d => d.showId + '/' + d.outletId).join(', ')})`);
    if (held.length) {
      for (const r of held) allReviews.push(r);
      allReviews.sort((a, b) => (a.showId !== b.showId ? a.showId.localeCompare(b.showId) : (a.outlet || '').localeCompare(b.outlet || '')));
      console.log(`  [URL-WIPE HOLD] ${held.length} live review(s) carried across a URL-move gap (awaiting re-collect/re-score)`);
      for (const d of heldDetails.slice(0, 10)) console.log(`    ${d.showId} / ${d.outletId} (${d.criticName || '-'}) score ${d.assignedScore}`);
    }
    stats.urlWipeHeld = held.length;
    // Write the audit only when something is held (or a prior file must be zeroed),
    // so idle rebuilds do not produce a diff each run.
    const auditFile = path.join(path.dirname(reviewsJsonPath), 'audit', 'rebuild-url-wipe-holds.json');
    let priorHeld = 0;
    try { priorHeld = JSON.parse(fs.readFileSync(auditFile, 'utf8')).heldCount || 0; } catch { /* none */ }
    if (held.length || priorHeld) {
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      fs.writeFileSync(auditFile, JSON.stringify({
        generatedAt: new Date().toISOString(),
        heldCount: held.length,
        held: heldDetails,
        notHeld: Object.fromEntries(skipped),
      }, null, 2));
    }
  } catch (e) {
    console.warn(`  [URL-WIPE HOLD] skipped: ${e.message}`);
  }
}

// ========================================
// 3B: SCORE-DRIFT GUARD
// ========================================
// Compare new scores against current reviews.json to detect silent cascading changes.
const DRIFT_THRESHOLD = 20; // Max reviews that can shift >10 points before warning
const DRIFT_POINT_THRESHOLD = 10; // Score difference to count as "drift"

let driftReport = null;
if (fs.existsSync(reviewsJsonPath)) {
  try {
    const currentData = JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8'));
    const currentReviews = currentData.reviews || [];

    // Build lookup: showId+outlet+critic → score
    const currentScoreMap = new Map();
    for (const r of currentReviews) {
      const key = `${r.showId}|${(r.outlet || '').toLowerCase()}|${(r.criticName || '').toLowerCase()}`;
      currentScoreMap.set(key, r.assignedScore);
    }

    // Find drifted reviews
    const driftedReviews = [];
    for (const r of allReviews) {
      const key = `${r.showId}|${(r.outlet || '').toLowerCase()}|${(r.criticName || '').toLowerCase()}`;
      const oldScore = currentScoreMap.get(key);
      if (oldScore !== undefined) {
        const delta = Math.abs(r.assignedScore - oldScore);
        if (delta > DRIFT_POINT_THRESHOLD) {
          driftedReviews.push({
            showId: r.showId,
            outlet: r.outlet,
            critic: r.criticName,
            oldScore,
            newScore: r.assignedScore,
            delta
          });
        }
      }
    }

    if (driftedReviews.length > 0) {
      driftReport = {
        timestamp: new Date().toISOString(),
        totalDrifted: driftedReviews.length,
        threshold: DRIFT_THRESHOLD,
        reviews: driftedReviews.sort((a, b) => b.delta - a.delta)
      };

      // Write drift report
      const auditDir = path.join(__dirname, '../data/audit');
      if (!fs.existsSync(auditDir)) {
        fs.mkdirSync(auditDir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(auditDir, 'rebuild-score-drift.json'),
        JSON.stringify(driftReport, null, 2) + '\n'
      );

      console.log(`\n⚠️  SCORE DRIFT: ${driftedReviews.length} reviews shifted by >${DRIFT_POINT_THRESHOLD} points`);
      driftedReviews.slice(0, 10).forEach(d => {
        console.log(`  ${d.showId}: ${d.outlet} (${d.critic}) ${d.oldScore}→${d.newScore} (Δ${d.delta})`);
      });
      if (driftedReviews.length > 10) {
        console.log(`  ...and ${driftedReviews.length - 10} more`);
      }

      // Non-blocking — analyze-rebuild-drops.js sends qualitative alert email.
      if (driftedReviews.length > DRIFT_THRESHOLD) {
        console.log(`  ⚠️  Exceeds threshold (${DRIFT_THRESHOLD}). analyze-rebuild-drops.js will send an alert email.`);
      }
      console.log(`\n  📋 ACTION: This guard is NON-BLOCKING — the rebuild will continue.`);
      console.log(`     If drift is from opening night corrections: this is expected, no action needed.`);
      console.log(`     If unexpected: check data/audit/rebuild-score-drift.json for details.`);
      console.log(`     To fix wrong scores: set humanReviewScore on the source file (the only field rebuild respects).`);
    }

    // ========================================
    // 3B-ii: PER-SHOW REVIEW COUNT REGRESSION GATE
    // ========================================
    // If any show loses >2 scored reviews in a rebuild, something is wrong.
    // In CI: abort to prevent data corruption from reaching production.
    const REGRESSION_DROP_THRESHOLD = 2; // max reviews a single show can lose
    const REGRESSION_MAX_SHOWS = 5;      // max shows that can regress before hard abort

    const oldCountByShow = new Map();
    for (const r of currentReviews) {
      oldCountByShow.set(r.showId, (oldCountByShow.get(r.showId) || 0) + 1);
    }
    const newCountByShow = new Map();
    for (const r of allReviews) {
      newCountByShow.set(r.showId, (newCountByShow.get(r.showId) || 0) + 1);
    }

    const regressions = [];
    const explainedByFlagging = new Set(); // Shows where drop is explained by audit flags
    for (const [showId, oldCount] of oldCountByShow) {
      const newCount = newCountByShow.get(showId) || 0;
      const dropped = oldCount - newCount;
      if (dropped > REGRESSION_DROP_THRESHOLD) {
        // Count scored files on disk, separating unflagged from flagged.
        // Flagged files were excluded by audit steps (wrongProduction, wrongShow, etc.)
        // and their removal is intentional data cleanup, not corruption.
        // Also count files that inline guards would exclude (cross-market, pre-opening date)
        // even if the guard's fs.writeFileSync failed silently in CI (read-only checkout).
        const showDir = path.join(reviewTextsDir, showId);
        let scoredUnflagged = 0;
        let scoredFlagged = 0;
        let inlineGuardWouldExclude = 0;
        const sCat = showCategoryMap[showId] || 'broadway';
        const sEarliest = showDateMap[showId];
        if (fs.existsSync(showDir)) {
          for (const f of fs.readdirSync(showDir).filter(f => isReviewTextFile(f))) {
            try {
              const d = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
              if (d.assignedScore == null) continue;
              // Explicit exclusion flags (set by audit passes or guard writes that succeeded)
              if ((d.wrongShow && !wrongShowExplicitlyCleared(d)) || d.wrongProduction || d.duplicateOf || d.isRoundupArticle
                  || d.incompleteReason === 'wrong_content' || d.contentTier === 'invalid') {
                scoredFlagged++;
              } else {
                // BRO-9666: this run already logged why it skipped each file (syndicated,
                // pre-opening, non-review, cross-outlet dupe, unverifiable row...). A file with
                // a logged exclusion is explained; only predict the ones that left no record.
                let wouldBeExcluded = hasLoggedExclusion(stats.byShow, showId, f);
                // Predict inline guard exclusions that don't persist flags to disk:
                // 1. Reverse cross-market: London outlet on Broadway/off-Broadway show
                if (!wouldBeExcluded && (sCat === 'broadway' || sCat === 'off-broadway') && !d.allowCrossMarket) {
                  const outlet = normalizeOutletCanonical(d.outletId || d.outlet || '');
                  if (!DUAL_MARKET_OUTLETS.has(outlet)) {
                    const region = outletRegionMap[outlet];
                    let urlIsUK = false;
                    if (!region && d.url) {
                      try { const h = new URL(d.url).hostname; urlIsUK = h.endsWith('.co.uk') || h.endsWith('.org.uk'); } catch {}
                    }
                    // MUST track the real reverse guard above (search UK_MARKET_REGIONS).
                    // This block predicts exclusions the guard applies without persisting a
                    // flag; if it stays narrower than the guard it UNDER-predicts drops, and
                    // the comment below spells out the consequence — a hard abort on the
                    // first rebuild after a tightening. Widening the guard to the UK-market
                    // bucket without widening this mirror would have caused exactly that.
                    if (UK_MARKET_REGIONS.has(region) || urlIsUK) wouldBeExcluded = true;
                  }
                }
                // 2. Pre-opening date: review published well before show opened
                //    Same predicate as the inclusion pass (incl. priorRuns exemption);
                //    a threshold drift here under-predicts drops and can hard-abort
                //    the first rebuild after a tightening.
                if (!wouldBeExcluded && d.publishDate && sEarliest && !d.allowEarlyDate && !d.routedFromShowId && !showLongRunWE.has(showId)) {
                  const pubDate = parseDate(d.publishDate);
                  if (pubDate) {
                    const preWindow = evaluatePreWindowInclusion({
                      pubDate,
                      showEarliest: sEarliest,
                      isFlexCategory: sCat === 'off-broadway' || isLondonMarket(sCat),
                      priorRuns: preWindowPriorRuns(showId),
                      tourLegs: showById[showId]?.tourLegs,
                    });
                    if (preWindow.exclude) wouldBeExcluded = true;
                  }
                }
                // 3. Syndication dedup
                if (!wouldBeExcluded) {
                  const outletLc = normalizeOutletCanonical(d.outletId || d.outlet || '');
                  const criticLc = (publishedCritic(d.criticName, outletRegistry.outlets[outletLc], isPlaceholderBylineFor(d.criticName, outletLc)) || '').toLowerCase().trim();
                  const prims = getSyndicationPrimariesInDir(criticLc, outletLc, () => fs.readdirSync(showDir), normalizeOutletCanonical, { show: showById[showId] });
                  if (prims.length && hasIncludableSyndicationPrimary(d, showById[showId], path.join(showDir, f), { primaries: prims })) wouldBeExcluded = true;
                }
                // Error-driven losses (crash, vanished score) are never explained away by a prediction.
                if (hasErrorExclusion(stats.byShow, showId, f)) wouldBeExcluded = false;
                if (wouldBeExcluded) {
                  inlineGuardWouldExclude++;
                } else {
                  scoredUnflagged++;
                }
              }
            } catch {}
          }
        }
        // The disk-vs-build mismatch tells us if the rebuild is unexpectedly dropping reviews.
        // A small mismatch (<=REGRESSION_DROP_THRESHOLD) is expected from minor inline guards
        // (URL-year, etc.) that can't be predicted from file flags alone.
        const totalExcluded = scoredFlagged + inlineGuardWouldExclude;
        const diskMismatch = scoredUnflagged - newCount;
        if (diskMismatch <= REGRESSION_DROP_THRESHOLD) {
          // Drop is explained by audit flags + inline guard predictions + small tolerance
          explainedByFlagging.add(showId);
          const details = [];
          if (scoredFlagged > 0) details.push(`${scoredFlagged} flagged`);
          if (inlineGuardWouldExclude > 0) details.push(`${inlineGuardWouldExclude} inline guards`);
          if (diskMismatch > 0) details.push(`${diskMismatch} tolerance`);
          console.log(`  ℹ️  ${showId}: ${oldCount}→${newCount} (explained: ${details.join(', ')})`);
        } else if (scoredUnflagged + totalExcluded <= newCount) {
          // Source files were deleted — fewer scored files exist than build output
          console.log(`  ℹ️  ${showId}: ${oldCount}→${newCount} (expected — only ${scoredUnflagged} unflagged scored files on disk)`);
        } else {
          // Unexplained regression — rebuild is dropping unflagged scored files
          regressions.push({ showId, oldCount, newCount, dropped, scoredOnDisk: scoredUnflagged, flaggedScored: scoredFlagged, inlineGuardExcluded: inlineGuardWouldExclude, reason: 'scored files exist but being dropped' });
        }
      }
    }
    if (explainedByFlagging.size > 0) {
      console.log(`\n✅ ${explainedByFlagging.size} show(s) lost reviews due to audit flagging (intentional cleanup)`);
    }

    if (regressions.length > 0) {
      regressions.sort((a, b) => b.dropped - a.dropped);

      const auditDir = path.join(__dirname, '../data/audit');
      if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
      fs.writeFileSync(
        path.join(auditDir, 'rebuild-regression.json'),
        JSON.stringify({ timestamp: new Date().toISOString(), regressions }, null, 2) + '\n'
      );

      console.log(`\n⚠️  REVIEW COUNT REGRESSION: ${regressions.length} show(s) lost >${REGRESSION_DROP_THRESHOLD} reviews`);
      regressions.slice(0, 10).forEach(r => {
        console.log(`  ${r.showId}: ${r.oldCount}→${r.newCount} (lost ${r.dropped})`);
      });
      if (regressions.length > 10) {
        console.log(`  ...and ${regressions.length - 10} more`);
      }

      // Non-blocking — analyze-rebuild-drops.js sends qualitative alert email.
      console.log(`\n  📋 ACTION: This guard is NON-BLOCKING — the rebuild will continue.`);
      console.log(`     If regressions are from opening night corrections (flagging wrongProduction, duplicates): expected.`);
      console.log(`     If unexpected: check data/audit/rebuild-regression.json for details.`);
      console.log(`     Each entry shows scored files on disk vs build output — disk mismatch = bug.`);
      console.log(`     If deploy is blocked: gh workflow run "Rebuild Reviews Data" -f force_write=true`);
    }
    // ========================================
    // 3B-iii: PER-SHOW AGGREGATE SCORE DRIFT GUARD
    // ========================================
    // Detects when a show's average review score shifts >5 points without new reviews.
    // Catches tier weight changes, outlet remapping, duplicate detection shifts, and
    // parsing bugs that affect composites but not individual review scores.
    const SHOW_DRIFT_THRESHOLD = 5;     // points of mean score shift to flag
    const SHOW_DRIFT_MAX_FLAGGED = 10;  // abort CI if this many shows drift

    // Compute per-show mean score for old and new
    const oldScoresByShow = new Map(); // showId → [scores]
    for (const r of currentReviews) {
      if (r.assignedScore == null) continue;
      if (!oldScoresByShow.has(r.showId)) oldScoresByShow.set(r.showId, []);
      oldScoresByShow.get(r.showId).push(r.assignedScore);
    }
    const newScoresByShow = new Map();
    for (const r of allReviews) {
      if (r.assignedScore == null) continue;
      if (!newScoresByShow.has(r.showId)) newScoresByShow.set(r.showId, []);
      newScoresByShow.get(r.showId).push(r.assignedScore);
    }

    const showDrifts = [];
    for (const [showId, oldScores] of oldScoresByShow) {
      const newScores = newScoresByShow.get(showId);
      if (!newScores || newScores.length === 0) continue;

      // Only flag shows where review count stayed the same or decreased
      // (new reviews naturally shift averages — that's expected)
      if (newScores.length > oldScores.length) continue;

      // Skip shows where the review drop was explained by audit flagging —
      // removing flagged reviews naturally shifts the average, and that's intentional.
      if (explainedByFlagging.has(showId)) continue;

      // Skip shows with ≤3 reviews — averages are mathematically volatile at this scale.
      // Losing 1 of 2-3 reviews shifts the mean 10-30 pts by arithmetic alone, not corruption.
      if (oldScores.length <= 3) continue;

      // Skip shows where the drop is within inline-guard tolerance (REGRESSION_DROP_THRESHOLD).
      // The regression guard (3B-ii) already accepted these as explained by inline guards
      // (cross-market, URL-year, dedup). Don't double-penalize with a drift failure here.
      const reviewDrop = oldScores.length - newScores.length;
      if (reviewDrop > 0 && reviewDrop <= REGRESSION_DROP_THRESHOLD) continue;

      const oldMean = oldScores.reduce((a, b) => a + b, 0) / oldScores.length;
      const newMean = newScores.reduce((a, b) => a + b, 0) / newScores.length;
      const delta = Math.abs(newMean - oldMean);

      if (delta > SHOW_DRIFT_THRESHOLD) {
        showDrifts.push({
          showId,
          oldMean: Math.round(oldMean * 10) / 10,
          newMean: Math.round(newMean * 10) / 10,
          delta: Math.round(delta * 10) / 10,
          oldCount: oldScores.length,
          newCount: newScores.length
        });
      }
    }

    if (showDrifts.length > 0) {
      showDrifts.sort((a, b) => b.delta - a.delta);

      const auditDir = path.join(__dirname, '../data/audit');
      if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
      fs.writeFileSync(
        path.join(auditDir, 'rebuild-show-drift.json'),
        JSON.stringify({ timestamp: new Date().toISOString(), threshold: SHOW_DRIFT_THRESHOLD, shows: showDrifts }, null, 2) + '\n'
      );

      console.log(`\n⚠️  SHOW SCORE DRIFT: ${showDrifts.length} show(s) shifted >${SHOW_DRIFT_THRESHOLD}pts without new reviews`);
      showDrifts.slice(0, 10).forEach(d => {
        console.log(`  ${d.showId}: ${d.oldMean}→${d.newMean} (Δ${d.delta}, ${d.oldCount}→${d.newCount} reviews)`);
      });
      if (showDrifts.length > 10) {
        console.log(`  ...and ${showDrifts.length - 10} more`);
      }

      // Non-blocking — analyze-rebuild-drops.js sends qualitative alert email.
      console.log(`\n  📋 ACTION: This guard is NON-BLOCKING — the rebuild will continue.`);
      console.log(`     Show-level drift without new reviews usually means: tier weight change, outlet remap, or duplicate detection.`);
      console.log(`     If from corrections: expected — scores shift when bad reviews are removed/fixed.`);
      console.log(`     Details: data/audit/rebuild-show-drift.json`);
    }
  } catch (e) {
    // Can't read current file, skip drift/regression check (first build)
  }
}

// ========================================
// 3C: CONSISTENCY AUDIT
// ========================================
// Detect rating conversion bugs, designation mismatches, and score clustering.
const consistencyIssues = [];

for (const r of allReviews) {
  // Check 1: Original rating vs assigned score mismatch
  // Skip when scoreSource is llmScore — means the originalRating was intentionally skipped
  // (e.g., star-icon from TimeOut listing pages, low-confidence scraped ratings)
  if (r.originalRating && typeof r.originalRating === 'string' && r.scoreSource !== 'llmScore') {
    const parsed = parseOriginalScore(r.originalRating, r.outletId);
    if (parsed !== null && Math.abs(r.assignedScore - parsed) > 20) {
      consistencyIssues.push({
        type: 'rating-score-mismatch',
        severity: 'high',
        showId: r.showId,
        outlet: r.outletId,
        critic: r.criticName,
        detail: `originalRating "${r.originalRating}" (=${parsed}) vs score ${r.assignedScore} (source: ${r.scoreSource})`
      });
    }
  }

  // Check 2: Positive designation with very low score
  const positiveDesignations = ['Critics_Pick', 'Critics_Choice'];
  if (positiveDesignations.includes(r.designation) && r.assignedScore < 55) {
    consistencyIssues.push({
      type: 'designation-score-mismatch',
      severity: 'medium',
      showId: r.showId,
      outlet: r.outletId,
      critic: r.criticName,
      detail: `${r.designation} but score=${r.assignedScore} (source: ${r.scoreSource})`
    });
  }
}

// Check 3: humanReviewScore overriding explicit originalScore in opposite direction
for (const r of allReviews) {
  if (r.originalRating && r.scoreSource === 'human-review') {
    const parsed = parseOriginalScore(r.originalRating, r.outletId);
    if (parsed !== null) {
      const diff = Math.abs(r.assignedScore - parsed);
      if (diff > 20) {
        const parsedBucket = parsed >= 70 ? 'positive' : parsed <= 40 ? 'negative' : 'mixed';
        const scoreBucket = r.assignedScore >= 70 ? 'positive' : r.assignedScore <= 40 ? 'negative' : 'mixed';
        if (parsedBucket !== scoreBucket) {
          consistencyIssues.push({
            type: 'human-override-vs-explicit-grade',
            severity: 'high',
            showId: r.showId,
            outlet: r.outletId,
            critic: r.criticName,
            detail: `humanReviewScore ${r.assignedScore} (${scoreBucket}) overrides explicit "${r.originalRating}" (=${parsed}, ${parsedBucket})`
          });
        }
      }
    }
  }
}

// Check 4: Score clustering per show (many identical LLM scores)
// Note: Moderate clustering (35-50%) at scores like 80, 82, 60 is EXPECTED behavior.
// When 4 LLM models independently agree on "Positive" bucket, their scores naturally
// average to 81-83, which rounds to 82. Similarly, "Mixed" converges to 60.
// Only flag extreme cases (50%+ at one score with 8+ reviews).
const showGroups = {};
for (const r of allReviews) {
  if (!showGroups[r.showId]) showGroups[r.showId] = [];
  showGroups[r.showId].push(r);
}
for (const [showId, revs] of Object.entries(showGroups)) {
  if (revs.length < 10) continue;
  const scoreCounts = {};
  for (const r of revs) {
    scoreCounts[r.assignedScore] = (scoreCounts[r.assignedScore] || 0) + 1;
  }
  for (const [score, count] of Object.entries(scoreCounts)) {
    const pct = (count / revs.length) * 100;
    if (count >= 8 && pct >= 50) {
      consistencyIssues.push({
        type: 'score-clustering',
        severity: 'low',
        showId,
        detail: `${count}/${revs.length} reviews (${pct.toFixed(0)}%) scored exactly ${score}`
      });
    }
  }
}

if (consistencyIssues.length > 0) {
  const auditDir = path.join(__dirname, '../data/audit');
  if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(
    path.join(auditDir, 'rebuild-consistency.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), issues: consistencyIssues }, null, 2) + '\n'
  );

  const byType = {};
  consistencyIssues.forEach(i => { byType[i.type] = (byType[i.type] || 0) + 1; });

  console.log(`\n⚠️  CONSISTENCY AUDIT: ${consistencyIssues.length} issues detected`);
  for (const [type, count] of Object.entries(byType)) {
    console.log(`  ${type}: ${count}`);
  }
  const highSeverity = consistencyIssues.filter(i => i.severity === 'high');
  if (highSeverity.length > 0) {
    console.log('\n  HIGH SEVERITY issues:');
    for (const i of highSeverity.slice(0, 10)) {
      console.log(`    ${i.showId} / ${i.outlet}: ${i.detail}`);
    }
  }
  console.log(`  Full report: data/audit/rebuild-consistency.json`);
}

// Build output
// POST-PROCESSING: Outlet-level dedup — keep only one review per outlet+critic per show.
// Different critics at the same outlet are genuinely different reviews and both count.
// Only dedup when the SAME critic has multiple entries at the same outlet (true duplicate).
// BRO-3506: both post-processing dedup passes below used to drop reviews with
// only an aggregate counter (stats.skippedMultiCriticOutletDedup /
// skippedOutletNameDedup) and no per-file audit trail — the silent-drop shape
// BRO-925 fixed for skippedNoScore. reviewSourceFile (WeakMap, set when the
// review was built) still knows the dropped review's file, so log it like any
// other exclusion and re-flush that show's rebuild-exclusions file after the
// passes (same pattern as priorRunSuperseded above). Inherited/carried rows
// have no source file; they log '-' and exclusion-logger falls back to the URL.
const postDedupTouchedShows = new Set();
function logPostDedupExclusion(statKey, dropped, kept, dedupKey) {
  const file = reviewSourceFile.get(dropped) || '-';
  logExclusion(statKey, dropped.showId, file, dropped, {
    dedupKey,
    keptFile: reviewSourceFile.get(kept) || null,
    keptUrl: kept.url || null,
    keptPublishDate: kept.publishDate || null,
  });
  if (file !== '-') postDedupTouchedShows.add(dropped.showId);
}

// Same-URL duplicates are mostly caught by seenUrlsByOutlet earlier in the pipeline;
// the FINAL same-URL guard below (BRO-8228) catches what that lets through.
{
  const beforeCount = allReviews.length;
  const byShowOutlet = new Map();
  for (const review of allReviews) {
    const criticKey = (review.criticName || 'unknown').toLowerCase().replace(/\s+/g, '');
    const key = `${review.showId}|${review.outletId}|${criticKey}`;
    if (!byShowOutlet.has(key)) {
      byShowOutlet.set(key, review);
    } else {
      const existing = byShowOutlet.get(key);
      const existDate = existing.publishDate || '';
      const newDate = review.publishDate || '';
      if (newDate > existDate) {
        byShowOutlet.set(key, review);
        logPostDedupExclusion('skippedMultiCriticOutletDedup', existing, review, key);
      } else {
        logPostDedupExclusion('skippedMultiCriticOutletDedup', review, existing, key);
      }
    }
  }
  const deduped = [...byShowOutlet.values()];
  const removed = beforeCount - deduped.length;
  if (removed > 0) {
    console.log(`\nOutlet-level dedup: removed ${removed} duplicate-outlet reviews (keeping most recent per outlet)`);
    allReviews.length = 0;
    allReviews.push(...deduped);
    stats.skippedMultiCriticOutletDedup = removed;
  }
}

// POST-PROCESSING (pass 2): outlet-DISPLAY-NAME dedup, matching validate-data.js's
// duplicate outlet+critic invariant EXACTLY (scripts/validate-data.js ~L1441:
// key = outlet.toLowerCase().trim() | criticName.toLowerCase().trim() per show).
// Pass 1 above keys on outletId, so the same critic split across two outletId
// variants of one outlet — e.g. `timeout` ("Time Out") + `timeout-london`
// ("Time Out London"), both Andrzej Lukowski on showstopper-WE — survives pass 1
// but trips the Data Validation gate, turning main red until the next rebuild
// happens to clean it. Keying pass 2 on the display name guarantees the rebuild
// can never emit what the gate rejects. Keep the most-recent entry on collision.
{
  const beforeCount = allReviews.length;
  const byShowOutletName = new Map();
  for (const review of allReviews) {
    const outletKey = (review.outlet || 'unknown').toLowerCase().trim();
    const criticKey = (review.criticName || 'unknown').toLowerCase().trim();
    const key = `${review.showId}|${outletKey}|${criticKey}`;
    if (!byShowOutletName.has(key)) {
      byShowOutletName.set(key, review);
    } else {
      const existing = byShowOutletName.get(key);
      if ((review.publishDate || '') > (existing.publishDate || '')) {
        byShowOutletName.set(key, review);
        logPostDedupExclusion('skippedOutletNameDedup', existing, review, key);
      } else {
        logPostDedupExclusion('skippedOutletNameDedup', review, existing, key);
      }
    }
  }
  const deduped = [...byShowOutletName.values()];
  const removed = beforeCount - deduped.length;
  if (removed > 0) {
    console.log(`\nOutlet-name dedup: removed ${removed} same-display-name+critic duplicate(s) (validate-data invariant)`);
    allReviews.length = 0;
    allReviews.push(...deduped);
    stats.skippedOutletNameDedup = removed;
  }
}

// BRO-3506: re-flush per-show exclusion files the dedup passes added rows to.
for (const sid of postDedupTouchedShows) {
  const showStats = stats.byShow[sid];
  if (showStats && showStats.exclusions && showStats.exclusions.length > 0) {
    writeShowExclusionsFile(sid, showStats.exclusions);
  }
}

// Preserve manualEntry reviews from the current reviews.json that the pipeline didn't produce.
// These are direct corrections added via manual-review-direct.js. They survive until the pipeline
// produces a version with scoreSource='human-review' (meaning the source file was processed).
// BRO-7319: hand rows displaced by a scored twin are kept (full rows) in reviews.json _meta.heldManualEntries, which is private
// like the rest of reviews.json (they carry pullQuote text). Only replaced when the merge actually ran; any skip or error keeps the prior list.
let heldManualEntries = [];
{
  try {
    const currentReviewsPath = reviewsJsonPath; // already defined earlier in the script
    if (fs.existsSync(currentReviewsPath)) {
      const currentData = JSON.parse(fs.readFileSync(currentReviewsPath, 'utf8'));
      // BRO-7192: a manual row of a show that is no longer in shows.json (retired) is not carried forward.
      const manualLive = (currentData.reviews || []).filter(r => r.manualEntry === true && (validShowIds.size === 0 || validShowIds.has(r.showId)));
      // Matching lives in scripts/lib/manual-entry-merge.js. This merge runs after
      // every dedup pass, so a missed match appends a permanent phantom duplicate —
      // the helper matches punctuation-insensitively and falls back to the URL.
      // BRO-7291 class 5: rows without a recorded reason lose to a scored pipeline twin unless grandfathered.
      const baseline = loadManualEntryBaseline(); // null when absent: legacy behaviour
      const priorHeld = ((currentData._meta || {}).heldManualEntries || []).filter(r => validShowIds.size === 0 || validShowIds.has(r.showId));
      heldManualEntries = priorHeld; // until the merge below succeeds
      // BRO-4919: a refused hand row is not published but stays in heldManualEntries, so it is re-judged every rebuild and never lost.
      const manualGate = admitPostLoopRows(manualLive, 'hand row');
      const manualEntries = manualGate.kept;
      const liveManualKeys = new Set(manualLive.map(manualEntryKey)); // a live row supersedes its held copy, refused or not
      const heldGate = admitPostLoopRows(priorHeld.filter(r => r && !liveManualKeys.has(manualEntryKey(r))), 'held hand row');
      const { preserved, appended, matchedByUrl, refusedRoundup = [], unprovenanced = [], held = [], reprints = [] } =
        mergeManualEntries(allReviews, manualEntries, normalizeUrlForDedup, { baseline, priorHeld: heldGate.kept, showById });
      heldManualEntries = [...held, ...manualGate.refused, ...heldGate.refused];
      if (held.length) console.warn(`⚠️  ${held.length} hand row(s) held in reviews.json _meta.heldManualEntries (a pipeline row or the critic's original stands; a displaced row returns when re-entered with --reason, a reprint does not).`);
      for (const r of reprints) console.log(`  Reprint not published (the same critic's original is): ${manualEntryKey(r)}`);
      for (const key of unprovenanced) {
        console.warn(`⚠️  Manual entry without a recorded reason (not grandfathered): ${key}. Re-enter it with manual-review-direct.js --reason=...`);
      }
      for (const key of refusedRoundup) {
        console.warn(`⚠️  Manual entry refused (roundup page credited to its host, no own review to attach to): ${key}`);
      }
      if (preserved > 0) {
        console.log(`\n✅ Preserved ${preserved} manual entries from previous reviews.json` +
          ` (${appended} appended, ${matchedByUrl} matched by URL after byline mismatch)`);
      }
    }
  } catch (e) {
    // Non-fatal: if we can't read current reviews.json, just proceed without manual entries
  }
}

// FINAL uniqueness guard (BRO-4809): the manual-entry merge above appends after
// every dedup pass, so collapse exact ReviewsList-key duplicates one last time.
{
  const { reviews: uniqueReviews, removed } = dedupeByReviewKey(allReviews);
  if (removed > 0) {
    console.log(`\nFinal key dedup: removed ${removed} exact-duplicate review row(s) (showId+outletId+date+url+critic)`);
    allReviews.length = 0;
    allReviews.push(...uniqueReviews);
    stats.skippedFinalKeyDedup = removed;
  }
}

// FINAL same-URL guard (BRO-8228): one URL in one show is one review. The
// in-loop URL dedup lets different-named critics through and the manual-entry
// merge appends after it, so collapse every same-URL group validate-data.js
// would fail on, with the gate's own key and baseline (lib/final-key-dedup.js).
{
  let baseline;
  try {
    baseline = loadSameUrlBaseline(undefined, { mustExist: true });
  } catch (e) {
    // Missing or unreadable baseline: collapse nothing rather than delete baselined pairs blind.
    console.warn(`⚠️  Final same-URL dedup skipped: same-url-duplicate-baseline.json missing or unreadable (${e.message})`);
  }
  if (baseline) {
    const { reviews: urlUnique, dropped } = dedupeBySameUrl(allReviews, baseline);
    if (dropped.length > 0) {
      console.log(`\nFinal same-URL dedup: removed ${dropped.length} row(s) sharing a URL with a kept row of the same show (validate-data invariant):`);
      for (const d of dropped) {
        console.log(`  ${d.dropped.showId}: dropped ${d.dropped.outletId}/${d.dropped.criticName || 'unknown'}, kept ${d.kept.outletId}/${d.kept.criticName || 'unknown'} | ${d.dropped.url}`);
        logPostDedupExclusion('skippedFinalSameUrlDedup', d.dropped, d.kept, d.key);
        // A hand row comes only from the previous reviews.json, so dropping it
        // here would lose it for good: keep the full row in _meta.heldManualEntries
        // (the BRO-7319 recovery list) like the manual-entry merge does.
        if (d.dropped.manualEntry === true) heldManualEntries.push(d.dropped);
      }
      allReviews.length = 0;
      allReviews.push(...urlUnique);
      stats.skippedFinalSameUrlDedup = dropped.length;
      for (const sid of postDedupTouchedShows) {
        const showStats = stats.byShow[sid];
        if (showStats && showStats.exclusions && showStats.exclusions.length > 0) {
          writeShowExclusionsFile(sid, showStats.exclusions);
        }
      }
    }
  }
}

const output = {
  _meta: {
    description: "Critic reviews - raw input data",
    lastUpdated: new Date().toISOString(),
    reviewTextsScannedAt,
    ...(heldManualEntries.length ? { heldManualEntries } : {}),
    notes: "Rebuilt from review-texts. Reviews without valid scores are EXCLUDED.",
    stats: {
      totalReviews: stats.totalReviews,
      skippedNoScore: stats.skippedNoScore,
      skippedDuplicate: stats.skippedDuplicate,
      skippedDuplicateUrl: stats.skippedDuplicateUrl || 0,
      bylineRecoveredFromSibling: stats.bylineRecoveredFromSibling || 0,
      placeholderCriticDropped: stats.placeholderCriticDropped || 0,
      allowedMultiCriticUrl: stats.allowedMultiCriticUrl || 0,
      skippedCrossOutletDuplicateUrl: stats.skippedCrossOutletDuplicateUrl || 0,
      allowedMultiCriticUrlCrossOutlet: stats.allowedMultiCriticUrlCrossOutlet || 0,
      skippedFuzzyCriticDuplicate: stats.skippedFuzzyCriticDuplicate || 0,
      skippedFuzzyCriticDuplicateCrossOutlet: stats.skippedFuzzyCriticDuplicateCrossOutlet || 0,
      swappedFingerprintToDefault: stats.swappedFingerprintToDefault || 0,
      skippedDuplicateText: stats.skippedDuplicateText || 0,
      skippedFingerprintDedup: stats.skippedFingerprintDedup || 0,
      skippedExcerptFingerprintDedup: stats.skippedExcerptFingerprintDedup || 0,
      skippedUnknownCriticDedup: stats.skippedUnknownCriticDedup || 0,
      skippedPlaceholderBylineTwin: stats.skippedPlaceholderBylineTwin || 0,
      skippedGluedBylineTwin: stats.skippedGluedBylineTwin || 0,
      skippedSameArticleNamedTwin: stats.skippedSameArticleNamedTwin || 0,
      unknownTwinUrlCarried: stats.unknownTwinUrlCarried || 0,
      skippedUnknownOutletDedup: stats.skippedUnknownOutletDedup || 0,
      skippedWrongProduction: stats.skippedWrongProduction || 0,
      skippedPrematurePreOpening: stats.skippedPrematurePreOpening || 0,
      skippedFabricated: stats.skippedFabricated || 0,
      skippedCrossShowUrl: stats.skippedCrossShowUrl || 0,
      skippedCrossMarket: stats.skippedCrossMarket || 0,
      skippedMultiCriticOutletDedup: stats.skippedMultiCriticOutletDedup || 0,
      skippedFinalSameUrlDedup: stats.skippedFinalSameUrlDedup || 0,
      skippedUrlYearStandalone: stats.skippedUrlYearStandalone || 0,
      showScoreDowngradedFallback: stats.showScoreDowngradedFallback || 0,
      recoveredFromGarbage: stats.recoveredFromGarbage || 0,
      scoreSources: stats.scoreSources
    }
  },
  reviews: allReviews
};

// REVIEW COUNT REGRESSION GUARD (BRO-2276): warn if rebuild would lose >2% of
// reviews; locally (non-CI), a loss over LOCAL_HARD_BLOCK_PCT refuses the
// write outright instead of just warning, since that's far more likely to be
// a stub/incomplete data/review-texts checkout than a genuine regression.
// Pass --force-write to suppress the warning/block when the drop is intentional.
{
  const forceWrite = process.argv.includes('--force-write');
  let existingCount = 0;
  let existingReadError = null;
  try {
    const existing = JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8'));
    existingCount = (existing.reviews || []).length;
  } catch (e) {
    if (e.code !== 'ENOENT') existingReadError = e; // ENOENT = genuine first run; anything else = a baseline we can't trust
  }

  // A reviews.json that EXISTS but can't be read/parsed (truncated write,
  // corrupted JSON) can't have its loss % computed at all — falling through
  // to existingCount=0 would treat it identically to a legitimate first run
  // and skip the guard below entirely. Fail closed on it locally, same as an
  // outsized numeric loss.
  if (existingReadError && !forceWrite && !isRunningInCI()) {
    console.error(`\n🚨 REGRESSION GUARD: existing reviews.json is present but unreadable (${existingReadError.message}) — REFUSING TO WRITE`);
    console.error(`   Can't compute a loss % against an unknown baseline. This usually means a prior write was`);
    console.error(`   interrupted mid-write, or the file/symlink target is corrupted.`);
    console.error(`   To override intentionally: re-run with --force-write.`);
    process.exit(1);
  }

  if (existingCount > 0) {
    const newCount = allReviews.length;
    const decision = evaluateReviewCountRegression({
      existingCount,
      newCount,
      forceWrite,
      isCI: isRunningInCI(),
    });
    const { action, lost, pctLost } = decision;

    if (action === 'warn-suppressed') {
      console.log(`\n⚠️  REGRESSION GUARD: Dropping ${lost} reviews (${pctLost}%) — suppressed by --force-write`);
    } else if (action === 'warn') {
      console.error(`\n🚨 REGRESSION GUARD: Rebuild is dropping ${lost} reviews (${pctLost}% loss)`);
      console.error(`   Existing: ${existingCount} reviews → New: ${newCount} reviews`);
      console.error(`   This usually means the review-texts checkout is stale or incomplete.`);
      console.error(`   PROCEEDING WITH WRITE — deploy may be blocked by pre-deploy-check.js (3% threshold).`);
      console.error(`   Details: data/audit/rebuild-regression.json`);
      console.error(`   To override: gh workflow run "Rebuild Reviews Data" -f reason="..." -f force_write=true`);
    } else if (action === 'block') {
      console.error(`\n🚨 REGRESSION GUARD: Rebuild is dropping ${lost} reviews (${pctLost}% loss) — REFUSING TO WRITE`);
      console.error(`   Existing: ${existingCount} reviews → New: ${newCount} reviews`);
      console.error(`   This is a local (non-CI) run losing more than ${LOCAL_HARD_BLOCK_PCT}% of reviews — almost`);
      console.error(`   certainly a stub/incomplete data/review-texts checkout, not a genuine data regression.`);
      console.error(`   Fix: ./scripts/setup-local-data.sh --all (re-clone the full review-texts checkout), or`);
      console.error(`   verify data/review-texts isn't a partial cloud-bootstrap copy scoped to one show.`);
      console.error(`   Details: data/audit/rebuild-regression.json`);
      console.error(`   To override intentionally: re-run with --force-write.`);
    }

    if (action !== 'ok') {
      // Write audit trail for tracking
      try {
        const auditDir = path.join(path.dirname(reviewsJsonPath), 'audit');
        if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
        fs.writeFileSync(path.join(auditDir, 'rebuild-regression.json'), JSON.stringify({
          timestamp: new Date().toISOString(),
          existingCount,
          newCount,
          lost,
          pctLost,
          action,
          argv: process.argv.slice(2),
        }, null, 2) + '\n');
      } catch (auditErr) {
        console.error(`   Could not write audit file: ${auditErr.message}`);
      }
    }

    if (action === 'block') {
      process.exit(1);
    }

    if (action === 'ok' && lost > 0) {
      console.log(`\n⚠️  Review count decreased by ${lost} (${pctLost}%) — within ${WARN_THRESHOLD_PCT}% threshold, proceeding.`);
    }
  }
}

// Write output atomically (tmp + rename) to prevent torn writes if CI is killed
// mid-write. Also validate the written file parses — catches encoding bugs.
// (Postmortem audit fix: reviews.json direct writeFileSync was non-atomic.)
//
// Symlink safety: if reviewsJsonPath is a symlink to the private repo
// (setup-local-data.sh default for local dev), fs.renameSync would REPLACE the
// symlink with the tmp file — breaking the single-source-of-truth contract
// (memory/feedback_dual_repo_data_files.md). Resolve through symlinks so local
// rebuilds continue to write into the private repo's copy directly.
const reviewsTmpPath = reviewsJsonPath + '.tmp';
fs.writeFileSync(reviewsTmpPath, JSON.stringify(output, null, 2));
// Validate the tmp file parses before renaming over the live file
try {
  JSON.parse(fs.readFileSync(reviewsTmpPath, 'utf8'));
} catch (parseErr) {
  try { fs.unlinkSync(reviewsTmpPath); } catch {}
  console.error(`❌ reviews.json tmp file failed JSON.parse validation: ${parseErr.message}`);
  console.error(`   Refusing to overwrite live reviews.json. Rebuild aborted.`);
  process.exit(1);
}
let reviewsRenameTarget = reviewsJsonPath;
try {
  // realpathSync throws ENOENT if the file doesn't exist (first-time write);
  // in that case we fall through with the original path.
  reviewsRenameTarget = fs.realpathSync(reviewsJsonPath);
} catch (_) { /* file doesn't exist yet — rename writes through to reviewsJsonPath */ }
try {
  fs.renameSync(reviewsTmpPath, reviewsRenameTarget);
} catch (renameErr) {
  // EXDEV: cross-device rename (tmp is on the worktree fs but the symlink
  // target is on a different mount — e.g., iCloud-synced directory under
  // ~/Documents or /Volumes/...). Can't renameSync across devices.
  //
  // Naive `copyFileSync(tmp, target)` is NOT atomic on a multi-MB file —
  // a concurrent reader (dev server, Next.js static export, another script)
  // can see a truncated half-written reviews.json. Two-hop: copy to a tmp
  // file ALONGSIDE the target (same FS → atomic rename possible), then
  // renameSync over the target.
  if (renameErr.code === 'EXDEV') {
    const targetDir = path.dirname(reviewsRenameTarget);
    const targetTmp = path.join(targetDir, '.reviews.json.cross-dev.tmp');
    fs.copyFileSync(reviewsTmpPath, targetTmp);
    fs.renameSync(targetTmp, reviewsRenameTarget); // atomic on same FS
    fs.unlinkSync(reviewsTmpPath);
  } else {
    throw renameErr;
  }
}

// BRO-3598: record this full run's per-reason exclusion totals for the daily
// digest, only once reviews.json is written (an aborted run records nothing).
// Same CI-only rule as the deploy watermark below: a local clone can drift.
// A run that skipped leased opening-night shows saw a partial corpus, so it
// leaves the day's entry to a later unleased run instead of recording a dip.
if (!isRunningInCI()) {
  console.log('Exclusion daily totals: skipped (local run; only CI records the shared totals)');
} else if (leasedShowIds.size) {
  console.log(`Exclusion daily totals: skipped (${leasedShowIds.size} leased show(s) not rebuilt this run)`);
} else {
  writeDailyExclusionTotals(stats.byShow);
}

// Sync deploy watermark so pre-deploy-check.js doesn't block on intentional count changes.
// This prevents the scenario where a legitimate cleanup (e.g., excluding wrongProduction reviews)
// causes every subsequent deploy to fail until someone manually fixes the watermark.
{
  const watermarkPath = path.join(__dirname, '..', 'data', 'audit', 'deploy-watermark.json');
  // Task #653: only a CI rebuild may stamp the SHARED baseline. A local rebuild
  // reads this machine's review-texts clone (documented as having drifted 1430
  // commits behind canonical) — on 2026-08-02T17:54Z a local session committed a
  // watermark of 19626 while every core-data reviews.json around it held 19368.
  // That poisons pre-deploy-check.js's regression baseline and the corpus-
  // determinism series. Override locally with ALLOW_LOCAL_WATERMARK=1.
  // BRO-3581: also refuses to lower the baseline by a catastrophic amount (see
  // evaluateWatermarkWrite); --force-write is the intentional-reset escape hatch.
  let existingWatermarkCount;
  try { existingWatermarkCount = JSON.parse(fs.readFileSync(watermarkPath, 'utf8')).reviewCount; } catch { /* first run */ }
  const watermarkGate = require('./lib/corpus-determinism.js').evaluateWatermarkWrite({
    env: process.env,
    forceWrite: process.argv.includes('--force-write'),
    existingWatermarkCount,
    newCount: allReviews.length,
  });
  if (watermarkGate.advisory) console.log(`\n📌 Deploy watermark advisory — ${watermarkGate.advisory}`);
  if (!watermarkGate.write) {
    console.log(`\n📌 Deploy watermark NOT written — ${watermarkGate.reason}`);
  } else {
  try {
    const showsForWatermark = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const showCount = (showsForWatermark.shows || []).length;
    const newWatermark = { showCount, reviewCount: allReviews.length, updatedAt: new Date().toISOString() };
    const dir = path.dirname(watermarkPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(watermarkPath, JSON.stringify(newWatermark, null, 2) + '\n');
    console.log(`\n📌 Deploy watermark synced: ${showCount} shows, ${allReviews.length} reviews`);
  } catch (e) {
    console.log(`\n⚠️  Could not sync deploy watermark: ${e.message}`);
  }
  }
}

// ========================================
// 3.5: LOCKS INDEX (admin audit trail)
// ========================================
// Scans data/review-texts/*\/*.json for human-locked humanReviewScore files
// and writes public/data/admin/locks.json. Drives /admin/locks UI.
// No scoring impact — read-only over disk + single JSON write. Errors
// surface to stderr with a GitHub Actions ::warning:: annotation (CI sees
// it in the summary) but don't fail the rebuild — locks.json is an audit
// surface, not core data.
{
  try {
    const { writeLocksIndex } = require('./lib/locks-index');
    const locksReviewTextsDir = path.join(__dirname, '..', 'data', 'review-texts');
    const locksOutPath = path.join(__dirname, '..', 'public', 'data', 'admin', 'locks.json');
    const stats = writeLocksIndex({ reviewTextsDir: locksReviewTextsDir, outputPath: locksOutPath });
    console.log(`\n🔒 Locks index: ${stats.count} locks (${stats.withRationale} with rationale, ${stats.withoutRationale} without) → public/data/admin/locks.json`);
  } catch (e) {
    console.error(`\n::warning::Locks index generation failed: ${e.message}`);
    console.error(`   /admin/locks page will ship empty until the next successful rebuild. Stack: ${e.stack}`);
  }
}

// ========================================
// 3.6: CRITIC COVERAGE INDEX (admin digest)
// ========================================
// Reads data/audit/critic-coverage-audit.json (full critic audit array) and
// last 12 history snapshots from data/audit/critic-coverage-history/*.json,
// then writes public/data/admin/critic-coverage.json.
// Drives /admin/critic-coverage UI. No scoring impact — read-only over disk
// + single JSON write. Errors surface to stderr with a ::warning:: annotation
// but don't fail the rebuild — this is an audit surface, not core data.
{
  try {
    const criticAuditPath = path.join(__dirname, '..', 'data', 'audit', 'critic-coverage-audit.json');
    const criticHistoryDir = path.join(__dirname, '..', 'data', 'audit', 'critic-coverage-history');
    const criticOutPath = path.join(__dirname, '..', 'public', 'data', 'admin', 'critic-coverage.json');

    // Read current audit
    const auditEntries = JSON.parse(fs.readFileSync(criticAuditPath, 'utf8'));

    // Read last 12 history snapshots (sorted ascending = oldest first)
    let historySnapshots = [];
    if (fs.existsSync(criticHistoryDir)) {
      const histFiles = fs.readdirSync(criticHistoryDir)
        .filter(f => f.endsWith('.json'))
        .sort() // lexicographic = chronological for YYYY-MM-DD-HHmmss filenames
        .slice(-12); // keep last 12
      historySnapshots = histFiles.map(f => JSON.parse(fs.readFileSync(path.join(criticHistoryDir, f), 'utf8')));
    }

    // Derive current summary from audit entries
    const totalCritics = auditEntries.length;
    const totalGaps = auditEntries.reduce((s, e) => s + (e.missingCount || 0), 0);
    // gapsByBucket: audit entries have no `bucket` field — source from latest history snapshot
    // (same pattern as gapsBySource below; bucket categorisation lives in audit-critic-coverage-bucket.js)
    const latestSnapshot = historySnapshots.length > 0 ? historySnapshots[historySnapshots.length - 1] : null;
    const gapsByBucket = latestSnapshot?.gapsByBucket ?? { A: 0, B: 0, C: 0, D: 0, E: 0 };
    // gapsBySource: copy from most recent snapshot, or default
    const gapsBySource = latestSnapshot && latestSnapshot.gapsBySource
      ? latestSnapshot.gapsBySource
      : { muckrack: totalGaps };

    // Top 10 critics by missingCount (project only needed fields, no missing array)
    const topCriticsByGap = [...auditEntries]
      .sort((a, b) => (b.missingCount || 0) - (a.missingCount || 0))
      .slice(0, 10)
      .map(e => ({
        name: e.name,
        outlet: e.outlet,
        tier: e.tier,
        missingCount: e.missingCount || 0,
        lastDate: e.lastDate || null,
      }));

    const digest = {
      generatedAt: new Date().toISOString(),
      current: { totalCritics, totalGaps, gapsByBucket, gapsBySource },
      history: historySnapshots, // oldest first (already sorted ascending)
      topCriticsByGap,
    };

    fs.mkdirSync(path.dirname(criticOutPath), { recursive: true });
    fs.writeFileSync(criticOutPath, JSON.stringify(digest, null, 2), 'utf8');
    console.log(`\n📊 Critic coverage index: ${totalCritics} critics, ${totalGaps} gaps, ${historySnapshots.length} history snapshots → public/data/admin/critic-coverage.json`);
  } catch (e) {
    console.error(`\n::warning::Critic coverage index generation failed: ${e.message}`);
    console.error(`   /admin/critic-coverage page will ship empty until the next successful rebuild. Stack: ${e.stack}`);
  }
}

// ========================================
// 4: POST-REBUILD EXCERPT AUDIT (Layer 2)
// ========================================
{
  const excerptAuditIssues = [];
  let pullQuoteCount = 0;

  for (const review of allReviews) {
    const pq = review.pullQuote;
    if (pq) pullQuoteCount++;
    if (!pq) continue;

    // Leading colon or comma
    if (/^[,:\s]*[,:]/.test(pq)) {
      excerptAuditIssues.push({ type: 'leading-artifact', showId: review.showId, outlet: review.outlet, preview: pq.substring(0, 60) });
    }
    // Metadata fragments
    if (/Average Rating/i.test(pq) || /"@context"/i.test(pq)) {
      excerptAuditIssues.push({ type: 'metadata-leak', showId: review.showId, outlet: review.outlet, preview: pq.substring(0, 60) });
    }
    // Control characters (U+0080–U+009F)
    if (/[\u0080-\u009F]/.test(pq)) {
      excerptAuditIssues.push({ type: 'control-chars', showId: review.showId, outlet: review.outlet, preview: pq.substring(0, 60) });
    }
    // Very short (likely truncated)
    if (pq.length < 20) {
      excerptAuditIssues.push({ type: 'too-short', showId: review.showId, outlet: review.outlet, preview: pq });
    }
    // Mojibake remnants
    if (/â[€\u0080]/.test(pq) || /Ã[©¨¶¼®´]/.test(pq)) {
      excerptAuditIssues.push({ type: 'mojibake', showId: review.showId, outlet: review.outlet, preview: pq.substring(0, 60) });
    }
  }

  // Count regression check: compare with previous reviews.json
  let previousPullQuoteCount = null;
  if (fs.existsSync(reviewsJsonPath + '.bak')) {
    try {
      const prev = JSON.parse(fs.readFileSync(reviewsJsonPath + '.bak', 'utf8'));
      previousPullQuoteCount = (prev.reviews || []).filter(r => r.pullQuote).length;
    } catch (e) { /* ignore */ }
  }

  if (excerptAuditIssues.length > 0) {
    console.log(`\n⚠️  EXCERPT AUDIT: ${excerptAuditIssues.length} pullQuote issues detected`);
    const byType = {};
    excerptAuditIssues.forEach(i => { byType[i.type] = (byType[i.type] || 0) + 1; });
    for (const [type, count] of Object.entries(byType)) {
      console.log(`  ${type}: ${count}`);
    }
    // Show first 5
    excerptAuditIssues.slice(0, 5).forEach(i => {
      console.log(`    ${i.showId}/${i.outlet}: ${i.preview}`);
    });
  } else {
    console.log(`\n✅ EXCERPT AUDIT: 0 pullQuote issues (${pullQuoteCount} total pullQuotes)`);
  }

  // Count regression warning
  if (previousPullQuoteCount !== null) {
    const dropPct = ((previousPullQuoteCount - pullQuoteCount) / previousPullQuoteCount * 100);
    if (dropPct > 5) {
      console.log(`\n🚨 EXCERPT COUNT REGRESSION: ${previousPullQuoteCount} → ${pullQuoteCount} (${dropPct.toFixed(1)}% drop)`);
      console.log('   This may indicate a false-positive epidemic in excerpt validation.');
    } else if (dropPct > 1) {
      console.log(`\n⚠️  Excerpt count change: ${previousPullQuoteCount} → ${pullQuoteCount} (${dropPct.toFixed(1)}% drop)`);
    }
  }

  // Cross-show and tour validation summary
  if (stats.crossShowExcerptFlags && stats.crossShowExcerptFlags.length > 0) {
    console.log(`\n📋 CROSS-SHOW FLAGS (dry-run): ${stats.crossShowExcerptFlags.length} excerpts mention other shows`);
    stats.crossShowExcerptFlags.slice(0, 10).forEach(f => {
      console.log(`  ${f.showId}: ${f.source} → "${f.mentionedTitle}"`);
    });
    if (stats.crossShowExcerptFlags.length > 10) {
      console.log(`  ... and ${stats.crossShowExcerptFlags.length - 10} more`);
    }
  }
  if (stats.crossShowExcerptSuppressed && stats.crossShowExcerptSuppressed.length > 0) {
    console.log(`\n🚫 CROSS-SHOW SUPPRESSED: ${stats.crossShowExcerptSuppressed.length} excerpts blocked`);
  }
  if (stats.tourExcerptFlags && stats.tourExcerptFlags.length > 0) {
    console.log(`\n🎭 TOUR EXCERPT FLAGS: ${stats.tourExcerptFlags.length} excerpts have tour signals`);
    stats.tourExcerptFlags.slice(0, 5).forEach(f => {
      console.log(`  ${f.showId}: ${f.source} — ${f.signal}`);
    });
  }
}

// Print summary
console.log('\n=== SUMMARY ===\n');
// LOUD WARNING for corrupted files — these represent silent data loss
if (stats.skippedCorrupted > 0 || stats.conflictReadInMemory > 0) {
  console.error(`\n${'!'.repeat(60)}`);
  console.error(`!! CORRUPTED FILES FOUND: ${stats.skippedCorrupted || 0} skipped, ${stats.conflictReadInMemory || 0} conflict-marked but read in memory`);
  console.error(`!! Skipped files are LOST from reviews.json; conflict-marked ones were kept via one side. Fix every file listed.`);
  stats.corruptedFiles.forEach(f => console.error(`!!   ${f}`));
  console.error(`${'!'.repeat(60)}\n`);
}

console.log(`Total files processed: ${stats.totalFiles}`);
console.log(`Total reviews INCLUDED: ${stats.totalReviews}`);
console.log(`  Skipped (no valid score): ${stats.skippedNoScore}`);
console.log(`  Skipped (duplicate): ${stats.skippedDuplicate}`);
console.log(`  Skipped (duplicate URL): ${stats.skippedDuplicateUrl || 0}`);
console.log(`  Byline recovered from same-URL sibling: ${stats.bylineRecoveredFromSibling || 0}`);
console.log(`  Byline nulled as non-person (displayCriticName): ${stats.placeholderCriticDropped || 0}`);
console.log(`  Allowed (multi-critic same URL): ${stats.allowedMultiCriticUrl || 0}`);
console.log(`  Skipped (cross-outlet duplicate URL): ${stats.skippedCrossOutletDuplicateUrl || 0}`);
console.log(`  Allowed (multi-critic cross-outlet URL): ${stats.allowedMultiCriticUrlCrossOutlet || 0}`);
console.log(`  Skipped (corrupted/invalid JSON): ${stats.skippedCorrupted || 0}`);
console.log(`  Skipped (named non-review URL): ${stats.skippedNamedNonReviewUrl || 0}`);
console.log(`  Skipped (wrong production): ${stats.skippedWrongProduction || 0}`);
console.log(`  Skipped (premature pre-opening): ${stats.skippedPrematurePreOpening || 0}`);
if (stats.contentVerificationPromoted > 0) {
  console.log(`  ⚠️  contentVerification → top-level promoted: ${stats.contentVerificationPromoted}`);
}
console.log(`  Skipped (fabricated entry): ${stats.skippedFabricated || 0}`);
console.log(`  Skipped (cross-show URL dedup): ${stats.skippedCrossShowUrl || 0}`);
console.log(`  Skipped (cross-market outlet): ${stats.skippedCrossMarket || 0}`);
if (stats.showScoreDowngradedFallback > 0) {
  console.log(`  ShowScore downgraded to fallback (WE): ${stats.showScoreDowngradedFallback}`);
}
console.log(`  Skipped (cross-market null-URL relay): ${stats.crossMarketNullUrlRelay || 0}`);
if (stats.crossMarketDetails && stats.crossMarketDetails.length > 0) {
  console.log(`  Cross-market details (first 10):`);
  stats.crossMarketDetails.slice(0, 10).forEach(d => console.log(`    ${d.showId} | ${d.outlet} | ${d.file}`));
  if (stats.crossMarketDetails.length > 10) console.log(`    ... and ${stats.crossMarketDetails.length - 10} more`);
}
if (stats.wrongProductionInWindowVetoed || stats.wrongShowInWindowVetoed) {
  console.log(`  In-window slug-match veto (CV/classifier flag treated as low-confidence, not excluded): wrongProduction ${stats.wrongProductionInWindowVetoed || 0}, wrongShow ${stats.wrongShowInWindowVetoed || 0}`);
}
console.log(`  Outlet id vs URL host mismatches (audit-only, outletHostMismatch:true on the row): ${stats.outletHostMismatch || 0} (${stats.outletHostMismatchTierDiffers || 0} with differing tiers)`);
console.log(`  Skipped (non-review): ${stats.skippedNonReview || 0}`);
console.log(`  Skipped (syndicated duplicate): ${stats.skippedSyndicated || 0}`);
console.log(`  Dedup winners dropped later, claims released (BRO-5901): ${stats.dedupClaimsReleased || 0}`);
console.log(`  Skipped (cross-outlet duplicate): ${stats.skippedCrossOutletDupe || 0}`);
console.log(`  Copies kept because their original is not on the page: ${stats.copyKeptOriginalGone || 0}`);
console.log(`  Skipped (previews shows): ${stats.skippedPreviewsShows || 0}`);
console.log(`  Skipped (upcoming shows): ${stats.skippedUpcomingShows || 0}`);
console.log(`  Skipped (orphan directories): ${stats.skippedOrphanDirs || 0}`);
console.log(`  Skipped (tour contamination): ${stats.skippedTourContamination || 0}`);
console.log(`  Skipped (film/TV contamination): ${stats.skippedFilmTvContamination || 0}`);
console.log(`  Skipped (date mismatch >30d): ${stats.skippedDateMismatch || 0}`);
console.log(`  Skipped (director cross-check): ${stats.skippedDirectorMismatch || 0}`);
console.log(`  Inherited from earlier-run entries (priorRuns): ${stats.priorRunInherited || 0}`);
console.log(`  Skipped (URL-year cross-production): ${stats.skippedUrlYearMismatch || 0}`);
console.log(`  Rerouted to sibling (URL-year): ${stats.reroutedToSibling || 0}`);
if (stats.rerouteCollisionDropped > 0) {
  console.log(`  Reroute collision dropped: ${stats.rerouteCollisionDropped}`);
}
if (stats.rerouteFailedDropped > 0) {
  console.log(`  Reroute failed dropped: ${stats.rerouteFailedDropped}`);
}
console.log(`  Skipped (URL-year standalone): ${stats.skippedUrlYearStandalone || 0}`);
console.log(`  Skipped (wrong content/reasoning): ${stats.skippedWrongContent || 0}`);
if (stats.skippedFullTextWrongAuthor > 0) {
  console.log(`  Skipped (fullTextWrongAuthor, no excerpts): ${stats.skippedFullTextWrongAuthor}`);
}
if (stats.skippedSuspectedMisattribution > 0) {
  console.log(`  Skipped (suspected misattribution via critic-registry): ${stats.skippedSuspectedMisattribution}`);
}
if (stats.fullTextWrongAuthorKeptAsExcerpt > 0) {
  console.log(`  Kept as excerpt (fullTextWrongAuthor with excerpts): ${stats.fullTextWrongAuthorKeptAsExcerpt}`);
}
if (stats.domainMismatchDetected > 0) {
  console.log(`  Detected (URL-domain mismatch, audit-only): ${stats.domainMismatchDetected}`);
}
console.log(`  Skipped (rejection reason): ${stats.skippedRejectionReason || 0}`);
console.log(`  Skipped (roundup article): ${stats.skippedRoundup || 0}`);
console.log(`  Skipped (duplicate text flag): ${stats.skippedDuplicateText || 0}`);
if (stats.circularDuplicateRecovered > 0) {
  console.log(`  Recovered (circular/stale duplicate flags): ${stats.circularDuplicateRecovered}`);
}
if (stats.staleDuplicateTextCleared > 0) {
  console.log(`  Recovered (stale duplicateTextOf — text changed): ${stats.staleDuplicateTextCleared}`);
}
if (stats.dupeRefExcludedRecovered > 0) {
  console.log(`  Recovered (duplicate ref would be excluded by other guards): ${stats.dupeRefExcludedRecovered}`);
}
if (stats.staleContentVerificationCleared > 0) {
  console.log(`  Recovered (stale contentVerification — text fetched after verification): ${stats.staleContentVerificationCleared}`);
}
console.log(`  Resolved (default critic from outlet registry): ${stats.resolvedDefaultCritic || 0}`);
console.log(`  Skipped (unknown critic dedup): ${stats.skippedUnknownCriticDedup || 0}`);
console.log(`  Skipped (placeholder-byline twin of a named review): ${stats.skippedPlaceholderBylineTwin || 0}`);
console.log(`  Skipped (glued-byline twin of a full review): ${stats.skippedGluedBylineTwin || 0}`);
console.log(`  Skipped (same article under another critic, same outlet): ${stats.skippedSameArticleNamedTwin || 0}`);
console.log(`  Unknown-twin URL carried to named entry: ${stats.unknownTwinUrlCarried || 0}`);
console.log(`  Skipped (unknown outlet dedup): ${stats.skippedUnknownOutletDedup || 0}`);
console.log(`  Skipped (fingerprint dedup): ${stats.skippedFingerprintDedup || 0}`);
console.log(`  Skipped (excerpt fingerprint dedup): ${stats.skippedExcerptFingerprintDedup || 0}`);
console.log(`  Skipped (cross-show duplicate text): ${stats.skippedCrossShowDupe || 0}`);
if (stats.crossShowDupeDetails && stats.crossShowDupeDetails.length > 0) {
  stats.crossShowDupeDetails.forEach(d => console.log(`    - ${d}`));
}
if ((stats.crossShowDupeDetails && stats.crossShowDupeDetails.length > 0) ||
    (stats.withinShowDupeDetails && stats.withinShowDupeDetails.length > 0)) {
  // Persist every dropped cross-show/within-show fingerprint collision to a durable
  // audit file so future collisions surface automatically instead of requiring a
  // manual full-catalog scan (card #344, 2026-07-23 — 51 collisions found this way).
  // Written ONLY when there's something to report (mirrors rebuild-regression.json's
  // own pattern below) — a dropped review always shrinks reviews.json for that show,
  // so this file changing already correlates with a reviews.json diff and needs no
  // separate has_changes gating in rebuild-reviews.yml's "Check for changes" step.
  const collisionAuditDir = path.join(__dirname, '../data/audit');
  if (!fs.existsSync(collisionAuditDir)) fs.mkdirSync(collisionAuditDir, { recursive: true });
  fs.writeFileSync(
    path.join(collisionAuditDir, 'cross-show-fingerprint-collisions.json'),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      droppedCrossShow: stats.crossShowDupeDetails || [],
      droppedWithinShow: stats.withinShowDupeDetails || [],
    }, null, 2) + '\n'
  );
}
console.log(`  Skipped (within-show duplicate text): ${stats.skippedWithinShowDupe || 0}`);
if (stats.withinShowDupeDetails && stats.withinShowDupeDetails.length > 0) {
  stats.withinShowDupeDetails.slice(0, 30).forEach(d => console.log(`    - ${d}`));
  if (stats.withinShowDupeDetails.length > 30) {
    console.log(`    ... +${stats.withinShowDupeDetails.length - 30} more`);
  }
}
console.log(`  Skipped (show not mentioned, no excerpts): ${stats.skippedShowNotMentioned || 0}`);
console.log(`  Pull quotes on the settled path (BRO-7766): ${stats.pullQuoteSettled || 0} settled, ${stats.pullQuoteResettled || 0} changed after the tier step (full path)`);
if (stats.showIdMismatches > 0) {
  console.log(`  ⚠️  showId mismatches (file vs directory): ${stats.showIdMismatches}`);
}
if (stats.showNotMentionedAutoCleared > 0) {
  console.log(`  Auto-cleared stale showNotMentioned (fullText valid): ${stats.showNotMentionedAutoCleared}`);
}
if (stats.showNotMentionedCvCleared > 0) {
  console.log(`  Auto-cleared stale showNotMentioned (LLM-verified valid, wrongFullText restored): ${stats.showNotMentionedCvCleared}`);
}
if (stats.showNotMentionedCvSkippedHallucination > 0) {
  console.log(`  Skipped CV-based restore (LLM verified valid but wrongFullText fails keyword check — likely hallucination): ${stats.showNotMentionedCvSkippedHallucination}`);
}
if (stats.showNotMentionedWithExcerpts > 0) {
  console.log(`  Show not mentioned but has excerpts (allowed): ${stats.showNotMentionedWithExcerpts}`);
}
if (stats.wrongProdWEOBAutoCleared > 0) {
  console.log(`  Auto-cleared wrongProduction (WE/OB URL-year exempt): ${stats.wrongProdWEOBAutoCleared}`);
}
if (stats.recoveredFromGarbage > 0) {
  console.log(`  Recovered from garbageFullText: ${stats.recoveredFromGarbage}`);
}
if (stats.staleEnsembleCleared > 0) {
  console.log(`  Stale ensembleData cleared (non-ensemble model): ${stats.staleEnsembleCleared}`);
}
if (stats.skippedLowConfidenceOriginal > 0) {
  console.log(`  Skipped low-confidence originalScores: ${stats.skippedLowConfidenceOriginal}`);
}
if (stats.excerptMismatches > 0) {
  console.log(`  Excerpt-fullText mismatches (report only): ${stats.excerptMismatches}`);
  if (stats.excerptMismatchDetails) {
    for (const d of stats.excerptMismatchDetails.slice(0, 10)) {
      console.log(`    ${d.path}: ${d.field} (${d.matchRate} word overlap)`);
    }
    if (stats.excerptMismatchDetails.length > 10) {
      console.log(`    ...and ${stats.excerptMismatchDetails.length - 10} more`);
    }
  }
}

// URL date backfill summary
if (stats.urlDateBackfills > 0) {
  console.log(`\n📅 URL date backfills: ${stats.urlDateBackfills} reviews gained publishDate from URL`);
}
if (stats.textDateBackfills > 0) {
  console.log(`📅 Text date backfills: ${stats.textDateBackfills} reviews took a later text dateline over an article-id URL date`);
}
if (stats.openingDateFallbacks > 0) {
  console.log(`📅 Opening date fallbacks: ${stats.openingDateFallbacks} reviews used show opening date as publishDate`);
}
if (stats.urlDateSuspect && stats.urlDateSuspect.length > 0) {
  console.log(`  ⚠️  URL-date suspect (year before show opens): ${stats.urlDateSuspect.length}`);
  stats.urlDateSuspect.slice(0, 10).forEach(d =>
    console.log(`    ${d.showId}/${d.file}: URL date ${d.urlDate}, show opens ${d.showYear} (${d.source})`)
  );
  if (stats.urlDateSuspect.length > 10) {
    console.log(`    ...and ${stats.urlDateSuspect.length - 10} more`);
  }
}

// Explicit rating summary
const explicitCount = (stats.scoreSources['explicit-stars'] || 0) +
                      (stats.scoreSources['explicit-outOf'] || 0) +
                      (stats.scoreSources['explicit-slash'] || 0) +
                      (stats.scoreSources['explicit-letterGrade'] || 0);
if (explicitCount > 0) {
  console.log(`\nExplicit ratings extracted from text: ${explicitCount}`);
}

// Thumb validation summary
if (stats.thumbValidatedLlm > 0) {
  console.log(`\nThumb-validated LLM scores (confidence upgraded): ${stats.thumbValidatedLlm}`);
  console.log(`  (Aggregator thumbs agreed with LLM direction, boosting confidence)`);
}
if (stats.borderlineRaves > 0) {
  console.log(`\nBorderline raves (score 78-82, high conf): ${stats.borderlineRaves}`);
  console.log(`  Queued for the daily model adjudicator (2+ corroborating signals): ${stats.borderlineRavesFlagged || 0}`);
}
if (stats.bwwScoreLlmConflicts > 0) {
  console.log(`  BWW score-LLM conflicts (>30pt divergence): ${stats.bwwScoreLlmConflicts}`);
}
if (stats.bwwInternalConflicts > 0) {
  console.log(`  BWW thumb/score internal conflicts: ${stats.bwwInternalConflicts}`);
}

// Ensemble quality gate report
const blockedSingleModel = stats.blockedSingleModel || 0;
if (blockedSingleModel > 0) {
  console.log(`\nENSEMBLE QUALITY GATE:`);
  console.log(`  Blocked (no ensemble data): ${blockedSingleModel}`);
  console.log(`  → Run ensemble scoring to fix: gh workflow run "LLM Ensemble Score Reviews" -f needs_rescore=true`);
}

console.log('\nScore sources:');
Object.entries(stats.scoreSources).forEach(([source, count]) => {
  if (count > 0) {
    console.log(`  ${source}: ${count} (${(count/stats.totalReviews*100).toFixed(1)}%)`);
  }
});

// BRO-4770: non-blocking, the override still wins (see the P0b check in the review loop)
if (humanOverridesOutsideBand.length > 0) {
  console.log(`\n::warning::${humanOverridesOutsideBand.length} humanReviewScore override(s) sit outside the critic's own star band`);
  humanOverridesOutsideBand.slice(0, 20).forEach(l => console.log(`  ${l}`));
  if (humanOverridesOutsideBand.length > 20) console.log(`  ...and ${humanOverridesOutsideBand.length - 20} more`);
}

// Show per-show counts
console.log('\n=== REVIEWS PER SHOW ===\n');
const showCounts = Object.entries(stats.byShow)
  .map(([show, data]) => ({ show, ...data }))
  .sort((a, b) => b.reviews - a.reviews);

showCounts.forEach(({ show, files, reviews, skipped }) => {
  const skipNote = skipped > 0 ? ` (${skipped} skipped - no score)` : '';
  console.log(`  ${show}: ${reviews} reviews${skipNote}`);
});

if (skippedReviews.length > 0) {
  console.log(`\n=== SKIPPED REVIEWS (${skippedReviews.length}) ===`);
  console.log('These need scoring before they can be included:');

  // Group by show
  const byShow = {};
  skippedReviews.forEach(r => {
    byShow[r.showId] = byShow[r.showId] || [];
    byShow[r.showId].push(r);
  });

  Object.entries(byShow).forEach(([show, reviews]) => {
    console.log(`\n  ${show}:`);
    reviews.slice(0, 5).forEach(r => {
      console.log(`    - ${r.outlet} (${r.critic || 'unknown'})`);
    });
    if (reviews.length > 5) {
      console.log(`    ... and ${reviews.length - 5} more`);
    }
  });
}

// WARNING: Reviews that should have LLM scores but don't
if (stats.unscoredWithText.length > 0) {
  console.log(`\n⚠️  WARNING: ${stats.unscoredWithText.length} REVIEWS NEED LLM SCORING`);
  console.log('These have scorable text (100+ chars) but no LLM score.');
  console.log('Run: gh workflow run "LLM Ensemble Score Reviews" to score them.\n');

  // Group by show
  const byShow = {};
  stats.unscoredWithText.forEach(r => {
    const show = r.path.split('/')[0];
    byShow[show] = (byShow[show] || 0) + 1;
  });

  console.log('By show:');
  Object.entries(byShow).sort((a, b) => b[1] - a[1]).slice(0, 10).forEach(([show, count]) => {
    console.log(`  ${show}: ${count}`);
  });
  if (Object.keys(byShow).length > 10) {
    console.log(`  ... and ${Object.keys(byShow).length - 10} more shows`);
  }
}

// Write the review queue (needs-human-review.json; despite the name, adjudicate-review-queue.js settles it by model daily).
// Always write, even if empty, to clear stale data.
{
  const auditDir = path.join(__dirname, '../data/audit');
  if (!fs.existsSync(auditDir)) {
    fs.mkdirSync(auditDir, { recursive: true });
  }

  const auditPath = path.join(auditDir, 'needs-human-review.json');
  const auditOutput = {
    _meta: {
      generatedAt: new Date().toISOString(),
      totalFlagged: humanReviewQueue.length,
      reasons: {}
    },
    reviews: humanReviewQueue
  };

  // Count by reason
  humanReviewQueue.forEach(r => {
    auditOutput._meta.reasons[r.reason] = (auditOutput._meta.reasons[r.reason] || 0) + 1;
  });

  fs.writeFileSync(auditPath, JSON.stringify(auditOutput, null, 2) + '\n');
  // BRO-7050: deterministic (sorted, no timestamp) so an unchanged corpus rewrites an identical file.
  fs.writeFileSync(path.join(path.dirname(auditPath), 'single-verdict-holds.json'), JSON.stringify({
    _meta: { issue: 'BRO-7050', count: soloVerdictHoldLog.length },
    holds: soloVerdictHoldLog.slice().sort((a, b) => (a.showId + a.file + a.kind).localeCompare(b.showId + b.file + b.kind)),
  }, null, 2) + '\n');
  if (humanReviewQueue.length > 0) {
    console.log(`\nHUMAN REVIEW QUEUE: ${humanReviewQueue.length} reviews flagged`);
    Object.entries(auditOutput._meta.reasons).forEach(([reason, count]) => {
      console.log(`  ${reason}: ${count}`);
    });
    console.log(`  Written to: ${auditPath}`);
  } else {
    console.log(`\nHUMAN REVIEW QUEUE: 0 reviews flagged (all clear)`);
  }
}

// Report auto-detected wrong production reviews
if (stats.suspectedWrongProduction && stats.suspectedWrongProduction.length > 0) {
  console.log(`\nAUTO-EXCLUDED ${stats.suspectedWrongProduction.length} review(s) published >60 days before show previews:`);
  for (const r of stats.suspectedWrongProduction) {
    console.log(`  ${r.showId}: ${r.outlet}/${r.critic} (${r.daysBefore} days before, score=${r.score})`);
  }
  console.log('  These are likely from off-Broadway, West End, or TV productions.');
  console.log('  To include a review despite early date, add "allowEarlyDate": true to the review file.');
}

// Report auto-detected post-closing reviews
if (stats.suspectedLateReviews && stats.suspectedLateReviews.length > 0) {
  console.log(`\nAUTO-EXCLUDED ${stats.suspectedLateReviews.length} review(s) published >6 months after show closed:`);
  for (const r of stats.suspectedLateReviews) {
    console.log(`  ${r.showId}: ${r.outlet}/${r.critic} (${r.monthsAfter} months after closing, score=${r.score})`);
  }
  console.log('  These are likely from revivals, off-Broadway, tours, or TV adaptations.');
  console.log('  To include a review despite late date, add "allowLateDate": true to the review file.');
}

// ========================================
// AUTO-REGISTER NEW OUTLETS
// ========================================
{
  // Collect all unique outletIds from just-built reviews
  const reviewOutletIds = new Set(allReviews.map(r => r.outletId).filter(Boolean));
  const registryIds = new Set();
  for (const [id, info] of Object.entries(outletRegistry.outlets)) {
    registryIds.add(id.toLowerCase());
    if (info.aliases) {
      for (const alias of info.aliases) registryIds.add(alias.toLowerCase());
    }
  }
  if (outletRegistry._aliasIndex) {
    for (const alias of Object.keys(outletRegistry._aliasIndex)) {
      registryIds.add(alias.toLowerCase());
    }
  }

  const newOutlets = [];
  for (const outletId of reviewOutletIds) {
    if (!registryIds.has(outletId.toLowerCase()) && !isJunkOutlet(outletId)) {
      newOutlets.push(outletId);
    }
  }

  // Build a URL → domain map from existing reviews to auto-populate domain field.
  // Collects ALL urls per outletId (not just the first) so a blocked/junk host
  // (facebook.com, an aggregator) encountered before the real outlet URL can't
  // win the hint — inferOutletDomainHint filters those out and majority-votes
  // the rest (task #766: a wrong "first URL wins" hint is how a domainless
  // outlet's registry entry could get seeded with the wrong domain).
  const { inferOutletDomainHint } = require('./lib/outlet-domain-hint');
  const outletUrlsSeen = {};
  for (const r of allReviews) {
    if (r.outletId && r.url) {
      if (!outletUrlsSeen[r.outletId]) outletUrlsSeen[r.outletId] = [];
      outletUrlsSeen[r.outletId].push(r.url);
    }
  }
  const outletDomainHints = {};
  for (const [outletId, urls] of Object.entries(outletUrlsSeen)) {
    const hint = inferOutletDomainHint(urls);
    if (hint) outletDomainHints[outletId] = hint;
  }

  // Show-category evidence per outlet, for inferOutletRegionFromCategories — both
  // at registration time (task #817) and in the backfill pass below (BRO-133).
  // Uses outletShowCategoriesRaw, collected from EVERY review file touched during
  // the per-file loop above (not just allReviews' included-only set) — see that
  // collector's declaration for why: an outlet whose reviews are excluded (the
  // exact bug this backfill fixes) must still be able to prove its own market.
  const { backfillMissingOutletRegions, retractContradictedOutletRegions } = require('./lib/outlet-region-map');
  const outletShowCategories = outletShowCategoriesRaw;

  const skippedAliasCollisionOutlets = [];
  const skippedAliasCollisionDetails = [];
  // BRO-4370 / BRO-4401: an outlet is auto-registered only WITH a resolvable
  // domain. A critic-name id, an id with no URL evidence, or a domain that
  // collides with a registered outlet is parked in
  // data/audit/outlet-registry-staging.json instead of becoming a
  // `domain: null` row (the rows that pushed the null-domain ceiling to
  // 51/50 and registered three critics as outlets on 2026-09-29). Decision
  // logic lives in scripts/lib/outlet-auto-register.js.
  const {
    STAGING_RELATIVE_PATH: OUTLET_STAGING_RELATIVE_PATH,
    criticNameSlugs,
    decideOutletAutoRegistration,
    deriveOutletDisplayName,
    isMastheadConfirmedOneWordName,
    mergeStagingEntries,
  } = require('./lib/outlet-auto-register');
  const stagedOutlets = [];
  const outletNamesSeen = {};
  const reviewCountByOutlet = {};
  const exampleShowByOutlet = {};
  for (const r of allReviews) {
    if (!r.outletId) continue;
    reviewCountByOutlet[r.outletId] = (reviewCountByOutlet[r.outletId] || 0) + 1;
    if (r.outlet) (outletNamesSeen[r.outletId] = outletNamesSeen[r.outletId] || []).push(r.outlet);
    if (!exampleShowByOutlet[r.outletId]) exampleShowByOutlet[r.outletId] = r.showId || null;
  }
  if (newOutlets.length > 0) {
    // Auto-add missing outlets with tier 3 (region is filled in by the
    // backfill pass below, which runs over the whole registry including
    // these brand-new entries)
    const { wouldCauseDomainCollision } = require('./lib/outlet-registry-domain-collisions');
    const { wouldCauseAliasCollision, findOutletAliasCollisions } = require('./lib/outlet-alias-collision');
    // Registry names PLUS every criticName in this rebuild: the registry is
    // built from attributed reviews, so a byline mis-filed as an outlet is
    // precisely the name it does not know yet (BRO-4370's three ids were all
    // absent from it) — but the same name rides on the correctly attributed
    // twin record in this very run.
    const criticSlugs = criticNameSlugs(criticRegistry, allReviews);
    // BRO-5732: a masthead name found for a parked outlet (audit-registry-slug-displaynames --fetch --apply)
    let stagedMastheads = {};
    try {
      const prevStaged = JSON.parse(fs.readFileSync(path.join(__dirname, '..', OUTLET_STAGING_RELATIVE_PATH), 'utf8')).staged || [];
      for (const e of prevStaged) if (e && e.outletId && e.mastheadName) stagedMastheads[e.outletId] = e.mastheadName;
    } catch { /* no staging file yet */ }
    for (const outletId of newOutlets) {
      const hintDomain = outletDomainHints[outletId] || null;
      const { displayName, inferred: displayNameInferred } = deriveOutletDisplayName({
        outletId,
        reviewOutletNames: outletNamesSeen[outletId] || [],
        siteNames: stagedMastheads[outletId] ? [stagedMastheads[outletId]] : [],
        domain: hintDomain,
      });
      // BRO-5732: never store the slug-derived name; decideOutletAutoRegistration stages it below.
      const candidateEntry = { displayName, tier: require('./lib/regular-poster').newOutletTier(hintDomain), aliases: [outletId], autoRegistered: true };
      // BRO-10418: the homepage itself gave this one-word name, so the slug audits must not ask about it.
      if (isMastheadConfirmedOneWordName(outletId, { displayName, inferred: displayNameInferred })) candidateEntry.displayNameReviewed = true;
      // A new outlet whose id/displayName (raw or "the "-stripped) lands on
      // an already-registered outlet's identity is a silent semantic
      // duplicate (the-la-times/latimes, task #1838/#1843) — it would
      // silently steal that outlet's byline-matched reviews. Unlike domain
      // (nullable), there's no field to degrade here: refuse to write the
      // entry at all. The review still resolves fine by its literal
      // outletId — getOutletTier/getOutletDisplayName both degrade
      // gracefully for an unregistered id (tier 3, raw-id display) — and
      // validate-data.js's unknown-outlet check is informational, not a
      // hard failure. Checked against outletRegistry.outlets AS MUTATED SO
      // FAR this loop, so two colliding new outlets registered in the same
      // batch are each caught against what came before them.
      //
      // Known trade-off (Codex adversarial review, #1843 ship-check): staying
      // unregistered also makes this outlet permanently eligible for
      // cross-market-guard.js's "COMPLETELY unregistered" bootstrap exemption
      // (evaluateForwardCrossMarketGuard, task #817) — a US outlet review of a
      // West End show that would otherwise be flagged silently passes until a
      // human resolves the collision in outlet-registry.json. Accepted:
      // registering it WOULD have applied that same forward guard, but under
      // a stolen/near-duplicate identity — i.e. this trades "unflagged for a
      // rare collision candidate" for "never silently steals another
      // outlet's byline-matched reviews," which is the worse failure mode.
      if (wouldCauseAliasCollision(outletRegistry.outlets, outletRegistry._aliasIndex, outletId, candidateEntry)) {
        skippedAliasCollisionOutlets.push(outletId);
        // Recompute the specific colliding key/outlet(s) for the persisted
        // audit trail below — only on the rare skip path, not the hot loop.
        const withCandidate = { ...outletRegistry.outlets, [outletId]: candidateEntry };
        const collisions = findOutletAliasCollisions(withCandidate, outletRegistry._aliasIndex)
          .filter((c) => c.outletIds.includes(outletId));
        skippedAliasCollisionDetails.push({ outletId, collisions });
        console.warn(`⚠️  SKIPPED auto-registering "${outletId}" — would create an alias collision with an existing outlet (near-duplicate identity). Left unregistered; resolve manually in outlet-registry.json.`);
        continue;
      }
      // A hint domain inferred from this outlet's own URLs can still collide
      // with an already-registered outlet — e.g. a venue-disambiguated
      // "the-times-barbican" shares thetimes.co.uk with "times-uk". Writing
      // that domain straight through would trip validate-data.js's
      // domain-collision gate the instant this commit lands (task #1776).
      // That case, a critic-name id, and a hint-less id are all STAGED
      // rather than written with domain:null (BRO-4370).
      const decision = decideOutletAutoRegistration({
        outletId,
        domainHint: hintDomain,
        domainCollides: !!hintDomain && wouldCauseDomainCollision(outletRegistry.outlets, outletId, hintDomain),
        criticSlugs,
        displayNameInferred,
      });
      if (decision.action === 'stage') {
        stagedOutlets.push({
          outletId,
          reason: decision.reason,
          domainHint: hintDomain,
          reviewCount: reviewCountByOutlet[outletId] || 0,
          exampleShowId: exampleShowByOutlet[outletId] || null,
        });
        console.warn(`⚠️  STAGED "${outletId}" instead of auto-registering (${decision.reason}) — resolve in ${OUTLET_STAGING_RELATIVE_PATH}`);
        continue;
      }
      outletRegistry.outlets[outletId] = {
        ...candidateEntry,
        domain: decision.domain
      };
    }
  }

  // Persist the staging list (self-pruning: an id that has since been
  // registered, or whose reviews are gone, drops out). Written whenever it
  // CHANGES, not only when something was staged this run, so a resolved
  // entry actually leaves the file.
  {
    const stagingPath = path.join(__dirname, '..', OUTLET_STAGING_RELATIVE_PATH);
    let existingStaged = [];
    try {
      existingStaged = JSON.parse(fs.readFileSync(stagingPath, 'utf8')).staged || [];
    } catch { /* first run, or unreadable — start empty */ }
    const registeredLower = new Set(Object.keys(outletRegistry.outlets).map((id) => id.toLowerCase()));
    // Prune a parked id only once it is registered, or once NO review file
    // carries it any more (outletShowCategoriesRaw is collected from every
    // file touched, included or not). Pruning on mere exclusion from this
    // build would let audit-outlet-registry.js --strict — which scans every
    // file — report the still-present id as a NEW gap (ship-check finding).
    const seenInAnyFile = (id) => reviewOutletIds.has(id)
      || Object.prototype.hasOwnProperty.call(outletShowCategoriesRaw, id)
      || Object.prototype.hasOwnProperty.call(outletShowCategoriesRaw, String(id).toLowerCase());
    const merged = mergeStagingEntries(existingStaged, stagedOutlets, {
      nowIso: new Date().toISOString(),
      stillUnregistered: (id) => !registeredLower.has(String(id).toLowerCase()) && seenInAnyFile(id),
    });
    const fingerprint = (list) => JSON.stringify(list.map((e) => [e.outletId, e.reason, e.reviewCount || 0, e.domainHint || null, e.mastheadName || null]).sort());
    const before = fingerprint(existingStaged);
    const after = fingerprint(merged);
    if (before !== after || (stagedOutlets.length > 0 && !fs.existsSync(stagingPath))) {
      try {
        fs.mkdirSync(path.dirname(stagingPath), { recursive: true });
        fs.writeFileSync(stagingPath, JSON.stringify({
          _comment: 'Outlets seen on included reviews that the rebuild REFUSED to auto-register (BRO-4370): no resolvable domain, a critic name, or a domain collision. Resolve by adding the outlet to data/outlet-registry.json with a domain, merging it into the right outlet, or fixing the review files; the rebuild prunes resolved rows on its next run.',
          updatedAt: new Date().toISOString(),
          staged: merged,
        }, null, 2) + '\n');
      } catch (stagingErr) {
        console.warn(`  Could not write ${OUTLET_STAGING_RELATIVE_PATH}: ${stagingErr.message}`);
      }
    }
    if (stagedOutlets.length > 0) {
      console.warn(`\n⚠️  STAGED ${stagedOutlets.length} unregistered outlet(s) (no resolvable domain / critic name / domain collision): ${stagedOutlets.map((s) => s.outletId).sort().join(', ')}`);
      console.warn(`  Listed in ${OUTLET_STAGING_RELATIVE_PATH}; they resolve as tier 3 / raw-id display until a human gives them a domain or merges them.`);
    }
  }

  // Backfill region on outlets that are registered but region-less — covers
  // both the newOutlets just added above and pre-existing entries (BRO-133).
  // Retract first: a retracted outlet is marked regionCorrectedBy, which the
  // backfill skips, so the stamp cannot come straight back (BRO-5896). Skipped on
  // a --show= run: its evidence covers one show, not the outlet's whole corpus.
  const retractedOutlets = SHOW_FILTER ? [] : retractContradictedOutletRegions(outletRegistry.outlets, outletMarketShowsRaw);
  if (retractedOutlets.length > 0) {
    console.log(`\n↩️  RETRACTED wrong region:'london' on ${retractedOutlets.length} outlet(s) (BRO-5896): ${retractedOutlets.map(r => `${r.id} (${r.nycShows} NYC / ${r.londonShows} London shows)`).join(', ')}`);
  }
  const backfilledOutlets = backfillMissingOutletRegions(outletRegistry.outlets, outletShowCategories, isLondonMarket, undefined, outletMarketShowsRaw);

  // Staged ids were NOT written to the registry — counting them here would
  // rewrite + commit data/outlet-registry.json on every one of ~20 workflows'
  // runs for as long as anything stays parked (ship-check P0).
  const stagedOutletIdSet = new Set(stagedOutlets.map((s) => s.outletId));
  const registeredOutlets = newOutlets.filter(id => !skippedAliasCollisionOutlets.includes(id) && !stagedOutletIdSet.has(id));

  if (registeredOutlets.length > 0 || backfilledOutlets.length > 0 || retractedOutlets.length > 0) {
    if (outletRegistry._meta) {
      outletRegistry._meta.lastUpdated = new Date().toISOString();
    }
    const registryPath = path.join(__dirname, '..', 'data', 'outlet-registry.json');
    fs.writeFileSync(registryPath, JSON.stringify(outletRegistry, null, 2));
    if (registeredOutlets.length > 0) {
      console.log(`\n✅ AUTO-REGISTERED ${registeredOutlets.length} new outlet(s) in outlet-registry.json (Tier 3):`);
      for (const id of registeredOutlets.sort()) {
        console.log(`  + ${id}`);
      }
      console.log('  Review tiers manually if needed.');
    }
    if (backfilledOutlets.length > 0) {
      console.log(`\n✅ BACKFILLED region:'london' on ${backfilledOutlets.length} previously region-less outlet(s) (BRO-133):`);
      for (const id of backfilledOutlets.sort()) {
        console.log(`  + ${id}`);
      }
    }
    console.log('  ⚠ IMPORTANT: Commit data/outlet-registry.json in THIS (public) repo (BRO-1084 — it is no longer private-repo-owned).');
    console.log('    Quick commit: git add data/outlet-registry.json && git commit -m "data: register new outlet(s)" && git push');
  }

  if (skippedAliasCollisionOutlets.length > 0) {
    console.warn(`\n⚠️  SKIPPED ${skippedAliasCollisionOutlets.length} new outlet(s) — alias collision with an existing outlet (see warnings above): ${skippedAliasCollisionOutlets.sort().join(', ')}`);
    console.warn('  These outletIds fall back to tier 3 / raw-id display unregistered. Resolve manually in outlet-registry.json (merge into the colliding outlet, or rename to a non-colliding id).');
    // Persisted audit trail (task #1843 ship-check — Codex flagged that the
    // skip state previously existed only in an in-memory array + console
    // warning, so a CI log rotation loses the only record of what needs
    // manual resolution). Mirrors the existing rebuild-regression.json /
    // rebuild-show-drift.json pattern: single JSON object, overwritten each
    // run it fires, non-fatal on write failure.
    try {
      const auditDir = path.join(__dirname, '..', 'data', 'audit');
      if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
      fs.writeFileSync(path.join(auditDir, 'skipped-alias-collisions.json'), JSON.stringify({
        timestamp: new Date().toISOString(),
        skipped: skippedAliasCollisionDetails,
      }, null, 2) + '\n');
      console.warn('  Persisted: data/audit/skipped-alias-collisions.json');
    } catch (auditErr) {
      console.warn(`  Could not write skipped-alias-collisions.json: ${auditErr.message}`);
    }
  }
}

// Per-show 'rebuilt' terminals, but only for shows the SLA could be watching
// (changed 2026-08-08, task #388). The old loop emitted one line for every show
// with reviews — ~1,210 per run, ~60 runs/day — which was 256,240 of the
// 256,864 lines in data/audit/stage-latency.jsonl (99.87%). That blew the log's
// 40 MB rotation cap every ~3.5 days and rotated away the review-level history
// the time-to-publish SLA has to read, so the card's own acceptance criterion
// ("90% of reviews in the last two opening weekends") could never be evaluated.
//
// The scoping rule is readTrackedShowIds(): a show with a review-level stage
// event in the last 21 days. For every such show the terminal is emitted
// exactly as before, so scripts/lib/opening-night-sla.js clears and pages
// identically. Shows outside the set have no in-flight review for the SLA to
// clear, so their line carried no information.
//
// It must stay a PER-SHOW line. Collapsing this to one global line looked
// equivalent — every run is a full corpus rebuild — but it is not: showCounts
// is built from allReviews, so a show whose only review is unscored or excluded
// has never appeared here, and its stuck review correctly kept paging. A global
// line would clear it. That is not hypothetical: at the time of this change 2
// of the 13 shows with review-first-seen events in the log
// (entangled-12-scenes…, the-peculiar-patriot-off-broadway-2026) had never
// appeared in a single 'rebuilt' line. The one global line below is emitted for
// run-level visibility and the latency report's timing, and is deliberately NOT
// treated as a per-show terminal by any consumer.
try {
  const showCounts = allReviews.reduce((acc, r) => { acc[r.showId] = (acc[r.showId] || 0) + 1; return acc; }, {});
  // BRO-7661: only shows with an event newer than their last 'rebuilt' need a new
  // terminal (the first one after an event is all any consumer reads). Emitting
  // for every tracked show every run was 97% of the log and rotated review history
  // away in ~3 days. Falls back to the tracked set if the log is unreadable.
  const tracked = readPendingTerminalShowIds() || readTrackedShowIds();
  // The which-shows decision lives in the lib so it is unit-tested (rule 15) —
  // inline, an inverted condition here would either flood the log again or
  // emit terminals for nobody, and no test would fail.
  const terminalShowIds = selectTerminalShowIds(Object.keys(showCounts), tracked);
  for (const showId of terminalShowIds) {
    emitStage({ showId, stage: 'rebuilt', metadata: { reviewCount: showCounts[showId] } });
  }
  const emitted = terminalShowIds.length;
  emitStage({
    stage: 'rebuilt',
    metadata: {
      scope: 'all-shows',
      showCount: Object.keys(showCounts).length,
      reviewCount: allReviews.length,
      perShowTerminalsEmitted: emitted,
    },
  });
} catch (e) { process.stderr.write(`[stage-latency] rebuild emit failed: ${e.message}\n`); }

console.log('\n=== DONE ===');
if (awaitingRefetchFlagSkipped > 0) {
  // Visible proof the #483 invariant is live. A silent guard is how the last
  // three sessions could not tell a working fix from an unexercised one.
  console.log(`\n#483 invariant: withheld ${awaitingRefetchFlagSkipped} exclusion-flag write(s) on records awaiting URL-correction refetch`);
}
console.log(`\nReviews saved to: ${reviewsJsonPath}`);

// BRO-7945 class guard (advisory, never fails the rebuild): scored+includable files whose outlet is absent from
// the reviews.json just written must each carry a recorded drop reason in this run's per-show exclusion ledger.
// Full rebuilds only (a --show= run judges every show against a partial reviews.json). Log-only: the summary and
// SILENT rows go to this job's log; no committed artifact, so no unaudited data/audit/ path joins the push.
if (!SHOW_FILTER && process.env.SCORED_ABSENT_AUDIT_DISABLED !== 'true') {
  // This run's own exclusions and corpus, so the audit never reads a stale ledger or another checkout.
  const ledgers = new Map(Object.entries(stats.byShow).map(([sid, st]) => [sid, new Map((st.exclusions || []).map((e) => [e.file, e.reason]))]));
  try { require('./audit-scored-absent').run({ argv: ['--grace-hours=48'], ledgers, textsDir: reviewTextsDir }); }
  catch (e) { process.stderr.write(`[scored-absent] advisory audit failed: ${e.message}\n`); }
}
