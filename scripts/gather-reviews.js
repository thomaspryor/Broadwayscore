#!/usr/bin/env node
/**
 * Gather Reviews Script
 *
 * Automated review gathering for Broadway shows.
 * This script powers the gather-reviews.yml GitHub Action.
 *
 * Process:
 * 1. Search aggregators (DTLI, Show Score) for reviews
 *    - Show Score: Uses Playwright to scroll through carousel and extract ALL critic reviews
 *    - URL patterns try -broadway suffix first to avoid redirects to off-broadway shows
 * 2. Search individual outlets via Google SERP (ScrapingBee/Bright Data)
 * 3. Create review-text files for each found review
 * 4. Rebuild reviews.json
 *
 * Show Score Technical Notes:
 * - Show Score paginates critic reviews in a carousel (only 8 visible initially)
 * - Playwright scrolls through the carousel to load all reviews
 * - URLs like /broadway-shows/redwood can redirect to /off-off-broadway-shows/redwood
 * - We detect these redirects and try -broadway suffix patterns first
 *
 * Usage:
 *   node scripts/gather-reviews.js --shows=show-id-1,show-id-2
 *   node scripts/gather-reviews.js --shows=all-out-2025
 *   node scripts/gather-reviews.js --shows=show-id --validate-urls  # Content-check roundup URLs
 *   node scripts/gather-reviews.js --shows=show-id --opening-night  # Forces fresh aggregator
 *     fetches and rejects SERP hits whose embedded URL year doesn't match the
 *     show's opening year (BRO-736) — for revivals/transfers, use on the show's
 *     actual opening day so an undeclared prior production's press can't leak in.
 *
 * Environment Variables:
 *   SCRAPINGBEE_API_KEY - Required for SERP-based outlet discovery
 *   BRIGHTDATA_TOKEN - Fallback for SERP discovery
 *   ANTHROPIC_API_KEY - Optional (used by other pipelines, not by this script)
 *
 * Dependencies:
 *   - playwright (optional but recommended for full Show Score extraction)
 */

const { isOffBroadwayUrlForBroadwayShow } = require('./lib/review-url-market-guard');
const { hasExcerpt: hasAnyExcerpt } = require('./lib/excerpt-fields');
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { dropWrongProductionProvenance } = require('./lib/wrongproduction-provenance');
const { stripProductionYearSuffix } = require('./lib/slug-year');
const fs = require('fs');
const { withTimeout } = require('./lib/with-timeout');
const path = require('path');
const https = require('https');
const {
  normalizeOutlet,
  normalizeCritic,
  normalizePublishDate,
  generateReviewFilename,
  findExistingReviewFile,
  generateReviewKey,
  getOutletDisplayName,
  timeoutEditionMismatch,
  mergeReviews,
  validateCriticOutlet,
  resolveOutletFromUrl,
  isJunkOutlet,
  isProfileUrl,
  normalizeUrl,
  isRegisteredOutlet,
  isSuspiciousOutletId,
  AGGREGATOR_SCORE_SOURCES,
  WIRE_SERVICE_OUTLETS,
  outletOwnsUrlDomainIgnoringPath,
} = require('./lib/review-normalization');
const { resolveUrlEditionOutletId } = require('./lib/outlet-canonicalize');
const { applyGuardianPublication } = require('./lib/guardian-publication');
const { fallbackOutletIdFromHost, resolveUnlabelledShowScoreOutlet } = require('./lib/show-score-outlet-identity');
const { findSiblingUrlOwner, currentUrlOfMovedReview } = require('./lib/review-url-collision');
const { extractBwwThumbIcons, pairBwwThumbsByCritic } = require('./lib/bww-thumb-pairing');
const { findMatchingReviewFile } = require('./lib/review-file-match');
const { verifyProduction, quickDateCheck, getShowData, verifierCategoryFor } = require('./lib/production-verifier');
const { shouldFillDefaultCritic } = require('./lib/critic-fill-rules');
const { cleanText } = require('./lib/text-cleaning');
const { classifyContentTier } = require('./lib/content-quality');
const { isNotBroadway } = require('./lib/content-filters');
const { shouldTakeUrlOwnership, existingCopyYieldsUrl, extractYear, showRunYears, sameShowTitle } = require('./lib/url-cross-production');
const { hasOnlyForwardTenseTourMention } = require('./lib/excerpt-validation');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const { incomingCrossProductionReason, crossProductionMergeRefusal } = require('./lib/merge-date-guard');
const { isLikelyTourReview, urlLooksLikeReview, urlOrTitleLooksLikeReview, isWrongShowUnknownLocked, getWrongProductionReasonForUnknownCritic, getWrongProductionReasonForBww, shouldRouteUnknownCriticToPending, shouldSkipWrongProductionAudit, shouldSkipCrossShowUrlFlag, isRoundupUrl, isRoundupPageAsReview, isVerifiedDiscoverySource } = require('./lib/review-guards');
const { isWithinPriorRun, hasDeclaredPriorRuns, isWithinTourLeg, hasDeclaredTourLegs } = require('./lib/wrong-production-autoclear');
const { canonicalizeCritic } = require('./lib/critic-canonicalization');
const { isBroadwayUrl } = require('./lib/venue-classification');
const { isAggregatorUrlMismatch, isAggregatorReviewSource, shouldSkipAggregatorUrlWrite, shouldRefuseAggregatorOutletRefinement } = require('./lib/aggregator-domains');
const { resolveWriteTarget, routingFlagFields, buildSiblingIndex, tourDecision } = require('./lib/market-routing');
const { recordMarketMisroute: _recordMarketMisroute } = require('./lib/market-misroute-ledger');
const { isNationalTourRoundupSlug } = require('./lib/tour-roundup-candidate');
const { isBWWRoundupContent, validateBWWRoundupUrlMatchesShow, matchBWWRoundupUrlToShow, isCloudflareChallenge } = require('./lib/bww-roundup-validator');
const { pageTitleTypoMatch } = require('./lib/fuzzy-title-token');
const { parseArticleBodyReviews, scanRoundupOutletAnchors, orderAnchorCandidates, buildOutletRoster, shouldDeferRoundupUrl, roundupLabelOverride } = require('./lib/bww-roundup-parser');
const { roundupEntryDateFields } = require('./lib/publish-date-provenance');
const { parseBwwPostingAuthor, isMultiPersonOutlet, isMentionedPersonOutlet } = require('./lib/bww-jsonld-author');
// 1 Minute Critic direct-discovery. Mirrors opening-night-poller.js Layer 2b:
// omc-discovery covers OMC on a per-show RSS + date-window matcher, and was
// wired into the poller in BRO-4322 — but this manual/backfill path had no
// OMC coverage until now, so a `gather-reviews.js --show=…` re-ingest for
// The Maids or Heated Rivalry would still miss 1MC despite the poller now
// catching it on the cron. US markets only (omc-discovery is region=us).
const { discoverNewReviews: discoverOMCReviews, OUTLET_NAME: OMC_OUTLET_NAME } = require('./lib/omc-discovery');
const { discoverGoogleNewsReviews } = require('./lib/google-news-rss');
const { findBWWRoundupLinkOnHomepage } = require('./lib/bww-homepage-scan');
const { LETTER_GRADES, extractScore } = require('./lib/score-extractors');
const { shouldTriggerRebuild } = require('./lib/gather-reviews-rebuild-trigger');
const { discoverCorrectUrl, serpQuery, OUTLET_DOMAINS } = require('./lib/url-discovery');
const { partitionShowScoreReviews } = require('./lib/gap-ingest-policy');
const { showScoreSlugGuessBlockReason, showScoreLandingBlockReason, extractShowScoreCriticTiles } = require('./lib/show-score-discover');
const { withSpendShow } = require('./lib/provider-telemetry');
const { isSerpUrlWrongProductionForOpeningNight, computeSerpShare, exceedsOpeningNightSerpBudget, parseGatherReviewsFlags } = require('./lib/opening-night-discovery');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const { recordDeferredShows } = require('./lib/gather-deferred');
const { detectCrossShowUrlMismatch, getShowSlugIndex } = require('./lib/cross-show-url');
const { appendCrossShowUrlRow } = require('./lib/cross-show-url-ledger'); // BRO-6910
const { detectForeignTitlePosting, foreignTitleEntriesFromHtml, isForeignTitleReview } = require('./lib/bww-foreign-title');
const { listShowDirs } = require('./lib/list-show-dirs');
const { checkReviewTextsPreflight } = require('./lib/review-texts-preflight');
const { isRunningInCI } = require('./lib/regression-guard');
// firstSeenAt stamp + review-first-seen emit are centralized in review-file-writer
// (S2-T4) so this direct-write path and the shared writer behave identically.
const { stampFirstSeen, emitReviewFirstSeen } = require('./lib/review-file-writer');
const { defaultCriticForOutlet } = require('./lib/gather-default-critic');
const { mergePendingRecord } = require('./lib/pending-review-health');
const { namedNonReviewReason, wordpressAttachmentParentUrl } = require('./lib/non-review-url-patterns');
const {
  llmFallbackExtract,
  hasStructuralMarkers,
  countExpectedReviews,
  isPartialExtraction,
  mergeAggregatorReviews,
} = require('./lib/llm-extractor');
const { shouldRetryUrlDiscovery, recordSerpAttempt } = require('./lib/review-guards');
const { computeReplacementPreserve, AGGREGATOR_FIELDS } = require('./lib/wrongprod-replacement-preserve');
const { applyUrlChangeInvariant } = require('./lib/url-change-invariant');
const { safeWriteReview, preserveFlaggedFields, invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');
const { aggregatorStubRejection } = require('./lib/aggregator-stub-guard');
const { evaluateCreditedPersonAsCritic } = require('./lib/creative-as-critic');

/**
 * Write a BWW/LBO aggregator-excerpt stub to disk.
 *
 * Task #653/#816: the caller's findExistingReviewFile() lookup deliberately
 * skips wrongProduction/duplicateOf files, so a flagged file can already live
 * at this exact canonical path even though that lookup (plus the caller's
 * fs.existsSync guard) came back "no existing file" — a raw writeFileSync
 * would clobber it, dropping the exclusion flags and re-admitting
 * contamination on the next rebuild. safeWriteReview preserves
 * PROTECTED_FIELDS; preserveFlaggedFields also strips the stub's own
 * contentTier ('excerpt') so a flagged file's 'invalid' tier isn't clobbered
 * by this explicit overwrite (safeWriteReview only restores a PROTECTED
 * field when the incoming write omits it).
 */
function saveAggregatorStub(filePath, stub) {
  // BRO-4884: this path had none of createReviewFile()'s outlet/critic guards.
  const rejection = aggregatorStubRejection({ outletId: stub.outletId, criticName: stub.criticName, show: _showsById().get(stub.showId) || null });
  if (rejection) {
    console.log(`    ✗ Skipping stub ${path.basename(filePath)}: ${rejection}`);
    return false;
  }
  if (!stub.excerptAddedAt) stub.excerptAddedAt = new Date().toISOString(); // BRO-7505: a stub carries no other stamp
  safeWriteReview(filePath, preserveFlaggedFields(filePath, stub));
  return true;
}
const { domainMatchesExpected, fetchPage, fetchJSON, verifyFetchedUrl, unwrapRedirectUrl } = require('./lib/scraper');
const { validatePageMatchesShow } = require('./lib/page-validator');
const { showScoreValidationTitle, jsonLdShowName } = require('./lib/show-score-page-check'); // BRO-9172
const { titleWordsMatchWithConfidence, buildSiblingCategoriesFromShows, pageTitleConfirmsShow } = require('./lib/show-matching');
const { isArchiveIdentityMismatch: isStagedoorArchiveMismatch } = require('./lib/stagedoor-identity');
const { checkArchiveCategory } = require('./lib/archive-cache-guard');
const { loadBlocklist, findBlockedEntry } = require('./lib/poller-blocklist');
const { archiveMirrorForeignCritic } = require('./lib/archive-mirror-guard');
const {
  isBroadwayLocalRegion, isWestEndLocalRegion, UK_SERP_REGIONS, US_SERP_REGIONS,
} = require('./lib/outlet-region-map');
const { detectIngestCollision } = require('./lib/manual-review-fields');
const { cleanSearchTitle } = require('./lib/title-normalization');
const { extractReviewsFromLBO } = require('./scrape-london-box-office-roundups');
const { isLondonMarket } = require('./lib/venue-classification');
const { isUkTourVenue, isUkRegionalVenue } = require('./lib/market-label');
const { parseDate, parseHistoricalDate, maxPlausibleYear } = require('./lib/date-utils');
const { isFlaggedForRoundupMerge, uniqueReviewFilename } = require('./lib/review-file-match');
const { getFoundOutletIds, getFlaggedOnlyOutletIds } = require('./lib/found-outlet-ids');
const { claimsOutletCoverage, buildStagedoorRow } = require('./lib/outlet-coverage-claim'); // BRO-6762
const { logExclusion } = require('./lib/exclusion-logger');
const { shouldLogRejection, shouldStampPreviewPlaceholder } = require('./lib/gather-review-stats');
const { searchOutletSites, jsSiteSearchAvailable, selectApplicableSiteSearchOutlets, SITE_SEARCH_ENDPOINTS } = require('./lib/site-search-discovery');
let chromium, playwright;
try {
  playwright = require('playwright');
  // BRO-6021: the module loads after npm ci even when the browser download or
  // install-deps failed; a truthy chromium would then skip the HTTP fallbacks.
  // Probe into a local so a throwing executablePath() leaves chromium unset.
  // (Checks the full chrome binary; `install chromium` also installs the headless
  // shell, so a switch to --only-shell would need this probe revisited.)
  const candidate = playwright.chromium;
  if (fs.existsSync(candidate.executablePath()) || require('./lib/playwright-exe').launchExtras(candidate).executablePath) {
    chromium = candidate;
  } else {
    console.warn('Playwright browser binary missing; using HTTP fallbacks');
  }
} catch (e) {
  // Playwright not available - will fall back to HTTP scraping
}

// Paths
const SHOWS_PATH = require('./lib/shows-json-path').showsJsonPath(); // honours SHOWS_JSON_PATH (test fixtures); default data/shows.json
const { gatherPurposeForShow, pressNightPurposeForShow, emptySerpAuthoritativeForGather } = require('./lib/spend-purpose');
const { serpSecondOpinionForShow } = require('./lib/serp-second-opinion-policy');
// A dispatch-level tag (gather-reviews.yml spend_purpose input) wins over the per-show one.
const { createSerpUnavailableStrikes } = require('./lib/serp-unavailable-strikes');
const _DISPATCH_SPEND_PURPOSE = process.env.SCRAPER_SPEND_PURPOSE || '';
const _backfillYield = require('./lib/backfill-outlet-yield');
// BRO-6490: bulk historical backfill skips outlets with almost no history in
// the show's market. Loaded once per process; null = pruning off.
let _outletPoolCounts;
function _backfillOutletPoolCounts() {
  if (_outletPoolCounts === undefined) {
    _outletPoolCounts = _backfillYield.isBulkBackfillPurpose(_DISPATCH_SPEND_PURPOSE)
      ? _backfillYield.loadOutletPoolCounts(REVIEWS_PATH, (id) => (_showsById().get(id) || {}).category)
      : null;
  }
  return _outletPoolCounts;
}
let _showsByIdCache = null;
function _showsById() {
  if (!_showsByIdCache) {
    try {
      const d = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
      _showsByIdCache = new Map((d.shows || d).map((s) => [s.id, s]));
    } catch { _showsByIdCache = new Map(); }
  }
  return _showsByIdCache;
}
const REVIEWS_PATH = path.join(__dirname, '..', 'data', 'reviews.json');
const { reviewTextsDirFromEnv } = require('./lib/review-texts-env-dir');
const REVIEW_TEXTS_DIR = reviewTextsDirFromEnv(path.join(__dirname, '..', 'data', 'review-texts')); // BRO-3112
const GATHER_COLLISIONS_PATH = path.join(__dirname, '..', 'data', 'audit', 'gather-collisions.json');
const OUTLETS_PATH = path.join(__dirname, 'config', 'critic-outlets.json');
const DTLI_SLUG_MAP_PATH = path.join(__dirname, '..', 'data', 'dtli-slug-map.json');
const SHOW_SCORE_URLS_PATH = path.join(__dirname, '..', 'data', 'show-score-urls.json');
const REGISTRY_PATH = path.join(__dirname, '..', 'data', 'outlet-registry.json');
const { dropCriticNamePhantoms } = require('./lib/bww-critic-name-phantoms');
let _outletsWithDomain = null;
// A registered outlet with a real domain (e.g. a critic's own site) is never
// treated as a BWW critic-name phantom. An unreadable registry answers true
// for everything, so no record is dropped when the protection can't be checked.
function registeredOutletHasDomain(outletId) {
  if (!_outletsWithDomain) {
    try {
      const reg = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
      _outletsWithDomain = new Set(Object.entries(reg.outlets || {}).filter(([, o]) => o && o.domain).map(([id]) => id));
    } catch (e) {
      console.warn(`    [BWW RR] outlet registry unreadable (${e.message}); critic-name phantom drop disabled`);
      _outletsWithDomain = 'unreadable';
    }
  }
  return _outletsWithDomain === 'unreadable' || _outletsWithDomain.has(outletId);
}

const {
  shouldQueryPerCritic: _shouldQueryPerCritic,
  remainingCritics: _remainingCritics,
  normalizeUrlForDedup: _normalizeUrlForDedup,
} = require('./lib/multi-critic-serp');

// Roundup/aggregator sources whose URLs come from positional matching
// (carousel order, roundup page layout) and may be misattributed.
// SERP-discovered and manual URLs are already validated elsewhere.
const ROUNDUP_URL_SOURCES = new Set([
  'show-score', 'show-score-playwright', 'dtli',
  'bww-roundup', 'lbo-roundup',
  'westendtheatre', 'theatre-reviews', 'stagedoor', 'thestage-roundup',
]);

/**
 * Determine whether a review's URL needs content validation.
 * Only roundup/aggregator-sourced URLs need checking — SERP and manual URLs
 * are already validated by other guards.
 *
 * @param {object} review - Review data with source and url fields
 * @returns {boolean} true if this review's URL should be content-validated
 */
function shouldValidateUrl(review) {
  return !!(review.url && review.source && ROUNDUP_URL_SOURCES.has(review.source));
}

// Show Score URL map (curated from listings discovery)
let _showScoreUrlMap = null;
function getShowScoreUrlMap() {
  if (_showScoreUrlMap) return _showScoreUrlMap;
  try {
    const data = JSON.parse(fs.readFileSync(SHOW_SCORE_URLS_PATH, 'utf8'));
    _showScoreUrlMap = data.shows || {};
  } catch {
    _showScoreUrlMap = {};
  }
  return _showScoreUrlMap;
}

// Every shows.json record, for the same-title sibling check before Show Score
// slug guessing (BRO-3556). null when unreadable: the caller then drops every
// bare-title guess (fail closed).
let _showScoreAllShows;
function getShowScoreAllShows() {
  if (_showScoreAllShows !== undefined) return _showScoreAllShows;
  try {
    const data = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    _showScoreAllShows = data.shows || data;
  } catch (e) {
    console.log(`    [WARN] shows.json unreadable for the Show Score sibling check: ${e.message}`);
    _showScoreAllShows = null;
  }
  return _showScoreAllShows;
}

// DTLI slug map (persistent mapping discovered from sitemaps)
let _dtliSlugMap = null;
function getDtliSlugMap() {
  if (_dtliSlugMap) return _dtliSlugMap;
  try {
    const data = JSON.parse(fs.readFileSync(DTLI_SLUG_MAP_PATH, 'utf8'));
    _dtliSlugMap = data.shows || {};
    console.log(`  Loaded DTLI slug map: ${Object.keys(_dtliSlugMap).length} entries`);
  } catch {
    _dtliSlugMap = {};
  }
  return _dtliSlugMap;
}

// Global show year map for cross-production year comparison
// Maps showId → opening year (number)
let _showYearMap = null;
function getShowYearMap() {
  if (_showYearMap) return _showYearMap;
  _showYearMap = {};
  try {
    const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    const shows = showsData.shows || showsData;
    for (const s of shows) {
      if (s.openingDate) {
        const d = new Date(s.openingDate);
        if (!isNaN(d.getTime())) _showYearMap[s.id] = d.getFullYear();
      }
    }
  } catch {}
  return _showYearMap;
}

// showId → shows.json entry (title, openingDate, closingDate) for the
// cross-production URL ownership check (BRO-7815).
let _showByIdMap = null;
function getShowByIdMap() {
  if (_showByIdMap) return _showByIdMap;
  _showByIdMap = {};
  try {
    const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    for (const s of (showsData.shows || showsData)) if (s && s.id) _showByIdMap[s.id] = s;
  } catch {}
  return _showByIdMap;
}

// Global URL index for cross-production duplicate prevention
// Maps URL → { showId, file } for all existing review files
let _globalUrlIndex = null;
let _skipCrossShowDupeIds = null;
// Lazy-loaded outlet registry cache for domain validation in saveReview()
let _outletRegistryCache = null;
function outletRegistryOutlets() {
  if (!_outletRegistryCache) {
    try { _outletRegistryCache = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8')).outlets || {}; } catch { return {}; }
  }
  return _outletRegistryCache;
}
// Lazy-loaded cross-market sibling index for createReviewFile market guard
let _siblingIndexCache = null;
function getSiblingIndex() {
  if (_siblingIndexCache) return _siblingIndexCache;
  try {
    const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    const shows = showsData.shows || showsData;
    _siblingIndexCache = buildSiblingIndex(shows);
  } catch {
    _siblingIndexCache = new Map();
  }
  return _siblingIndexCache;
}
// Lazy-loaded showId -> sibling categories index for checkArchiveCategory()'s
// cross-market-sibling check (BRO-3610) — mirrors the identical
// siblingCategoriesByShowId() memoization pattern already used by
// scrape-bww-reviews.js / scrape-dtli.js / scrape-playbill-verdict.js /
// scrape-nyc-theatre-roundups.js / scrape-london-box-office-roundups.js
// (BRO-2565), so gather-reviews.js's own archive-read call sites apply the
// same category-aware guard those scrapers apply at write time.
let _siblingCategoriesByShowIdCache = null;
function siblingCategoriesByShowId() {
  if (_siblingCategoriesByShowIdCache) return _siblingCategoriesByShowIdCache;
  try {
    const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    const shows = showsData.shows || showsData;
    _siblingCategoriesByShowIdCache = buildSiblingCategoriesFromShows(shows);
  } catch {
    _siblingCategoriesByShowIdCache = {};
  }
  return _siblingCategoriesByShowIdCache;
}
function getSkipCrossShowDupeIds() {
  if (_skipCrossShowDupeIds) return _skipCrossShowDupeIds;
  try {
    const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    const shows = showsData.shows || showsData;
    _skipCrossShowDupeIds = new Set(shows.filter(s => s._skipCrossShowDupe).map(s => s.id));
  } catch { _skipCrossShowDupeIds = new Set(); }
  return _skipCrossShowDupeIds;
}
function getGlobalUrlIndex() {
  if (_globalUrlIndex) return _globalUrlIndex;
  _globalUrlIndex = new Map();
  const skipIds = getSkipCrossShowDupeIds();
  try {
    const dirs = listShowDirs(REVIEW_TEXTS_DIR);
    for (const d of dirs) {
      if (skipIds.has(d)) continue; // _skipCrossShowDupe: excluded from global URL index
      const showDir = path.join(REVIEW_TEXTS_DIR, d);
      const files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
      for (const f of files) {
        try {
          const r = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
          if (r.url) _globalUrlIndex.set(normalizeUrl(r.url), { showId: d, file: f });
        } catch {}
      }
    }
    console.log(`  Built global URL index: ${_globalUrlIndex.size} URLs across ${dirs.length} shows`);
  } catch {}
  return _globalUrlIndex;
}

/**
 * Append a stale-flag collision to data/audit/gather-collisions.json.
 * Never throws — an audit-write failure must not abort the gather batch.
 *
 * See Notion 34c637c5-416f-81e7-b0df-da7b91d8ba07 and Session 2 (83ce81afa2).
 */
function _recordGatherCollision(entry) {
  try {
    const auditDir = path.dirname(GATHER_COLLISIONS_PATH);
    if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
    let list = [];
    if (fs.existsSync(GATHER_COLLISIONS_PATH)) {
      try { list = JSON.parse(fs.readFileSync(GATHER_COLLISIONS_PATH, 'utf8')); } catch {}
      if (!Array.isArray(list)) list = [];
    }
    list.push({ recordedAt: new Date().toISOString(), ...entry });
    // Cap at 500 entries so a stuck poller doesn't balloon the file.
    if (list.length > 500) list = list.slice(-500);
    fs.writeFileSync(GATHER_COLLISIONS_PATH, JSON.stringify(list, null, 2));
  } catch { /* audit write must not abort batch */ }
}

// Rate limiting
const DELAY_MS = 2000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function slugify(text) {
  return text.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// Strip ShowScore aggregator verb phrases from critic names.
// ShowScore excerpts use patterns like "The Standard asserts Dominic Cavendish..."
// and sometimes the critic name is extracted as "Asserts Dominic Cavendish".
// These create duplicate files alongside real critic entries pointing to the same URL.
const SYNTHETIC_CRITIC_VERBS = /^(asserts?|observes?|claims?|notes?|writes?|states?|says?|calls?|finds?|praises?|pans?|argues?)\s+/i;
function sanitizeCriticName(name) {
  if (!name) return name;
  const stripped = name.replace(SYNTHETIC_CRITIC_VERBS, '').trim();
  // Only accept the stripped version if it looks like a real name (2+ words, starts uppercase)
  if (stripped !== name && /^[A-Z][a-z]/.test(stripped) && stripped.includes(' ')) return stripped;
  return name;
}

// Cross-show URL slug detection moved to scripts/lib/cross-show-url.js so the
// ingest-time guard (here) and the corpus-wide audit (audit-cross-show-url.js)
// share ONE implementation. Do not reimplement — see lib header for why.
// detectCrossShowUrlMismatch + getShowSlugIndex imported at top of file.

/**
 * Load show data
 */
const { findShowByIdOrAlias } = require('./lib/find-show-by-id');
function loadShowData(showId) {
  const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  // BRO-8968: a renamed show keeps its old id in `aliases` (the 2026-11 West End
  // -> Off-West-End pass moved ~97 ids). Dispatchers holding the old id used to
  // get "Show not found" + exit 2 (3 red gather-reviews runs in one week).
  return findShowByIdOrAlias(showsData, showId) || undefined;
}

/**
 * Load outlet configuration
 */
/**
 * Load the per-category SERP-iteration outlet list (Sprint 4).
 *
 * Default (no opts) returns the historical critic-outlets.json list so
 * existing callers stay byte-identical until S4-T2 broadens the swap to
 * Broadway. The WE branch (S4-T1) reads outlet-registry.json filtered to
 * outlets with region==='london' or isDualMarket===true, giving 80+ UK
 * outlets vs the prior 1 UK outlet in critic-outlets.json.
 *
 * `category` overrides:
 *   'west-end' / 'off-west-end' → registry, region==='london' || isDualMarket
 *   any other category          → critic-outlets.json (legacy path)
 *
 * The legacy critic-outlets.json path also runs the OUTLET_DOMAINS sanity
 * guard. The registry path doesn't need it (registry is the source of
 * truth for OUTLET_DOMAINS).
 */
function loadOutlets(opts = {}) {
  const category = opts.category || null;

  // Registry-backed paths (S4-T1 WE, S4-T2 BW + off-BW). Filter rules:
  //   west-end / off-west-end → region in {london, uk, dual} || isDualMarket
  //   broadway / off-broadway → all tier 1+2 outlets (high-signal, low cost),
  //     plus tier 3 with explicit US-flavoured region or isDualMarket.
  //
  // Why the tier-cap: only 1 outlet in the registry has `region: 'us'`. The
  // remaining ~860 unset-region outlets include both US national publications
  // (Variety, AP, etc — most are also `isDualMarket: true`) AND a long tail
  // of niche/blog outlets where SERP enumeration is wasted credit. Capping
  // tier 3 to US-marked outlets keeps the per-show SERP count from 20× to
  // ~50% larger than the legacy critic-outlets.json list (42 → 63) while
  // gaining the registry's broader US tier-1/2 coverage.
  // Sourced from lib/outlet-region-map.js so this discovery whitelist and the
  // roundup-locality predicates cannot drift apart again — they are different
  // questions (see that file), but both must be edited in one place. Hand-rolled
  // copies of this exact map are what BRO-3247 was.
  const UK_REGIONS = UK_SERP_REGIONS;
  const US_REGIONS = US_SERP_REGIONS;
  // (The TIER3_US_WHITELIST parity bridge from the original ship-check fix
  // was removed once the 8 tier-3 US outlets — cititour, frontmezzjunkies,
  // culturesauce, nbcnews, forward, one-minute-critic, stageandcinema,
  // jitney — got region:'us' written into data/outlet-registry.json
  // directly. The registry is now the single source of truth.)
  const registryCategories = new Set(['west-end', 'off-west-end', 'broadway', 'off-broadway']);
  if (registryCategories.has(category)) {
    try {
      const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
      const outletsIn = registry.outlets || {};
      const out = [];
      const isWE = category === 'west-end' || category === 'off-west-end';
      for (const [id, info] of Object.entries(outletsIn)) {
        const isLondonRegion = UK_REGIONS.has(info.region);
        const isUSRegion = US_REGIONS.has(info.region);
        const isDual = !!info.isDualMarket;
        const tier = info.tier || 3;
        let include;
        if (isWE) {
          include = isLondonRegion || isDual;
        } else {
          // Broadway / off-broadway: tier 1+2 always; tier 3 only with
          // explicit US-flavoured region or dual-market flag.
          include = tier <= 2 || isUSRegion || isDual;
          // Exclude London-only outlets even at tier 1+2 (e.g. Standard).
          if (include && isLondonRegion && !isDual) include = false;
        }
        if (!include) continue;
        out.push({
          id,
          name: info.displayName || id,
          domain: info.domain || null,
          critics: info.defaultCritics || (info.defaultCritic ? [info.defaultCritic] : []),
          // Registry defaults are vetted bylines (see lib/gather-default-critic.js),
          // except at a multiAuthor outlet, whose default is never stamped blind
          // (same rule as saveReview's shouldFillDefaultCritic promotion).
          criticsAreDefaults: info.multiAuthor !== true,
          tier,
          region: info.region || null,
          isDualMarket: isDual,
        });
      }
      // Sort: tier ascending (T1 first), name ascending — stable SERP order
      out.sort((a, b) => (a.tier - b.tier) || a.name.localeCompare(b.name));
      return out;
    } catch (e) {
      console.warn(`⚠ loadOutlets({category:'${category}'}): registry read failed (${e.message}); [FALLBACK_HIT] critic-outlets.json fallback was used for category=${category} — investigate before Sprint 7 deletion`);
    }
  }

  // Legacy path: critic-outlets.json (caller without category override + fallback).
  // Warn so we can see whether any caller is still bypassing the per-category
  // registry split before Sprint 7 deletes the file outright.
  if (category) {
    console.warn(`[FALLBACK_HIT] critic-outlets.json fallback was used for category=${category} — investigate before Sprint 7 deletion`);
  } else {
    console.warn('[FALLBACK_HIT_NOCATEGORY] loadOutlets() called without a category — likely a caller that still needs the category-aware swap');
  }
  const config = JSON.parse(fs.readFileSync(OUTLETS_PATH, 'utf8'));
  const outlets = [
    ...config.tier1.map(o => ({ ...o, tier: 1 })),
    ...config.tier2.map(o => ({ ...o, tier: 2 })),
    ...config.tier3.map(o => ({ ...o, tier: 3 }))
  ];
  // Guard: every outlet ID must resolve in OUTLET_DOMAINS for SERP to work
  const { OUTLET_DOMAINS } = require('./lib/url-discovery');
  const broken = outlets.filter(o => !OUTLET_DOMAINS[o.id.toLowerCase()]);
  if (broken.length) {
    console.warn(`⚠ ${broken.length} outlet(s) have IDs not in outlet-registry — SERP will fail:`);
    broken.forEach(o => console.warn(`  ${o.id} (${o.name})`));
  }
  return outlets;
}


/**
 * Build domain→market map from outlet-registry.json for SERP market filtering.
 * Handles domain collisions (e.g. timeout.com shared by US + London outlets)
 * by marking shared domains as effectively dual-market.
 * Cached at module level — only loaded once.
 */
let _domainMarketMap = null;
function getDomainMarketMap() {
  if (_domainMarketMap) return _domainMarketMap;
  try {
    const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    const map = new Map();
    for (const [id, info] of Object.entries(registry.outlets || {})) {
      const region = info.region || null;
      const isDualMarket = !!info.isDualMarket;
      const entry = { region, isDualMarket };
      const domains = [info.domain, ...(info.domainAliases || [])].filter(Boolean);
      for (const d of domains) {
        const key = d.toLowerCase();
        const existing = map.get(key);
        if (existing && existing.region !== region) {
          // Domain shared across markets (e.g. timeout.com) → treat as dual-market
          existing.isDualMarket = true;
        } else {
          map.set(key, { ...entry });
        }
      }
    }
    _domainMarketMap = map;
  } catch (e) {
    console.log('  ⚠ Could not load outlet-registry for market filtering');
    _domainMarketMap = new Map();
  }
  return _domainMarketMap;
}

/**
 * Search for a review via real Google SERP (ScrapingBee / Bright Data).
 * Returns:
 *   { url }              — hit
 *   null                 — no results (providers responded, just no match)
 *   { unavailable: true } — both providers down / keys missing. Callers in a
 *                           loop should short-circuit remaining calls instead
 *                           of burning budget on N calls that will all fail.
 *
 * Pass options.criticName to target a specific critic at a multi-critic outlet —
 * discoverCorrectUrl will append the name as an unquoted boost term so the SERP
 * returns that critic's review URL rather than only the highest-ranked one.
 */
const { gatherNegativeCacheOpts } = require('./lib/serp-negative-cache-policy');

async function searchForReviewViaSERP(showId, outlet, scrapingBeeKey, brightDataKey, { historical = false, criticName = 'Unknown', openingNight = false } = {}) {
  if (!scrapingBeeKey && !brightDataKey) {
    return { unavailable: true };
  }

  // Build a minimal review-like object for discoverCorrectUrl()
  const reviewObj = {
    showId,
    outletId: outlet.id,
    outlet: outlet.name,
    criticName,
    source: 'serp-discovery',
    url: '', // no existing URL
  };

  const _show = _showsById().get(showId);
  const _emptyAuthoritative = emptySerpAuthoritativeForGather({ openingNight, show: _show });
  const result = await discoverCorrectUrl(reviewObj, scrapingBeeKey, {
    brightDataKey,
    log: (msg) => process.stdout.write(msg.replace(/^\s+/, '  ') + '\n'),
    forceHistorical: historical,
    returnMetadata: true, // BRO-7084: keep the SERP headline for the empty-body guard
    // opening-night discovery is time-sensitive — ScrapingBee-first sync chain
    // (see url-discovery.js's preferSpeed doc: "time-sensitive flows like
    // opening night polling"). BRO-6867: once Scrapingdog has answered,
    // url-discovery's effectivePreferSpeed puts Bright Data first instead.
    preferSpeed: openingNight,
    // BRO-5914: on press night an empty Scrapingdog SERP means "not indexed
    // yet", not "no reviews" — keep falling through to SB/BD (under the
    // per-show-night cap) and never cache the empty answer.
    emptyAuthoritative: _emptyAuthoritative,
    // BRO-7531: OB / off-West-End press nights keep "never cache an empty" but
    // skip the ScrapingBee/Bright Data re-ask after a clean Scrapingdog empty.
    secondOpinion: serpSecondOpinionForShow(_show),
    // BRO-8323: a non-Broadway press-night empty is parked 2.5h, so back-to-back
    // re-gathers stop re-paying it (owner: other markets may take 6-8h).
    ...gatherNegativeCacheOpts({ show: _show, emptyAuthoritative: _emptyAuthoritative }),
  });

  if (result === '__SERP_UNAVAILABLE__') {
    return { unavailable: true };
  }
  if (result) {
    return typeof result === 'string' ? { url: result } : { url: result.url, serpTitle: result.serpTitle };
  }
  return null;
}

/**
 * Quick title-based validation for aggregator pages.
 * Extracts <title> from raw HTML and checks show title words appear.
 * Returns true if page appears to be about the right show (or can't validate).
 */
const { quickTitleCheck } = require('./lib/quick-title-check');

/**
 * Search aggregator for show reviews using simple HTTP
 */
async function searchAggregator(aggregatorName, searchUrl, maxRedirects = 3) {
  // Validate URL before making request
  try {
    new URL(searchUrl);
  } catch (e) {
    return { found: false, error: `Invalid URL: ${searchUrl}` };
  }

  // Try direct https.get first (fast, no API cost)
  const directResult = await new Promise((resolve) => {
    const req = https.get(searchUrl, { timeout: 30000 }, (res) => {
      if (res.statusCode === 200) {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve({ found: true, html: data, finalUrl: searchUrl }));
      } else if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        // Check if redirect goes to homepage (not what we want)
        let redirectUrl = res.headers.location;

        // Handle relative redirects by making them absolute
        if (redirectUrl.startsWith('/')) {
          try {
            const originalUrl = new URL(searchUrl);
            redirectUrl = `${originalUrl.protocol}//${originalUrl.host}${redirectUrl}`;
          } catch (e) {
            resolve({ found: false, error: `Invalid redirect: ${redirectUrl}` });
            return;
          }
        }

        if (redirectUrl.includes('/shows/all') || redirectUrl.endsWith('/shows') || redirectUrl === '/') {
          // Redirected to homepage - this URL doesn't exist
          resolve({ found: false, redirectedToHomepage: true });
        } else if (maxRedirects > 0) {
          searchAggregator(aggregatorName, redirectUrl, maxRedirects - 1).then(resolve);
        } else {
          resolve({ found: false, tooManyRedirects: true });
        }
      } else {
        resolve({ found: false, status: res.statusCode });
      }
    });
    req.on('error', (err) => resolve({ found: false, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ found: false, error: 'timeout' });
    });
  });

  // If direct fetch succeeded with real content AND URL matches expected, return it
  let wrongPageAllTiers = false;
  if (directResult.found && directResult.html && directResult.html.length > 2000) {
    const vDirect = verifyFetchedUrl(directResult.html, searchUrl);
    if (vDirect.verified) return directResult;
    wrongPageAllTiers = true; // mark that https.get had content but it was wrong-page
    console.log(`    → ${aggregatorName}: https.get returned wrong page (${vDirect.reason}) — escalating`);
  }

  // Fallback 1: try fetch() (undici TLS) — passes CDN fingerprinting where https.get() fails.
  // This is free (no proxy cost) and works for most sites including BWW.
  try {
    const fetchResp = await fetch(searchUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(15000),
      redirect: 'follow',
    });
    if (fetchResp.ok) {
      const fetchHtml = await fetchResp.text();
      const finalUrl = fetchResp.url || searchUrl; // use post-redirect URL for correct canonical comparison
      if (fetchHtml.length > 2000) {
        const vFetch = verifyFetchedUrl(fetchHtml, finalUrl);
        if (vFetch.verified) {
          console.log(`    → ${aggregatorName}: fetch() succeeded (${(fetchHtml.length / 1024).toFixed(0)}KB)`);
          return { found: true, html: fetchHtml, finalUrl, method: 'fetch-fallback' };
        }
        wrongPageAllTiers = true;
        console.log(`    → ${aggregatorName}: fetch() returned wrong page (${vFetch.reason}) — escalating to fetchPage`);
      }
    }
  } catch (err) {
    // fetch() not available or failed — continue to fetchPage
  }

  // Fallback 2: use fetchPage (Bright Data → ScrapingBee → Playwright) for CI environments
  let fetchAnswered = false; // fetchPage returned without throwing: the paid tier actually responded (BRO-5526)
  if (typeof fetchPage === 'function') {
    try {
      const fpResult = await fetchPage(searchUrl);
      fetchAnswered = !!fpResult;
      const fpHtml = fpResult?.content || fpResult?.html || '';
      if (fpHtml.length > 2000) {
        console.log(`    → ${aggregatorName}: fetchPage fallback succeeded (${(fpHtml.length / 1024).toFixed(0)}KB)`);
        return { found: true, html: fpHtml, finalUrl: searchUrl, method: 'fetchPage-fallback' };
      }
    } catch (err) {
      // fetchPage not available or failed — fall through
    }
  }

  // If all tiers returned wrong-page HTML (verified:false), report not-found rather than
  // returning bad HTML that callers will try to parse. If no tier got any HTML at all,
  // return the original directResult (which will have found:false or the status code).
  if (wrongPageAllTiers) {
    return { found: false, wrongPage: true, reason: 'all_tiers_returned_wrong_page' };
  }

  return { ...directResult, fetchAnswered };
}

/**
 * Fetch additional Show Score critic reviews via their pagination API.
 * Show Score only renders 8 critic reviews in the initial page load.
 * The remaining reviews are fetched via AJAX at /shows/{slug}/paginate_critic_reviews?page=N.
 * Each page returns JSON: {"html": "<review tile HTML>"} with ~8 review tiles per page.
 */
// Outlet of one Show Score tile: its own logo label first, then its own link.
function showScoreTileOutlet(tile) {
  if (tile.outlet && tile.outlet.length > 2 && !isJunkOutlet(tile.outlet)) {
    const outletId = normalizeOutlet(tile.outlet);
    return { outletId, outletName: getOutletDisplayName(outletId) };
  }
  const { outletId, displayName } = resolveUnlabelledShowScoreOutlet(tile.url);
  return { outletId, outletName: displayName || outletId };
}

async function fetchShowScorePaginatedReviews(showPageUrl, initialHtml, showId, showTitle) {
  const additionalReviews = [];

  // Parse pagination attributes from the critic reviews scrollable block.
  // Show Score's Rails-rendered HTML uses single quotes for inline attributes
  // (class='...', data-next-page-path='...'). Match either quote style — confirmed
  // 2026-04-26 against hamilton/wicked/death-becomes-her/the-outsiders/schmigadoon
  // pages, all single-quoted. Hard-coded double-quote regex was silently dropping
  // pages 2-N (e.g., 36 of 44 Hamilton reviews) since the DOM switch.
  const nextPagePathMatch = initialHtml.match(/data-next-page-path=(["'])([^"']+)\1/);
  const totalCountMatch = initialHtml.match(/js-show-page-v2__critic-reviews[^>]*data-total-count=(["'])(\d+)\1/);

  if (!nextPagePathMatch) return additionalReviews;

  const nextPagePath = nextPagePathMatch[2]; // e.g., /shows/death-becomes-her-broadway/paginate_critic_reviews
  const totalCount = totalCountMatch ? parseInt(totalCountMatch[2]) : 0;

  if (totalCount <= 8) return additionalReviews; // No pagination needed

  console.log(`    Show Score pagination: ${totalCount} total reviews, fetching remaining pages...`);

  // Fetch additional pages (page 2, 3, etc.)
  const maxPages = Math.ceil(totalCount / 8) + 1; // Safety margin
  for (let page = 2; page <= maxPages; page++) {
    const paginationUrl = `https://www.show-score.com${nextPagePath}?page=${page}`;

    try {
      const result = await searchAggregator('ShowScorePagination', paginationUrl);
      if (!result.found || !result.html) break;

      // The response is JSON with {"html": "..."} containing review tile HTML
      let tileHtml = result.html;
      try {
        const parsed = JSON.parse(result.html);
        tileHtml = parsed.html || '';
      } catch (e) {
        // If not JSON, use as-is (unlikely but safe fallback)
      }

      if (!tileHtml || tileHtml.length < 10) break; // Empty page = no more reviews

      const tiles = extractShowScoreCriticTiles(tileHtml);
      for (const tile of tiles) {
        const url = tile.url;
        const { outletId, outletName } = showScoreTileOutlet(tile);
        const critic = sanitizeCriticName(tile.critic) || 'Unknown';
        const date = tile.date;

        if (url && !additionalReviews.some(r => r.url === url)) {
          const validatedUrl = (showTitle && !urlLooksLikeReview(url, showTitle)) ? null : url;
          if (validatedUrl) {
            additionalReviews.push({
              showId,
              outlet: outletName,
              outletId,
              criticName: critic,
              url: validatedUrl,
              publishDate: normalizePublishDate(date) || null,
              source: 'show-score',
            });
          }
        }
      }

      if (!/review-tile-v2/.test(tileHtml)) break; // No more reviews (a page whose tiles have no usable link is not the end)
      await sleep(300); // Rate limit
    } catch (e) {
      console.log(`    Pagination page ${page} error: ${e.message}`);
      break;
    }
  }

  if (additionalReviews.length > 0) {
    console.log(`    Fetched ${additionalReviews.length} additional reviews via pagination`);
  }

  return additionalReviews;
}

/**
 * Try to find show on Did They Like It
 * Revival shows often use -bway or -broadway suffixes
 */
// DTLI page gate (BRO-8266): the title check reads headings only and a DTLI
// page's headings carry no year, so a same-title older production passed.
// Also rejects a page whose dated review items ALL predate the show's year.
function dtliPageAccepted(html, show) {
  if (!quickTitleCheck(html, show.title, { showId: show.id })) return false;
  const { dtliPageWrongProduction } = require('./lib/dtli-page-year-gate');
  const g = dtliPageWrongProduction(html, show);
  if (g.wrong) {
    console.log(`    ✗ DTLI page rejected: review years ${[...new Set(g.years)].join('/')} all predate ${show.id} (${g.showYear}), a different production's page`);
    return false;
  }
  return true;
}

async function searchDTLI(show) {
  // Try slug map first (most reliable — discovered from DTLI sitemaps)
  const dtliSlugMap = getDtliSlugMap();
  let mappedSlug = dtliSlugMap[show.id];
  if (mappedSlug) {
    // Strip leading 'shows/' prefix if present — some entries have it from manual adds,
    // but the URL template already includes /shows/
    if (mappedSlug.startsWith('shows/')) mappedSlug = mappedSlug.slice(6);
    const url = `https://didtheylikeit.com/shows/${mappedSlug}/`;
    console.log(`  Searching Did They Like It (mapped: ${mappedSlug})...`);
    const result = await searchAggregator('DTLI', url);
    if (result.found && result.html && result.html.includes('review-item') &&
        dtliPageAccepted(result.html, show)) {
      console.log(`    ✓ Found via slug map: ${url}`);
      return { url, html: result.html };
    }
    console.log(`    ⚠ Mapped URL failed, falling back to homepage discovery...`);
  }

  // Homepage discovery — DTLI's homepage features the ~20 most-recent shows and
  // updates within minutes of a new review page going live. One fetch beats both
  // URL-guessing (8+ HTTP probes) and sitemap discovery (multi-XML fetch) when the
  // show is recent. Lost Boys 2026-04-26 readiness audit. Falls through to sitemap
  // discovery on miss.
  try {
    const { findDTLIShowLinkOnHomepage } = require('./lib/dtli-homepage-scan.js');
    console.log('  DTLI: homepage scan...');
    const homepageResult = await searchAggregator('DTLI-Homepage', 'https://didtheylikeit.com/');
    if (homepageResult.found && homepageResult.html) {
      const homeUrl = findDTLIShowLinkOnHomepage(homepageResult.html, show, { logger: console });
      if (homeUrl) {
        console.log(`    homepage match: ${homeUrl}`);
        const showResult = await searchAggregator('DTLI', homeUrl);
        if (showResult.found && showResult.html && showResult.html.includes('review-item') &&
            dtliPageAccepted(showResult.html, show)) {
          console.log(`    ✓ Found via homepage scan: ${homeUrl}`);
          return { url: homeUrl, html: showResult.html };
        }
        console.log(`    ⚠ Homepage URL failed validation, falling back to sitemap discovery...`);
      } else {
        console.log('    homepage: no matching anchor (falling back to sitemap discovery)');
      }
    } else {
      console.log('    homepage: fetch failed (falling back to sitemap discovery)');
    }
  } catch (err) {
    console.log(`    homepage discovery error (falling through): ${err.message}`);
  }

  // Live sitemap discovery — runs when the slug map misses (new shows between
  // weekly discover-dtli-slugs.js runs) OR when the mapped URL fails validation.
  // Cheaper than URL-guessing (one sitemap fetch vs N failed HTTPS gets) and
  // catches shows with non-predictable slugs like "hamlet-bway" or "cabaret-at-the-kit-kat-club".
  let sitemapIndex = null;
  try {
    const { discoverDtliSlug } = require('./lib/dtli-slug-discover.js');
    console.log('  DTLI: live sitemap discovery...');
    const discovery = await discoverDtliSlug(show);
    sitemapIndex = discovery;
    if (discovery.url) {
      console.log(`    sitemap found: ${discovery.slug} (score ${discovery.candidates[0].score})`);
      const sitemapResult = await searchAggregator('DTLI', discovery.url);
      if (sitemapResult.found && sitemapResult.html && sitemapResult.html.includes('review-item') &&
          dtliPageAccepted(sitemapResult.html, show)) {
        console.log(`    ✓ Found via sitemap discovery: ${discovery.url}`);
        return { url: discovery.url, html: sitemapResult.html };
      }
      console.log(`    ⚠ Sitemap-discovered URL failed validation, falling back to URL guessing...`);
    } else {
      console.log('    sitemap: no candidate (falling back to URL guessing)');
    }
  } catch (err) {
    console.log(`    sitemap discovery error (falling through): ${err.message}`);
  }

  const titleSlug = slugify(show.title);
  const titleNoArticle = slugify(show.title.replace(/^(the|a|an)\s+/i, ''));
  const baseSlug = stripProductionYearSuffix(show); // Remove year suffix (only a real production year, BRO-8447)

  // Base variations (without suffix)
  const baseVariations = [
    baseSlug,
    titleSlug,
    titleNoArticle,
    show.title.toLowerCase().replace(/:/g, '').replace(/[^a-z0-9]+/g, '-'),
    show.title.toLowerCase().replace(/-the-/g, '-').replace(/[^a-z0-9]+/g, '-'),
  ];

  // PRIORITY: Suffix order depends on category
  const isOffBroadway = show.category === 'off-broadway';
  const isWestEnd = isLondonMarket(show.category);
  const allVariations = [];

  if (isWestEnd) {
    // West End / Off-West End: try -west-end and -london suffixes
    for (const base of baseVariations) {
      allVariations.push(base + '-west-end');
    }
    for (const base of baseVariations) {
      allVariations.push(base + '-london');
    }
    for (const base of baseVariations) {
      allVariations.push(base);
    }
  } else if (isOffBroadway) {
    // Off-Broadway: try -off-broadway suffix first, then no suffix, then base
    for (const base of baseVariations) {
      allVariations.push(base + '-off-broadway');
    }
    for (const base of baseVariations) {
      allVariations.push(base);
    }
  } else {
    // Broadway: try -bway suffix FIRST to avoid off-Broadway pages
    for (const base of baseVariations) {
      allVariations.push(base + '-bway');
    }

    // Then try -broadway suffix
    for (const base of baseVariations) {
      allVariations.push(base + '-broadway');
    }

    // Then try -revival suffix
    for (const base of baseVariations) {
      allVariations.push(base + '-revival');
    }

    // Finally, try without suffix (lowest priority - may hit wrong production)
    for (const base of baseVariations) {
      allVariations.push(base);
    }
  }

  // Special cases for known patterns (revivals, common name conflicts)
  const specialCases = {
    'merrily-we-roll-along': ['merrily-we-roll-along-bway'],
    'appropriate': ['appropriate-bway'],
    'an-enemy-of-the-people': ['an-enemy-of-the-people-bway', 'enemy-of-the-people'],
    'the-outsiders': ['the-outsiders-bway', 'outsiders'],
    'the-notebook': ['the-notebook-bway', 'notebook'],
    'water-for-elephants': ['water-for-elephants-bway'],
    'mother-play': ['mother-play-bway'],
    'stereophonic': ['stereophonic-bway'],
    'suffs': ['suffs-bway'],
    'the-great-gatsby': ['the-great-gatsby-bway', 'great-gatsby'],
    'the-roommate': ['the-roommate-bway', 'roommate'],
    'cabaret': ['cabaret-bway', 'cabaret-revival'],
    'uncle-vanya': ['uncle-vanya-bway'],
    'prayer-for-the-french-republic': ['prayer-for-the-french-republic-bway'],
    'illinoise': ['illinoise-bway'],
    'the-wiz': ['the-wiz-bway', 'wiz'],
    'lempicka': ['lempicka-bway'],
    'the-who-s-tommy': ['the-whos-tommy-bway', 'whos-tommy'],
    'days-of-wine-and-roses': ['days-of-wine-and-roses-bway'],
    // Shows with subtitles - full title needed
    'doubt': ['doubt-a-parable', 'doubt-a-parable-bway'],
    'doubt-a-parable': ['doubt-a-parable'],
    'just-for-us': ['just-for-us-bway', 'just-for-us-a-very-important-show'],
    'harmony': ['harmony-bway', 'harmony-a-new-musical'],
    'purlie-victorious': ['purlie-victorious-bway', 'purlie-victorious-a-non-confederate-romp'],
    'gutenberg-the-musical': ['gutenberg-the-musical-bway'],
    'the-thanksgiving-play': ['the-thanksgiving-play-bway'],
    'titanique': ['titanique-bway'],
    'the-outsiders': ['the-outsiders-bway'],
  };

  // Check special cases for baseSlug
  if (specialCases[baseSlug]) {
    // Insert special cases at the BEGINNING (highest priority)
    allVariations.unshift(...specialCases[baseSlug]);
  }

  // Also check special cases for titleSlug (handles subtitles like "Doubt: A Parable")
  if (specialCases[titleSlug] && titleSlug !== baseSlug) {
    allVariations.unshift(...specialCases[titleSlug]);
  }

  const dtliGuessMiss = require('./lib/dtli-guess-miss-cache');
  if (dtliGuessMiss.guessedRecently(show.id)) {
    console.log('    ✗ Not found on DTLI (URL-guess ladder skipped: full miss <1h ago, BRO-5526)');
    return null;
  }

  console.log('  Searching Did They Like It...');

  // Remove duplicates and empty strings, then drop guesses a complete live
  // sitemap proves have no page (BRO-6589).
  const { filterGuessesBySitemap } = require('./lib/dtli-slug-discover.js');
  const sitemapFilter = filterGuessesBySitemap(
    [...new Set(allVariations)].filter(v => v && v.length > 0), sitemapIndex);
  const uniqueVariations = sitemapFilter.guesses;
  if (sitemapFilter.skipped > 0) {
    console.log(`    URL-guess ladder: ${uniqueVariations.length} kept, ${sitemapFilter.skipped} skipped (not in complete live sitemap, BRO-6589)`);
  }

  let answeredProbes = 0;
  for (const slug of uniqueVariations) {
    const url = `https://didtheylikeit.com/shows/${slug}/`;
    const result = await searchAggregator('DTLI', url);
    if (result.fetchAnswered || result.found) answeredProbes++;
    if (result.found && result.html && result.html.includes('review-item') &&
        dtliPageAccepted(result.html, show)) {
      console.log(`    ✓ Found at: ${url}`);
      return { url, html: result.html };
    }
    await sleep(300);
  }

  // Only a ladder where most probes got a real answer is a miss; an outage/cap/timeout run is not.
  if (dtliGuessMiss.isDefinitiveMiss(answeredProbes, uniqueVariations.length)) dtliGuessMiss.recordGuessMiss(show.id);
  console.log('    ✗ Not found on DTLI');
  return null;
}

/**
 * Try to find show on Show Score using URL pattern matching
 * Show Score uses various URL patterns - we try multiple variations
 * Uses Playwright to scroll through the carousel and get ALL critic reviews
 */
async function searchShowScore(show) {
  console.log('  Searching Show Score...');

  // Check curated URL map first (from discover-show-score-urls-from-listings.js)
  const urlMap = getShowScoreUrlMap();
  const curatedUrl = urlMap[show.id];
  if (curatedUrl) {
    console.log('    Using curated URL from show-score-urls.json');
    const isOffBroadway = show.category === 'off-broadway';
    if (chromium) {
      const result = await scrapeShowScoreWithPlaywright(curatedUrl, { isOffBroadway, expectedVenue: show.venue, showId: show.id, openingDate: show.openingDate, closingDate: show.closingDate });
      if (result) {
        console.log(`    ✓ Found at: ${curatedUrl}`);
        return { url: curatedUrl, html: result.html, reviews: result.reviews };
      }
    } else {
      const result = await searchAggregator('ShowScore', curatedUrl);
      if (result.found && result.html && result.html.includes('score') &&
          quickTitleCheck(result.html, showScoreValidationTitle(show, curatedUrl, jsonLdShowName(result.html)), { showId: show.id })) {
        console.log(`    ✓ Found at: ${curatedUrl}`);
        return { url: curatedUrl, html: result.html };
      }
    }
    console.log('    Curated URL failed, falling back to slug variations...');
  }


  const year = productionYear(show);
  const titleSlug = slugify(show.title);
  const titleNoColonSlug = slugify(show.title.replace(/:/g, ''));
  const isOffBroadway = show.category === 'off-broadway';
  const isWestEnd = isLondonMarket(show.category);

  // For musicals, Show Score often appends "-the-musical-broadway"
  const isMusical = show.type === 'musical';

  // Show Score URL base depends on category
  const showScoreBase = isWestEnd
    ? 'https://www.show-score.com/uk/london/west-end-shows'
    : isOffBroadway
      ? 'https://www.show-score.com/off-broadway-shows'
      : 'https://www.show-score.com/broadway-shows';

  // Build slug variations based on category
  let variations;
  if (isWestEnd) {
    // West End / Off-West End: try -west-end and -london suffixes
    const weSlug = show.slug.replace(/-(?:off-)?west-end$/, '');
    variations = [
      `${titleSlug}-west-end`,
      `${titleSlug}-london`,
      `${titleNoColonSlug}-west-end`,
      `${titleNoColonSlug}-london`,
      `${weSlug}-west-end`,
      `${weSlug}-london`,
      ...(isMusical ? [
        `${titleSlug}-the-musical-west-end`,
        `${titleSlug}-the-musical-london`,
      ] : []),
      titleSlug,
      titleNoColonSlug,
      weSlug,
    ];
  } else if (isOffBroadway) {
    // Off-Broadway: no -broadway suffix needed
    variations = [
      show.slug,
      titleSlug,
      titleNoColonSlug,
      ...(isMusical ? [
        `${titleSlug}-the-musical`,
        `${titleNoColonSlug}-the-musical`,
      ] : []),
      `${titleSlug}-${year}`,
      `${titleNoColonSlug}-${year}`,
    ];
  } else {
    // Broadway: try -broadway suffix first to avoid redirects
    variations = [
      `${titleSlug}-broadway`,
      `${titleNoColonSlug}-broadway`,
      `${show.slug}-broadway`,
      ...(isMusical ? [
        `${titleSlug}-the-musical-broadway`,
        `${titleNoColonSlug}-the-musical-broadway`,
        `${show.slug}-the-musical-broadway`,
      ] : []),
      ...(!isMusical ? [
        `${titleSlug}-play-broadway`,
        `${titleNoColonSlug}-play-broadway`,
      ] : []),
      show.slug,
      titleSlug,
      titleNoColonSlug,
      `${titleSlug}-${year}`,
      `${titleNoColonSlug}-${year}`,
    ];
  }

  // Share curated and newest-production ownership with the gap audit.
  // Older productions can still try year-specific pages (BRO-5278).
  const allShowsForSlugs = getShowScoreAllShows();
  const candidateSlugs = [...new Set(variations)].filter((slug) => {
    const url = `${showScoreBase}/${slug}`;
    const reason = showScoreSlugGuessBlockReason(show, url, urlMap, allShowsForSlugs, year);
    if (reason) {
      console.log(`    Skip: ${url} (${reason})`);
      return false;
    }
    return true;
  });
  if (!candidateSlugs.length) {
    console.log('    No safe Show Score slug to guess (same-title productions); curate show-score-urls.json to cover this show');
  }

  if (chromium) {
    for (const slug of candidateSlugs) {
      const url = `${showScoreBase}/${slug}`;
      const result = await scrapeShowScoreWithPlaywright(url, { isOffBroadway, expectedVenue: show.venue, showId: show.id, openingDate: show.openingDate, closingDate: show.closingDate });
      if (result) {
        console.log(`    ✓ Found at: ${url}`);
        return { url, html: result.html, reviews: result.reviews };
      }
      await sleep(300);
    }
  } else {
    // Fall back to HTTP scraping if Playwright not available
    for (const slug of candidateSlugs) {
      const url = `${showScoreBase}/${slug}`;
      const result = await searchAggregator('ShowScore', url);

      // Check that we got actual show content, not the homepage, and not a wrong show
      // Broadway shows reject off-Broadway pages; off-Broadway shows accept
      // either off-Broadway section (BRO-6629, see showScoreLandingBlockReason).
      if (result.found && result.html &&
          result.html.includes('score') &&
          !result.html.includes('<title>Show Score | NYC Theatre Reviews and Tickets</title>') &&
          (isOffBroadway || !result.html.includes('/off-off-broadway-shows/')) &&
          (isOffBroadway || !result.html.includes('/off-broadway-shows/')) &&
          quickTitleCheck(result.html, show.title, { showId: show.id })) {
        console.log(`    ✓ Found at: ${url}`);
        return { url, html: result.html };
      }
      await sleep(300);
    }
  }

  console.log('    ✗ Not found on Show Score');
  return null;
}

/**
 * Scrape Show Score page using Playwright with carousel navigation
 * This allows us to get ALL critic reviews, not just the first 8
 */
async function scrapeShowScoreWithPlaywright(url, options = {}) {
  const { isOffBroadway = false, expectedVenue = null, showId = null, openingDate = null, closingDate = null } = options;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, ...require('./lib/playwright-exe').launchExtras(chromium) });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });
    const page = await context.newPage();

    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });

    // Check if we got redirected to a different type of show
    const finalUrl = page.url();
    // A Broadway show must not land in either off-Broadway section; an
    // off-Broadway show may land in /off-off-broadway-shows/, where Show Score
    // files some real OB runs (BRO-6629, showScoreLandingBlockReason).
    const landingBlock = showScoreLandingBlockReason(finalUrl, { isOffBroadway });
    if (landingBlock) {
      console.log(`    Skip: ${url} landed on ${finalUrl} (${landingBlock})`);
      await browser.close();
      return null;
    }

    // Check if we're on the right page (not homepage)
    const title = await page.title();
    if (title === 'Show Score | NYC Theatre Reviews and Tickets' || !title.includes('Show Score')) {
      await browser.close();
      return null;
    }

    // Soft venue validation: extract venue from meta description and compare
    if (expectedVenue) {
      const metaDesc = await page.$eval('meta[name="description"]', el => el.content).catch(() => '');
      const cleaned = metaDesc.replace(/&nbsp;/g, ' ');
      const venueMatch = cleaned.match(/\bfor\s+.+?\s+at\s+(.+?)(?:\.|,|$)/i);
      if (venueMatch) {
        const pageVenue = venueMatch[1].trim();
        const normVenue = s => (s || '').toLowerCase().replace(/\bthe\b/g, '').replace(/\btheatre\b/g, 'theater').replace(/\s+/g, ' ').trim();
        const nPage = normVenue(pageVenue);
        const nExpected = normVenue(expectedVenue);
        if (nPage && nExpected && !nPage.includes(nExpected) && !nExpected.includes(nPage)) {
          console.log(`    [VENUE WARN] Show Score page says "${pageVenue}", expected "${expectedVenue}"${showId ? ` for ${showId}` : ''}`);
        }
      }
    }

    // Wait for critic reviews section to load
    await page.waitForSelector('h2:has-text("Critic Reviews")', { timeout: 5000 }).catch(() => null);

    // Extract all critic reviews by scrolling through the carousel
    const reviews = await page.evaluate(() => {
      const reviews = [];

      // Find the critic reviews section
      let criticSection = null;
      document.querySelectorAll('h2').forEach(h2 => {
        if (h2.textContent.includes('Critic Reviews')) {
          criticSection = h2.nextElementSibling;
        }
      });

      if (!criticSection) return reviews;

      // Extract reviews from the visible carousel
      // Show Score renders reviews in cards with outlet logo, critic name, excerpt, and URL
      const reviewCards = criticSection.querySelectorAll('[class*="review"]');

      // Also try finding by structure - look for Read more links
      const readMoreLinks = criticSection.querySelectorAll('a[href*="http"]:not([href*="show-score.com"])');

      readMoreLinks.forEach(link => {
        const href = link.getAttribute('href');
        if (!href || href.includes('youtube.com') || href.includes('youtu.be') ||
            href.includes('spotify.com') || href.includes('facebook.com') ||
            href.includes('twitter.com') || href.includes('instagram.com')) {
          return;
        }

        // Find the parent review card to extract outlet and critic info
        // Must use .review-tile-v2 to reach the full card root (not just the excerpt div)
        const card = link.closest('.review-tile-v2') || link.closest('div[class]');
        if (!card) return;

        // Look for outlet image alt text (in the header section)
        const outletImg = card.querySelector('img[alt]');
        const outlet = outletImg?.getAttribute('alt') || '';

        // Look for critic name link (in the header section)
        const criticLink = card.querySelector('a[href*="/member/"]');
        const critic = criticLink?.textContent?.trim() || '';

        // Look for date
        let date = '';
        card.querySelectorAll('div').forEach(div => {
          const text = div.textContent;
          if (text && text.match(/\w+\s+\d+,?\s*\d{4}/) && text.length < 30) {
            date = text.trim();
          }
        });

        // Look for excerpt
        const paragraph = card.querySelector('p');
        const excerpt = paragraph?.textContent?.replace(/Read more.*$/, '').trim() || '';

        // Show Score displays star ratings on WE critic review cards via CSS
        // --rating variable. ONLY extract integer values (Show Score displays
        // whole stars). Non-integer values like 3.9 are internal normalizations
        // that don't match the outlet's actual rating.
        // IMPORTANT: Show Score stars are wrong ~11% of the time. These should
        // only be used as a FALLBACK when we can't get the rating from the
        // outlet's own page or from WET/LBO roundups. The downstream scoring
        // pipeline (rebuild-helpers.js P3b) already downgrades Show Score
        // originalScores for WE shows below LLM scores.
        let starRating = null;
        let starMax = null;
        const starsEl = card.querySelector('.review-tile-v2__stars');
        if (starsEl) {
          const style = starsEl.getAttribute('style') || '';
          const ratingMatch = style.match(/--rating:\s*([\d.]+)/);
          const gapsMatch = style.match(/--gaps:\s*([\d.]+)/);
          if (ratingMatch) {
            const val = parseFloat(ratingMatch[1]);
            // Only trust integer star counts — fractional values are
            // Show Score's internal normalization, not actual ratings
            if (Number.isInteger(val) && val >= 1 && val <= 5) {
              starRating = val;
            }
          }
          if (gapsMatch) starMax = parseInt(gapsMatch[1]);
        }

        if (href && !reviews.some(r => r.url === href)) {
          reviews.push({
            url: href,
            outlet: outlet,
            critic: critic,
            date: date,
            excerpt: excerpt,
            starRating: starRating,
            starMax: starMax
          });
        }
      });

      return reviews;
    });

    // Extract expected review count from "Critic Reviews (N)" heading
    const expectedReviewCount = await page.evaluate(() => {
      let count = null;
      document.querySelectorAll('h2').forEach(h2 => {
        const match = h2.textContent.match(/Critic Reviews\s*\((\d+)\)/);
        if (match) {
          count = parseInt(match[1]);
        }
      });
      return count;
    });
    if (expectedReviewCount) {
      console.log(`    Show Score reports ${expectedReviewCount} critic reviews`);
    }

    // Scroll down to critic reviews section for better interaction
    await page.evaluate(() => {
      const h2s = document.querySelectorAll('h2');
      for (const h2 of h2s) {
        if (h2.textContent.includes('Critic Reviews')) {
          h2.scrollIntoView({ behavior: 'smooth', block: 'center' });
          break;
        }
      }
    });
    await sleep(1000);

    console.log(`    Initial reviews found: ${reviews.length}`);

    // Carousel scrolling to get additional reviews (wrapped in 30s timeout)
    const scrollCarousel = async () => {
      let previousCount = reviews.length;
      let noProgressRounds = 0;
      let totalAttempts = 0;

      while (noProgressRounds < 4 && totalAttempts < 20) {
        totalAttempts++;

        if (expectedReviewCount && reviews.length >= expectedReviewCount) {
          console.log(`    ✓ Captured all ${reviews.length} reviews (expected ${expectedReviewCount})`);
          return;
        }

        // Use only the known-working selectors (tested: these resolve fast)
        const arrow = await page.$('.js-scrollable-block__next-page-btn')
                   || await page.$('.scrollable-block__next-page-btn');
        if (arrow) {
          try { await arrow.click(); } catch { /* click failed */ }
        } else {
          // Direct scroll fallback
          await page.evaluate(() => {
            const h2s = document.querySelectorAll('h2');
            for (const h2 of h2s) {
              if (h2.textContent.includes('Critic Reviews')) {
                const next = h2.nextElementSibling;
                if (next) next.scrollBy({ left: 350 });
                break;
              }
            }
          });
        }
        await sleep(800);

        // Re-extract reviews
        const newReviews = await page.evaluate(() => {
          const results = [];
          let section = null;
          document.querySelectorAll('h2').forEach(h2 => {
            if (h2.textContent.includes('Critic Reviews')) section = h2.nextElementSibling;
          });
          if (!section) return results;
          section.querySelectorAll('a[href*="http"]:not([href*="show-score.com"])').forEach(link => {
            const href = link.getAttribute('href');
            if (!href || /youtube|spotify|facebook|twitter|instagram/.test(href)) return;
            const card = link.closest('.review-tile-v2') || link.closest('div[class]');
            if (!card) return;
            const outlet = card.querySelector('img[alt]')?.getAttribute('alt') || '';
            const critic = card.querySelector('a[href*="/member/"]')?.textContent?.trim() || '';
            const excerpt = card.querySelector('p')?.textContent?.replace(/Read more.*$/, '').trim() || '';
            if (!results.some(r => r.url === href)) results.push({ url: href, outlet, critic, excerpt });
          });
          return results;
        });

        let newCount = 0;
        for (const r of newReviews) {
          if (!reviews.some(existing => existing.url === r.url)) {
            reviews.push(r);
            newCount++;
          }
        }

        if (reviews.length === previousCount) {
          noProgressRounds++;
        } else {
          if (newCount > 0) console.log(`    Scroll ${totalAttempts}: +${newCount} reviews (total: ${reviews.length})`);
          noProgressRounds = 0;
          previousCount = reviews.length;
        }
      }

      if (reviews.length < (expectedReviewCount || 0)) {
        console.log(`    ⚠ Only captured ${reviews.length}/${expectedReviewCount} reviews (stopped after ${totalAttempts} attempts)`);
      }
    };

    // Wrap carousel scrolling in a hard 30s timeout
    const scrollTimedOut = Symbol('carousel-timeout');
    const scrollResult = await withTimeout(scrollCarousel(), 30000, { resolveWith: scrollTimedOut });
    if (scrollResult === scrollTimedOut) {
      console.log(`    ⏱ Carousel scroll timeout (30s) — stopping with ${reviews.length} reviews`);
    }

    // Date-aware validation: check if review dates match this production
    // Uses median review date — if >2 years from opening, it's likely a different production
    if (openingDate && reviews.length >= 3) {
      const showYear = new Date(openingDate).getFullYear();
      const datedReviews = reviews
        .map(r => {
          if (!r.date) return null;
          return parseDate(r.date);
        })
        .filter(d => d && !isNaN(d.getTime()) && d.getFullYear() >= 2000);

      if (datedReviews.length >= 3) {
        datedReviews.sort((a, b) => a - b);
        const median = datedReviews[Math.floor(datedReviews.length / 2)];
        if (Math.abs(median.getFullYear() - showYear) > 2) {
          console.log(`    [DATE MISMATCH] Median review date ${median.toISOString().split('T')[0]} is >2 years from opening ${openingDate} for ${showId || 'unknown'}`);
          console.log(`    This Show Score page likely belongs to a different production — skipping`);
          await browser.close();
          return null;
        }
      }
    }

    // Get the full HTML for fallback extraction
    const html = await page.content();

    await browser.close();
    return { html, reviews };
  } catch (error) {
    console.log(`    Playwright error: ${error.message}`);
    if (browser) await browser.close();
    return null;
  }
}

/**
 * Extract reviews from Show Score HTML
 */
// The Show Score critic link before validateUrl may null it: the production-
// identity gate must see a stale-year link even when the slug check rejected
// it (BRO-3556). A Symbol key, so it never reaches a written review file.
const SS_RAW_URL = Symbol('showScoreRawUrl');

function extractShowScoreReviews(html, showId, showTitle) {
  const reviews = [];

  // URL slug validation helper — rejects URLs that don't match the show title
  function validateUrl(url) {
    if (!url || !showTitle) return url;
    if (!urlLooksLikeReview(url, showTitle)) {
      console.log(`    ✗ Rejected Show Score URL: slug doesn't match "${showTitle}" — ${url.substring(0, 80)}`);
      return null;
    }
    return url;
  }

  // Extract critic reviews from review tiles
  // Show Score uses .review-tile-v2.-critic for critic reviews
  const reviewTileRegex = /<div[^>]*class="[^"]*review-tile-v2[^"]*-critic[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/gi;

  // Simpler approach: Look for outlet names with URLs
  // Pattern: outlet image alt text, author name, date, excerpt, URL

  // Extract from JSON-LD if present (more reliable)
  const jsonLdMatch = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi);
  if (jsonLdMatch) {
    for (const script of jsonLdMatch) {
      try {
        const jsonContent = script.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
        const data = JSON.parse(jsonContent);
        if (data.review && Array.isArray(data.review)) {
          for (const review of data.review) {
            if (review.author && review.url) {
              // Resolve outlet: try publisher name first, then URL lookup
              let outletName, outletId;
              if (review.publisher?.name) {
                outletName = review.publisher.name;
                outletId = slugify(outletName);
              } else {
                ({ outletId, displayName: outletName } = resolveUnlabelledShowScoreOutlet(review.url));
              }
              reviews.push({
                showId,
                outlet: outletName,
                outletId,
                criticName: review.author?.name || 'Unknown',
                url: validateUrl(review.url),
                [SS_RAW_URL]: review.url,
                excerpt: review.reviewBody || null,
                publishDate: normalizePublishDate(review.datePublished) || null,
                source: 'show-score'
              });
            }
          }
        }
      } catch (e) {
        // Skip invalid JSON-LD
      }
    }
  }

  // Also try to extract from HTML structure
  // Look for review URLs with outlet context
  // A link inside a critic tile takes that tile's own outlet, critic and date; the text-window guess below is
  // only for markup without tiles (it read "the stage" in an excerpt as the outlet The Stage, BRO-9828).
  const tilesByUrl = new Map(extractShowScoreCriticTiles(html).map(t => [t.url, t]));
  const outletUrlPattern = /<a[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>\s*.*?Read\s*(?:more|full\s*review)/gi;
  let match;
  while ((match = outletUrlPattern.exec(html)) !== null) {
    const tile = tilesByUrl.get(unwrapRedirectUrl(match[1].replace(/&amp;/g, '&')).split('#')[0]);
    const url = tile ? tile.url : match[1];

    // Skip non-review URLs (social media, ticket sites, aggregators, etc.)
    const { isBlockedReviewUrl } = require('./lib/domain-filters');
    if (isBlockedReviewUrl(url)) {
      logExclusion({ script: 'gather-reviews', showId, file: '-', reason: 'skippedBlockedUrl', details: { url } });
      continue;
    }

    // Skip URLs with paths strongly indicating non-review content
    const nonReviewPathPatterns = [
      /\/(?:video|videos|gallery|galleries|slideshow|photo-gallery)\//i,
      /\/(?:podcast|podcasts|episode)\//i,
      /\/(?:obituary|obituaries|in-memoriam)\//i,
      /\/(?:behind-the-scenes|backstage)\//i,
      /\/(?:preview|previews)\//i,        // preview articles are not reviews (Cats postmortem #12)
      /\/(?:interview|interviews)\//i,    // interviews are not reviews
      /\/(?:casting|cast-announcement|casting-announced)\//i, // casting news is not a review
    ];
    try {
      const urlPath = new URL(url).pathname;
      if (nonReviewPathPatterns.some(p => p.test(urlPath))) {
        continue;
      }
    } catch { /* malformed URL — let through for downstream handling */ }

    if (tile) {
      if (!reviews.some(r => r.url === url || r[SS_RAW_URL] === url)) {
        const { outletId, outletName } = showScoreTileOutlet(tile);
        reviews.push({
          showId,
          outlet: outletName,
          outletId,
          criticName: sanitizeCriticName(tile.critic) || 'Unknown',
          url: validateUrl(url),
          [SS_RAW_URL]: url,
          publishDate: normalizePublishDate(tile.date) || null,
          source: 'show-score'
        });
      }
      continue;
    }

    // Try to find outlet context nearby
    const contextStart = Math.max(0, match.index - 500);
    const context = html.substring(contextStart, match.index + match[0].length);

    // Common outlet patterns
    const outletPatterns = [
      { pattern: /New York Times|nytimes\.com/i, outlet: 'The New York Times', outletId: 'nytimes' },
      { pattern: /Vulture|vulture\.com/i, outlet: 'Vulture', outletId: 'vulture' },
      { pattern: /Variety|variety\.com/i, outlet: 'Variety', outletId: 'variety' },
      { pattern: /Hollywood Reporter|hollywoodreporter\.com/i, outlet: 'The Hollywood Reporter', outletId: 'hollywood-reporter' },
      { pattern: /Time Out London|timeout\.com\/london/i, outlet: 'Time Out London', outletId: 'timeout-london' },
      { pattern: /Time Out|timeout\.com/i, outlet: 'Time Out New York', outletId: 'timeout' },
      { pattern: /New York Post|nypost\.com/i, outlet: 'New York Post', outletId: 'nypost' },
      { pattern: /TheaterMania|theatermania\.com/i, outlet: 'TheaterMania', outletId: 'theatermania' },
      { pattern: /Deadline|deadline\.com/i, outlet: 'Deadline', outletId: 'deadline' },
      { pattern: /New York Theater|newyorktheater\.me/i, outlet: 'New York Theater', outletId: 'nyt-theater' },
      { pattern: /Theatrely|theatrely\.com/i, outlet: 'Theatrely', outletId: 'theatrely' },
      { pattern: /Broadway World|broadwayworld\.com/i, outlet: 'BroadwayWorld', outletId: 'broadwayworld' },
      { pattern: /Stage and Cinema|stageandcinema\.com/i, outlet: 'Stage and Cinema', outletId: 'stageandcinema' },
      // Additional outlets found on Show Score
      { pattern: /New York Theatre Guide|newyorktheatreguide\.com/i, outlet: 'New York Theatre Guide', outletId: 'nytg' },
      { pattern: /Talkin'?\s*Broadway|talkinbroadway\.com/i, outlet: "Talkin' Broadway", outletId: 'talkinbroadway' },
      { pattern: /TheaterScene|theaterscene\.net/i, outlet: 'TheaterScene.net', outletId: 'theaterscene' },
      { pattern: /Entertainment Weekly|ew\.com/i, outlet: 'Entertainment Weekly', outletId: 'ew' },
      { pattern: /The Guardian|theguardian\.com/i, outlet: 'The Guardian', outletId: 'guardian' },
      { pattern: /Associated Press|apnews\.com/i, outlet: 'Associated Press', outletId: 'ap' },
      { pattern: /New Yorker|newyorker\.com/i, outlet: 'The New Yorker', outletId: 'newyorker' },
      { pattern: /The Wrap|thewrap\.com/i, outlet: 'The Wrap', outletId: 'thewrap' },
      { pattern: /The Stage|thestage\.co\.uk/i, outlet: 'The Stage', outletId: 'thestage' },
      { pattern: /CurtainUp|curtainup\.com/i, outlet: 'CurtainUp', outletId: 'curtainup' },
      { pattern: /AM New York|amnewyork\.com/i, outlet: 'AM New York', outletId: 'amny' },
    ];

    let matched = false;
    for (const { pattern, outlet, outletId } of outletPatterns) {
      if (pattern.test(context) || pattern.test(url)) {
        // Check if we already have this review (by URL, not just outlet — same outlet may have multiple critics)
        if (!reviews.some(r => r.url === url)) {
          // Try to extract critic name from context
          // Show Score has links like: <a href="/member/jonathan-mandell">Jonathan Mandell</a>
          let criticName = 'Unknown';
          const criticLinkMatch = context.match(/href="\/member\/[^"]+">([^<]+)<\/a>/i);
          if (criticLinkMatch) {
            criticName = criticLinkMatch[1].trim();
          }

          reviews.push({
            showId,
            outlet,
            outletId,
            criticName,
            url: validateUrl(url),
            [SS_RAW_URL]: url,
            source: 'show-score'
          });
        }
        matched = true;
        break;
      }
    }

    // Fallback: extract review even if outlet not in predefined list
    if (!matched && !reviews.some(r => r.url === url)) {
      // Try to get outlet name from image alt text in context
      const imgAltMatch = context.match(/img[^>]*alt="([^"]+)"/i);
      let outlet = null;
      let outletId = null;

      if (imgAltMatch && imgAltMatch[1]) {
        outlet = imgAltMatch[1].trim();
        outletId = slugify(outlet);
      }

      // If no outlet from HTML, try resolving from URL
      if (!outlet) {
        ({ outletId, displayName: outlet } = resolveUnlabelledShowScoreOutlet(url));
      }

      // Try to extract critic name
      let criticName = 'Unknown';
      const criticLinkMatch = context.match(/href="\/member\/[^"]+">([^<]+)<\/a>/i);
      if (criticLinkMatch) {
        criticName = criticLinkMatch[1].trim();
      }

      reviews.push({
        showId,
        outlet,
        outletId,
        criticName,
        url: validateUrl(url),
        [SS_RAW_URL]: url,
        source: 'show-score'
      });
    }
  }

  if (reviews.length > 0) {
    console.log(`    Extracted ${reviews.length} reviews from Show Score`);
  } else if (html && html.length > 5000) {
    // Distinguish "no critic reviews on this show" from "structure changed".
    // Show Score doesn't always have critic reviews for newly-opened shows; the
    // section is omitted entirely until reviews are added (no "Critic Reviews"
    // heading and no review-tile-v2 -critic markup). Treating that as an
    // extractor bug spammed misleading warnings during Joe Turner opening night.
    const hasCriticHeading = /Critic\s+Reviews\s*\(\d+\)/i.test(html);
    const hasCriticTile = /review-tile-v2[^>'"]*-critic/.test(html);
    if (!hasCriticHeading && !hasCriticTile) {
      console.log(`    Show Score page loaded (${(html.length / 1024).toFixed(0)}KB) — no critic-reviews section on this show yet`);
    } else {
      console.log(`    ⚠️  Show Score page loaded (${(html.length / 1024).toFixed(0)}KB), critic-reviews section present (heading=${hasCriticHeading} tiles=${hasCriticTile}) but 0 reviews extracted — HTML structure may have changed`);
    }
  }

  // Domain supplement — catches outlets not in the hand-maintained outletPatterns
  // list above (outlet-registry coverage is broader than that ~25-outlet list).
  try {
    const { supplementOutletsFromAnchors } = require('./lib/outlet-domain-supplement');
    const { added, newReviews } = supplementOutletsFromAnchors({
      html,
      reviews,
      showId,
      showTitle,
      sourceName: 'show-score-domain-supplement',
      excludeDomains: ['show-score.com', 'showscore.com'],
      urlTitleCheck: urlLooksLikeReview,
      crossShowCheck: detectCrossShowUrlMismatch,
      makeStub: (oid, url) => ({
        showId,
        outletId: oid,
        outlet: getOutletDisplayName(oid) || oid,
        criticName: 'Unknown',
        url,
        source: 'show-score-domain-supplement',
      }),
    });
    reviews.push(...newReviews);
    if (added > 0) {
      console.log(`    [Show Score supplement] added ${added} outlet(s) missed by hand-pattern list`);
    }
  } catch (e) {
    console.log(`    [Show Score supplement] error (non-fatal): ${(e.message || '').substring(0, 100)}`);
  }

  return reviews;
}

/**
 * Extract reviews from DTLI HTML with individual thumb data
 */
function extractDTLIReviews(html, showId, dtliUrl, showTitle) {
  const reviews = [];

  // Extract summary thumb counts from the numbered hand images
  // Format: thumbs-up/thumb-N.png, thumbs-meh/thumb-N.png, thumbs-down/thumb-N.png
  const thumbUpMatch = html.match(/thumbs-up\/thumb-(\d+)\.png/);
  const thumbMehMatch = html.match(/thumbs-meh\/thumb-(\d+)\.png/);
  const thumbDownMatch = html.match(/thumbs-down\/thumb-(\d+)\.png/);

  const summary = {
    up: thumbUpMatch ? parseInt(thumbUpMatch[1]) : 0,
    meh: thumbMehMatch ? parseInt(thumbMehMatch[1]) : 0,
    down: thumbDownMatch ? parseInt(thumbDownMatch[1]) : 0,
  };
  console.log(`    Found ${summary.up} UP, ${summary.meh} MEH, ${summary.down} DOWN`);
  if (summary.up === 0 && summary.meh === 0 && summary.down === 0 && html.length > 5000) {
    console.log(`    ⚠️  DTLI page loaded (${(html.length / 1024).toFixed(0)}KB) but 0 thumb images found — image URL pattern may have changed`);
  }

  // Extract individual reviews from review-item blocks (class="review-item" or "poster-review-item")
  // Pattern matches each review item block
  const reviewItemRegex = /<div class="(?:poster-)?review-item">([\s\S]*?)(?=<div class="(?:poster-)?review-item">|<\/section>|<div class="" id="modal-breakdown")/gi;

  // Track URLs claimed per outlet to detect multi-critic URL collisions (Proof incident:
  // NYSR listed Torre and Suskin with the same URL; second critic must get null URL
  // so SERP can discover the correct per-critic URL independently).
  const claimedUrlsByOutlet = new Map(); // outletId → Set<normalizedUrl>

  let match;
  while ((match = reviewItemRegex.exec(html)) !== null) {
    const reviewHtml = match[1];

    // Extract outlet from img alt text (class="review-item-attribution")
    // DTLI uses two HTML formats: old-style uses img.review-item-attribution with alt text,
    // new-style (2024+) uses div.review_image with outlet name as text content
    const outletMatch = reviewHtml.match(/class="review-item-attribution"[^>]*alt="([^"]+)"/i) ||
                        reviewHtml.match(/alt="([^"]+)"[^>]*class="review-item-attribution"/i) ||
                        reviewHtml.match(/class="review_image"><div>([^<]+)<\/div>/i);

    // Extract thumb from BigThumbs image (BigThumbs_UP, BigThumbs_MEH, BigThumbs_DOWN)
    const thumbMatch = reviewHtml.match(/BigThumbs_(UP|MEH|DOWN)/i);

    // Extract critic name — prefer ?s= query param (always has full name)
    const criticSearchMatch = reviewHtml.match(/class="review-item-critic-name"[^>]*><a[^>]*href="[^"]*\?s=([^&"]+)/i);
    // Fallback: capture all text content including across <br> tags
    const criticTextMatch = reviewHtml.match(/class="review-item-critic-name"[^>]*>(?:<a[^>]*>)?([\s\S]*?)<\/(?:a|h2)>/i);

    // Extract date
    const dateMatch = reviewHtml.match(/class="review-item-date"[^>]*>([^<]+)/i);

    // Extract excerpt from paragraph
    const excerptMatch = reviewHtml.match(/<p class="paragraph">([^]*?)<\/p>/i);

    // Extract review URL from button link
    const urlMatch = reviewHtml.match(/href="(https?:\/\/[^"]+)"[^>]*class="[^"]*button-pink[^"]*review-item-button/i) ||
                     reviewHtml.match(/class="[^"]*button-pink[^"]*review-item-button[^"]*"[^>]*href="(https?:\/\/[^"]+)"/i) ||
                     reviewHtml.match(/href="(https?:\/\/[^"]+)"[^>]*>READ THE REVIEW/i);

    if (!outletMatch || !urlMatch) {
      // Detect poster-review-item inner class mismatch — if the block is a poster variant
      // but inner classes changed, we'll silently skip it. Log so CI catches it.
      if (reviewHtml.length > 50) {
        console.log(`    ⚠️  DTLI review block skipped (no ${!outletMatch ? 'outlet' : 'URL'} match) — inner class names may have changed. Block preview: ${reviewHtml.substring(0, 120)}...`);
        logExclusion({ script: 'gather-reviews', showId, file: '-', reason: 'skippedDtliBlockParseFail', details: { missingField: !outletMatch ? 'outlet' : 'url', preview: reviewHtml.substring(0, 120) } });
      }
      continue;
    }

    {
      const outletName = outletMatch[1].trim();
      let outletId = slugify(outletName);
      let outletDisplayName = outletName;
      const thumb = thumbMatch ? thumbMatch[1].toUpperCase() : null;
      let criticName = 'Unknown';
      if (criticSearchMatch) {
        criticName = decodeURIComponent(criticSearchMatch[1]).trim();
      } else if (criticTextMatch) {
        criticName = criticTextMatch[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      }
      criticName = criticName.replace(/\s+/g, ' ').trim();
      const date = dateMatch ? dateMatch[1].trim() : null;
      let excerpt = excerptMatch ? excerptMatch[1].trim() : null;

      // Clean up excerpt HTML entities
      if (excerpt) {
        excerpt = excerpt
          .replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#8217;/g, "'")
          .replace(/&#8220;/g, '"')
          .replace(/&#8221;/g, '"')
          .replace(/&#8212;/g, '—')
          .replace(/\s+/g, ' ')
          .trim();
      }

      // Validate URL slug matches show title (prevents cross-show contamination)
      let reviewUrl = urlMatch[1];
      if (showTitle && !urlLooksLikeReview(reviewUrl, showTitle)) {
        console.log(`    ✗ Rejected URL for ${outletId}: slug doesn't match "${showTitle}" — ${reviewUrl.substring(0, 80)}`);
        reviewUrl = null;
      }

      // URL is objective ground truth — if the review URL points to a known
      // outlet's domain and that outlet differs from DTLI's label text, prefer
      // the URL-derived outlet (DTLI has been observed misattributing outlets,
      // e.g. theguardian.com URLs labeled "Observer"). Mirrors the fix applied
      // to scripts/extract-dtli-reviews.js (BRO-226): this refinement must
      // never rewrite a real outlet's id ONTO an aggregator outlet (e.g. a
      // broken "read more" link that resolves back to didtheylikeit.com
      // itself) — shouldRefuseAggregatorOutletRefinement blocks exactly that.
      // Gated on reviewUrl (post show-title validation, not the raw urlMatch)
      // so a cross-show/stale link that just got nulled above can't still
      // relabel the outlet. Also skipped when the current label already
      // legitimately owns this URL's domain (outletOwnsUrlDomainIgnoringPath
      // — shared-domain editions like Telegraph/Sunday Telegraph,
      // Guardian/Observer) so a same-domain edition label isn't overwritten
      // by its sibling. #1529: bare domain ownership is NOT enough for a
      // genuine path-split domain like timeout.com/london vs /newyork — the
      // path-aware variant still lets a mislabeled Time Out (US) review
      // refine to timeout-london when the URL path says /london.
      if (reviewUrl) {
        const urlResolved = resolveOutletFromUrl(reviewUrl);
        if (urlResolved && urlResolved.outletId && urlResolved.outletId !== outletId
            && !outletOwnsUrlDomainIgnoringPath(outletId, reviewUrl)) {
          if (shouldRefuseAggregatorOutletRefinement(urlResolved.outletId, outletId)) {
            console.log(`    ⛔ DTLI outlet refinement refused for ${showId}: URL=${urlResolved.outletId} (${reviewUrl}) resolves to an aggregator — keeping DTLI label=${outletId}`);
          } else {
            console.log(`    ⚠ DTLI outlet mismatch for ${showId}: URL=${urlResolved.outletId} (${reviewUrl}) vs DTLI label=${outletId}. Preferring URL.`);
            outletId = urlResolved.outletId;
            outletDisplayName = getOutletDisplayName(outletId) || outletDisplayName;
          }
        }
      }

      // Multi-critic URL collision guard (Proof incident): if this outlet already claimed
      // this URL for a different critic, nullify it here so each critic gets their own
      // correct URL discovered via SERP rather than both scoring the same article.
      if (reviewUrl) {
        const normalizedForDedup = reviewUrl.toLowerCase().replace(/\/$/, '');
        if (!claimedUrlsByOutlet.has(outletId)) claimedUrlsByOutlet.set(outletId, new Set());
        const claimed = claimedUrlsByOutlet.get(outletId);
        if (claimed.has(normalizedForDedup)) {
          console.log(`    ⚠ DTLI multi-critic URL collision at ${outletId}: ${criticName} shares URL with prior critic — nulling (will be re-discovered via SERP)`);
          reviewUrl = null;
        } else {
          claimed.add(normalizedForDedup);
        }
      }

      reviews.push({
        showId,
        outletId,
        outlet: outletDisplayName,
        criticName,
        url: reviewUrl,
        publishDate: normalizePublishDate(date),
        dtliExcerpt: excerpt,
        dtliThumb: thumb,
        source: 'dtli',
        dtliUrl,
      });
    }
  }

  if (reviews.length > 0) {
    console.log(`    Extracted ${reviews.length} individual reviews with thumb data`);
  } else {
    console.log(`    Warning: Could not extract individual reviews (HTML structure may have changed)`);
  }

  // Count-drift: DTLI thumb summary reports the TOTAL review count for the page.
  // If the block parser extracted fewer reviews than summary says exist, markup
  // drift is happening. Emit via exclusion-logger so the count-drift check plugin
  // can surface it on opening night.
  const summaryTotal = summary.up + summary.meh + summary.down;
  if (summaryTotal > reviews.length + 2) {
    const delta = summaryTotal - reviews.length;
    console.log(`    ⚠️  DTLI count drift: summary says ${summaryTotal} reviews but block parser extracted ${reviews.length} (delta=${delta})`);
    try {
      logExclusion({
        script: 'gather-reviews',
        showId,
        file: '-',
        reason: 'countDrift',
        details: { aggregator: 'dtli', summaryTotal, extracted: reviews.length, delta, url: dtliUrl },
      });
    } catch { /* non-fatal */ }
  }

  // Domain supplement (Balusters postmortem CLASS 2, 2026-04-21)
  // Delegated to scripts/lib/outlet-domain-supplement.js. DTLI block parser misses
  // outlets when markup changes or slug-map is stale; this catches them by domain.
  try {
    const { supplementOutletsFromAnchors } = require('./lib/outlet-domain-supplement');
    const { added, newReviews } = supplementOutletsFromAnchors({
      html,
      reviews,
      showId,
      showTitle,
      sourceName: 'dtli-domain-supplement',
      excludeDomains: ['didtheylikeit.com'],
      urlTitleCheck: urlLooksLikeReview,
      crossShowCheck: detectCrossShowUrlMismatch,
      makeStub: (oid, url) => ({
        showId,
        outletId: oid,
        outlet: getOutletDisplayName(oid) || oid,
        criticName: 'Unknown',
        url,
        source: 'dtli-domain-supplement',
        dtliUrl,
      }),
    });
    reviews.push(...newReviews);
    if (added > 0) {
      console.log(`    [DTLI Method 2] domain supplement added ${added} outlet(s) missed by block parser`);
    }
  } catch (e) {
    console.log(`    [DTLI Method 2] domain supplement error (non-fatal): ${(e.message || '').substring(0, 100)}`);
  }

  return reviews;
}

// isBWWRoundupContent() moved to scripts/lib/bww-roundup-validator.js (shared module)
// findBWWRoundupLinkOnHomepage() moved to scripts/lib/bww-homepage-scan.js — reuses
// validateBWWRoundupUrlMatchesShow so short-title / tryout logic is shared with the
// SERP + URL-guess paths.

/**
 * Search BroadwayWorld for Review Roundup article
 * Priority: 1) URL override, 2) Valid archive, 2.5) Homepage scrape, 3) SERP, 4) URL guess
 */
async function searchBWWRoundup(show, year, options = {}) {
  console.log('  Searching BroadwayWorld Review Roundups...');
  const showId = show.id;

  // Priority 0: Runtime URL override (passed directly at call time — bypasses SERP entirely)
  // Use when SERP returns wrong results (unindexed same-day pages, wrong-production results).
  // On opening night: pass --bww-roundup-url to opening-night-poller.js
  if (options.overrideUrl) {
    console.log(`    Using runtime URL override: ${options.overrideUrl}`);
    const result = await searchAggregator('BWW', options.overrideUrl);
    if (result.found && result.html && isBWWRoundupContent(result.html)) {
      console.log(`    ✓ Found at: ${options.overrideUrl} (runtime override)`);
      return { url: options.overrideUrl, html: result.html, fromOverride: true };
    }
    if (result.found && result.html && isCloudflareChallenge(result.html)) {
      console.log('    ⚠️  BWW is Cloudflare-gated — aborting (further fetches will burn credits for the same challenge)');
      return null;
    }
    console.log(`    ✗ Runtime override URL failed — falling through to other methods`);
  }

  // Priority 1: Check for manual URL override
  const urlOverridesPath = path.join(__dirname, '..', 'data', 'bww-roundup-urls.json');
  if (fs.existsSync(urlOverridesPath)) {
    try {
      const overrides = JSON.parse(fs.readFileSync(urlOverridesPath, 'utf8'));
      if (overrides[showId]) {
        const overrideUrl = overrides[showId];
        console.log(`    Using URL override: ${overrideUrl}`);
        if (chromium) {
          const result = await scrapeBWWRoundupWithPlaywright(overrideUrl);
          if (result && result.html) {
            console.log(`    ✓ Found at: ${overrideUrl} (override + Playwright)`);
            return { url: overrideUrl, html: result.html, fromOverride: true };
          }
          if (result && result.cloudflareChallenge) {
            console.log('    ⚠️  BWW is Cloudflare-gated (Playwright) — falling through to searchAggregator');
          }
        }
        const result = await searchAggregator('BWW', overrideUrl);
        if (result.found && result.html && isBWWRoundupContent(result.html)) {
          console.log(`    ✓ Found at: ${overrideUrl} (override)`);
          return { url: overrideUrl, html: result.html, fromOverride: true };
        }
        if (result.found && result.html && isCloudflareChallenge(result.html)) {
          console.log('    ⚠️  BWW is Cloudflare-gated — aborting (further fetches will burn credits for the same challenge)');
          return null;
        }
      }
    } catch (e) { /* ignore override errors */ }
  }

  // Priority 2: Check for existing valid archive (less than 30 days old)
  // Skip cache near opening night — BWW roundups are updated with new reviews on opening day.
  // options.openingNight (--opening-night, BRO-736) forces this even when the automatic
  // 48h-window date math doesn't trigger — e.g. an operator running it deliberately on
  // the actual opening day slightly outside that window.
  const isNearOpeningNight = options.openingNight || (show.openingDate &&
    Math.abs(Date.now() - new Date(show.openingDate).getTime()) < 2 * 24 * 60 * 60 * 1000); // within 48h
  const archivePath = path.join(__dirname, '..', 'data', 'aggregator-archive', 'bww-roundups', `${showId}.html`);
  if (!isNearOpeningNight && fs.existsSync(archivePath)) {
    const age = (Date.now() - fs.statSync(archivePath).mtimeMs) / (1000 * 60 * 60 * 24);
    if (age < 30) {
      const html = fs.readFileSync(archivePath, 'utf8');
      // Validate cached archive matches show — Stuart King 2026-04-25.
      // Pre-validation gates left poisoned BWW archives in cache (142 detected
      // in initial audit). Quarantine instead of silently extracting.
      // checkArchiveCategory (BRO-3610) — bare validateRoundupPageTitle had no
      // category/siblingCategories, so it couldn't catch a regional show's
      // archive being poisoned by its own later Broadway transfer's page
      // (the exact class scrape-bww-reviews.js's OWN write/read paths were
      // fixed for by BRO-2547/2549; this reader shared the same cache file
      // without the same check).
      const v = checkArchiveCategory(html, show, siblingCategoriesByShowId()[showId]);
      if (!v.ok) {
        console.log(`    ✗ BWW archive page-title mismatch (${v.reason}) — quarantining`);
        try { fs.renameSync(archivePath, archivePath + '.mismatch'); } catch (e) {}
      } else if (html.includes('Review Roundup') && html.includes('articleBody')) {
        const urlMatch = html.match(/Source:\s+(https?:\/\/[^\n]+)/);
        const url = urlMatch ? urlMatch[1].trim() : null;
        console.log(`    ✓ Using cached archive (${Math.round(age)} days old)`);
        return { url, html };
      }
    }
  } else if (isNearOpeningNight && fs.existsSync(archivePath)) {
    console.log('    Skipping BWW cache — show opens within 48h, fetching fresh');
  }

  // Priority 2.5: Scrape BWW homepage for Review Roundup links
  // On opening night, BWW features the roundup prominently on their homepage
  // but Google hasn't indexed it yet, so SERP returns the homepage instead.
  // This discovers the URL directly — faster and more reliable than SERP on day-of.
  if (isNearOpeningNight) {
    try {
      console.log('    Checking BWW homepage for Review Roundup link...');
      const homepageResult = await searchAggregator('BWW-Homepage', 'https://www.broadwayworld.com');
      if (homepageResult.found && homepageResult.html && isCloudflareChallenge(homepageResult.html)) {
        console.log('    ⚠️  BWW homepage is Cloudflare-gated — aborting (further fetches will burn credits for the same challenge)');
        return null;
      }
      if (homepageResult.found && homepageResult.html) {
        // bww-homepage-scan.findBWWRoundupLinkOnHomepage already runs the slug validator
        // internally via validateBWWRoundupUrlMatchesShow, so no need to re-check here.
        const roundupUrl = findBWWRoundupLinkOnHomepage(homepageResult.html, show.title, { logger: console, openingDate: show.openingDate, showId: show.id });
        if (roundupUrl) {
          console.log(`    ✓ Found roundup link on BWW homepage: ${roundupUrl}`);
          const result = await searchAggregator('BWW', roundupUrl);
          if (result.found && result.html && isBWWRoundupContent(result.html)) {
            console.log(`    ✓ Confirmed BWW roundup content from homepage discovery`);
            return { url: roundupUrl, html: result.html };
          }
          if (result.found && result.html && isCloudflareChallenge(result.html)) {
            console.log('    ⚠️  BWW is Cloudflare-gated — aborting (further fetches will burn credits for the same challenge)');
            return null;
          }
        }
      }
    } catch (e) {
      console.log(`    BWW homepage check failed: ${e.message}`);
    }
  }

  // Priority 3: Google SERP search — BWW uses unpredictable URL formats
  // (e.g., "Updating-LIVE-2026" instead of "{SHOW}-Opens-on-Broadway-20260330")
  // SERP finds the actual URL regardless of BWW's slug choice. Run BEFORE URL guessing.
  try {
    const titleForSearch = show.title.replace(/'/g, '');
    const marketKeyword = isLondonMarket(show.category) ? 'west end' : (show.category === 'off-broadway') ? 'off-broadway' : (show.category === 'tour') ? 'national tour' : isUkTourVenue(show.venue) ? 'uk tour' : 'broadway';
    const searchQuery = `site:broadwayworld.com/article "Review Roundup" "${titleForSearch}" ${marketKeyword} ${year}`;
    console.log(`    Searching Google for BWW roundup...`);
    const serpResults = await serpQuery(searchQuery, { nbResults: 5 });
    const serpCandidates = serpResults
      ? serpResults.map(r => r.url).filter(url => url && url.includes('broadwayworld.com/article/Review-Roundup'))
      : [];
    let bwwCloudflareGated = false;
    // Exact slug matches are tried before one-typo ('fuzzy') matches.
    const bwwMatchOpts = { openingDate: show.openingDate, showId: show.id };
    const bwwMatchRank = (u) => ({ exact: 0, fuzzy: 1 })[matchBWWRoundupUrlToShow(u, show.title, show.category, bwwMatchOpts)] ?? 2;
    serpCandidates.sort((a, b) => bwwMatchRank(a) - bwwMatchRank(b));
    for (const searchResult of serpCandidates) {
      if (!validateBWWRoundupUrlMatchesShow(searchResult, show.title, show.category, bwwMatchOpts)) {
        console.log(`    ✗ SERP result doesn't match title "${show.title}" — skipping: ${searchResult.substring(0, 80)}`);
        continue;
      }
      console.log(`    ✓ Found via Google: ${searchResult}`);
      if (chromium) {
        const pwResult = await scrapeBWWRoundupWithPlaywright(searchResult);
        if (pwResult && pwResult.html) return { url: searchResult, html: pwResult.html };
        if (pwResult && pwResult.cloudflareChallenge) {
          bwwCloudflareGated = true;
          console.log('    ⚠️  BWW is Cloudflare-gated (Playwright) — stopping SERP iteration');
          break;
        }
      }
      const result = await searchAggregator('BWW', searchResult);
      if (result.found && result.html && isBWWRoundupContent(result.html)) return { url: searchResult, html: result.html };
      if (result.found && result.html && isCloudflareChallenge(result.html)) {
        bwwCloudflareGated = true;
        console.log('    ⚠️  BWW is Cloudflare-gated — stopping SERP iteration (further fetches will burn credits for the same challenge)');
        break;
      }
    }
    if (bwwCloudflareGated) return null;
  } catch (e) {
    console.log('    Google search unavailable.');
  }

  // Priority 4 (URL pattern guessing) REMOVED 2026-04-26 — Lost Boys readiness audit.
  // Was: 25+ Playwright fetches × 30s ≈ 12 min waste per cycle on every show whose
  // RR hasn't published yet. Never beat reviews.php (which updates within minutes of
  // publication) AND never caught the slugs we actually needed: Rocky Horror used
  // "Returns-to-Broadway" not "Opens-on-Broadway"; Fear of 13 had a "Starring..."
  // subtitle. The shows we found via guessing (Beaches, Joe Turner) were also found
  // via reviews.php — guessing was strictly redundant.
  // When reviews.php + homepage + SERP all return null, the RR is genuinely not
  // published yet. Fast-fail and let the next 15-min poll cycle pick it up.
  console.log('    ✗ BWW RR not found via reviews.php + homepage + SERP — likely not published yet, will retry next cycle');
  return null;
}

/**
 * Scrape BWW roundup page using Playwright to get JS-rendered content.
 * BWW loads review quotes dynamically on many roundup pages.
 */
async function scrapeBWWRoundupWithPlaywright(url) {
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, ...require('./lib/playwright-exe').launchExtras(chromium) });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });
    const page = await context.newPage();

    // Use domcontentloaded instead of networkidle — BWW has constant ad/tracking
    // requests that prevent networkidle from ever resolving
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Check we're on a real roundup page, not a 404 or homepage
    const title = await page.title();
    if (!title || !title.includes('Review Roundup')) {
      // Detect Cloudflare challenge page so the caller can short-circuit the loop
      // — further Playwright fetches to the same BWW domain during a gated window
      // will keep returning the same challenge page (observed 2026-04-24: 27+
      // consecutive Cloudflare hits in a single Hamlet discovery run).
      const isCf = /Just a moment/i.test(title) || /Enable JavaScript/i.test(title);
      console.log(`    BWW page title "${title || '(empty)'}" — not a roundup page${isCf ? ' (Cloudflare challenge)' : ''}`);
      await browser.close();
      return isCf ? { cloudflareChallenge: true } : null;
    }

    // Wait for article content to render (BWW loads review quotes dynamically)
    await page.waitForSelector('article, .article-body, [class*="article"], script[type="application/ld+json"]', { timeout: 10000 }).catch(() => null);
    await sleep(3000); // Extra wait for dynamic content to fully render

    const html = await page.content();

    await browser.close();

    // Verify we actually got review content (not just the page shell)
    if (html.includes('BlogPosting') || html.includes('articleBody') || html.includes('Photo Credit:')) {
      return { html };
    }

    // Also check for common BWW review patterns in HTML body
    if (html.includes('critics had to say') || html.includes('review-roundup')) {
      return { html };
    }

    return null;
  } catch (error) {
    console.log(`    BWW Playwright error: ${error.message}`);
    if (browser) await browser.close();
    return null;
  }
}

/**
 * Extract reviews from BWW Review Roundup HTML
 * Uses two methods: BlogPosting JSON-LD entries (newer articles) and articleBody parsing (older)
 */
// BWW emits JSON-LD with unescaped inner double quotes inside headline/articleBody
// strings (e.g. Show titles wrapped in quotes). A plain JSON.parse throws on these.
// This scanner walks char-by-char tracking string state; when inside a string it
// escapes any `"` whose next non-whitespace char is NOT a JSON structural token.
function sanitizeBwwJsonLd(s) {
  const out = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inString) {
      out.push(c);
      if (c === '"') inString = true;
      continue;
    }
    if (escaped) { out.push(c); escaped = false; continue; }
    if (c === '\\') { out.push(c); escaped = true; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      const next = s[j];
      if (next === ',' || next === '}' || next === ']' || next === ':') {
        out.push(c);
        inString = false;
      } else {
        out.push('\\"');
      }
      continue;
    }
    out.push(c);
  }
  return out.join('');
}

function extractBWWRoundupReviews(html, showId, bwwUrl, showTitle) {
  let reviews = [];
  const method1Seen = new Set();
  // Track how many criticName=null entries we've kept per outlet. Multi-critic
  // outlets (NYSR, NYT, TimeOut, Variety) routinely get 2-3 BlogPostings for
  // the same show, but BWW's JSON-LD often only has the outlet in the headline
  // ("New York Stage Review - Show Title") with no author name. Without this
  // counter, the simple outletId|unknown dedup collapsed all of them to one
  // entry and silently dropped 2nd/3rd critics — Method 2's text parsing
  // could only recover partially. See "a-wonderful-world" (3 NYSR headlines,
  // only 2 review files) as the canonical repro.
  const method1UnknownCountByOutlet = new Map();

  // Shared per-outlet anchor-URL queue, consumed by BOTH Method 1's and Method
  // 2's URL-population passes below. Each pass used to build and consume its
  // OWN independent queue from the same anchor scan, restarting at index 0 —
  // so when Method 1 assigned a multi-critic outlet's only anchor to critic
  // A, Method 2's later pass (unaware A had already consumed it) handed that
  // SAME url to critic B too. Real-world repro (BRO-923): NYSR's Frank Scheck
  // and David Finkle both landed on Scheck's URL, and rebuild's URL-fingerprint
  // dedup silently dropped Finkle's review. Sharing one queue/index across
  // both passes means each href on the page is consumable exactly once,
  // however many extraction passes run.
  //
  // BRO-3504: each anchor also carries the critic name written right before it
  // ("<p>Frank Scheck, <a ...>"), and assignment picks by that name first
  // (orderAnchorCandidates), so an outlet whose anchors are in a different
  // order from critic discovery no longer swaps links between its critics.
  // Positional order is only the fallback when there is no name signal.
  let sharedAnchorsByOutlet = null;
  let sharedUrlsByOutlet = null;
  let sharedConsumedByOutlet = null;
  let sharedRosterByOutlet = null;
  // The articleBody critics Method 2 will add later, read up front (same
  // JSON-LD block, parser, outlet normalizer and canonicalization Method 2
  // uses) so Method 1's URL pass already knows whose named anchors to leave
  // alone. Anchor lead-in names are deliberately NOT added: a nameless JSON-LD
  // slot may BE that critic, and with no other claimant it should still get
  // the anchor positionally.
  function prescanArticleBodyCritics() {
    const out = [];
    try {
      const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      if (!m) return out;
      const ld = JSON.parse(m[1].replace(/[\x00-\x1F\x7F]/g, ' '));
      for (const pair of parseArticleBodyReviews((ld && ld.articleBody) || '')) {
        const outletId = normalizeOutlet(pair.outletRaw);
        if (!outletId) continue;
        out.push({ outletId, criticName: canonicalizeCritic(outletId, pair.criticName).name });
      }
    } catch (e) {
      // Same tolerance as Method 2: an unparseable block just means no prescan.
    }
    return out;
  }
  function getSharedUrlQueues() {
    if (sharedUrlsByOutlet) return { urlsByOutlet: sharedUrlsByOutlet };
    sharedAnchorsByOutlet = scanRoundupOutletAnchors(html, normalizeOutlet);
    sharedRosterByOutlet = buildOutletRoster(prescanArticleBodyCritics());
    sharedUrlsByOutlet = {};
    sharedConsumedByOutlet = {};
    for (const [oid, entries] of Object.entries(sharedAnchorsByOutlet)) {
      // Same canonicalization Methods 1/2 apply to critic names, so an anchor
      // written "Steve Dineen, <a>City A.M." still matches the canonical
      // "Steve Dinneen" review (and isn't reserved against him).
      for (const e of entries) {
        if (e.criticName) e.criticName = canonicalizeCritic(oid, e.criticName).name;
      }
      sharedUrlsByOutlet[oid] = entries.map((e) => e.href);
      sharedConsumedByOutlet[oid] = new Set();
    }
    return { urlsByOutlet: sharedUrlsByOutlet };
  }

  // Assign `review` the next unconsumed queue slot for its outlet, skipping
  // over (not stopping at) any consecutive candidates that fail validation —
  // mirrors the retry-until-valid pattern outlet-domain-supplement.js already
  // uses. Ship-check adversarial finding on the shared-queue fix above: the
  // original per-pass loops advanced the index past a REJECTED candidate
  // without trying the next one, so once both passes shared one index, a
  // rejected candidate for critic A could silently donate critic B's real URL
  // to A (B then gets null) instead of A just trying the next candidate.
  // BRO-3504: candidates come from orderAnchorCandidates (name match first,
  // positional fallback), not strictly the next index.
  function assignUrlFromSharedQueue(review) {
    getSharedUrlQueues();
    const entries = sharedAnchorsByOutlet[review.outletId];
    if (!entries || entries.length === 0) return { assigned: false, rejected: 0 };
    const consumed = sharedConsumedByOutlet[review.outletId];
    // Roster = critics found so far PLUS the articleBody critics prescanned
    // before Method 1 ran, so pass order can't hand a later-found critic's
    // named anchor to someone else.
    const rosterNames = reviews
      .filter((r) => r !== review && r.outletId === review.outletId && r.criticName)
      .map((r) => r.criticName)
      .concat(sharedRosterByOutlet[review.outletId] || []);
    const order = orderAnchorCandidates(entries, consumed, review.criticName || null, rosterNames);
    let rejected = 0;
    for (const idx of order) {
      const candidateUrl = entries[idx].href;
      // Consumed whether accepted or rejected: validation does not depend on
      // the critic, so a rejected href is no good for anyone (BRO-923).
      consumed.add(idx);
      // BWW Review Roundup is manually curated by BWW editors — trust the
      // outlet→URL mapping. The cross-show URL slug guard at line 2357
      // (detectCrossShowUrlMismatch in createReviewFile) catches genuine
      // misattributions downstream. Without trusting BWW curation, we lost
      // legitimate creative-titled URLs on opening night (Theater Pizzazz
      // Ron Fassler "hes-back-but-has-willy-loman-ever-left-us" had no
      // "death-of-a-salesman" in the slug). DoaS Apr 9-10 #6.
      if (showTitle && !urlOrTitleLooksLikeReview(candidateUrl, showTitle, null, { trustedSource: true })) {
        rejected++;
        console.log(`    ✗ Rejected URL for ${review.outletId}: non-article URL — ${candidateUrl.substring(0, 80)}`);
        continue;
      }
      // Guard: reject URLs that contain a DIFFERENT show's slug. BWW roundup
      // HTML sometimes has links to multiple shows (e.g., same critic reviewed
      // both Becky Shaw and Monte Cristo — roundup page has both URLs, wrong
      // one gets assigned). detectCrossShowUrlMismatch already runs downstream
      // at createReviewFile, but catching it here prevents creating the file
      // at all and avoids wasting text-collection resources.
      const crossShowMatch = detectCrossShowUrlMismatch(showId, candidateUrl);
      if (crossShowMatch) {
        rejected++;
        console.log(`    ✗ Rejected URL for ${review.outletId}: URL matches "${crossShowMatch.matchedTitle}" not "${crossShowMatch.showTitle}" — ${candidateUrl.substring(0, 80)}`);
        logExclusion({ script: 'gather-reviews', showId, file: '-', reason: 'skippedCrossShowUrl', details: { url: candidateUrl, outletId: review.outletId, matchedTitle: crossShowMatch.matchedTitle } });
        appendCrossShowUrlRow({ showId, url: candidateUrl, outletId: review.outletId, criticName: review.criticName, matchedShowId: crossShowMatch.matchedShowId, matchedTitle: crossShowMatch.matchedTitle, source: 'bww-roundup-url-assign' });
        continue;
      }
      review.url = candidateUrl;
      return { assigned: true, rejected };
    }
    return { assigned: false, rejected };
  }

  // Method 1: Extract from JSON-LD entries (newer BWW articles)
  // Newer articles use LiveBlogPosting with liveBlogUpdate[] containing BlogPosting entries
  // Older articles use standalone BlogPosting entries
  const scriptMatches = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
  for (const scriptMatch of scriptMatches) {
    try {
      const cleanedJson = scriptMatch[1].replace(/[\x00-\x1F\x7F]/g, ' ');
      let json;
      try {
        json = JSON.parse(cleanedJson);
      } catch (firstErr) {
        // BWW headlines often contain unescaped inner quotes like:
        //   "headline":"Cote Notices - "Fallen Angels" on Broadway..."
        // which breaks JSON.parse. Sanitize by scanning string state and escaping
        // inner quotes that aren't followed by a JSON structural token.
        json = JSON.parse(sanitizeBwwJsonLd(cleanedJson));
      }

      // Collect BlogPosting entries from either format
      const postings = [];
      if (json['@type'] === 'BlogPosting') {
        postings.push(json);
      } else if (json['@type'] === 'LiveBlogPosting' && Array.isArray(json.liveBlogUpdate)) {
        for (const entry of json.liveBlogUpdate) {
          if (entry['@type'] === 'BlogPosting') postings.push(entry);
        }
      }

      for (const posting of postings) {
        // Posting -> {outletRaw, criticName}: shared with backfill-bww-thumbs.js and
        // re-extract-aggregator-reviews.js (BRO-3345). Logic lives in the lib.
        const parsed = parseBwwPostingAuthor(posting, isRegisteredOutlet);
        const outletRaw = parsed.outletRaw;
        let criticName = parsed.criticName;

        if (!outletRaw) continue;

        const outletId = normalizeOutlet(outletRaw);
        const outletName = getOutletDisplayName(outletId);
        const quote = posting.articleBody || posting.description || '';
        // BWW occasionally lists a review of ANOTHER show whose title contains
        // this one ("The Stage - How Soon is Now? review" in the Soon roundup,
        // BRO-4977). Kept in the array until the end so Method 2/3 see the
        // outlet as taken (and thumb pairing can claim its icon), then dropped
        // before return.
        const foreignTitle = detectForeignTitlePosting(posting, showTitle);
        // Not a real outlet: a radio-segment name list (BRO-4357) or a person
        // the excerpt only mentions (BRO-3936). Same keep-then-drop treatment
        // as foreignTitle.
        // "Registered" here means a registry entry WITH a domain: a rebuild
        // auto-registers critic names as domainless outlets, so a bare
        // isRegisteredOutlet() would shield the very phantoms being dropped.
        const hasRealOutlet = () => registeredOutletHasDomain(outletId);
        const phantomOutlet = isMultiPersonOutlet(outletRaw, hasRealOutlet)
          ? 'multi-person author'
          : (isMentionedPersonOutlet(outletRaw, criticName, quote, hasRealOutlet) ? 'person mentioned in excerpt' : null);

        // Fix mis-attributions BWW occasionally introduces when parsing their
        // "Critic, Outlet" strings — e.g. "David Finkle, Cote Notices" for a
        // Cote Notices piece that David Cote actually wrote (Rocky Horror
        // 2026-04-23). Defense-in-depth for Session 3 #12 URL-dedup.
        if (criticName) {
          const canon = canonicalizeCritic(outletId, criticName);
          if (canon.canonicalized) {
            console.log(`    [BWW RR] canonicalized critic: ${canon.from} → ${canon.name} (outletId=${outletId})`);
            criticName = canon.name;
          }
        }

        // Dedup within Method 1: BWW sometimes has duplicate BlogPosting entries
        // with real critic names — those we legitimately dedup. But for
        // criticName=null (outlet-only headlines), we keep every occurrence as
        // its own slot via a per-outlet counter, so multi-critic outlets don't
        // collapse to a single entry. Method 2's text parsing will upgrade
        // each slot as it finds names in articleBody.
        let dedupKey;
        if (criticName) {
          dedupKey = `${outletId}|${normalizeCritic(criticName)}`;
          if (method1Seen.has(dedupKey)) continue;
        } else {
          const idx = (method1UnknownCountByOutlet.get(outletId) || 0) + 1;
          method1UnknownCountByOutlet.set(outletId, idx);
          dedupKey = `${outletId}|__unknown-${idx}`;
        }
        method1Seen.add(dedupKey);

        reviews.push({
          showId,
          outletId,
          outlet: outletName,
          criticName,
          // A foreign entry keeps its own url so it never takes a real
          // entry's slot in the shared anchor queue below.
          url: foreignTitle ? (posting.url || null) : null,
          // BRO-7272: Method 1 entries used to carry no date at all (The Visitors / New York
          // Theatre Guide shipped undated). Stamp the roundup's own JSON-LD date, provisional.
          ...roundupEntryDateFields(normalizePublishDate(posting.datePublished || json.datePublished) || null),
          bwwExcerpt: quote.substring(0, 300) + (quote.length > 300 ? '...' : ''),
          bwwRoundupUrl: bwwUrl,
          source: 'bww-roundup',
          ...(foreignTitle ? { _foreignTitle: foreignTitle.subjectTitle, _foreignTitleUrl: posting.url || null } : {}),
          ...(phantomOutlet ? { _phantomOutlet: phantomOutlet } : {}),
        });
      }
    } catch (e) {
      // Skip invalid JSON
    }
  }

  if (reviews.length > 0) {
    // Extract thumb data from HTML img tags and pair with reviews by position
    // New format: uptrans(N)?.png / middletrans(N)?.png / downtrans(N)?.png (optional numeric suffix, e.g. uptrans2.png)
    // Legacy format: BigThumbs_UP.gif / BigThumbs_MEH.gif / BigThumbs_DOWN.gif
    // Fallen Angels 2026-04-19: roundup used uptrans2.png/middletrans2.png — suffixed variant broke the pre-2 regex.
    // Thumbs are paired at the end of this function, once critic names are final (BRO-5674).

    // Extract source URLs from HTML anchor tags
    // Pattern: <p>Critic, <a href="SOURCE_URL">Outlet:</a> excerpt</p>
    // Multi-critic outlets (NYSR, NYT, TimeOut): a single outletId appears
    // multiple times in anchor order. Use a per-outlet queue so each review
    // slot gets a DIFFERENT URL. Previous first-URL-wins behavior (fixed
    // 2026-04-19) caused all NYSR reviews for Fallen Angels to share the
    // first NYSR URL found in the roundup. Queue is shared with Method 2's
    // post-pass below (getSharedUrlQueues/assignUrlFromSharedQueue) so a href
    // consumed here can't be handed out again there (BRO-923).
    getSharedUrlQueues();
    let urlsPopulated = 0;
    let urlsRejected = 0;
    for (const review of reviews) {
      if (!review.url && review.outletId) {
        // Nameless slot at an outlet whose articleBody names critics: Method 2
        // will rename it, so its URL is picked after that, by name.
        if (shouldDeferRoundupUrl(review.criticName, sharedRosterByOutlet[review.outletId])) continue;
        const result = assignUrlFromSharedQueue(review);
        urlsRejected += result.rejected;
        if (result.assigned) urlsPopulated++;
      }
    }
    if (urlsPopulated > 0) {
      console.log(`    Populated ${urlsPopulated} source URLs from BWW roundup HTML${urlsRejected > 0 ? ` (${urlsRejected} rejected as non-article)` : ''}`);
    }

    console.log(`    Extracted ${reviews.length} reviews from BWW roundup (BlogPosting)`);
    // Fall through to supplementary text scan — don't return early.
    // JSON-LD may omit entries that lack hyperlinks (Guardian, NYTG, etc.).
  }

  // Method 2 / Supplement: articleBody text parsing
  // Runs as primary extraction for older articles (no BlogPosting JSON-LD),
  // or as supplementary scan after Method 1 to catch entries not in structured data.
  const jsonLdMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (jsonLdMatch) {
    try {
      const cleanedJson = jsonLdMatch[1].replace(/[\x00-\x1F\x7F]/g, ' ');
      const jsonLd = JSON.parse(cleanedJson);
      const articleBody = jsonLd.articleBody || '';
      const publishDate = jsonLd.datePublished || null;

      if (articleBody) {
        // Build dedup set from Method 1 results so we don't add duplicates
        const existingKeys = new Set(reviews.map(r =>
          `${(r.outletId || normalizeOutlet(r.outlet)).toLowerCase()}|${normalizeCritic(r.criticName)}`
        ));
        // Also track outlet-only keys for Method 1 entries with Unknown critic.
        // Method 1 (JSON-LD) often has Unknown critic; Method 2 (text) parses the real name.
        // Without this, NYSR|unknown and NYSR|frank-scheck both pass → duplicate in reviews.json.
        //
        // Map<outletId, count>: counts unknown entries per outlet so Method 2 can
        // upgrade multiple unknowns per outlet (one per Method 2 match). A Set
        // would drop the count after the first upgrade, losing 2nd/3rd critics
        // on multi-critic outlets (NYSR, TimeOut, etc).
        const existingOutletOnly = new Map();
        for (const r of reviews) {
          if (normalizeCritic(r.criticName) !== 'unknown') continue;
          const oid = (r.outletId || normalizeOutlet(r.outlet)).toLowerCase();
          existingOutletOnly.set(oid, (existingOutletOnly.get(oid) || 0) + 1);
        }

        // Pattern parsing extracted to scripts/lib/bww-roundup-parser.js so the
        // first-name initial fix ("J. Kelly Nestruck") can be unit-tested.
        const parsedPairs = parseArticleBodyReviews(articleBody);

        let supplementAdded = 0;
        for (const pair of parsedPairs) {
          let criticName = pair.criticName;
          const outletRaw = pair.outletRaw;
          let quote = pair.quote;

          if (quote.length > 500) {
            quote = quote.substring(0, 500);
            const lastPeriod = quote.lastIndexOf('.');
            if (lastPeriod > 200) quote = quote.substring(0, lastPeriod + 1);
            quote += '...';
          }

          // BRO-7100: an in-quote "Name, lowercase words:" fragment parsed as
          // a critic/outlet pair ("should-appeal-to-two-audiences"). The parser
          // now rejects most; this is the shared backstop.
          if (isJunkOutlet(outletRaw)) {
            console.log(`    [BWW RR M2] skipped junk outlet: ${outletRaw}`);
            continue;
          }
          const outletId = normalizeOutlet(outletRaw);
          const outletName = getOutletDisplayName(outletId);

          // Defense-in-depth mirror of Method 1 canonicalization — BWW's
          // articleBody occasionally carries the same mis-attribution the
          // JSON-LD author field does.
          const canon = canonicalizeCritic(outletId, criticName);
          if (canon.canonicalized) {
            console.log(`    [BWW RR M2] canonicalized critic: ${canon.from} → ${canon.name} (outletId=${outletId})`);
            criticName = canon.name;
          }

          // Dedup against Method 1 results
          const dedupKey = `${outletId.toLowerCase()}|${normalizeCritic(criticName)}`;
          if (existingKeys.has(dedupKey)) continue;

          // If Method 1 found this outlet with one or more Unknown critic slots,
          // upgrade the next available slot to this real name. Decrement the
          // per-outlet count each time so multi-critic outlets get all their
          // critics upgraded (not just the first).
          const oidLower = outletId.toLowerCase();
          const remainingUnknowns = existingOutletOnly.get(oidLower) || 0;
          if (remainingUnknowns > 0) {
            const existing = reviews.find(r =>
              (r.outletId || normalizeOutlet(r.outlet)).toLowerCase() === oidLower
              && normalizeCritic(r.criticName) === 'unknown'
            );
            if (existing) {
              existing.criticName = criticName;
              if (quote && (!existing.bwwExcerpt || existing.bwwExcerpt.length < quote.length)) {
                existing.bwwExcerpt = quote.substring(0, 300) + (quote.length > 300 ? '...' : '');
              }
              existingKeys.add(dedupKey);
              if (remainingUnknowns - 1 <= 0) existingOutletOnly.delete(oidLower);
              else existingOutletOnly.set(oidLower, remainingUnknowns - 1);
              continue;
            }
          }

          existingKeys.add(dedupKey);

          supplementAdded++;
          reviews.push({
            showId,
            outletId,
            outlet: outletName,
            criticName,
            url: null,
            // The roundup article's own date, marked provisional (BRO-5081).
            ...roundupEntryDateFields(normalizePublishDate(publishDate) || null),
            bwwExcerpt: quote.substring(0, 300) + (quote.length > 300 ? '...' : ''),
            bwwRoundupUrl: bwwUrl,
            source: 'bww-roundup',
          });
        }

        if (supplementAdded > 0) {
          console.log(`    Supplementary text scan found ${supplementAdded} additional reviews not in JSON-LD`);
        }
      }
    } catch (e) {
      // Skip JSON parse errors
    }
  }

  if (reviews.length > 0) {
    // Extract source URLs from HTML anchor tags
    // Pattern: <p>Critic, <a href="SOURCE_URL">Outlet:</a> excerpt</p>
    // Same shared per-outlet queue Method 1 draws from (getSharedUrlQueues/
    // assignUrlFromSharedQueue) — NOT a fresh rebuild. Rebuilding here from
    // scratch used to reset each outlet's index to 0, so this pass could hand
    // out a href Method 1 had already assigned to a different critic (BRO-923).
    const { urlsByOutlet: urlsByOutlet2 } = getSharedUrlQueues();
    let urlsPopulated2 = 0;
    let urlsRejected2 = 0;
    for (const review of reviews) {
      if (!review.url && review.outletId) {
        const result = assignUrlFromSharedQueue(review);
        urlsRejected2 += result.rejected;
        if (result.assigned) urlsPopulated2++;
      }
    }
    if (urlsPopulated2 > 0) {
      console.log(`    Populated ${urlsPopulated2} source URLs from BWW roundup HTML${urlsRejected2 > 0 ? ` (${urlsRejected2} rejected as non-article)` : ''}`);
    }
    // Count-drift detection: anchor tag count is the "ground truth" for the
    // number of reviewed outlets on the page (one <a href> per review entry,
    // plus a small number of unrelated links). If the reviews array is
    // materially smaller, we silently dropped entries — often because BWW
    // added new reviews to the DOM but didn't re-emit the JSON-LD, or a
    // format change prevented our parsers from matching. Warn loudly so the
    // post-opening audit can flag the show for human review.
    const anchorReviewCount = Object.values(urlsByOutlet2).reduce((a, q) => a + q.length, 0);
    if (anchorReviewCount > reviews.length + 2) {
      const delta = anchorReviewCount - reviews.length;
      console.log(`    ⚠️  BWW roundup count drift: ${anchorReviewCount} outlet URLs in HTML but only ${reviews.length} reviews extracted (delta=${delta})`);
      // Emit to exclusion-logger so the opening-night count-drift plugin can surface it.
      try {
        logExclusion({
          script: 'gather-reviews',
          showId,
          file: '-',
          reason: 'countDrift',
          details: { aggregator: 'bww-rr', anchorUrls: anchorReviewCount, extracted: reviews.length, delta, url: bwwUrl },
        });
      } catch { /* non-fatal */ }
    }
    // Hard min-count floor: once a BWW RR loads with real content, it virtually
    // always has ≥5 reviews. If we extract fewer, something is wrong (format
    // change, broken JSON-LD, HTML truncation). Fail loudly with the HTML size
    // so the orchestrator can re-fetch or flag for human review.
    if (reviews.length < 5 && html && html.length > 20000) {
      console.log(`    ❌ BWW roundup min-count assert: only ${reviews.length} reviews from ${html.length}-byte page — likely broken extraction`);
    }
    console.log(`    Extracted ${reviews.length} reviews from BWW roundup`);
  } else if (html && html.length > 5000) {
    console.log(`    ⚠️  BWW roundup page loaded but 0 reviews extracted from both JSON-LD and articleBody`);
  }

  // BRO-8224: a roundup label that names another outlet ("New York Theatre
  // Review" over a nystagereview.com link) moves to the outlet the URL or
  // critic belongs to. Runs before Method 3 so the domain supplement sees the
  // URL as covered and does not add a duplicate Unknown stub for it.
  for (const r of reviews) {
    const target = roundupLabelOverride({ outletId: r.outletId, url: r.url, criticName: r.criticName });
    if (!target) continue;
    console.log(`    [BWW RR] label "${r.outlet || r.outletId}" for ${r.criticName || 'Unknown'} is ${target} (BRO-8224)`);
    r.outletId = target;
    r.outlet = getOutletDisplayName(target) || target;
  }

  // Method 3: outlet-by-domain supplement (Balusters postmortem CLASS 2, 2026-04-21).
  // Delegated to scripts/lib/outlet-domain-supplement.js. Walks every outbound href,
  // maps domain→outletId, adds stubs for outlets Method 1+2 missed.
  try {
    const { supplementOutletsFromAnchors } = require('./lib/outlet-domain-supplement');
    const { added, newReviews } = supplementOutletsFromAnchors({
      html,
      reviews,
      showId,
      showTitle,
      sourceName: 'bww-roundup-domain-supplement',
      excludeDomains: ['broadwayworld.com'],
      urlTitleCheck: (u, t) => urlOrTitleLooksLikeReview(u, t, null, { trustedSource: true }),
      crossShowCheck: detectCrossShowUrlMismatch,
      makeStub: (oid, url) => ({
        showId,
        outletId: oid,
        outlet: getOutletDisplayName(oid) || oid,
        criticName: 'Unknown',
        url,
        source: 'bww-roundup-domain-supplement',
      }),
    });
    reviews.push(...newReviews);
    if (added > 0) {
      console.log(`    [Method 3] domain supplement added ${added} outlet(s) missed by JSON-LD + articleBody`);
    }
  } catch (e) {
    console.log(`    [Method 3] domain supplement error (non-fatal): ${(e.message || '').substring(0, 100)}`);
  }

  // BRO-5674: each review takes the icon whose following text names its
  // critic. Never by index: JSON-LD order can differ from page order, srcset
  // repeats each icon, and the page ends with an extra Average Rating icon.
  // Runs here, after Methods 2/3, so names filled from the article body count.
  // See scripts/lib/bww-thumb-pairing.js.
  const thumbIcons = extractBwwThumbIcons(html);
  if (thumbIcons.length > 0 && reviews.length > 0) {
    const thumbs = pairBwwThumbsByCritic(thumbIcons, reviews);
    let paired = 0;
    thumbs.forEach((t, i) => { if (t) { reviews[i].bwwThumb = t; paired++; } });
    const n = (v) => thumbs.filter(t => t === v).length;
    console.log(`    Paired ${paired}/${reviews.length} BWW thumbs by critic name (${n('Up')} Up, ${n('Meh')} Meh, ${n('Down')} Down; ${thumbIcons.length} icons)`);
  }

  // Bare-critic-name phantoms whose headline outlet wasn't registered yet
  // (the case BRO-3247's registered-headline fallback above can't reach).
  const { kept, dropped } = dropCriticNamePhantoms(reviews, { hasDomain: registeredOutletHasDomain });
  for (const { phantom, twin } of dropped) {
    console.log(`    [BWW RR] dropped phantom outlet "${phantom.outletId}" (critic name) — same review as ${twin.outletId} / ${twin.criticName}`);
  }
  return kept.filter(r => {
    if (r._phantomOutlet) {
      console.log(`    [BWW RR] dropped phantom outlet "${r.outletId}": ${r._phantomOutlet} (BRO-4357/BRO-3936)`);
      return false;
    }
    if (!r._foreignTitle) return true;
    console.log(`    [BWW RR] dropped ${r.outletId}: headline reviews "${r._foreignTitle}", not "${showTitle}" (BRO-4977)`);
    logExclusion({ script: 'gather-reviews', showId, file: '-', reason: 'skippedBwwForeignTitle', details: { outletId: r.outletId, subjectTitle: r._foreignTitle, url: r._foreignTitleUrl || r.url } });
    return false;
  });
}

/**
 * Validate BWW roundup reviews for geographic accuracy.
 * Filters out non-NYC outlets (UK, regional) and rejects entire roundup
 * if a majority of reviews are from the wrong production/city.
 *
 * Two failure modes this catches:
 * 1. Wrong city: BWW served a London/Chicago/regional roundup for a same-named show
 * 2. Wrong year: BWW served an older production's roundup (different cast/director)
 */
function validateBWWRoundupGeography(reviews, html, showId, isWestEnd = false) {
  if (reviews.length === 0) return reviews;

  // Load outlet registry for geographic data
  let outletRegistry = {};
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'outlet-registry.json'), 'utf8'));
    outletRegistry = reg.outlets || {};
  } catch (e) { /* proceed without registry */ }

  // Build set of "non-local" outlet IDs based on market.
  // For Broadway: non-local = non-NYC outlets (London, regional, etc.)
  // For West End: non-local = non-London outlets (NYC, regional US, etc.)
  // outletRegionMap (id + lowercased aliases -> region) sourced from the canonical
  // lib/outlet-region-map.js single source of truth (BRO-254 follow-up: this used
  // to re-derive its own id->region map inline, the exact duplication shape that
  // let cross-market-guard.js's copy ship with a missed-alias-lowercasing bug once).
  const { outletRegionMap: __outletRegionMap, dualMarket: __dualMarket } = require('./lib/outlet-region-map').buildOutletMaps({ outlets: outletRegistry });
  // Region locality is decided by lib/outlet-region-map.js (isBroadwayLocalRegion /
  // isWestEndLocalRegion) — NOT by a list maintained here. This call site is the
  // reason that helper exists: it hand-rolled its own US allowlist, which drifted
  // out of sync with the registry twice in 24h and dropped real reviews from BWW
  // roundups (BRO-3247 — Front Mezz Junkies, then region:'dual' outlets). See the
  // long comment on UK_REGIONS in outlet-region-map.js before changing this.
  //
  // isDualMarket is a SEPARATE signal from region:'dual' — an outlet can have a
  // single primary region (e.g. The Guardian: region:'london') AND isDualMarket:
  // true to flag that it also legitimately covers the other market. Before this
  // fix, only `region` was consulted here, so isDualMarket outlets whose primary
  // region wasn't already 'dual' were still filtered out as non-local — the same
  // bug class as cross-market-guard.js's classifyReverseCrossMarket, which treats
  // isDualMarket as an unconditional "skip, legit by definition" (see that file).
  // Confirmed live 2026-09-15: The Guardian's real NYC review of a Pre-Existing
  // Condition BWW roundup was stripped as "non-NYC" despite isDualMarket:true.
  const NON_LOCAL_OUTLET_IDS = new Set();
  for (const [key, region] of Object.entries(__outletRegionMap)) {
    if (__dualMarket.has(key)) continue;
    const isLocal = isWestEnd
      ? isWestEndLocalRegion(region)
      : isBroadwayLocalRegion(region);
    if (!isLocal) NON_LOCAL_OUTLET_IDS.add(key);
  }

  function isNonLocalOutlet(outletId) {
    if (__dualMarket.has(outletId)) return false;
    if (NON_LOCAL_OUTLET_IDS.has(outletId)) return true;
    if (isWestEnd) {
      // For WE: flag outlets that are clearly US-only
      // But don't flag unknown outlets — they might be London indie outlets not in registry
      const entry = outletRegistry[outletId];
      if (!entry) return false;
      if (entry.region && !isWestEndLocalRegion(entry.region)) return true;
      return false;
    } else {
      // For Broadway: flag outlets with .co.uk domains, "-uk" suffix, "london" in name
      if (outletId.endsWith('-uk') || outletId.includes('london')) return true;
      const entry = outletRegistry[outletId];
      if (!entry) return false;
      if (entry.region && !isBroadwayLocalRegion(entry.region)) return true;
      if (entry.domain && entry.domain.endsWith('.co.uk')) return true;
      return false;
    }
  }

  // Check each review's outlet
  let nonLocalCount = 0;
  const flagged = [];
  for (const rev of reviews) {
    if (isNonLocalOutlet(rev.outletId)) {
      nonLocalCount++;
      flagged.push(rev.outletId);
    }
  }

  // Also check HTML body for strong wrong-production signals
  const htmlLower = (html || '').toLowerCase();
  const wrongProductionSignals = [];
  if (isWestEnd) {
    // For WE shows: flag if it mentions "broadway" prominently without "west end"/"london"
    if (/\bbroadway\b/.test(htmlLower) && !/\bwest end\b/.test(htmlLower) && !/\blondon\b/.test(htmlLower)) {
      wrongProductionSignals.push('Broadway (no West End/London mention)');
    }
  } else {
    // For Broadway shows: flag if it mentions "west end" without "broadway"
    if (/\bwest end\b/.test(htmlLower) && !/\bbroadway\b/.test(htmlLower)) wrongProductionSignals.push('West End (no Broadway mention)');
    if (/\blondon production\b/.test(htmlLower)) wrongProductionSignals.push('London production');
  }
  // Forward-tense carve-out: "a national tour is planned" is a Broadway review
  // mentioning an upcoming tour, not a tour review. Postmortem #18 (2026-04).
  if (/\bnational tour\b/i.test(htmlLower) && !hasOnlyForwardTenseTourMention(htmlLower)) {
    wrongProductionSignals.push('National tour');
  }

  const marketLabel = isWestEnd ? 'non-London' : 'non-NYC';
  const nonLocalRatio = nonLocalCount / reviews.length;

  // If half or more are non-local, reject the ENTIRE roundup (wrong production)
  if (nonLocalRatio >= 0.5) {
    console.log(`    ⚠ REJECTING entire BWW roundup: ${nonLocalCount}/${reviews.length} reviews from ${marketLabel} outlets (${flagged.join(', ')})`);
    if (wrongProductionSignals.length > 0) {
      console.log(`    ⚠ HTML signals: ${wrongProductionSignals.join(', ')}`);
    }
    return [];
  }

  // If a few non-local outlets mixed in, filter them out individually
  if (nonLocalCount > 0) {
    const filtered = reviews.filter(rev => !isNonLocalOutlet(rev.outletId));
    console.log(`    ⚠ Filtered ${nonLocalCount} ${marketLabel} outlets from BWW roundup: ${flagged.join(', ')}`);
    return filtered;
  }

  return reviews;
}

/**
 * Production year for search queries / URL guesses. `new Date(null)` is
 * 1970, so an open show with no openingDate searched for "... review 1970"
 * (same null-date bug class as validateBWWRoundupYear). Falls back to the
 * first performance, then the catalog id's year, then this year.
 */
function productionYear(show) {
  for (const d of [show && show.openingDate, show && show.previewsStartDate]) {
    const y = d ? new Date(d).getFullYear() : NaN;
    if (Number.isFinite(y) && y > 1900) return y;
  }
  const m = String((show && show.id) || '').match(/-(\d{4})$/);
  return m ? parseInt(m[1], 10) : new Date().getFullYear();
}

/**
 * Validate BWW roundup publish year against show's opening date.
 * Catches wrong-year roundups where BWW's fuzzy routing serves an older production's
 * roundup (e.g., The Other Place 2013 roundup served for a 2026 show).
 *
 * Extracts datePublished from JSON-LD or URL year and rejects if too old.
 * @returns {Array} reviews (empty if roundup is wrong year, unchanged otherwise)
 */
// opts.openEnded: the show has no recorded openingDate, so showOpeningDate is
// its first preview (or id year). Press night can land many months after the
// first preview (repertory: mas-sabe-el-saulo-por-viejo, previews 2025-12-19),
// so the "published after opening" limit widens from 6 to 18 months, the same
// width as the before-opening limit. A much later production of the title
// (stale stuck-in-previews entry) is still rejected.
function validateBWWRoundupYear(reviews, html, showOpeningDate, showId, bwwUrl, opts = {}) {
  if (reviews.length === 0) return reviews;

  // null/'' must short-circuit BEFORE new Date(): new Date(null) is 1970-01-01,
  // a VALID date, so the NaN guard below never fired and every roundup for a
  // null-openingDate show was rejected as "~670 months after opening". That
  // silently discarded the BWW roundup for every show stuck in previews
  // (our-sinatra 2026-09-27), so Check 2d never got the review signal it
  // needs to flip the show open. Callers pass previewsStartDate as fallback;
  // a show with NO dates (announced) anchors on its id's production year so
  // an older production's roundup is still rejected.
  let anchor = showOpeningDate;
  if (!anchor) {
    const y = String(showId || '').match(/-(\d{4})$/);
    if (!y) return reviews;
    anchor = `${y[1]}-07-01`;
  }
  const showDate = new Date(anchor);
  if (isNaN(showDate.getTime())) return reviews; // can't validate without valid date

  // 1. Extract datePublished from JSON-LD (most reliable)
  let roundupDate = null;
  const scriptMatches = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
  for (const m of scriptMatches) {
    try {
      const json = JSON.parse(m[1].replace(/[\x00-\x1F\x7F]/g, ' '));
      if (json.datePublished) {
        roundupDate = new Date(json.datePublished);
        break;
      }
      if (json.dateCreated && !roundupDate) {
        roundupDate = new Date(json.dateCreated);
      }
    } catch (e) { /* skip invalid JSON */ }
  }

  // 2. Fallback: extract year from URL (e.g., "Review-Roundup-SHOW-Opens-on-Broadway-20241224")
  if (!roundupDate) {
    const url = bwwUrl || '';
    const years = [...url.matchAll(/(\d{4})/g)].map(m => parseInt(m[1])).filter(y => y >= 2000 && y <= maxPlausibleYear({ atLeast: 2030 }));
    if (years.length > 0) {
      // Use the last year in the URL (usually the date suffix)
      roundupDate = new Date(years[years.length - 1], 0, 1);
    }
  }

  if (!roundupDate || isNaN(roundupDate.getTime())) {
    console.log(`    ℹ No date metadata found in BWW roundup — skipping year validation`);
    return reviews;
  }

  // Reject if roundup was published more than 18 months before the show's opening
  // (generous window to allow pre-opening reviews from the same production)
  const monthsDiff = (showDate.getFullYear() - roundupDate.getFullYear()) * 12 +
                     (showDate.getMonth() - roundupDate.getMonth());

  if (monthsDiff > 18) {
    console.log(`    ⚠ REJECTING BWW roundup: published ${roundupDate.toISOString().slice(0, 10)} but show opens ${showOpeningDate} (${monthsDiff} months gap)`);
    console.log(`    ⚠ This is likely a roundup for an older production of the same title`);
    return [];
  }

  // Also reject if roundup was published more than 6 months AFTER opening
  // (unlikely to be a legitimate roundup — might be a revival or re-run)
  const maxMonthsAfter = opts.openEnded ? 18 : 6;
  if (monthsDiff < -maxMonthsAfter) {
    console.log(`    ⚠ REJECTING BWW roundup: published ${roundupDate.toISOString().slice(0, 10)} but show opened ${showOpeningDate} (roundup is ${-monthsDiff} months after opening)`);
    return [];
  }

  return reviews;
}

/**
 * Archive aggregator page for future reference
 */
function archiveAggregatorPage(aggregator, showId, url, html, show) {
  // Same predicate every scrape-*.js writer runs before a write. This path used
  // to archive whatever page the aggregator search returned, even one whose
  // reviews validateBWWRoundupYear() had just rejected, so a wrong-production
  // or wrong-market page sat in the archive under this showId (BRO-6141).
  if (show) {
    const catCheck = checkArchiveCategory(html, show, siblingCategoriesByShowId()[showId]);
    if (!catCheck.ok) {
      console.log(`    ⚠ Not archiving ${aggregator}/${showId}.html: ${catCheck.reason}${catCheck.pageTitle ? ` ("${String(catCheck.pageTitle).slice(0, 80)}")` : ''}`);
      return;
    }
  }
  const archiveDir = path.join(__dirname, '..', 'data', 'aggregator-archive', aggregator);
  if (!fs.existsSync(archiveDir)) {
    fs.mkdirSync(archiveDir, { recursive: true });
  }

  const archivePath = path.join(archiveDir, `${showId}.html`);

  // Refresh archives older than 14 days to capture newly added reviews
  if (fs.existsSync(archivePath)) {
    const age = (Date.now() - fs.statSync(archivePath).mtimeMs) / (1000 * 60 * 60 * 24);
    if (age < 14) return;
  }

  const header = `<!--
  Archived: ${new Date().toISOString()}
  Source: ${url}
  Status: 200
-->\n`;

  fs.writeFileSync(archivePath, header + html);
  console.log(`    Archived to ${aggregator}/${showId}.html`);
}

/**
 * Create a review-text file
 * Uses centralized normalization to prevent duplicate files with different naming
 */
function createReviewFile(showId, reviewData, options = {}) {
  // BRO-6486: a WordPress photo-attachment page is never the review; its
  // parent post is. Rewrite before any url-keyed guard or filename lookup.
  const attachmentParent = reviewData && reviewData.url ? wordpressAttachmentParentUrl(reviewData.url) : null;
  if (attachmentParent) {
    console.log(`    ↪ ${reviewData.url} is a WordPress attachment page; using its article ${attachmentParent}`);
    reviewData = { ...reviewData, url: attachmentParent };
  }
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(showDir)) {
    fs.mkdirSync(showDir, { recursive: true });
  }

  // Per-show blocklist — honor _blocklist.json so URLs the operator has
  // deliberately deleted can't be silently rediscovered. Rocky Horror
  // 2026-04-23: cote-notices--david-finkle.json was deleted as a duplicate
  // and the poller recreated it 2h later from the same URL with a
  // ?triedRedirect tracking param. See scripts/lib/poller-blocklist.js.
  if (reviewData.url) {
    const blocklist = loadBlocklist(showDir);
    const blocked = findBlockedEntry(blocklist, reviewData.url);
    if (blocked) {
      console.log(`    ✗ Skipping ${reviewData.url}: blocklisted (${blocked.reason})`);
      return 'blocklisted';
    }
  }

  // Use centralized normalization for consistent file naming
  // Prefer outletId (canonical ID like "nytimes") over outlet (display name like "NYT Theater")
  // to avoid misattribution — normalizeOutlet("NYT Theater") → "nyt-theater" (wrong outlet)
  // URL edition (timeout.com /london vs /newyork) beats the supplied outlet name (2026-09-29: a
  // timeout.com/newyork review on just-in-time-2025 was filed as T1 nytimes).
  {
    const urlOutlet = resolveUrlEditionOutletId({ outletId: reviewData.outletId, outletName: reviewData.outlet, url: reviewData.url });
    if (urlOutlet.source !== 'name') {
      console.log(`    ⚠ outlet "${reviewData.outletId || reviewData.outlet}" -> ${urlOutlet.outletId} (${urlOutlet.source}: ${reviewData.url})`);
      // Mutates in place, like the defaultCritic promotion below.
      reviewData.outletId = urlOutlet.outletId;
      reviewData.outlet = urlOutlet.displayName || reviewData.outlet;
    }
  }
  let outletForNormalization = reviewData.outletId || reviewData.outlet;
  reviewData.outletId = normalizeOutlet(outletForNormalization);
  // BRO-8393: an aggregator/SERP label "Time Out" on another city's edition.
  // A registered edition (timeout.com/sydney) is filed under it; a city with no
  // outlet is refused rather than stored as T1 Time Out New York.
  if (reviewData.url) {
    const editionMismatch = timeoutEditionMismatch(reviewData.outletId, reviewData.url);
    if (editionMismatch && editionMismatch.expected) {
      console.log(`    → ${editionMismatch.reason}; filing under ${editionMismatch.expected}`);
      reviewData.outletId = editionMismatch.expected;
      reviewData.outlet = getOutletDisplayName(editionMismatch.expected) || reviewData.outlet;
      outletForNormalization = editionMismatch.expected;
    } else if (editionMismatch) {
      console.log(`    ✗ Skipping: ${editionMismatch.reason}`);
      return 'timeoutEditionMismatch';
    }
  }
  // BRO-8883: a fan-archive mirror (jasonraize.net) reprints other papers' reviews;
  // filing one under the mirror's own outlet re-created the audit's suspect every gather.
  {
    const mirror = archiveMirrorForeignCritic(reviewData, outletRegistryOutlets());
    if (mirror.refuse) {
      console.log(`    ✗ Skipping ${reviewData.url}: ${mirror.reason}`);
      return 'archiveMirrorForeignCritic';
    }
  }
  applyGuardianPublication(reviewData);
  const normalizedOutletId = reviewData.outletId;

  // BRO-9840: see currentUrlOfMovedReview. After the outlet is settled (Time Out and
  // Guardian editions are matched under their own id). With the current address, the
  // write guard's url-collision check sees the copy we already hold.
  const moved = reviewData.url
    ? currentUrlOfMovedReview({ showDir, url: reviewData.url, outlet: normalizedOutletId })
    : null;
  if (moved) {
    console.log(`    ↪ ${reviewData.url} moved to ${moved.url} (already held by ${moved.filename})`);
    const blocked = findBlockedEntry(loadBlocklist(showDir), moved.url);
    if (blocked) {
      console.log(`    ✗ Skipping ${moved.url}: blocklisted (${blocked.reason})`);
      return 'blocklisted';
    }
    // In place, like the outlet fixes above.
    reviewData.url = moved.url;
  }

  // Session 3 #14 — promote Unknown critic to the outlet's defaultCritic at gather time.
  // Without this, single-author outlets (Cote Notices / Substack criticsfeeds, newyorktheater.me,
  // etc.) whose RSS items carry no <author> tag arrive with criticName='Unknown' and get routed to
  // _pending/ by shouldRouteUnknownCriticToPending → rebuild-all-reviews never reads _pending/
  // so the hit silently strands. rebuild-all-reviews.js:2745 has the same resolution as a
  // belt-and-suspenders backstop, but only for files that reach the main show dir.
  // See feedback_rss_discovery_pending_strand.md.
  {
    const inCritic = (reviewData.criticName || '').trim().toLowerCase();
    if (!inCritic || inCritic === 'unknown' || inCritic === 'unnamed') {
      try {
        const reg = _outletRegistryCache || (() => {
          const r = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
          _outletRegistryCache = r.outlets || {};
          return _outletRegistryCache;
        })();
        const entry = reg[normalizedOutletId];
        if (shouldFillDefaultCritic(entry)) {
          console.log(`    → promoted Unknown → ${entry.defaultCritic} via outlet-registry defaultCritic (${normalizedOutletId})`);
          reviewData.criticName = entry.defaultCritic;
        }
      } catch (e) {
        // Registry load failure — don't silently strand every Unknown in _pending/.
        // Log loud so ops can see it. Fall through to existing unknown handling.
        console.warn(`    ⚠ outlet-registry load failed in defaultCritic promotion: ${e.message}`);
      }
    }
  }

  const normalizedCriticName = normalizeCritic(reviewData.criticName);
  const filename = generateReviewFilename(outletForNormalization, reviewData.criticName);
  const filepath = path.join(showDir, filename);
  const reviewKey = generateReviewKey(outletForNormalization, reviewData.criticName);

  // JUNK OUTLET GUARD: Reject scraping artifacts (ad images, etc.)
  if (isJunkOutlet(normalizedOutletId)) {
    console.log(`    ✗ Skipping ${filename}: junk outlet "${reviewData.outlet || reviewData.outletId}"`);
    return 'junkOutlet';
  }

  // SENTENCE-FRAGMENT GUARD: Reject outlet IDs that are clearly text excerpts
  if (isSuspiciousOutletId(normalizedOutletId)) {
    console.log(`    ✗ Skipping suspicious outlet ID: "${normalizedOutletId}" (likely sentence fragment)`);
    return 'suspiciousOutlet';
  }

  // CREDITED-PERSON GUARD (BRO-4884): the same check as review-file-writer.js
  // Guard F2, which this chokepoint never had. A BWW roundup parse kept
  // re-creating how-to-dance-in-ohio-2023/how-to-dance-in-ohio-is-an-underdog-
  // itself--sammi-cannold.json (critic = the show's director): deleted by hand
  // 2026-09-06, back on the next gather 2026-10-06, failing validate-data and
  // with it every validate-gated core-data push.
  if (!(reviewData.humanReviewScore != null || reviewData.manualEntry === true)) {
    const credit = evaluateCreditedPersonAsCritic(_showsById().get(showId) || null, reviewData.criticName || '');
    if (credit.kind === 'creative') {
      console.warn(`    ✗ Skipping ${filename}: "${reviewData.criticName}" is a creative team member of ${showId}`);
      return 'creditedPersonAsCritic';
    }
  }

  // NAMED NON-REVIEW URL GUARD (BRO-4101): this function is gather-reviews.js's
  // OWN write chokepoint — a separate implementation from review-file-writer.js's
  // createOrMergeReviewFile (which carries the same check), NOT a caller of it.
  // discoverCorrectUrl()/validateSerpCandidate() already reject a named-pattern
  // URL before searchForReviewViaSERP() ever returns one, but this is the last
  // stop before disk for every OTHER path that reaches createReviewFile with a
  // pre-populated url (merges, RSS items, historical backfills) — belt-and-
  // suspenders for the same contamination class as the-last-ship-west-end-2026's
  // londontheatre.co.uk/show/47207 ticket page.
  if (reviewData.url) {
    const namedReason = namedNonReviewReason(reviewData.url);
    if (namedReason) {
      console.log(`    ✗ Skipping ${filename}: named non-review URL (${namedReason}): ${reviewData.url}`);
      return 'namedNonReviewUrl';
    }
  }

  // NON-BROADWAY GUARD: Reject tours, off-Broadway, film/TV, streaming, West End
  // For off-broadway shows, allow off-broadway content through
  const outletText = reviewData.outlet || reviewData.outletId || '';
  const allowOffBroadway = options.allowOffBroadway || false;
  // An outlet called "London Theatre" or "West End Best Friend" reviews UK shows outside London too (BRO-10023).
  const _uk = getShowData(showId) || {};
  const allowWestEnd = options.allowWestEnd || (_uk.category === 'regional' && isUkRegionalVenue(_uk.venue)) || false;
  const allowOpera = options.allowOpera || false;
  // Regional tryouts: isNotBroadway() rejects any text containing "world
  // premiere" unless allowRegional, and a tryout review says exactly that.
  // Cousin of the two roundup gates fixed earlier (2026-08-05) — same helper,
  // same missing flag, one layer further down the same path.
  const allowRegional = options.allowRegional || false;
  const fromPostOpening = options.fromPostOpening || false;
  // mergeOpts is finalized after _showMeta is loaded (see below); initialized as empty
  let mergeOpts = fromPostOpening ? { fromPostOpening: true } : {};
  const allowTour = (getShowData(showId) || {}).category === 'tour';
  if (isNotBroadway(outletText, { allowOffBroadway, allowWestEnd, allowOpera, allowRegional, allowTour })) {
    console.log(`    ✗ Skipping ${filename}: non-Broadway outlet "${outletText}"`);
    return 'nonBroadway';
  }

  // STALE-FLAG COLLISION GUARD: catches the Beaches 2026-04-22 class of bug
  // at the poller's entry point too (ingest-manual-review got it in Session 2,
  // 83ce81afa2). When an existing outlet+critic file has wrongProduction=true
  // and a different URL — or a publishDate gap > 365 days — creating a fresh
  // file alongside it produces a silent side-by-side duplicate. findExistingReviewFile()
  // already skips wrongProduction files as merge targets (review-normalization.js:1126)
  // which is why this was invisible until now. Log it, write to the audit file,
  // and don't create the new file. Doesn't abort the batch.
  // OTHER-PRODUCTION INGEST GATE (BRO-4271): refuse a review whose URL proves
  // it is about a different production of the same title (the 2023 Guardian
  // /stage/2023/ review, a timeout.com/london review on a Broadway show).
  // URL signals only: a stored/aggregator date can be wrong (the Time Out
  // London file carried a 2026 date) and dates are already judged downstream
  // by the anticipatory gate, which flags rather than drops. show.priorRuns
  // exempts declared earlier runs. Scoped to NYC/London shows.
  {
    const _opShow = getShowData(showId);
    const { otherProductionSignal, showMarket, INGEST_SIGNALS, INGEST_DATE_GAP_DAYS } = require('./lib/other-production-signal');
    if (_opShow && showMarket(_opShow)) {
      const op = otherProductionSignal({ ...reviewData, outletId: normalizedOutletId }, _opShow, { only: INGEST_SIGNALS, minDateGapDays: INGEST_DATE_GAP_DAYS });
      if (op) {
        console.log(`    ✗ Skipping ${filename}: other production (${op.signal}: ${op.detail})`);
        return 'otherProduction';
      }
    }
  }

  if (reviewData.url) {
    // Pass openingDate so the collision guard recognises a current-production review and
    // does NOT block it against a prior-production file (revival/returning-production
    // carve-out — the West End stale-flag-collision failure, 2026-07-04).
    const _collisionShow = getShowData(showId);
    const staleCollision = detectIngestCollision({
      showDir,
      outletId: normalizedOutletId,
      criticName: reviewData.criticName,
      url: reviewData.url,
      publishDate: reviewData.publishDate,
      openingDate: _collisionShow && _collisionShow.openingDate,
      show: _collisionShow || undefined,
    });
    if (!staleCollision.ok) {
      console.log(`    ✗ Skipping ${filename}: stale-flag collision with ${staleCollision.file} (${staleCollision.reason})`);
      _recordGatherCollision({ showId, newFile: filename, ...staleCollision });
      return 'staleFlagCollision';
    }
  }

  // NON-REVIEW URL PATH GUARD: Reject URLs with paths that indicate non-review content.
  // Applies to all sources (SERP, site-search, aggregators) since aggregators never return
  // these path patterns. Catches feature articles, interviews, preview articles, cast news
  // that SERP returns alongside real reviews (Cats postmortem #12: Playbill feature scored).
  if (reviewData.url) {
    const NON_REVIEW_PATHS = [
      /\/(?:video|videos|gallery|galleries|slideshow|photo-gallery)\//i,
      /\/(?:podcast|podcasts|episode)\//i,
      /\/(?:obituary|obituaries|in-memoriam)\//i,
      /\/(?:behind-the-scenes|backstage)\//i,
      /\/(?:preview|previews)\//i,
      /\/(?:interview|interviews)\//i,
      /\/(?:casting|cast-announcement|cast-announced|casting-announced)\//i,
    ];
    try {
      const urlPath = new URL(reviewData.url).pathname;
      const matchedPattern = NON_REVIEW_PATHS.find(p => p.test(urlPath));
      if (matchedPattern) {
        console.log(`    ✗ Skipping ${filename}: non-review URL path (${urlPath})`);
        return 'nonReviewPath';
      }
    } catch { /* malformed URL — let through for downstream handling */ }

    // ROUNDUP URL GUARD: reject site-specific aggregator/roundup PAGES (e.g. BWW's
    // /reviews/{slug} critics-average widget) at discovery time — the show-not-
    // mentioned-recovery / serp-discovery path doesn't route through
    // review-file-writer's Guard E1, so it needs its own check. Gated on
    // outletId (not URL alone) via isRoundupPageAsReview so a review legitimately
    // SOURCED from a roundup page under a different outlet still gets through —
    // same policy the rebuild-time gate already applies (see isRoundupPageAsReview).
    // audit-only: roundup validation of an already resolved review identity, not archive-row ingest
    if (isRoundupPageAsReview({ url: reviewData.url, outletId: reviewData.outletId || normalizedOutletId })) {
      const roundupReason = isRoundupUrl(reviewData.url).reason;
      console.log(`    ✗ Skipping ${filename}: roundup URL (${roundupReason})`);
      return 'roundupUrl';
    }
  }

  // TOUR/REGIONAL GUARD: Reject regional BWW and local paper tour reviews
  if (isLikelyTourReview(reviewData.url, showId)) {
    // Tour-stop review of a title with a national tour on file: file it on the
    // tour (BRO-4262). No tour window match = skip as before.
    const visited = options._marketVisited instanceof Set ? options._marketVisited : new Set();
    const tour = tourDecision(showId, getSiblingIndex().get(showId), {
      url: reviewData.url, publishDate: reviewData.publishDate, dateSource: reviewData.dateSource,
    });
    if (tour && !visited.has(tour.targetShowId)) {
      visited.add(showId);
      console.log(`    ⤳ Rerouting ${filename}: ${showId} → ${tour.targetShowId} (${tour.reason})`);
      _recordMarketMisroute({ fromShowId: showId, toShowId: tour.targetShowId, file: filename, url: reviewData.url, publishDate: reviewData.publishDate, reason: tour.reason });
      return createReviewFile(tour.targetShowId, reviewData, { ...options, _marketVisited: visited });
    }
    console.log(`    ✗ Skipping ${filename}: tour/regional review (${reviewData.url?.substring(0, 60)})`);
    return 'tourReview';
  }

  // CROSS-MARKET GUARD: Classify by sibling date / year match before URL-only check.
  // Three outcomes: accept (continue), reject (skip), reroute (recurse into the
  // Broadway sibling directory). Replaces the older thin isBroadwayUrl-only guard —
  // that check is still applied inside classifyMarketRouting as a fallback.
  // See scripts/lib/market-routing.js and Notion 34c637c5-416f-81cf.
  let routingFlags = null;
  {
    const visited = options._marketVisited instanceof Set ? options._marketVisited : new Set();
    const decision = resolveWriteTarget({
      showId,
      url: reviewData.url,
      // audit-only: market routing of an already resolved review identity, not archive-row ingest
      outletId: reviewData.outletId || normalizedOutletId,
      publishDate: reviewData.publishDate,
      dateSource: reviewData.dateSource,
      category: (getShowData(showId) || {}).category || null,
      allowCrossMarket: options.allowCrossMarket === true,
      visited,
      siblingIndex: getSiblingIndex(),
      skipCrossShowDupe: getSkipCrossShowDupeIds().has(showId),
      requireUrlOrDate: true,
      recordMisroute: _recordMarketMisroute,
      file: filename,
    });
    if (decision.action === 'reject') {
      console.log(`    ✗ Skipping ${filename}: ${decision.reason}`);
      return 'crossMarketBroadway';
    }
    if (decision.action === 'reroute') {
      console.log(`    ⤳ Rerouting ${filename}: ${showId} → ${decision.targetShowId} (${decision.reason})`);
      return createReviewFile(decision.targetShowId, reviewData, { ...options, _marketVisited: visited });
    }
    // Accept-with-flag. Until BRO-9345 this was dropped here (review-file-writer.js honoured it), so SERP stubs
    // naming another production's house (Arturo Ui at the Swan) counted toward this show.
    routingFlags = routingFlagFields(decision);
  }

  // PRODUCTION VERIFICATION: Check for wrong production (off-Broadway, West End, etc.)
  // Always run venue verification (cheap text scan). Date-based verification only when dates look suspicious.
  {
    const reviewText = reviewData.excerpt || reviewData.fullText;
    const showData = getShowData(showId);
    const dateOk = quickDateCheck(showId, reviewData.url, reviewData.publishDate, showData?.openingDate);
    // Always run full verification if we have text (venue detection catches London reviews
    // even when dates are missing/valid — e.g., shows that played both London and NYC)
    if (!dateOk || reviewText) {
      const verification = verifyProduction({
        showId,
        url: reviewData.url,
        publishDate: reviewData.publishDate,
        text: reviewText,
        fullText: reviewData.fullText,
        // UK shows get the cross-tour-leg venue check (BRO-2278); US shows keep
        // the old value (see verifierCategoryFor).
        category: verifierCategoryFor(showData, allowOffBroadway),
        showData,
      });

      if (verification.shouldReject) {
        console.log(`    ✗ REJECTED ${filename}: Wrong production detected`);
        for (const issue of verification.issues) {
          console.log(`      - ${issue.message}`);
        }
        return 'wrongProduction';
      }
    }
  }

  // CRITIC-OUTLET VALIDATION: Warn if critic is at an unexpected outlet
  if (validateCriticOutlet) {
    const validation = validateCriticOutlet(reviewData.criticName, reviewData.outlet || reviewData.outletId);
    if (validation.isSuspicious && validation.confidence === 'high') {
      console.log(`    ⚠ SUSPICIOUS: ${reviewData.criticName} at ${reviewData.outlet || reviewData.outletId} (known outlets: ${validation.knownOutlets.join(', ')})`);
    }
  }

  // PROFILE URL REJECTION: critic profile pages are not reviews
  if (reviewData.url && isProfileUrl(reviewData.url)) {
    console.log(`    ✗ Skipping ${filename}: profile URL "${reviewData.url}"`);
    return 'profileUrl';
  }

  // CROSS-SHOW URL SLUG GUARD: reject or re-route URLs whose path clearly
  // belongs to a different show. Catches misattributions where SERP/aggregator
  // returns a review for Show B but it's being filed under Show A (e.g., Into
  // the Woods review filed under Phantom), AND the RSS-leakage class where a
  // poll for Show A surfaces a review for Show B via a global feed (NYT Theater
  // RSS, etc.).
  //
  // Before BUG 2 fix (2026-05-27): the file was discarded entirely. That
  // dropped real reviews on the floor — e.g., NYT Maids URL surfaced during a
  // Poet On A String poll and was lost because the Maids' own poll cycle
  // never re-fetched the same RSS. Now: if the matched show is in shows.json
  // with an eligible status, re-route to its review-texts dir via recursive
  // createReviewFile (same pattern as the cross-market reroute above).
  if (reviewData.url) {
    const mismatch = detectCrossShowUrlMismatch(showId, reviewData.url, { publishDate: reviewData.publishDate });
    if (mismatch) {
      const matchedShow = mismatch.matchedShowId ? getShowData(mismatch.matchedShowId) : null;
      const eligibleStatuses = new Set(['open', 'upcoming', 'previews']);
      const visited = options._crossShowVisited instanceof Set ? options._crossShowVisited : new Set();
      const canReroute = matchedShow
        && eligibleStatuses.has(matchedShow.status)
        && !visited.has(mismatch.matchedShowId);
      if (canReroute) {
        visited.add(showId);
        console.log(`    ⤳ Rerouting ${filename}: ${showId} → ${mismatch.matchedShowId} (URL belongs to "${mismatch.matchedTitle}")`);
        return createReviewFile(mismatch.matchedShowId, reviewData, { ...options, _crossShowVisited: visited });
      }
      console.log(`    ✗ Skipping ${filename}: URL belongs to "${mismatch.matchedTitle}" not "${mismatch.showTitle}" — ${reviewData.url}`);
      // BRO-6910: this drop used to leave no durable trace, so Waiting for
      // Lefty lost 4 Playbill-Verdict-listed reviews and still graded PASS.
      // The ledger row makes the gap audit count the URL as cited-not-live.
      appendCrossShowUrlRow({
        showId, url: reviewData.url, outletId: reviewData.outletId, criticName: reviewData.criticName,
        matchedShowId: mismatch.matchedShowId, matchedTitle: mismatch.matchedTitle,
        matchedStatus: matchedShow ? matchedShow.status : null,
        source: reviewData.source || null, sourceUrl: reviewData.sourceUrl || null,
      });
      return 'crossShowUrl';
    }
  }

  // EXCEPTION shared by the two URL guards below: aggregator-sourced reviews
  // legitimately carry the aggregator's roundup URL (not the outlet's own URL) at
  // ingest — they get their real outlet URL later via text collection / SERP
  // discovery, or are stored as aggregatorStars star-stubs and tagged
  // isRoundupArticle/wrongShow/wrongProduction by downstream enrichment (which is
  // why the validator skips them). Those skip-flags are NOT set yet at write time,
  // so the guards must not block these or we drop legitimate WE star ratings.
  const isAggregatorSource = isAggregatorReviewSource(reviewData.source);

  // AGGREGATOR-URL MISMATCH CHECK: refuse to write a stub whose url is on a known
  // aggregator domain (theatre.reviews, show-score.com, stagedoor.com, …) but whose
  // outletId is a real outlet (chichester-observer, guardian-uk, …) — the
  // aggregator_url_mismatch ERROR class validate-review-texts.js flags. serp-discovery
  // kept recreating it and held main red for 2 days (one instance deleted 2026-06-15,
  // 3d54cb4797). shouldSkipAggregatorUrlWrite is value-first + source-aware: it blocks
  // contentless, non-aggregator-source writes (serp-discovery), any write with a
  // real star/score, AND (task #1337) an aggregator-source write that carries
  // NEITHER a score NOR extracted text — source alone is no longer sufficient.
  if (shouldSkipAggregatorUrlWrite(reviewData, normalizedOutletId)) {
    console.log(`    ✗ Skipping ${filename}: aggregator-domain URL (${reviewData.url}) for non-aggregator outlet "${normalizedOutletId}" (source=${reviewData.source || 'none'}, no score) — would create an aggregator_url_mismatch contamination file`);
    return 'aggregatorUrlMismatch';
  }

  // URL-DOMAIN MISMATCH CHECK: reject URLs that don't match the outlet's registered domain
  // This catches bad SERP results, aggregator URLs (BWW roundup for a broadwaynews review), etc.
  // EXCEPTION: Aggregator-sourced reviews use the aggregator's roundup URL, not the outlet's URL.
  // These get their real outlet URL later via text collection / SERP discovery.
  if (reviewData.url && normalizedOutletId && !isAggregatorSource) {
    const expectedDomain = OUTLET_DOMAINS[normalizedOutletId];
    if (expectedDomain) {
      try {
        const urlDomain = new URL(reviewData.url).hostname.replace(/^www\./, '');
        if (!domainMatchesExpected(expectedDomain.replace(/^www\./, ''), urlDomain)) {
          console.log(`    ✗ Skipping ${filename}: URL domain ${urlDomain} doesn't match outlet ${normalizedOutletId} (expected ${expectedDomain})`);
          return 'domainMismatch';
        }
      } catch (e) { /* invalid URL — let downstream handle */ }
    }
  }

  // CROSS-PRODUCTION URL CHECK: prevent same URL in sibling production directories
  // Exceptions: roundup articles and combined reviews legitimately cover multiple shows
  // Also skip for _skipCrossShowDupe shows (E2E test simulation)
  if (reviewData.url && !getSkipCrossShowDupeIds().has(showId)) {
    const urlIndex = getGlobalUrlIndex();
    const existing = urlIndex.get(normalizeUrl(reviewData.url));
    if (existing && existing.showId !== showId) {
      // Check if existing file is a roundup/combined review (spans shows legitimately)
      // or is junk (invalid/wrongShow/wrongContent) that shouldn't block real reviews
      let allowCrossShow = false;
      let existingIsJunk = false;
      let existingReviewYear = null;
      try {
        const existingPath = path.join(REVIEW_TEXTS_DIR, existing.showId, existing.file);
        const existingData = JSON.parse(fs.readFileSync(existingPath, 'utf8'));
        existingReviewYear = extractYear(existingData.publishDate);
        allowCrossShow = existingData.isRoundupArticle === true || existingData.isCombinedReview === true
          // BRO-4431: this show is a split sibling of the existing file's
          // multi-show article, so sharing the URL is by design.
          || (existingData.multiShowSplitParent === true && Array.isArray(existingData.multiShowSplitChildShowIds)
            && existingData.multiShowSplitChildShowIds.includes(showId))
          || (existingData.multiShowSplitChild === true && existingData.multiShowSplitParentShowId === showId);
        // Don't let invalid/wrong-content files block legitimate reviews
        // Junk, or already disowned by its own show as another production (BRO-6909).
        existingIsJunk = existingCopyYieldsUrl(existingData);
      } catch (e) { /* file unreadable, treat as non-exception */ }

      if (existingIsJunk) {
        // Existing file is junk — let the new review through regardless
        console.log(`    ⟳ Overriding ${existing.showId}/${existing.file} (junk or disowned as wrong production) — allowing URL for ${showId}`);
        // Fall through to save
      } else if (!allowCrossShow) {
        // Instead of first-writer-wins, compare which production is correct.
        // Use review year proximity, falling back to most-recent-production-wins.
        const yearMap = getShowYearMap();
        const myYear = yearMap[showId];
        const existingYear = yearMap[existing.showId];

        // Extract review year from publish date or URL
        let reviewYear = null;
        if (reviewData.publishDate) {
          const m = String(reviewData.publishDate).match(/\b((?:19|20)\d\d)\b/);
          if (m) reviewYear = parseInt(m[1]);
        }
        if (!reviewYear && reviewData.url) {
          const m = reviewData.url.match(/(?:[\/\-_.])((?:19|20)\d\d)(?:[\/\-_.]|$)/);
          if (m) reviewYear = parseInt(m[1]);
        }

        // Re-home the URL to this show ONLY when the review's own year is
        // strictly closer to it than to the incumbent. Unknown review year or a
        // tie → first-writer-wins (no re-home). Previously an unknown year (or
        // tie) handed the URL to the *newer* production and flagged the older
        // copy wrongProduction — silently suppressing legitimate older reviews
        // when a same-title revival appeared. See scripts/lib/url-cross-production.js.
        // BRO-7815: also require the same title, compare against each
        // production's run (a long run owns reviews written while it played),
        // and let the incumbent copy's own publishDate veto the move.
        const showById = getShowByIdMap();
        const ownershipInput = {
          reviewYear, thisYear: myYear, existingYear,
          thisRun: showRunYears(showById[showId]),
          existingRun: showRunYears(showById[existing.showId]),
        };
        const sameTitle = sameShowTitle(showById[showId], showById[existing.showId]);
        const thisShowIsCorrect = shouldTakeUrlOwnership({
          ...ownershipInput, sameTitle: sameTitle ?? undefined, existingReviewYear,
        });
        if (!thisShowIsCorrect && shouldTakeUrlOwnership(ownershipInput)) {
          // A veto kept the incumbent. Say which one, so a wrong veto (both
          // publishDates are often wrong) is visible in the run log.
          const why = sameTitle === false ? 'different titles' : `incumbent's own date (${existingReviewYear}) fits ${existing.showId}`;
          console.log(`    ⚖️  Keeping ${existing.showId}/${existing.file}: re-home to ${showId} vetoed (${why})`);
        }

        if (thisShowIsCorrect) {
          // Flag the existing file as wrong production and save this one
          try {
            const existingPath = path.join(REVIEW_TEXTS_DIR, existing.showId, existing.file);
            const existingData = JSON.parse(fs.readFileSync(existingPath, 'utf8'));
            // Honor manual clears AND a real content-verification verdict: a weak
            // year-distance heuristic must not override CV that affirmed the existing
            // copy is the correct production (the recurring B_false_positive_wp class).
            if (shouldSkipCrossShowUrlFlag(existingData) || laneBypasses(existingData, 'tourCrossMarket')) {
              // Existing copy is CV-verified-correct / human-cleared — it OWNS this
              // shared URL. Don't flag it, don't re-home the URL index, and REJECT the
              // incoming review as a cross-show dupe. Without the reject both copies
              // would survive on the same URL (ship-check 2026-06-23).
              console.log(`    ⏭️  Existing ${existing.showId}/${existing.file} is CV-verified/cleared — it keeps the URL; rejecting incoming ${showId}/${filename}`);
              return 'crossShow';
            }
            existingData.wrongProduction = true;
            invalidateWrongProductionAutoClear(existingData);
            existingData.wrongProductionNote = `Same URL correctly belongs in ${showId}`;
            fs.writeFileSync(existingPath, JSON.stringify(existingData, null, 2) + '\n');
            console.log(`    ⟳ Flagged ${existing.showId}/${existing.file} as wrongProduction — URL belongs in ${showId}`);
            // Update the URL index to point to this show (only now that we took ownership)
            urlIndex.set(normalizeUrl(reviewData.url), { showId, file: filename });
          } catch (e) {
            console.log(`    ⚠ Could not flag ${existing.showId}/${existing.file}: ${e.message}`);
          }
          // Fall through to save this review
        } else {
          console.log(`    ✗ Skipping ${filename}: URL already exists in ${existing.showId}/${existing.file}`);
          return 'crossShow';
        }
      }
      // Roundup/combined review — allow saving in this show's directory too
    }
  }

  // Load show metadata early — needed to auto-detect post-opening context BEFORE the
  // merge loop runs. Also reused by the date guard and placeholder marking below.
  let _showMeta = null;
  let _allShows = null;
  try {
    const showsJSON = JSON.parse(fs.readFileSync(require('./lib/shows-json-path').showsJsonPath(), 'utf8')); // honours SHOWS_JSON_PATH (test fixtures)
    _allShows = showsJSON.shows || [];
    _showMeta = _allShows.find(s => s.id === showId) || null;
  } catch (e) {}

  // CROSS-MARKET WRITE GUARD (class A, zero-tolerance).
  //
  // audit-review-contamination has always DETECTED this class; nothing blocked
  // it at write time. On 2026-08-05 a gather for the La Jolla tryout
  // 'the-outsiders-world-premiere-regional-2023' wrote three reviews of the
  // BROADWAY production — each dated exactly on the Broadway opening
  // (0 days from it, 401 from the tryout's) — so the tryout page would have
  // shown a user another production's reviews. The three already existed on
  // the-outsiders-2024; they were pure misattributed duplicates.
  //
  // Uses classifyClassAContamination(), the SAME predicate the audit flags on,
  // so the detector and the preventer can never disagree about what class A is.
  // Title-grouped via buildSiblingOpeningsMap, so it only ever considers
  // same-title productions in other markets.
  //
  // This matters most for tryout/transfer pairs, which is exactly the shape the
  // feedback pipeline now adds on request — a regional show and its Broadway
  // transfer share a title, and roundup/SERP discovery for one readily surfaces
  // the other's reviews.
  if (_showMeta && _allShows && reviewData && reviewData.publishDate) {
    try {
      const { classifyClassAContamination, buildSiblingOpeningsMap, isClassAExempt } =
        require('./lib/cross-market-contamination');
      const sibMap = buildSiblingOpeningsMap(_allShows, (d) => (d ? new Date(d) : null));
      const sibs = sibMap.get(showId) || [];
      if (sibs.length && !isClassAExempt(_showMeta, reviewData.publishDate, parseHistoricalDate)) {
        const v = classifyClassAContamination(
          parseHistoricalDate(reviewData.publishDate),
          _showMeta.openingDate ? new Date(_showMeta.openingDate) : null,
          sibs.map((x) => (x && x.opening ? x.opening : x))
        );
        if (v.isClassA) {
          console.log(
            `    \u2717 Skipping ${filename}: cross-market contamination — published ` +
            `${Math.round(v.sibDiff)}d from a same-title sibling's opening but ` +
            `${Math.round(v.thisDiff)}d from this show's. Belongs to the sibling.`
          );
          return 'crossMarketContamination';
        }
      }
    } catch (e) {
      // Never let the guard's own failure block a legitimate write — the audit
      // still catches class A after the fact, which is the pre-existing behaviour.
      console.log(`    (cross-market guard skipped: ${e.message})`);
    }
  }

  // Auto-detect post-opening context: if caller didn't explicitly pass fromPostOpening
  // but the show has already opened, treat all merges as post-opening so placeholder
  // stubs get replaced wholesale by late-arriving reviews (e.g., outlet published next day).
  if (!fromPostOpening && _showMeta) {
    const showHasOpened = _showMeta.status === 'open' || _showMeta.status === 'closed'
      || (_showMeta.openingDate && new Date(_showMeta.openingDate) <= new Date());
    if (showHasOpened) {
      mergeOpts = { fromPostOpening: true };
    }
  }

  // BRO-3503: the URL-date wrongProduction guards below only run on the
  // new-file path. Evaluate them up front so the merge/replace branches can
  // refuse a cross-production url instead of merging it into an existing slot.
  let _incomingCrossProdReason = null;
  try { _incomingCrossProdReason = incomingCrossProductionReason(reviewData, _showMeta); } catch (e) { /* guard failure never blocks */ }
  // BRO-5791: merged writes into an existing file go through safeWriteReview (phantom,
  // temporal-byline, cross-market and protected-field guards), not a raw writeFileSync.
  const writeMergedInto = (existingFile, data) => {
    // merge:false: `data` already contains the existing record; a disk re-merge would resurrect fields mergeReviews dropped (isPreviewPlaceholder).
    const res = safeWriteReview(path.join(showDir, existingFile), data, { merge: false });
    if (res && res.wrote === false) {
      console.log(`    ✗ Merge into ${existingFile} refused by write guard (${res.skipped || 'locked'})`);
      return false;
    }
    return true;
  };

  const refuseMergeInto = (existingReview, existingFile) => {
    const reason = crossProductionMergeRefusal(existingReview, reviewData, _incomingCrossProdReason, normalizeUrl);
    if (!reason) return null;
    console.log(`    ✗ Refusing to merge ${reviewData.url} into ${existingFile}: ${reason}`);
    return 'crossProductionMergeRefused';
  };

  // Check for existing review with same normalized key
  if (fs.existsSync(showDir)) {
    const existingFiles = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
    for (const existingFile of existingFiles) {
      try {
        const existingReview = JSON.parse(fs.readFileSync(path.join(showDir, existingFile), 'utf8'));
        const existingKey = generateReviewKey(existingReview.outlet, existingReview.criticName);

        // Check if same outlet + critic is a first-name prefix match
        // e.g., incoming "Jesse" at "nytimes" should match existing "Jesse Green" at "nytimes"
        const existingOutletId = normalizeOutlet(existingReview.outlet || existingReview.outletId);
        if (existingOutletId === normalizedOutletId && existingKey !== reviewKey) {
          const existingCriticSlug = normalizeCritic(existingReview.criticName);
          const incomingCriticSlug = normalizedCriticName;
          // If incoming is a prefix of existing (e.g., "jesse" is prefix of "jesse-green")
          // or existing is a prefix of incoming
          if (incomingCriticSlug.length >= 3 && existingCriticSlug.startsWith(incomingCriticSlug + '-')) {
            // Incoming "jesse" matches existing "jesse-green" — merge into existing
            const refused = refuseMergeInto(existingReview, existingFile);
            if (refused) return refused;
            const merged = mergeReviews(existingReview, {
              ...reviewData,
              source: reviewData.source || 'gather-reviews',
            }, mergeOpts, { script: 'gather-reviews', showId, showDir, file: existingFile, show: _showMeta });
            if (!writeMergedInto(existingFile, merged)) return false;
            console.log(`    ⟳ Prefix match: merged ${filename} into ${existingFile}`);
            return true;
          }
          if (existingCriticSlug.length >= 3 && incomingCriticSlug.startsWith(existingCriticSlug + '-')) {
            // Existing "jesse" matches incoming "jesse-green" — merge and rename
            const refused = refuseMergeInto(existingReview, existingFile);
            if (refused) return refused;
            const merged = mergeReviews(existingReview, {
              ...reviewData,
              source: reviewData.source || 'gather-reviews',
            }, mergeOpts, { script: 'gather-reviews', showId, showDir, file: existingFile, show: _showMeta });
            if (!writeMergedInto(existingFile, merged)) return false;
            if (existingFile !== filename) {
              fs.renameSync(path.join(showDir, existingFile), filepath);
            }
            console.log(`    ⟳ Prefix match: merged ${existingFile} into ${filename}`);
            return true;
          }
          // Unknown critic upgrade: existing "unknown" + incoming named critic → merge and rename
          // Catches: vulture--unknown.json (SERP) + incoming vulture/Sara Holdren (BWW/DTLI)
          if (existingCriticSlug === 'unknown' && incomingCriticSlug !== 'unknown'
              && !existingReview.criticNameManual) {
            const refused = refuseMergeInto(existingReview, existingFile);
            if (refused) return refused;
            const merged = mergeReviews(existingReview, {
              ...reviewData,
              source: reviewData.source || 'gather-reviews',
            }, mergeOpts, { script: 'gather-reviews', showId, showDir, file: existingFile, show: _showMeta });
            if (!writeMergedInto(existingFile, merged)) return false;
            if (existingFile !== filename) {
              fs.renameSync(path.join(showDir, existingFile), filepath);
            }
            console.log(`    ⟳ Unknown→named: merged ${existingFile} into ${filename}`);
            return true;
          }
        }

        // Check if same review (by key or URL)
        if (existingKey === reviewKey) {
          // BRO-3503: covers both the wrongShow/wrongProd replace and the merge below.
          const refused = refuseMergeInto(existingReview, existingFile);
          if (refused) return refused;
          // If existing file is wrongShow/wrongProduction and incoming has a different URL,
          // replace the existing file instead of merging — the old content is junk.
          // Preserve aggregator-sourced scores (bwwScore, showScoreRating, dtliThumb) that
          // came from a legitimate source even though the text content is wrong.
          // EXCEPTION: if a human reviewed and flagged this file (wrongShowReason or
          // humanReviewedWrongProduction set), DO NOT replace — the flag is intentional.
          // Also protect files that are already LLM-scored: the wrongProduction flag
          // may be an LLM false-positive (44% FP on opening night; Proof 2026-04-17 P0).
          // Route scored files through the merge path so we update the URL without
          // discarding fullText + llmScore. See card 345637c5-416f-81df.
          const isLlmScored = existingReview.llmScore && existingReview.llmScore.score != null;
          const isHumanFlagged = existingReview.wrongShowReason
            || existingReview.humanReviewedWrongProduction === false
            || existingReview.humanReviewScore != null
            || isLlmScored;
          // DoaS Apr 9-10 #13: variety--unknown loop. When BOTH critics are
          // "unknown", outlet+unknown identity is too weak to claim "same review."
          // Refuse the URL re-assignment; preserve the existing wrongShow flag.
          // Named-critic upgrades still work via the path at line ~2511.
          if (isWrongShowUnknownLocked(existingReview, reviewData)) {
            console.log(`    ⊘ wrongShow lock: refusing to reassign URL on ${existingFile} (both critics unknown)`);
            return false;
          }
          // Date-based wrongProduction flags ('Pre-opening guard', 'Date guard',
          // 'Dateless show', 'Tour transfer') are independent of the URL — a
          // fresh URL doesn't change when the review was published. Skip the
          // replacement branch entirely for these so the merge branch below
          // preserves the flag.
          const existingWpNote = existingReview.wrongProductionNote || '';
          const existingIsDateBasedWrongProd = existingReview.wrongProduction && (
            existingWpNote.startsWith('Pre-opening guard')
            || existingWpNote.startsWith('Date guard')
            || existingWpNote.startsWith('Dateless show')
            || existingWpNote.startsWith('Tour transfer')
          );
          // BRO-3092 ship-check: this branch bypasses mergeReviews entirely
          // (it builds `replacement` and calls applyUrlChangeInvariant direct),
          // so it also bypasses the sibling URL-collision guard there — and it
          // fires ONLY on wrongShow/wrongProduction files, i.e. exactly the
          // flagged population findExistingReviewFile's pass-0 URL dedup skips.
          // Without this check it is the widest remaining route to a same-show
          // duplicate URL. Refusing here just falls through to the merge branch
          // below, which is guarded.
          const replacementCollision = reviewData.url && findSiblingUrlOwner({
            showDir,
            url: reviewData.url,
            selfOutletId: existingReview.outletId,
            selfCriticName: existingReview.criticName,
            selfFilename: existingFile,
          });
          if (replacementCollision) {
            console.log(`    ⊘ url-collision guard: not replacing ${existingFile} with ${reviewData.url} — already owned by ${replacementCollision.filename}`);
          }
          // BRO-6055: never swap in an /off-broadway/ URL on a Broadway show (no priorRuns).
          const replacementWrongMarket = isOffBroadwayUrlForBroadwayShow(reviewData.url, _showMeta);
          if (replacementWrongMarket && existingReview.url
              && normalizeUrl(reviewData.url) !== normalizeUrl(existingReview.url)) {
            // Return, don't fall through: mergeReviews would adopt the incoming url/text/date anyway.
            console.log(`    ⊘ market guard: not touching ${existingFile} — incoming off-broadway URL ${reviewData.url}`);
            return false;
          }
          if ((existingReview.wrongShow || existingReview.wrongProduction) && reviewData.url
              && (!existingReview.url || normalizeUrl(reviewData.url) !== normalizeUrl(existingReview.url))
              && !isHumanFlagged
              && !replacementCollision
              && !existingIsDateBasedWrongProd) {
            // A file with llmScore + fullText is real content — the wrongProduction flag may be
            // an LLM false-positive (44% FP rate on opening night; Proof 2026-04-17 P0 incident).
            // Preserving scored content here ensures a second poller run can't clobber it even
            // when the incoming URL differs slightly (different query params, subdomain variation).
            const alreadyScored = (existingReview.llmScore && existingReview.llmScore.score != null)
              || existingReview.humanReviewScore != null;
            // Single source of truth — see scripts/lib/wrongprod-replacement-preserve.js.
            // Aggregator signals always preserve, scored content preserves PROTECTED_FIELDS
            // minus REPLACE_CLEAR_FIELDS, human-decision fields always preserve.
            const preserved = computeReplacementPreserve(existingReview, { alreadyScored });
            const replacement = { ...reviewData, ...preserved, source: reviewData.source || 'gather-reviews' };
            // Explicitly clear ALL blocking metadata — the old file's flags are about
            // the wrong production/show and must not survive into the replacement.
            // (Titanique postmortem: TheaterMania had contentTier:invalid from old production,
            // 5+ flags had to be manually cleared on 4 reviews, each independently blocked scoring.)
            delete replacement.wrongProduction;
            delete replacement.wrongProductionReason;
            delete replacement.wrongProductionNote;
            dropWrongProductionProvenance(replacement);
            delete replacement.wrongShow;
            delete replacement.wrongShowReason;
            delete replacement.wrongShowNote;
            delete replacement.wrongShowAutoCleared;
            delete replacement.contentTier;
            delete replacement.contentTierReason;
            delete replacement.incompleteReason;
            delete replacement.incompleteDetail;
            delete replacement.rejectionReason;
            delete replacement.rejectedBy;
            delete replacement.rejectionReasoning;
            if (replacement.contentVerification) {
              delete replacement.contentVerification.wrongArticle;
              delete replacement.contentVerification.verifiedAt;
              delete replacement.contentVerification.verifiedBy;
              delete replacement.contentVerification.reasoning;
              delete replacement.contentVerification.confidence;
              delete replacement.contentVerification.isValid;
            }
            delete replacement.fetchAttempts;
            delete replacement.lastFetchDate;
            // Write-topology invariant (Notion 399637c5): this branch clears the
            // old-URL state BY OMISSION (replacement is built fresh; the deletes
            // above are belt-and-braces), which the CI push-restore reads as
            // data-loss and resurrects from the committed state. The invariant
            // records every dropped URL-derived field in the _urlChangedClear
            // breadcrumb so isIntentionalClear() suppresses the resurrection.
            // AGGREGATOR_FIELDS stay exempt — this path's contract preserves
            // show-keyed roundup signals (bwwScore/dtliThumb/etc.) deliberately.
            applyUrlChangeInvariant(existingReview, replacement, {
              fileLabel: existingFile,
              preserveFields: new Set(AGGREGATOR_FIELDS),
            });
            // Re-fetch signalling (needsRefetch + urlCorrectedFrom — the pair
            // collect-review-texts.js actually reads) is handled by the
            // invariant call above. The legacy needsRecollection flag set here
            // was written by this one line and read by nothing (ship-check
            // 2026-07-11), so it was dropped.
            // RAW-WRITE-OK (BRO-5791): deliberately clears wrongShow/wrongProduction, which safeWriteReview would restore.
            fs.writeFileSync(path.join(showDir, existingFile), JSON.stringify(replacement, null, 2) + '\n');
            if (existingFile !== filename) {
              fs.renameSync(path.join(showDir, existingFile), filepath);
            }
            console.log(`    ♻ Replaced wrongShow/wrongProd file ${existingFile} with fresh URL (all blocking flags cleared)`);
            return true;
          }

          // Same outlet+critic - merge data instead of skipping
          const merged = mergeReviews(existingReview, {
            ...reviewData,
            source: reviewData.source || 'gather-reviews',
          }, mergeOpts, { script: 'gather-reviews', showId, showDir, file: existingFile, show: _showMeta });
          if (!writeMergedInto(existingFile, merged)) return false;

          // Rename to canonical filename if different
          if (existingFile !== filename) {
            fs.renameSync(path.join(showDir, existingFile), filepath);
          }

          console.log(`    ⟳ ${!merged.isPreviewPlaceholder && existingReview.isPreviewPlaceholder ? 'Replaced placeholder' : 'Merged'} into ${filename}`);
          return true;
        }

        // Check URL match — merge instead of skipping to capture new metadata
        // But skip URL match if the existing file is wrongShow — same bad URL shouldn't merge.
        // Also skip if both critics are different named critics at the same outlet:
        // multi-critic outlets (NYSR, TimeOut) each get their own file even when DTLI/SERP
        // discovers them simultaneously with the same URL (Proof incident: Torre's URL leaked
        // into Suskin's file, which then scored on Torre's content).
        const existingOutletForUrlCheck = normalizeOutlet(existingReview.outlet || existingReview.outletId);
        const existingCriticForUrlCheck = normalizeCritic(existingReview.criticName);
        const isDifferentNamedCriticsAtSameOutlet = existingOutletForUrlCheck === normalizedOutletId
          && existingCriticForUrlCheck !== 'unknown'
          && normalizedCriticName !== 'unknown'
          && existingCriticForUrlCheck !== normalizedCriticName;
        if (isDifferentNamedCriticsAtSameOutlet && reviewData.url
            && normalizeUrl(existingReview.url) === normalizeUrl(reviewData.url)) {
          // Byline-correction exception (BRO-730): the Proof/Torre-Suskin guard above
          // exists because two DIFFERENT critics at a multi-critic outlet can coincidentally
          // get matched to the same URL by discovery — that's two real reviews, keep separate.
          // But when the EXISTING file's critic name came ONLY from roundup/positional-
          // attribution sources (ROUNDUP_URL_SOURCES — carousel order, roundup page layout,
          // known to misattribute) and the INCOMING write carries a byline from a source this
          // codebase already trusts for critic identity, this is the OTHER case: one review,
          // same URL, and the roundup simply guessed the wrong critic for it. Correct the
          // existing file instead of spawning a duplicate under the wrong name (Becky Shaw
          // 2026-04: variety--brent-lang.json from a BWW roundup + variety--rebecca-rubin.json
          // from a later discovery, same URL, same review).
          //
          // isVerifiedDiscoverySource() — NOT a plain "not a roundup" test — is the confidence
          // gate: ROUNDUP_URL_SOURCES was built for URL/content reliability, not byline
          // provenance, and an early version of this fix used its negation as a stand-in for
          // "trustworthy critic name." That's wrong: 'rss-discovery' fails outside
          // ROUNDUP_URL_SOURCES but is EXCLUDED from VERIFIED_DISCOVERY_SOURCES precisely
          // because "RSS hits often duplicate named-critic files" (review-guards.js,
          // tests/unit/pending-strand-routing.test.mjs) — an RSS feed's <author> is often the
          // publication or a wire byline, not the actual critic. Reusing the codebase's own
          // canonical "is this source's attribution trustworthy" predicate (Pattern Card #4)
          // keeps this correction to the sources it was already built to trust (adversarial
          // ship-check finding, 2026-08-21).
          const existingSources = Array.isArray(existingReview.sources) && existingReview.sources.length
            ? existingReview.sources
            : [existingReview.source].filter(Boolean);
          const existingIsRoundupOnly = existingSources.length > 0 && existingSources.every(s => ROUNDUP_URL_SOURCES.has(s));
          const incomingIsVerified = isVerifiedDiscoverySource(reviewData.source);
          // Same flag/human-decision carve-out the sibling wrongShow-replacement branch above
          // computes as isHumanFlagged (out of scope here — that binding lives inside the
          // sibling `if (existingKey === reviewKey)` block) — a roundup-sourced file can still
          // carry a real human or LLM verdict, and this correction must not resurrect a flagged
          // file under a new critic's name while leaving the wrong-show content/flag untouched
          // (adversarial ship-check finding: mergeReviews only clears those flags via
          // applyUrlChangeInvariant, which is gated on urlChanged — and the URL here is
          // identical by construction, so it never fires).
          const existingIsHumanFlagged = existingReview.wrongShowReason
            || existingReview.humanReviewedWrongProduction === false
            || existingReview.humanReviewScore != null
            || (existingReview.llmScore && existingReview.llmScore.score != null);
          const existingBlocksCorrection = existingReview.wrongShow || existingReview.wrongProduction || existingIsHumanFlagged;
          // Target-filename clobber guard (adversarial ship-check finding): refuse the
          // correction if a THIRD file already sits at the incoming critic's canonical
          // filename — renaming onto it would silently overwrite unrelated content depending
          // on readdirSync() iteration order.
          const targetPathClear = existingFile === filename || !fs.existsSync(filepath);
          // !moved: a source still citing a dead address is no authority on the byline
          // (Show Score had WAMC's Bob Goepfert review under Clive Paget, BRO-9840).
          if (!moved && existingIsRoundupOnly && incomingIsVerified && !existingReview.criticNameManual
              && !existingBlocksCorrection && targetPathClear) {
            const corrected = mergeReviews(existingReview, {
              ...reviewData,
              source: reviewData.source || 'gather-reviews',
            }, mergeOpts, { script: 'gather-reviews', showId, showDir, file: existingFile, show: _showMeta });
            // mergeReviews keeps the FIRST-seen source as primary (existing's roundup source);
            // force both fields so a corrected file no longer reads as roundup-attributed.
            corrected.criticName = reviewData.criticName;
            corrected.source = reviewData.source;
            // Audit breadcrumb (adversarial ship-check finding: rollback previously relied on
            // a console line alone) — records what changed and why, so a bad correction can be
            // identified and reverted without re-deriving it from git history.
            corrected._criticCorrection = {
              fromCriticName: existingReview.criticName,
              fromSource: existingSources,
              toCriticName: reviewData.criticName,
              toSource: reviewData.source,
              correctedAt: new Date().toISOString(),
            };
            if (!writeMergedInto(existingFile, corrected)) return false;
            if (existingFile !== filename) {
              fs.renameSync(path.join(showDir, existingFile), filepath);
            }
            console.log(`    ⟳ Corrected misattributed critic at ${normalizedOutletId}: "${existingReview.criticName}" (${existingSources.join(',')}) → "${reviewData.criticName}" (${reviewData.source}) — same URL`);
            return true;
          }
          console.log(`    ⚠ URL shared by ${existingCriticForUrlCheck} and ${normalizedCriticName} at ${normalizedOutletId} — creating separate file (URL to be re-discovered per critic via SERP)`);
        } else if (reviewData.url && normalizeUrl(existingReview.url) === normalizeUrl(reviewData.url)
            && !existingReview.wrongShow) {
          const merged = mergeReviews(existingReview, {
            ...reviewData,
            source: reviewData.source || 'gather-reviews',
          }, mergeOpts, { script: 'gather-reviews', showId, showDir, file: existingFile, show: _showMeta });
          if (!writeMergedInto(existingFile, merged)) return false;
          console.log(`    ⟳ URL match: ${!merged.isPreviewPlaceholder && existingReview.isPreviewPlaceholder ? 'replaced placeholder' : 'merged'} ${filename} into ${existingFile}`);
          return true;
        }
      } catch (e) {
        // Skip files that can't be parsed
      }
    }
  }

  // Same-show URL dedup via global URL index — catches phantom outlet duplicates
  // where the same URL exists under a different outlet name in the same show
  if (reviewData.url) {
    const globalIdx = getGlobalUrlIndex();
    const existing = globalIdx.get(normalizeUrl(reviewData.url));
    if (existing && existing.showId === showId) {
      console.log(`    Skipping ${filename} (URL already indexed in ${existing.file} for same show)`);
      return 'duplicate';
    }
  }

  // Create new review file with normalized data
  // Clean all text fields to decode HTML entities and strip junk
  const review = {
    showId,
    outletId: normalizedOutletId,
    // Keep an explicitly unresolved masthead empty instead of restoring the ID.
    outlet: reviewData.outlet === '' && !isRegisteredOutlet(normalizedOutletId)
      ? '' : getOutletDisplayName(normalizedOutletId),
    criticName: reviewData.criticName || 'Unknown',
    url: reviewData.url || null,
    publishDate: normalizePublishDate(reviewData.publishDate) || null,
    ...(reviewData.dateSource ? { dateSource: reviewData.dateSource } : {}),
    // NOTE: Previously fell back to show's opening date when no review date available.
    // Removed: fake dates mask wrong-production reviews (e.g., OB review stamped with
    // Broadway opening date defeats date-based guards). Null is safer — downstream
    // scripts (backfill-review-dates, backfill-llm-dates) will fill in real dates later.
    fullText: null,  // Never populate from excerpts — let collect-review-texts.js scrape real fullText
    isFullReview: false,
    dtliExcerpt: cleanText(reviewData.dtliExcerpt || (reviewData.source !== 'serp-discovery' ? reviewData.excerpt : null)) || null,
    // AGGREGATOR SCORE GUARD: Never store aggregator-sourced scores as originalScore.
    // Aggregator stars are third-party ratings, not the outlet's own score.
    // No-rating outlets (london-theatre) start with no score (BRO-5064): initialScoreFields.
    ...require('./lib/no-rating-outlet-score').initialScoreFields(
      { ...reviewData, outletId: normalizedOutletId },
      { parseRating, isAggregatorSource: (src) => AGGREGATOR_SCORE_SOURCES.has(src) }
    ),
    scoreSource: reviewData.scoreSource || null,
    assignedScore: null,
    source: reviewData.source || 'gather-reviews',
    dtliThumb: reviewData.dtliThumb || null,
    dtliUrl: reviewData.dtliUrl || null,
    bwwExcerpt: cleanText(reviewData.bwwExcerpt) || null,
    bwwRoundupUrl: reviewData.bwwRoundupUrl || null,
    showScoreExcerpt: cleanText(reviewData.showScoreExcerpt || (reviewData.source !== 'serp-discovery' ? reviewData.excerpt : null)) || null
  };

  // Auto-tag known roundup outlets whose pages OFTEN cover multiple shows.
  // Skip the tag when the URL is on the outlet's own domain in an individual-post
  // path — these outlets do publish single-show reviews too, and the flag
  // suppresses scoring downstream. Notion 34e637c5.
  const KNOWN_ROUNDUP_OUTLETS = new Set([
    'interested-bystander',
    'the-interested-bystander',
    'the-clyde-fitch-report',
  ]);
  if (KNOWN_ROUNDUP_OUTLETS.has(normalizedOutletId)) {
    const url = review.url || '';
    // Per-month post path on outlet domain looks individual EXCEPT when the slug
    // itself names a roundup. Mirrors the LBO carve-out in isRoundupUrl.
    const isPerMonthPost =
      /clydefitchreport\.com\/\d{4}\/\d{2}\//i.test(url) ||
      /interestedbystander\.com\/\d{4}\/\d{2}\//i.test(url);
    const slugLooksRoundup = /\/[^/]*(?:roundup|round-up)[^/]*\.?html?$|\/[^/]*(?:roundup|round-up)[^/]*\/?$/i.test(url);
    const looksIndividual = isPerMonthPost && !slugLooksRoundup;
    if (!looksIndividual && !laneBypasses(review, 'roundupUrlSwap')) {
      review.isRoundupArticle = true;
    }
  }

  // Auto-tag BWW Review Roundup pages by URL pattern — these are aggregator pages,
  // not individual reviews. They list excerpts from multiple outlets.
  if (review.url && !laneBypasses(review, 'roundupUrlSwap') && /broadwayworld\.com\/article\/.*review-roundup/i.test(review.url)) {
    review.isRoundupArticle = true;
  }

  // Classify content quality so downstream scoring knows what it's working with
  const tier = classifyContentTier(review);
  review.contentTier = tier.contentTier;
  review.contentTierReason = tier.tierReason;

  // (_showMeta loaded above, before merge loop)

  // Date-based production guard: warn if review was published >30 days before
  // the show's earliest date (previews/opening). Likely from a prior production.
  // Off-Broadway shows are exempt: they commonly transfer from regional theaters,
  // so date mismatches are expected and wrongProduction flags are almost always false positives.
  // Production-continuity exemption (Phase 1): also skip when publishDate falls
  // inside a declared priorRuns window — legitimate coverage of an earlier run.
  if (review.publishDate && _showMeta) {
    try {
      const show = _showMeta;
      if (show.category !== 'off-broadway' && !isWithinPriorRun(review.publishDate, show.priorRuns) && !isWithinTourLeg(review.publishDate, show.tourLegs)) {
        const earliest = show.previewsStartDate || show.openingDate;
        if (earliest) {
          const pubDate = parseHistoricalDate(review.publishDate);
          const earliestDate = new Date(earliest);
          const daysBefore = pubDate ? (earliestDate - pubDate) / (1000 * 60 * 60 * 24) : 0;
          if (daysBefore > 30 && !laneBypasses(review, 'wrongProduction')) {
            console.log(`    ⚠️  WARNING: Review published ${Math.round(daysBefore)} days before show's earliest date (${earliest}).`);
            console.log(`       Likely from a prior production. Flagging as wrongProduction.`);
            review.wrongProduction = true;
            invalidateWrongProductionAutoClear(review);
            review.wrongProductionNote = `Auto-flagged: published ${Math.round(daysBefore)} days before show earliest date ${earliest}`;
          }
        }
      }
    } catch (e) {}
  }

  // The router could not tie this review to this production and another same-title one fits it.
  if (routingFlags && !review.wrongProduction && !laneBypasses(review, 'wrongProduction')) {
    console.log(`    ⚠️  Ambiguous production: storing ${filename} flagged wrongProduction (${routingFlags.wrongProductionReason})`);
    review.wrongProduction = true;
    review.wrongProductionReason = routingFlags.wrongProductionReason;
    if (routingFlags.ambiguousProductionSignals) review.ambiguousProductionSignals = routingFlags.ambiguousProductionSignals;
    invalidateWrongProductionAutoClear(review);
  }

  // URL-path date fallback: when publishDate is null (common on Unknown-byline
  // SERP hits), extract /YYYY/MM/DD/ from the URL and apply the same 30-day rule.
  // Only fires on Unknown/Staff bylines — named critics get the benefit of the
  // doubt (pre-transfer UK/OB coverage is a real category the URL-date rule
  // can't distinguish from "different production"). See helper for detail.
  // Was gap on Fallen Angels 2026 — 7 wrong files needed manual cleanup.
  if (!review.wrongProduction && _showMeta && !laneBypasses(review, 'wrongProduction')) {
    try {
      const reason = getWrongProductionReasonForUnknownCritic(review, _showMeta);
      if (reason) {
        console.log(`    ⚠️  ${reason}`);
        review.wrongProduction = true;
        invalidateWrongProductionAutoClear(review);
        review.wrongProductionNote = reason;
      }
    } catch (e) {}
  }

  // BWW Review Roundup cross-production guard (BRO-916): unlike the
  // Unknown-critic check above, this fires regardless of criticName. BWW RR
  // contamination happens on the aggregator PAGE (extractBWWRoundupReviews
  // mis-attributing an anchor/JSON-LD entry), not in how a critic bylines
  // their own writing, so the named-critic benefit-of-the-doubt above doesn't
  // apply to this source. Only wrongProductionNote is set (not
  // wrongProductionReason) — the note's "Auto-flagged:" prefix is required
  // for wrong-production-autoclear.js's DATE_GUARD_PREFIXES match; a custom
  // wrongProductionReason value would make the flag permanently un-auto-
  // clearable even after a legitimate priorRuns entry is declared (task #1678).
  //
  // Scope note: this (and the Unknown-critic check above) flags on the NEW-FILE
  // path. The merge/replace branches earlier in this function run the same two
  // guards up front (BRO-3503, lib/merge-date-guard.js) and REFUSE a cross-
  // production url rather than merge it into an existing outlet+critic slot.
  // Also deliberately NOT gated on
  // review.publishDate: BWW RR's publishDate (when present) is the ROUNDUP
  // PAGE's own JSON-LD datePublished stamped onto every extracted entry
  // (Method 2 supplement, ~line 2536), not a per-review verified date — an
  // in-window page date does not prove any individual review's own URL is
  // from the current run, which is exactly the gap this guard closes.
  if (!review.wrongProduction && _showMeta && !laneBypasses(review, 'wrongProduction')) {
    try {
      const reason = getWrongProductionReasonForBww(review, _showMeta);
      if (reason) {
        console.log(`    ⚠️  ${reason} (BWW RR cross-production)`);
        review.wrongProduction = true;
        invalidateWrongProductionAutoClear(review);
        review.wrongProductionNote = `${reason} (BWW RR cross-production)`;
      }
    } catch (e) {}
  }

  // NULL-URL GUARD: Reject --unknown reviews with no URL AND no aggregator excerpt.
  // These are unfetchable and unverifiable — likely aggregator artifacts.
  // Named critics may legitimately have no URL (from ShowScore excerpts).
  if (!review.url && normalizedCriticName === 'unknown') {
    const hasExcerpt = hasAnyExcerpt(review) || review.playbillExcerpt;
    if (!hasExcerpt) {
      console.log(`    ✗ Skipping ${filename}: no URL and no excerpt — unfetchable/unverifiable`);
      return 'nullUrl';
    }
  }

  // URL/DOMAIN VALIDATION: Reject reviews where URL domain doesn't match the attributed outlet.
  // This catches aggregator scraping errors where a URL from outlet-A gets attributed to outlet-B
  // (e.g., the-sun outletId with thetimes.co.uk URL, or timeout outletId with westendtheatre.com URL).
  // Validate ALL sources — previously only SERP + unknown critics, but BWW roundups and ShowScore
  // also misattribute. Wire services and shared-domain outlets are exempted below.
  const shouldValidateDomain = true;
  if (review.url && shouldValidateDomain) {
    // Shared with the mergeReviews cross-outlet guard — see review-normalization.js
    if (!WIRE_SERVICE_OUTLETS.has(normalizedOutletId)) {
      try {
        const resolved = resolveOutletFromUrl(review.url);
        if (resolved && resolved.outletId !== normalizedOutletId) {
          // Allow when the attributed outlet's own registry entry claims the
          // URL's domain — shared domains (telegraph/sunday-telegraph) AND
          // domainAliases syndication (observer on theguardian.com). Path-split
          // domains (timeout.com/london vs timeout.com/newyork) still refine
          // via outletOwnsUrlDomainIgnoringPath. Same rule as the mergeReviews
          // cross-outlet guard (isCrossOutletUrl).
          if (!outletOwnsUrlDomainIgnoringPath(normalizedOutletId, review.url)
              && !require('./lib/aggregator-domains').isSharedDomainOutlet(resolved.outletId, normalizedOutletId)) {
            console.log(`    ✗ Skipping ${filename}: URL domain resolves to "${resolved.outletId}" but attributed to "${normalizedOutletId}"`);
            return 'domainMismatch';
          }
        }
      } catch (e) { /* URL parse error — proceed */ }
    }
  }

  // Mark file as a preview-period placeholder when the show hasn't opened yet.
  // mergeReviews() respects this flag: post-opening discoveries replace the file
  // wholesale rather than merging into stale preview data. As of BRO-931 #3,
  // review-guards.js's explainExclusion() also excludes placeholder-stamped
  // files from rebuild — which makes a WRONG stamp actively harmful (a real
  // post-opening review silently vanishes) instead of merely cosmetic.
  // _showMeta is already loaded above — no second disk read needed.
  //
  // Two self-heals against shows.json status lag (update-show-status.yml runs
  // once daily; a show can sit at status:'previews' for hours after it has
  // genuinely opened — adversarial ship-check finding, task #931 follow-up):
  //   1. options.fromPostOpening: true is an explicit caller assertion — the
  //      opening-night poller always passes it (opening-night-poller.js's own
  //      dispatch filter already restricts targets to open/effectively-open
  //      shows), so trust it over a possibly-stale status field.
  //   2. hasOpenedByDate: even without that signal, a status still reading
  //      'previews' must not override an openingDate that has already
  //      passed — mirrors the "Auto-detect post-opening context" block a few
  //      dozen lines below, which already treats openingDate <= now as an
  //      override for exactly this same staleness.
  if (shouldStampPreviewPlaceholder(_showMeta, options)) {
    review.isPreviewPlaceholder = true;
  }

  // Pattern Card #4: route --unknown.json files with a URL to _pending/ instead of
  // the main show directory. Decision logic + carve-out rationale lives in
  // scripts/lib/review-guards.js → shouldRouteUnknownCriticToPending().
  // Tested at tests/unit/pending-strand-routing.test.mjs.
  if (shouldRouteUnknownCriticToPending({ criticName: normalizedCriticName, url: review.url, source: review.source })) {
    // BRO-7078: the shared writer refuses off-topic sections (sport, obituary,
    // film/TV review sections) for new files, but this raw _pending write never
    // reaches it, so title-word hits became no-byline stubs (site-search noise).
    // BRO-8023: the off-topic rule alone let awards posts, live blogs, TV recaps and
    // years-old productions through; apply the drain's page-kind triage rules here.
    const _intakeReject = require('./lib/pending-triage').pendingIntakeRejectReason(review, _showMeta);
    if (_intakeReject) {
      console.log(`    ⊘ ${normalizedOutletId}: ${_intakeReject} — not routed to _pending (BRO-8023): ${review.url}`);
      return 'pendingIntakeReject'; // a string so the caller's logExclusion records it (audit trail)
    }
    // BRO-8090 root cause: the show was picked by TITLE alone, so a sibling production's review was filed (and
    // later settled out-of-window) under the wrong one. File it under the unique same-title sibling whose window
    // holds its date.
    const pendingShowId = require('./lib/pending-sibling-productions').intakeShowIdForStub(_showMeta, _allShows, require('./lib/pending-triage').stubDateIso(review.publishDate), review) || showId;
    if (pendingShowId !== showId) { review.showId = pendingShowId; review.rehomedFrom = showId; require('./lib/pending-sibling-productions').stripForeignShowFlags(review); }
    const pendingDir = path.join(REVIEW_TEXTS_DIR, '_pending', pendingShowId);
    const urlHash = (() => {
      let h = 0;
      for (const c of review.url) { h = ((h << 5) - h + c.charCodeAt(0)) | 0; }
      return Math.abs(h).toString(16).slice(0, 8);
    })();
    const pendingFilename = `${normalizedOutletId}--${urlHash}.json`;
    const pendingPath = path.join(pendingDir, pendingFilename);
    // BRO-2735: merge over the existing stub instead of rewriting it from scratch
    // every run — the rewrite dropped firstSeenAt (the _pending age guard's clock)
    // and replay bookkeeping (promoteSkippedReason → re-fetched junk every run).
    let existingPending = null;
    try { existingPending = JSON.parse(fs.readFileSync(pendingPath, 'utf8')); } catch { /* new stub */ }
    // BRO-8089: settle on arrival. The drain's production-identity triage (stub date outside the run, bare title,
    // sibling venue, url another production scores) used to run only at the weekly drain, so a NEW stub it already
    // calls junk sat open in _pending for up to a week. Tag it settled now, exactly as the drain would: KEPT and
    // recoverable, never refused (those rules flag 82 scored reviews, so refusal stays page-kind only, BRO-8023).
    // Judged against the show it is filed under (pendingShowId, BRO-8090), so a rehomed stub is in its own window.
    let _record = mergePendingRecord(existingPending, review);
    if (!existingPending) {
      const _intake = require('./lib/pending-intake').intakeVerdict(_record, pendingShowId);
      if (_intake.verdict === 'junk') {
        _record = { ..._record, promoteSkippedReason: `${_intake.reason} (BRO-8089 intake triage)`, promoteSkippedAt: new Date().toISOString() };
        console.log(`    ⊘ ${normalizedOutletId}: ${_intake.reason} — settled at intake (kept in _pending, BRO-8089): ${review.url}`);
      }
    }
    if (!fs.existsSync(pendingDir)) fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(pendingPath, JSON.stringify(_record, null, 2));
    console.log(`    → no byline — routing to pending: _pending/${pendingShowId}/${pendingFilename}`);
    return true;
  }

  // Immutable creation clock, stamped before the write (shared with the writer lib).
  stampFirstSeen(review);
  // Task #816 P1 (adversarial-review follow-up): the STALE-FLAG COLLISION GUARD
  // above only blocks when the incoming URL differs from the flagged file's URL
  // (or is missing entirely, in which case it isn't checked at all). A same-URL
  // re-ingestion of a flagged outlet+critic file — or one with no URL — reaches
  // this raw write untouched and clobbers wrongProduction/wrongShow/duplicateOf
  // and the scored fields alongside it. Route through the same guard as the
  // other 6 write sites fixed for #816.
  const writeResult = safeWriteReview(filepath, preserveFlaggedFields(filepath, review));
  if (writeResult && writeResult.wrote === false && writeResult.skipped === 'phantom_of_sibling') {
    console.log(`    ✗ Skipped ${filename}: phantom of ${writeResult.duplicateOfFile} (BRO-4412)`);
    return false;
  }
  // BRO-7204: any other refusal (wrong-show tombstone, quarantine) created no
  // file: never index it, emit first-seen, or report "Created".
  if (writeResult && writeResult.wrote === false) {
    console.log(`    ✗ Not created ${filename}: write guard refused (${writeResult.skipped || 'refused'})`);
    return false;
  }

  // Register in global URL index so subsequent calls see it
  if (review.url && _globalUrlIndex) {
    _globalUrlIndex.set(normalizeUrl(review.url), { showId, file: path.basename(filepath) });
  }

  // review-first-seen fires exactly once, on creation — via the shared helper so
  // the reviewKey matches the writer lib's (no duplicate/mismatched emit).
  emitReviewFirstSeen(showId, { outletId: normalizedOutletId, criticName: reviewData.criticName, url: reviewData.url });

  console.log(`    ✓ Created ${filename}`);
  return true;
}

/**
 * Parse a rating string into a 0-100 score
 */
// Outlets that use letter grade scoring (from src/config/scoring.ts scoreFormat: 'letter').
// Letter grades from other outlets are rejected to prevent cross-contamination
// (e.g., BWW roundup leaking EW's grade into a text_bucket outlet like NYDN).
// BRO-4947: gotham-playgoer was merged into bobs-theater-blog (one blog, renamed 2017); both ids stay so old and new rows parse alike.
const LETTER_GRADE_OUTLETS = new Set(['ew', 'jks-theatre-scene', 'gotham-playgoer', 'bobs-theater-blog']);

function parseRating(rating, outletId) {
  if (!rating) return null;

  const r = rating.toLowerCase().trim();

  // Star ratings out of 5 — accepted for any outlet
  const stars5 = r.match(/([\d.]+)\s*(?:\/|\s*out of\s*)?\s*5/);
  if (stars5) return Math.round((parseFloat(stars5[1]) / 5) * 100);

  // Star ratings out of 4 — accepted for any outlet
  const stars4 = r.match(/([\d.]+)\s*(?:\/|\s*out of\s*)?\s*4/);
  if (stars4) return Math.round((parseFloat(stars4[1]) / 4) * 100);

  // Letter grades — only for outlets that use letter grade scoring.
  // Uses canonical LETTER_GRADES from score-extractors.js (matches src/config/scoring.ts).
  const upperR = r.toUpperCase();
  if (LETTER_GRADES[upperR] !== undefined) {
    if (outletId && !LETTER_GRADE_OUTLETS.has(outletId)) {
      console.warn(`⚠️  Rejecting letter grade "${rating}" for ${outletId} (not a letter-grade outlet)`);
      return null;
    }
    return LETTER_GRADES[upperR];
  }

  return null;
}

/**
 * Main review gathering for a single show
 */
const { resolveArchiveRowOutletId } = require('./lib/archive-outlet-identity');
const { hasHelpFlag } = require('./lib/cli-help.js');

// --help must print usage and exit BEFORE any side effect (BRO-1711).
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/gather-reviews.js [options]\nSee the header comment of this script for options. --help/-h prints this and exits without side effects.');
  process.exit(0);
}

async function gatherReviewsForShow(showId, aggregatorsOnly = false, options = {}) {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`Gathering reviews for: ${showId}`);
  console.log('='.repeat(60));

  const show = loadShowData(showId);
  if (!show) {
    console.error(`Show not found: ${showId}`);
    return { showId, success: false, error: 'Show not found' };
  }
  if (show.id !== showId) {
    // Every path below (review-texts/<id>/, ledgers, results) must use the live id.
    console.log(`  ↪ ${showId} is a former id (alias) of ${show.id}; gathering for ${show.id}`);
    showId = show.id;
  }

  // Skip shows in previews — they haven't opened yet, any scraped reviews are
  // wrong-production. EXCEPTION: a show that declares a priorRuns OR tourLegs
  // window was already reviewed during an earlier run / at an earlier tour
  // stop; those reviews are legitimate and must still be discovered.
  // Per-review date gating downstream (isWithinPriorRun/isWithinTourLeg) keeps
  // the window honest.
  const hasContinuityWindow = hasDeclaredPriorRuns(show) || hasDeclaredTourLegs(show);
  if (show.status === 'previews' && !hasContinuityWindow) {
    console.log(`[SKIP] ${showId}: Show is in previews (opens ${show.openingDate}) — skipping to avoid wrong-production contamination`);
    return { success: true, skipped: true, reason: 'previews' };
  }
  if (show.status === 'previews' && hasContinuityWindow) {
    console.log(`[PRIOR-RUN] ${showId}: in previews but declares priorRuns/tourLegs — discovering reviews from the earlier run/tour stop`);
  }

  const year = productionYear(show);
  console.log(`Title: ${show.title}`);
  console.log(`Year: ${year}`);
  console.log(`Status: ${show.status}`);

  const foundReviews = [];
  const outlets = loadOutlets({ category: show.category });
  const isOffBroadway = show.category === 'off-broadway';
  const isWestEnd = isLondonMarket(show.category);
  const isRegional = show.category === 'regional';

  // Per-show health tracking
  const health = {
    category: show.category || 'broadway',
    status: show.status,
    dtli: { found: false, extracted: 0, skipped: false },
    showScore: { found: false, extracted: 0, skipped: false },
    bww: { found: false, extracted: 0, skipped: false },
    lbo: { found: false, extracted: 0, skipped: false },
    serp: { calls: 0, hits: 0, skipped: false },
    siteSearch: { searched: 0, hits: 0, skipped: false },
    wrongUrlRetry: { found: 0, retried: 0, fixed: 0, skipped: false },
    rejections: { junkOutlet: 0, suspiciousOutlet: 0, nonBroadway: 0, tourReview: 0, crossMarketBroadway: 0, nonReviewPath: 0, roundupUrl: 0, wrongProduction: 0, duplicate: 0, crossShow: 0, crossShowUrl: 0, domainMismatch: 0, aggregatorUrlMismatch: 0, nullUrl: 0 },
    urlValidation: { checked: 0, nulled: 0 },
  };

  // Tracks every review-texts write this run makes for this show — new files via
  // createReviewFile(), BWW excerpt merges/stubs (STEP 3b), and wrongUrl SERP-retry
  // fixes (STEP 1b) all mutate content that rebuild-all-reviews.js needs to fold in.
  // filesCreated in the returned result is this counter, not just STEP 3's tally —
  // a run that only merged BWW excerpts or fixed a wrongUrl still needs a rebuild.
  let reviewFilesTouched = 0;

  // STEP 1: Check ALL THREE aggregators (DTLI, Show Score, BWW Review Roundups)
  console.log('\n[1/4] Checking aggregators...');

  // 1a. Did They Like It - Has individual thumb ratings (Up/Meh/Down)
  console.log('\n  === Did They Like It ===');
  let dtliResult = await searchDTLI(show);
  if (dtliResult && dtliResult.html) {
    const dtliDateCheck = require('./lib/dtli-ingest-guards').dtliPagePredatesProduction(dtliResult.html, show);
    if (dtliDateCheck.skip) {
      console.log(`    ✗ DTLI review dates predate production (${dtliDateCheck.old}/${dtliDateCheck.dated})`);
      dtliResult = null;
    }
  }
  if (dtliResult && dtliResult.html) {
    const dtliValidation = await validatePageMatchesShow(dtliResult.html, show.title, { targetShow: show, openingYear: show.openingDate ? new Date(show.openingDate).getFullYear() : null });
    // checkArchiveCategory (BRO-3610), run ALONGSIDE validatePageMatchesShow
    // (not instead of it) — year/LLM checks catch a same-title stale revival
    // that the category-aware check alone can't see, while checkArchiveCategory
    // catches the cross-market-sibling case (a regional show's page vs. its
    // later Broadway transfer) that year/LLM checks alone can't see. Replacing
    // instead of adding was flagged in BRO-2565's own review (Codex) as a
    // regression — same mistake, do not repeat it here.
    const dtliCatCheck = checkArchiveCategory(dtliResult.html, show, siblingCategoriesByShowId()[showId]);
    if (!dtliValidation.valid || !dtliCatCheck.ok) {
      console.log(`    ✗ DTLI page doesn't match "${show.title}": ${!dtliValidation.valid ? dtliValidation.reason : dtliCatCheck.reason}`);
      dtliResult = null;
    }
  }
  if (dtliResult) {
    health.dtli.found = true;
    let dtliReviews = extractDTLIReviews(dtliResult.html, showId, dtliResult.url, show.title);
    const dtliExpected = countExpectedReviews(dtliResult.html, 'dtli');
    // LLM fallback, two triggers:
    //   1. Regex extracted 0 but page has review markers — full site redesign case.
    //   2. Regex extracted < expected (thumb-summary total) by >=3 — partial
    //      parser miss, e.g. DTLI adds a new block variant and we silently drop
    //      2 of 8 reviews. Merges LLM-found reviews into the regex baseline.
    if (dtliReviews.length === 0 && hasStructuralMarkers(dtliResult.html, 'dtli')) {
      dtliReviews = await llmFallbackExtract(dtliResult.html, {
        aggregator: 'dtli', showTitle: show.title, showId,
      });
    } else if (isPartialExtraction(dtliReviews.length, dtliExpected) && hasStructuralMarkers(dtliResult.html, 'dtli')) {
      console.log(`    ⚠ DTLI partial extraction: regex got ${dtliReviews.length}, thumb-summary says ~${dtliExpected} — running LLM for the gap`);
      const llmReviews = await llmFallbackExtract(dtliResult.html, {
        aggregator: 'dtli', showTitle: show.title, showId,
      });
      const before = dtliReviews.length;
      dtliReviews = mergeAggregatorReviews(dtliReviews, llmReviews);
      console.log(`    ✓ DTLI partial merge: ${before} regex + ${llmReviews.length} LLM → ${dtliReviews.length} after dedup`);
    }
    health.dtli.extracted = dtliReviews.length;
    foundReviews.push(...dtliReviews);
    // Archive the page
    archiveAggregatorPage('dtli', showId, dtliResult.url, dtliResult.html, show);
  }
  await sleep(DELAY_MS);

  // 1b. Show Score - Has critic reviews with excerpts
  console.log('\n  === Show Score ===');
  let showScoreResult = await searchShowScore(show);
  if (showScoreResult && showScoreResult.html) {
    // skipLlm: the LLM tiebreaker was rejecting genuinely correct Show Score
    // pages (see page-validator.js / scrape-show-score-audience.js fix) —
    // keeps the deterministic year-mismatch + short-title-partial-match
    // guards, drops only the flaky LLM step.
    // BRO-9172: a reviewed per-show Show Score alias (exact page + page name)
    // swaps only the compared title; the year and category checks still run.
    const ssTitle = showScoreValidationTitle(show, showScoreResult.url, jsonLdShowName(showScoreResult.html));
    const ssValidation = await validatePageMatchesShow(showScoreResult.html, ssTitle, { targetShow: show, openingYear: show.openingDate ? new Date(show.openingDate).getFullYear() : null, pageType: 'audience-aggregator', skipLlm: true });
    // checkArchiveCategory (BRO-3610), run ALONGSIDE validatePageMatchesShow —
    // see the DTLI site above for why both must pass (BRO-2565 review caught
    // "replace instead of add" as a regression).
    const ssCatCheck = checkArchiveCategory(showScoreResult.html, show, siblingCategoriesByShowId()[showId]);
    if (!ssValidation.valid || !ssCatCheck.ok) {
      console.log(`    ✗ ShowScore page doesn't match "${ssTitle}": ${!ssValidation.valid ? ssValidation.reason : ssCatCheck.reason}`);
      showScoreResult = null;
    }
  }
  if (showScoreResult) {
    health.showScore.found = true;
    let showScoreCount = 0;
    // Production identity (BRO-3556): Show Score keeps ONE page per title and
    // links straight to each outlet's review, so a revival's page can carry a
    // prior production's notice. Same URL-embedded-year gate the gap audit
    // applies to its Show Score discovery (BRO-1412, lib/gap-ingest-policy.js);
    // a blocked link is never pushed into foundReviews, so no file is written.
    const gateShowScore = (reviews, label) => {
      const urlOf = (r) => (r && r[SS_RAW_URL]) || (r && r.url);
      const { kept, blocked } = partitionShowScoreReviews(reviews, show, { urlOf });
      for (const { review, reason } of blocked) {
        console.log(`    ✗ Show Score ${label}: skip ${urlOf(review)} (${reason}: prior production)`);
        logExclusion({ script: 'gather-reviews', showId, file: '-', reason: 'skippedShowScorePriorProduction', details: { url: urlOf(review), gate: reason, path: label } });
      }
      return kept;
    };
    // Extract initial reviews from page (first 8 visible in carousel)
    if (showScoreResult.reviews && showScoreResult.reviews.length > 0) {
      console.log(`    Playwright extracted ${showScoreResult.reviews.length} reviews directly`);
      // Gate on the RAW Show Score link: the mapping below may null the url
      // (urlLooksLikeReview) and would then hide a stale-year link from the gate.
      for (const review of gateShowScore(showScoreResult.reviews, 'carousel')) {
        // Map Playwright review to our format
        // When outlet is missing from Playwright extraction, resolve from URL domain
        let outletId, outletDisplayName;
        if (review.outlet) {
          outletId = slugify(review.outlet);
          outletDisplayName = review.outlet;
        } else {
          ({ outletId, displayName: outletDisplayName } = resolveUnlabelledShowScoreOutlet(review.url));
        }
        showScoreCount++;
        // Convert star rating to originalRating format if available
        let originalRating = null;
        if (review.starRating != null) {
          const scale = review.starMax || 5;
          originalRating = review.starRating > 5
            ? `${review.starRating}/100`
            : `${review.starRating}/${scale}`;
        }
        foundReviews.push({
          showId,
          outlet: outletDisplayName,
          outletId,
          criticName: sanitizeCriticName(review.critic) || 'Unknown',
          url: (show.title && review.url && !urlLooksLikeReview(review.url, show.title)) ? null : review.url,
          publishDate: normalizePublishDate(review.date) || null,
          showScoreExcerpt: review.excerpt || null,
          originalRating,
          source: 'show-score-playwright'
        });
      }
    } else {
      // Fall back to HTML extraction for initial reviews
      const showScoreReviews = gateShowScore(extractShowScoreReviews(showScoreResult.html, showId, show.title), 'page');
      showScoreCount += showScoreReviews.length;
      foundReviews.push(...showScoreReviews);
    }

    // Fetch remaining reviews via Show Score pagination API
    // The initial page only shows 8 critic reviews; the rest are loaded via AJAX
    const paginatedReviews = await fetchShowScorePaginatedReviews(
      showScoreResult.url, showScoreResult.html, showId, show.title
    );
    for (const review of gateShowScore(paginatedReviews, 'pagination')) {
      // Only add if not already found (avoid duplicates from initial extraction)
      if (!foundReviews.some(r => r.url === review.url)) {
        showScoreCount++;
        foundReviews.push(review);
      }
    }

    health.showScore.extracted = showScoreCount;

    // Extract verified star ratings from outlet pages for SS-sourced reviews.
    // SS assigns its own star ratings which are wrong ~11% of the time.
    // Fetching the actual outlet page and running extractScore() gives us the
    // outlet's real rating at gather time, before collect-review-texts.js runs.
    const ssReviews = foundReviews.filter(r =>
      (r.source === 'show-score-playwright' || r.source === 'show-score') && r.url
    );
    if (ssReviews.length > 0) {
      console.log(`\n    --- Extracting verified star ratings from ${ssReviews.length} SS outlet URLs ---`);
      let extracted = 0, skipped = 0, failed = 0;
      for (const review of ssReviews) {
        // Skip if we already have a score from an aggregator for this outlet
        const hasAggregatorScore = foundReviews.some(r =>
          r !== review &&
          normalizeOutlet(r.outlet || r.outletId) === normalizeOutlet(review.outlet || review.outletId) &&
          r.scoreSource
        );
        if (hasAggregatorScore) {
          skipped++;
          continue;
        }
        try {
          const result = await fetchPage(review.url);
          const html = result?.content || (typeof result === 'string' ? result : '');
          if (html && html.length > 500) {
            const outletId = normalizeOutlet(review.outlet || review.outletId);
            const score = extractScore(html, '', outletId);
            if (score && score.normalizedScore != null) {
              const prevRating = review.originalRating || '(none)';
              review.originalRating = score.originalScore || `${Math.round(score.normalizedScore)}/100`;
              review.score = score.normalizedScore;
              review.scoreSource = score.source || 'outlet-page-extraction';
              extracted++;
              console.log(`      ✓ ${outletId}: ${review.originalRating} [${review.scoreSource}] (was SS: ${prevRating})`);
            }
          }
        } catch (e) {
          failed++;
          // Silently fall back to SS star rating
        }
        await sleep(1000); // Rate limit outlet fetches
      }
      console.log(`    Star extraction: ${extracted} verified, ${skipped} had aggregator score, ${failed} failed`);
      if (!health.starExtraction) health.starExtraction = {};
      health.starExtraction.extracted = extracted;
      health.starExtraction.skipped = skipped;
      health.starExtraction.failed = failed;
    }

    // Archive the page
    archiveAggregatorPage('show-score', showId, showScoreResult.url, showScoreResult.html, show);
  }
  await sleep(DELAY_MS);

  // 1c. BroadwayWorld Review Roundups - Compiles all reviews in one article
  console.log('\n  === BroadwayWorld Review Roundups ===');
  // Off-Broadway was blanket-disabled here 2026-02-21 (6d0de3034ed) over
  // wrong-city/wrong-year URL-guess contamination risk. That URL-guessing
  // mechanism (BWW "Priority 4") was itself removed entirely on 2026-04-26
  // (comment below, ~40 lines into searchBWWRoundup) for being slow and
  // redundant — the feared mechanism no longer exists. Discovery is now
  // SERP (already category-aware: searchBWWRoundup passes an off-broadway
  // market keyword, and validateBWWRoundupUrlMatchesShow takes show.category)
  // + homepage scan, and every result runs through validateBWWRoundupGeography
  // + validateBWWRoundupYear + isNotBroadway(allowOffBroadway) before being
  // kept — the exact contamination class this gate was guarding against is
  // now caught downstream. Leaving OB permanently disabled meant a real,
  // findable BWW Off-Broadway Review Roundup (e.g. safe-house-off-broadway-2026,
  // BRO-3247) was silently never even attempted.
  let bwwResult = await searchBWWRoundup(show, year, { openingNight: options.openingNight });
  // Validate page matches target show (prevents cross-show contamination)
  if (bwwResult && bwwResult.html) {
    const validation = await validatePageMatchesShow(bwwResult.html, show.title, { targetShow: show,
      openingYear: show.openingDate ? new Date(show.openingDate).getFullYear() : null,
      pageUrl: bwwResult.url,
    });
    // Hand-listed override, page title one letter off (BWW "CELEBRITY
    // AUTOPBIOGRAPHY"): waive only the word-match miss. Year, category and
    // containing-title layers run first in validatePageMatchesShow, and
    // checkArchiveCategory does its own override rescue with sibling and
    // run-window checks.
    if (bwwResult.fromOverride && !validation.valid
        && /^(short-title partial match|headings .* don't match)/.test(validation.reason || '')) {
      const typo = pageTitleTypoMatch(show.title, bwwResult.html);
      if (typo) {
        console.log(`    ✓ Override roundup accepted despite title typo ("${typo.slugWord}" for "${typo.token}")`);
        Object.assign(validation, { valid: true, reason: 'override + one-typo title' });
      }
    }
    // checkArchiveCategory (BRO-3610), run ALONGSIDE validatePageMatchesShow —
    // see the DTLI site above for why both must pass (BRO-2565 review caught
    // "replace instead of add" as a regression).
    const bwwCatCheck = checkArchiveCategory(bwwResult.html, show, siblingCategoriesByShowId()[showId]);
    if (!validation.valid || !bwwCatCheck.ok) {
      console.log(`    ✗ BWW roundup page doesn't match "${show.title}": ${!validation.valid ? validation.reason : bwwCatCheck.reason}`);
      bwwResult = null;
    }
  }
  if (bwwResult) {
    health.bww.found = true;
    // Check if the roundup article is about a tour/regional/non-Broadway production.
    // BWW roundup article URLs/titles clearly indicate: "National-Tour-of-...", "on-Tour",
    // "at-the-Kennedy-Center", "at-the-Ahmanson" etc. Reject the entire page if so.
    const roundupTitle = (bwwResult.url || '').replace(/-/g, ' ').toLowerCase();
    // A REGIONAL show's roundup is legitimately regional. These checks exist to
    // stop a BROADWAY show absorbing its own out-of-town reviews; applied to a
    // tryout they reject the only roundup that show will ever have. '3 Summers
    // of Lincoln' passed the URL validator ("Found via Google") and was then
    // dropped here for being a La Jolla page — and "please finish the reviews"
    // for exactly that show is the request that started all of this (2026-08-05).
    //
    // isNotBroadway already accepts allowRegional; the caller simply never
    // passed it. Tour rejection is deliberately KEPT for regional shows: a
    // regional production must still never inherit a national-tour roundup.
    const venueMarkersDisqualify = !isRegional &&
        (/\bat the kennedy center\b/.test(roundupTitle) ||
         /\bat the (ahmanson|old globe|la jolla|goodman|steppenwolf|arena stage)\b/.test(roundupTitle));
    // A national tour takes only its own tour roundups; a Broadway show never does (BRO-4262).
    const isTourShow = show.category === 'tour';
    const ukTour = isUkTourVenue(show.venue); // its own roundup says "on tour" (BRO-10023)
    const tourRoundup = isNationalTourRoundupSlug((bwwResult.url || '').split('/article/')[1] || '');
    if (isTourShow ? !tourRoundup : (isNotBroadway(roundupTitle, { allowOffBroadway: isOffBroadway, allowWestEnd: isWestEnd, allowOpera: show.type === 'opera', allowRegional: isRegional }) ||
        (!ukTour && /\bon tour\b/.test(roundupTitle)) || /\bnational tour\b/.test(roundupTitle) ||
        venueMarkersDisqualify)) {
      console.log(`    ✗ Skipping non-Broadway roundup: ${bwwResult.url}`);
    } else {
      let bwwReviews = extractBWWRoundupReviews(bwwResult.html, showId, bwwResult.url, show.title);
      const bwwExpected = countExpectedReviews(bwwResult.html, 'bww');
      // LLM fallback, two triggers:
      //   1. Regex extracted 0 but page has roundup markers — BWW redesign case.
      //   2. Regex extracted < expected (thumb image count) by >=3 — partial
      //      parser miss, e.g. BWW adds a new format variant (Fallen Angels
      //      `uptrans2.png` case class) and the JSON-LD/Method-2 pipeline drops
      //      some critics. Merges LLM-found reviews into the regex baseline.
      if (bwwReviews.length === 0 && hasStructuralMarkers(bwwResult.html, 'bww')) {
        bwwReviews = await llmFallbackExtract(bwwResult.html, {
          aggregator: 'bww', showTitle: show.title, showId,
        });
      } else if (isPartialExtraction(bwwReviews.length, bwwExpected) && hasStructuralMarkers(bwwResult.html, 'bww')) {
        console.log(`    ⚠ BWW partial extraction: regex got ${bwwReviews.length}, thumb-count says ~${bwwExpected} — running LLM for the gap`);
        const llmReviews = await llmFallbackExtract(bwwResult.html, {
          aggregator: 'bww', showTitle: show.title, showId,
        });
        const before = bwwReviews.length;
        bwwReviews = mergeAggregatorReviews(bwwReviews, llmReviews);
        console.log(`    ✓ BWW partial merge: ${before} regex + ${llmReviews.length} LLM → ${bwwReviews.length} after dedup`);
      }
      // The LLM fallback reads the page text and can bring back an entry the
      // JSON-LD pass dropped as another show's review (BRO-4977).
      const bwwForeign = foreignTitleEntriesFromHtml(bwwResult.html, show.title);
      if (bwwForeign.length) bwwReviews = bwwReviews.filter(r => !isForeignTitleReview(r, bwwForeign));
      // Validate geographic accuracy — filter non-local outlets, reject if majority are wrong
      bwwReviews = validateBWWRoundupGeography(bwwReviews, bwwResult.html, showId, isWestEnd);
      // Validate publish year — reject roundups from older productions of the same title
      bwwReviews = validateBWWRoundupYear(bwwReviews, bwwResult.html, show.openingDate || show.previewsStartDate, showId, bwwResult.url, { openEnded: !show.openingDate });
      health.bww.extracted = bwwReviews.length;
      foundReviews.push(...bwwReviews);
      // Archive the page
      archiveAggregatorPage('bww-roundups', showId, bwwResult.url, bwwResult.html, show);
    }
  }
  await sleep(DELAY_MS);

  // Helper: extract publish date from roundup HTML (JSON-LD, meta tags, or <time>)
  // Moved to lib/aggregator-page-production.js (BRO-3121) so the LBO
  // production check and these roundup date reads share one parser.
  const extractRoundupDateFromHtml = require('./lib/aggregator-page-production').extractPageDateFromHtml;

  // 1d. London Box Office Review Roundups (West End only, archive-based)
  console.log('\n  === London Box Office Review Roundups ===');
  if (!isWestEnd) {
    health.lbo.skipped = true;
    console.log(`    [SKIP] LBO roundups are West End only`);
  } else {
    const lboArchivePath = path.join(__dirname, '../data/aggregator-archive/lbo-roundups', `${showId}.html`);
    if (fs.existsSync(lboArchivePath)) {
      const lboHtml = fs.readFileSync(lboArchivePath, 'utf8');
      // Validate the cached archive actually matches this show — past bug
      // wrote roundup HTML for the wrong show under {showId}.html, then this
      // block read it and filed reviews against the wrong show.
      // (Stuart King mis-attribution incident, 2026-04-25.)
      // checkArchiveCategory (BRO-3610) — bare validateRoundupPageTitle had no
      // category/siblingCategories, so a same-title cross-market sibling
      // (e.g. a regional premiere vs. its West End transfer) slipped through.
      const validation = checkArchiveCategory(lboHtml, show, siblingCategoriesByShowId()[showId]);
      if (!validation.ok) {
        console.log(`    ✗ LBO archive page-title mismatch (${validation.reason}): "${(validation.pageTitle || '').substring(0, 60)}" — quarantining`);
        try { fs.renameSync(lboArchivePath, lboArchivePath + '.mismatch'); } catch (e) {}
        health.lbo.skipped = true;
        // Fall through to the rest of the function (other aggregators).
      } else {
      const lboRawReviews = extractReviewsFromLBO(lboHtml, showId);
      const lboRoundupDate = extractRoundupDateFromHtml(lboHtml);
      // BRO-3121: stars from a prior production's roundup must not score here.
      const lboProd = require('./lib/aggregator-page-production').checkAggregatorPageProduction({ html: lboHtml, show, pageDate: lboRoundupDate });
      if (lboProd.outOfRun) {
        console.log(`    ✗ LBO roundup is another production (${lboProd.reason}) — none of its ${lboRawReviews.length} rows used`);
        lboRawReviews.length = 0;
      } else if (!lboProd.corroborated) {
        console.log(`    ⚠️  LBO roundup not corroborated as this production (${lboProd.reason}) — excerpts kept, star scores dropped`);
        for (const r of lboRawReviews) { r.stars = null; r.score = null; }
      }
      health.lbo.found = true;
      console.log(`    ✓ LBO archive found, extracted ${lboRawReviews.length} reviews${lboRoundupDate ? ` (date: ${lboRoundupDate})` : ''}`);

      for (const lboReview of lboRawReviews) {
        foundReviews.push({
          outlet: lboReview.outlet,
          outletId: resolveArchiveRowOutletId({ url: lboReview.url, outletLabel: lboReview.outlet, sourceOutletId: 'london-box-office' }),
          criticName: lboReview.critic,
          url: lboReview.url || '',
          excerpt: lboReview.excerpt || '',
          score: lboReview.score,
          scoreSource: lboReview.score !== null ? 'lbo-star-rating' : undefined,
          source: 'lbo-roundup',
          publishDate: lboRoundupDate || null,
        });
      }
      health.lbo.extracted = lboRawReviews.length;
      } // close validated-archive block
    } else {
      console.log(`    No LBO archive found for ${showId}`);
    }
  }

  // 1e. WE Aggregators (West End only, archive-based — WET, TR, SD, TS)
  // These are populated by the weekly sweep-we-aggregators workflow.
  // For opening nights, archives may not exist yet (roundups take days to publish).
  // But for follow-up gather runs and rebuilds, they provide the best WE review data.
  if (isWestEnd) {
    console.log('\n  === WE Aggregators (archive) ===');
    const archBase = path.join(__dirname, '../data/aggregator-archive');

    // WestEndTheatre.com (WET) — cached API responses
    const wetCache = path.join(archBase, 'westendtheatre', `${showId}.json`);
    if (fs.existsSync(wetCache)) {
      try {
        const cached = JSON.parse(fs.readFileSync(wetCache, 'utf8'));
        // BRO-4858: a row the pre-BRO-4851 parser gave the next outlet's critic
        // and url replays as the fixed parser reads it (no critic, no url).
        const { rows: wetReviews, scrubbed: wetScrubbed } = require('./lib/wet-bleed-audit').scrubArchiveBleeds(cached.reviews || cached.ratings || []);
        if (wetScrubbed.length) console.log(`    WET cache: ${wetScrubbed.length} row(s) had the next outlet's critic/url, replayed without them (BRO-4858)`);
        const wetPostDate = cached.postDate || null;
        // BRO-3564: an archived round-up about another show (the Totoro page
        // held the Peter Pan round-up) must not be replayed onto this show.
        const wetPageCheck = require('./lib/aggregator-page-show-guard').roundupExcerptsAboutShow(wetReviews, show, { pageTitle: cached.wpTitle });
        if (!wetPageCheck.ok) {
          console.log(`    ✗ WET cache skipped, round-up is about another show: ${wetPageCheck.reason}`);
        } else if (wetReviews.length > 0) {
          console.log(`    ✓ WET: ${wetReviews.length} reviews from cache${wetPostDate ? ` (date: ${wetPostDate})` : ''}`);
          for (const r of wetReviews) {
            foundReviews.push({
              outlet: r.outlet, outletId: resolveArchiveRowOutletId({ url: r.url || r.reviewUrl, outletLabel: r.outlet, cachedOutletId: r.outletId, sourceOutletId: 'westendtheatre' }),
              criticName: r.critic || 'Unknown', url: r.url || r.reviewUrl || '',
              excerpt: r.excerpt || '',
              // WET rates shows independently — don't use as outlet's score
              wetStars: r.stars ? `${r.stars}/${r.starsOutOf || 5}` : undefined,
              source: 'westendtheatre', publishDate: normalizePublishDate(r.date || wetPostDate) || null,
            });
          }
        }
      } catch {}
    }

    // theatre.reviews (TR) — cached HTML
    const { extractReviews: extractTR } = require('./scrape-theatre-reviews');
    const trArchive = path.join(archBase, 'theatre-reviews', `${showId}.html`);
    if (fs.existsSync(trArchive)) {
      try {
        const html = fs.readFileSync(trArchive, 'utf8');
        // checkArchiveCategory (BRO-3610) — bare validateRoundupPageTitle had
        // no category/siblingCategories, so a same-title cross-market sibling
        // slipped through.
        const trVal = checkArchiveCategory(html, show, siblingCategoriesByShowId()[showId]);
        if (!trVal.ok) {
          console.log(`    ✗ TR archive page-title mismatch (${trVal.reason}) — quarantining`);
          try { fs.renameSync(trArchive, trArchive + '.mismatch'); } catch (e) {}
          throw new Error('quarantined');
        }
        // BRO-6089: canonical URL belongs to a round-up matched to a different show
        const trClaim = require('./lib/tr-archive-claim').checkTrArchiveClaim(html, showId, require('./lib/tr-archive-claim').loadCoverageClaims());
        if (!trClaim.ok) {
          console.log(`    ✗ TR archive is another production's round-up (${trClaim.reason}) — quarantining`);
          try { fs.renameSync(trArchive, trArchive + '.mismatch'); } catch (e) {}
          throw new Error('quarantined');
        }
        const trReviews = extractTR(html, showId);
        const trRoundupDate = extractRoundupDateFromHtml(html);
        if (trReviews.length > 0) {
          console.log(`    ✓ TR:  ${trReviews.length} reviews from archive${trRoundupDate ? ` (date: ${trRoundupDate})` : ''}`);
          for (const r of trReviews) {
            foundReviews.push({
              outlet: r.outlet, outletId: resolveArchiveRowOutletId({ url: r.url, outletLabel: r.outlet }),
              criticName: r.critic || 'Unknown', url: r.url || '',
              excerpt: r.excerpt || '',
              // TR rates shows independently — don't use as outlet's score
              theatreReviewsStars: r.stars ? `${r.stars}/${r.starsOutOf || 5}` : undefined,
              source: 'theatre-reviews', publishDate: trRoundupDate || null,
            });
          }
        }
      } catch {}
    }

    // Stagedoor (SD) — cached JSON
    const sdArchive = path.join(archBase, 'stagedoor', `${showId}.json`);
    if (fs.existsSync(sdArchive)) {
      try {
        const data = JSON.parse(fs.readFileSync(sdArchive, 'utf8'));
        // BRO-3610: this read previously had ZERO validation — straight from
        // disk to extraction, unlike every other aggregator in this block.
        // Two checks, neither sufficient alone but each catching a different
        // failure mode a restore/manual-copy/stale-write could produce:
        //   1. ourShowId must match the showId this file is keyed under —
        //      scrape-stagedoor-critics.js always writes it (line ~502), so a
        //      file that arrived some other way under the wrong showId is
        //      caught here regardless of its title.
        //   2. data.title must word-match show.title (pageTitleConfirmsShow,
        //      the same predicate validate-archive-productions.js uses for
        //      title-only comparisons — no full HTML page exists here to run
        //      checkArchiveCategory's cross-market-sibling check against, and
        //      that check is scoped to category==='regional' anyway, which
        //      this WE-only branch never is). A missing/empty title fails
        //      CLOSED (quarantined), not open — an untitled archive is exactly
        //      as unverifiable as a mismatched one.
        //   3. (BRO-3615) data.pageTitle, the heading scraped off the fetched
        //      page and persisted on every write path, must also confirm the
        //      show when present. `title` alone is stamped from OUR OWN
        //      show.title on 2 of 3 write paths, so it passes by construction;
        //      archives predating pageTitle fall back to checks 1 and 2.
        const sdIdentityMismatch = isStagedoorArchiveMismatch(data, showId, show.title);
        if (sdIdentityMismatch) {
          console.log(`    ✗ SD archive identity mismatch (title "${data.title}" vs "${show.title}"${data.ourShowId ? `, ourShowId "${data.ourShowId}" vs "${showId}"` : ''}) — quarantining`);
          try { fs.renameSync(sdArchive, sdArchive + '.mismatch'); } catch (e) {}
          throw new Error('quarantined');
        }
        const sdReviews = data.criticReviews || [];
        if (sdReviews.length > 0) {
          console.log(`    ✓ SD:  ${sdReviews.length} reviews from archive`);
          for (const r of sdReviews) {
            foundReviews.push({
              ...buildStagedoorRow(r, { outletId: resolveArchiveRowOutletId({ outletLabel: r.outlet, sourceOutletId: 'stagedoor' }) }),
              publishDate: null,
            });
          }
        }
      } catch {}
    }

    // The Stage (TS) — cached HTML
    const { extractReviews: extractTS } = require('./scrape-thestage-roundups');
    const tsArchive = path.join(archBase, 'thestage-roundups', `${showId}.html`);
    if (fs.existsSync(tsArchive)) {
      try {
        const html = fs.readFileSync(tsArchive, 'utf8');
        // checkArchiveCategory (BRO-3610) — bare validateRoundupPageTitle had
        // no category/siblingCategories, so a same-title cross-market sibling
        // slipped through.
        const tsVal = checkArchiveCategory(html, show, siblingCategoriesByShowId()[showId]);
        if (!tsVal.ok) {
          console.log(`    ✗ TS archive page-title mismatch (${tsVal.reason}) — quarantining`);
          try { fs.renameSync(tsArchive, tsArchive + '.mismatch'); } catch (e) {}
          throw new Error('quarantined');
        }
        const tsReviews = extractTS(html, showId);
        const tsRoundupDate = extractRoundupDateFromHtml(html);
        if (tsReviews.length > 0) {
          console.log(`    ✓ TS:  ${tsReviews.length} reviews from archive${tsRoundupDate ? ` (date: ${tsRoundupDate})` : ''}`);
          for (const r of tsReviews) {
            foundReviews.push({
              outlet: r.outlet, outletId: resolveArchiveRowOutletId({ url: r.url, outletLabel: r.outlet, sourceOutletId: 'thestage' }),
              criticName: r.critic || 'Unknown', url: r.url || '',
              excerpt: r.excerpt || '',
              score: r.stars ? Math.round((r.stars / (r.starsOutOf || 5)) * 100) : null,
              scoreSource: r.stars ? 'thestage-roundup-star-rating' : undefined,
              source: 'thestage-roundup', publishDate: tsRoundupDate || null,
            });
          }
        }
      } catch {}
    }

    const weArchiveTotal = foundReviews.length - (health.lbo.extracted || 0);

    // 1f. WE Aggregators LIVE FETCH (if archives didn't have data)
    // For opening nights: roundups may publish same night or next day.
    // Date-gated: only accept posts published after the show's opening date.
    if (weArchiveTotal === 0) {
      console.log('    No WE archives — trying live fetch...');
      const scrapingBeeKey = process.env.SCRAPINGBEE_API_KEY || '';
      const openingDate = show.openingDate ? new Date(show.openingDate) : null;
      // Date floor: 7 days before opening (roundups sometimes publish early)
      const dateFloor = openingDate ? new Date(openingDate.getTime() - 7 * 86400000).toISOString() : null;
      const { extractStarRatings, extractSectionReviews, extractShowTitle, fetchRenderedPageHtml } = require('./scrape-westendtheatre-roundups');

      // WET live fetch: WP API search with date filter
      try {
        const searchTitle = cleanSearchTitle(show.title);
        let apiUrl = `https://www.westendtheatre.com/wp-json/wp/v2/posts?categories=10&per_page=5&search=${encodeURIComponent(searchTitle)}`;
        if (dateFloor) apiUrl += `&after=${dateFloor}`;

        let posts = null;
        // Try curl first, shared fetchJSON() chain fallback
        try {
          const { execFileSync } = require('child_process');
          const raw = execFileSync('curl', ['-s', '-L', apiUrl, '-H', 'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', '-H', 'Accept: application/json', '--compressed'], { timeout: 15000, encoding: 'utf8' });
          posts = JSON.parse(raw);
        } catch {}
        if (!posts) {
          // fetchJSON() owns the provider tiers + spend ledger (BRO-32).
          try {
            posts = await fetchJSON(apiUrl, { headers: { Accept: 'application/json' } });
          } catch {}
        }

        if (posts && Array.isArray(posts)) {
          for (const post of posts.slice(0, 3)) {
            const wpTitle = (post.title?.rendered || '').replace(/&#8217;/g, "'").replace(/&#8211;/g, '\u2013').replace(/&amp;/g, '&').replace(/<[^>]+>/g, '');
            // Validate the WP post title actually matches our show. Shared with
            // the opening-night poller (wet-roundup-discover.js): whole-word,
            // phrase-required for short titles. The old inline substring check
            // matched "Man to Man" to the Fences roundup via "performance".
            const { wetPostTitleMatchesShow } = require('./lib/wet-roundup-discover');
            if (!wetPostTitleMatchesShow(wpTitle, searchTitle)) {
              console.log(`    ✗ WET title mismatch: "${wpTitle.slice(0, 60)}" doesn't match "${searchTitle}"`);
              continue;
            }

            const htmlContent = post.content?.rendered || '';
            let reviews = extractStarRatings(htmlContent).map(r => ({
              outlet: r.outlet, outletId: normalizeOutlet(r.outlet),
              criticName: r.critic || 'Unknown', url: post.link || '',
              excerpt: r.excerpt || '', stars: r.stars, starsOutOf: 5,
            }));
            if (reviews.length === 0 && post.link) {
              const pageHtml = await fetchRenderedPageHtml(post.link);
              if (pageHtml) {
                reviews = extractSectionReviews(pageHtml).map(r => ({
                  outlet: r.outlet, outletId: normalizeOutlet(r.outlet),
                  criticName: r.critic || 'Unknown', url: r.reviewUrl || post.link || '',
                  excerpt: r.excerpt || '', stars: r.stars, starsOutOf: 5,
                }));
              }
            }
            const wetPageCheck = reviews.length > 0
              ? require('./lib/aggregator-page-show-guard').roundupExcerptsAboutShow(reviews, show, { pageTitle: wpTitle })
              : { ok: true };
            if (!wetPageCheck.ok) {
              // BRO-3564: round-up about another show; never write or cache it.
              console.log(`    ✗ WET round-up is about another show: ${wetPageCheck.reason}`);
              continue;
            }
            if (reviews.length > 0) {
              console.log(`    ✓ WET live: ${reviews.length} reviews`);
              for (const r of reviews) {
                foundReviews.push({
                  outlet: r.outlet, outletId: r.outletId,
                  criticName: r.criticName, url: r.url,
                  excerpt: r.excerpt,
                  // WET rates shows independently — don't use as outlet's score
                  wetStars: r.stars ? `${r.stars}/${r.starsOutOf || 5}` : undefined,
                  source: 'westendtheatre', publishDate: post.date || null,
                });
              }
              // Cache for future runs
              const wetArchDir = path.join(archBase, 'westendtheatre');
              if (!fs.existsSync(wetArchDir)) fs.mkdirSync(wetArchDir, { recursive: true });
              fs.writeFileSync(path.join(wetArchDir, `${showId}.json`),
                JSON.stringify({ wpTitle, reviews: reviews.map(r => ({ ...r, source: 'westendtheatre' })), fetchedAt: new Date().toISOString().slice(0, 10) }, null, 2) + '\n');
              break;
            }
          }
        }
      } catch (err) {
        console.log(`    WET live fetch error: ${(err.message || '').substring(0, 60)}`);
      }

      // TR live fetch: also WordPress — same WP API pattern
      try {
        const searchTitle = cleanSearchTitle(show.title);
        let apiUrl = `https://theatre.reviews/wp-json/wp/v2/posts?per_page=5&search=${encodeURIComponent(searchTitle)}`;
        if (dateFloor) apiUrl += `&after=${dateFloor}`;

        // theatre.reviews blocks API with CleanTalk — try nodeFetch on homepage link instead
        const trHttp = require('https');
        const homepageHtml = await new Promise(r => {
          trHttp.get('https://theatre.reviews/', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', Accept: 'text/html' },
          }, res => { if (res.statusCode !== 200) { r(null); return; } let d = ''; res.on('data', c => d += c); res.on('end', () => r(d)); }).on('error', () => r(null)).setTimeout(30000, function () { this.destroy(new Error('timeout')); }); // BRO-5261
        });

        // BRO-4431: the homepage only lists the latest ~10 posts, so a
        // roundup that scrolled off (Golden Boy, Cleansed) was never found.
        // The WP search API answers plain requests (verified 2026-09-30);
        // try it first and fall back to the homepage scan.
        let roundupUrl = null;
        try {
          const apiPosts = await new Promise(r => {
            const apiReq = trHttp.get(apiUrl, {
              headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', Accept: 'application/json' },
              timeout: 15000,
            }, res => { if (res.statusCode !== 200) { res.resume(); r(null); return; } let d = ''; res.on('data', c => d += c); res.on('end', () => { try { r(JSON.parse(d)); } catch { r(null); } }); });
            apiReq.on('error', () => r(null));
            apiReq.on('timeout', () => { apiReq.destroy(); r(null); });
          });
          const { pickTheatreReviewsRoundup } = require('./lib/theatre-reviews-discovery');
          // Only with a date floor (the API query's `after=`): without one a
          // revival title can pick an older production's round-up.
          if (dateFloor) roundupUrl = pickTheatreReviewsRoundup(apiPosts, searchTitle);
        } catch {}

        if (!roundupUrl && homepageHtml) {
          const cheerio = require('cheerio');
          const $ = cheerio.load(homepageHtml);
          // BRO-4828: every title word must match, not the first 8 characters.
          const anchors = [];
          $('a[href*="/reviews-roundup/"]').each((_, el) => anchors.push({ href: $(el).attr('href'), text: $(el).text() }));
          roundupUrl = require('./lib/theatre-reviews-discovery').pickTheatreReviewsRoundupFromAnchors(anchors, searchTitle);
        }

        {
          if (roundupUrl) {
            const { extractReviews: extractTR } = require('./scrape-theatre-reviews');
            const trPageHtml = await new Promise(r => {
              trHttp.get(roundupUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
              }, res => { if (res.statusCode !== 200) { r(null); return; } let d = ''; res.on('data', c => d += c); res.on('end', () => r(d)); }).on('error', () => r(null)).setTimeout(30000, function () { this.destroy(new Error('timeout')); }); // BRO-5261
            });

            // BRO-6968: the same page checks the archive read applies (above) and the
            // poller's write applies. Without them a live fetch of another show's
            // round-up ("Into The Woods at The Bridge" for The Bridge) fed its outlets in
            // as found reviews and re-wrote the archive the read path had quarantined.
            let trLiveOk = !!trPageHtml;
            if (trPageHtml) {
              const trLiveVal = checkArchiveCategory(trPageHtml, show, siblingCategoriesByShowId()[showId]);
              const trClaimLib = require('./lib/tr-archive-claim');
              const trLiveClaim = trLiveVal.ok ? trClaimLib.checkTrArchiveClaim(trPageHtml, showId, trClaimLib.loadCoverageClaims()) : { ok: true };
              if (!trLiveVal.ok) { console.log(`    ✗ TR live page-title mismatch (${trLiveVal.reason}) — not using`); trLiveOk = false; }
              else if (!trLiveClaim.ok) { console.log(`    ✗ TR live page is another production's round-up (${trLiveClaim.reason}) — not using`); trLiveOk = false; }
            }
            if (trLiveOk) {
              const trReviews = extractTR(trPageHtml, showId);
              const trLiveDate = extractRoundupDateFromHtml(trPageHtml);
              if (trReviews.length > 0) {
                console.log(`    ✓ TR live: ${trReviews.length} reviews${trLiveDate ? ` (date: ${trLiveDate})` : ''}`);
                for (const r of trReviews) {
                  foundReviews.push({
                    outlet: r.outlet, outletId: normalizeOutlet(r.outlet),
                    criticName: r.critic || 'Unknown', url: r.url || '',
                    excerpt: r.excerpt || '',
                    // TR rates shows independently — don't use as outlet's score
                    theatreReviewsStars: r.stars ? `${r.stars}/${r.starsOutOf || 5}` : undefined,
                    source: 'theatre-reviews', publishDate: trLiveDate || null,
                  });
                }
                // Cache
                const trArchDir = path.join(archBase, 'theatre-reviews');
                if (!fs.existsSync(trArchDir)) fs.mkdirSync(trArchDir, { recursive: true });
                fs.writeFileSync(path.join(trArchDir, `${showId}.html`), trPageHtml);
              }
            }
          }
        }
      } catch (err) {
        console.log(`    TR live fetch error: ${(err.message || '').substring(0, 60)}`);
      }

      // TS live fetch: SERP to discover URL + BB with cookie auth (no login session)
      const bbApiKey = process.env.BROWSERBASE_API_KEY;
      const bbProjectId = process.env.BROWSERBASE_PROJECT_ID;
      const { loadCookiesForDomain: loadStageCookies } = require('./lib/cookie-loader');
      const stageCookies = loadStageCookies('thestage.co.uk');
      if (bbApiKey && bbProjectId && stageCookies) {
        try {
          // SERP to find the roundup URL (shared provider chain: BD first → SB fallback)
          const serpResults = await serpQuery(
            `site:thestage.co.uk/review-round-ups "${show.title}" review round-up`,
            { scrapingBeeKey, nbResults: 3 }
          ).catch(() => null);

          // Every title token must appear in the URL slug. This replaced a
          // `url.includes(title.substring(0, 6))` test, which never matched a
          // title with a space in its first 6 chars ("man to", "the li") and
          // let a one-word title ("hamlet") take any production's round-up:
          // the same substring class that put Fences on Man to Man via WET.
          const { titleTokens: _tsTitleTokens, urlSlugTokens: _tsSlugTokens } = require('./lib/show-match-verifier');
          // Main title only (The Stage drops subtitles like ": A New Musical"),
          // and a possessive slug token ("cuckoos") still counts.
          const _tsTokens = _tsTitleTokens(String(show.title).split(/\s*[:–—]\s+/)[0]);
          let tsUrl = null;
          if (serpResults && _tsTokens.length) {
            for (const r of serpResults) {
              const slug = r.url ? _tsSlugTokens(r.url) : [];
              if (r.url && r.url.includes('review-round-up')
                  && _tsTokens.every((t) => slug.includes(t) || slug.includes(`${t}s`))) {
                tsUrl = r.url;
                break;
              }
            }
          }

          if (tsUrl) {
            // BB session with cookie injection (no login — avoids session limit)
            const { chromium } = require('playwright');
            const { createBbSession } = require('./lib/browserbase-session');
            const tsSession = await createBbSession({
              apiKey: bbApiKey,
              projectId: bbProjectId,
              caller: 'gather-reviews.js:the-stage',
              purpose: 'The Stage cookie-auth live fetch',
              host: 'thestage.co.uk',
              category: 'discovery',
              body: { keepAlive: true, timeout: 300, browserSettings: { solveCaptchas: true } },
            });

            const tsBrowser = await chromium.connectOverCDP(tsSession.connectUrl);
            try {
              const tsCtx = tsBrowser.contexts()[0] || await tsBrowser.newContext();
              const tsPage = tsCtx.pages()[0] || await tsCtx.newPage();

              // Inject cookies instead of logging in (avoids creating new sessions)
              const pwCookies = stageCookies.map(c => ({
                name: c.name, value: c.value,
                domain: c.domain || '.thestage.co.uk',
                path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly,
                ...(c.sameSite ? { sameSite: c.sameSite } : {}),
              }));
              await tsCtx.addCookies(pwCookies);

              // Fetch the roundup page directly (no login needed)
              await tsPage.goto(tsUrl, { waitUntil: 'networkidle', timeout: 30000 });
              await tsPage.waitForTimeout(2000);
              // BRO-10119: an account page (reader's name in <title>) is never read or archived.
              const tsHtml = require('./lib/archive-first').refuseStageAccountHtml(tsUrl, await tsPage.content());

              // Same cross-show / cross-production guard theatre.reviews uses
              // (tr-roundup-discover.js): slug, page title and year.
              const { verifyAggregatorUrl: _tsVerify } = require('./lib/show-match-verifier');
              const tsCheck = tsHtml ? _tsVerify({ url: tsUrl, html: tsHtml, show, openingDate: show.openingDate }) : null;
              // BRO-9865: the same page guard the archive read (above) and
              // scrape-thestage-roundups.js apply, INCLUDING the Stage page-date vs run
              // window check. Without it a live fetch of an earlier production's round-up
              // (2021 Lloyd Webber Cinderella for the 2026 Palladium panto) fed its outlets
              // in as found reviews and was written to the archive, tripping
              // corpus-drift:aggregator-archive-integrity.
              const tsLiveVal = tsHtml ? checkArchiveCategory(tsHtml, show, siblingCategoriesByShowId()[showId]) : { ok: true };
              if (tsCheck && !tsCheck.isValid) {
                console.log(`    ✗ TS ${tsUrl} rejected: ${tsCheck.rejectReason} (cross-show guard)`);
              } else if (!tsLiveVal.ok) {
                console.log(`    ✗ TS live page rejected (${tsLiveVal.reason}) — not using, not archiving`);
              } else if (tsHtml && tsHtml.length > 5000) {
                const { extractReviews: extractTS } = require('./scrape-thestage-roundups');
                const tsReviews = extractTS(tsHtml, showId);
                const tsLiveDate = extractRoundupDateFromHtml(tsHtml);
                if (tsReviews.length > 0) {
                  console.log(`    ✓ TS live: ${tsReviews.length} reviews${tsLiveDate ? ` (date: ${tsLiveDate})` : ''}`);
                  for (const r of tsReviews) {
                    foundReviews.push({
                      outlet: r.outlet, outletId: normalizeOutlet(r.outlet),
                      criticName: r.critic || 'Unknown', url: r.url || '',
                      excerpt: r.excerpt || '',
                      score: r.stars ? Math.round((r.stars / (r.starsOutOf || 5)) * 100) : null,
                      scoreSource: r.stars ? 'thestage-roundup-star-rating' : undefined,
                      source: 'thestage-roundup', publishDate: tsLiveDate || null,
                    });
                  }
                  // Cache
                  const tsArchDir = path.join(archBase, 'thestage-roundups');
                  if (!fs.existsSync(tsArchDir)) fs.mkdirSync(tsArchDir, { recursive: true });
                  fs.writeFileSync(path.join(tsArchDir, `${showId}.html`), tsHtml);
                }
              }
            } finally {
              await tsBrowser.close().catch(() => {});
            }
          }
        } catch (err) {
          console.log(`    TS live fetch error: ${(err.message || '').substring(0, 60)}`);
        }
      }

      // SD: archive-only (Cloudflare + need Stagedoor ID — not feasible for live fetch)
    }

    const weTotal = foundReviews.length - (health.lbo.extracted || 0);
    if (weTotal > 0) console.log(`    WE aggregators total: ${weTotal} reviews`);
    else console.log('    No WE aggregator data found');
  }

  // STEP 1b: Retry SERP for reviews flagged with wrongUrl
  // These reviews got bad URLs during opening-night discovery and have no automated recovery path.
  // Re-SERP them now with targeted per-outlet queries using the review's own metadata.
  {
    const scrapingBeeKey = process.env.SCRAPINGBEE_API_KEY || '';
    const brightDataKey = process.env.BRIGHTDATA_TOKEN || '';
    const showDir = path.join(REVIEW_TEXTS_DIR, showId);

    if (aggregatorsOnly || (!scrapingBeeKey && !brightDataKey)) {
      health.wrongUrlRetry.skipped = true;
    } else if (fs.existsSync(showDir)) {
      const reviewFiles = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
      const wrongUrlFiles = [];

      for (const file of reviewFiles) {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
          if (data.wrongUrl === true && !data.wrongShow && !data.wrongProduction && !data.duplicateOf) {
            wrongUrlFiles.push({ file, data });
          }
        } catch {}
      }

      health.wrongUrlRetry.found = wrongUrlFiles.length;

      if (wrongUrlFiles.length > 0) {
        const WRONG_URL_BUDGET = 20;
        console.log(`\n[1b/4] Retrying SERP for ${wrongUrlFiles.length} wrongUrl reviews (budget: ${WRONG_URL_BUDGET})...`);

        for (const { file, data } of wrongUrlFiles) {
          if (health.wrongUrlRetry.retried >= WRONG_URL_BUDGET) {
            console.log(`  ⚠ wrongUrl retry budget exhausted (${WRONG_URL_BUDGET})`);
            break;
          }

          // audit-only: retry uses the persisted review identity, not an archive-row identity
          const outletId = data.outletId || normalizeOutlet(data.outlet);
          const outletName = data.outlet || outletId;
          process.stdout.write(`  ${outletName} (${file})... `);

          // Build review object for discoverCorrectUrl with critic name for better targeting.
          // Merge in file state (incompleteReason, serpRetryCount, serpRetryAfter,
          // serpDiscoveryAbandoned, filePath) so the lifecycle gate has what it needs.
          const reviewObj = {
            ...data,
            showId,
            outletId,
            outlet: outletName,
            criticName: (data.criticName && data.criticName !== 'Unknown') ? data.criticName : 'Unknown',
            source: 'wrongUrl-retry',
            url: data.url || '', // pass current (bad) URL so SERP skips it
            filePath: path.join(showDir, file),
          };

          // Lifecycle SERP retry gate (defense-in-depth). The wrongUrl filter at
          // line 3489 currently excludes wrongShow/wrongProduction, so gated files
          // (incompleteReason='wrong_content') can't reach here today — but if that
          // filter relaxes, this gate prevents the pathology from recurring here.
          const gate = shouldRetryUrlDiscovery(show, reviewObj);
          if (!gate.shouldRetry) {
            console.log(`✗ gated: ${gate.reason}`);
            if (gate.updates) {
              try {
                Object.assign(data, gate.updates);
                fs.writeFileSync(path.join(showDir, file), JSON.stringify(data, null, 2) + '\n');
              } catch (e) { /* non-fatal */ }
            }
            continue;
          }

          health.wrongUrlRetry.retried++;
          const result = await discoverCorrectUrl(reviewObj, scrapingBeeKey, {
            brightDataKey,
            log: (msg) => process.stdout.write(msg.replace(/^\s+/, '  ') + '\n'),
            forceHistorical: options.historical,
          });

          // Advance SERP attempt state even on failure so perpetually-null responses
          // progress toward abandonment instead of retrying forever.
          try {
            const attemptUpdates = recordSerpAttempt(show, reviewObj);
            if (Object.keys(attemptUpdates).length > 0) {
              Object.assign(data, attemptUpdates);
              fs.writeFileSync(path.join(showDir, file), JSON.stringify(data, null, 2) + '\n');
            }
          } catch (e) { /* non-fatal */ }

          // BRO-3781: this raw write bypasses safeWriteReview's url-downgrade
          // guard, so check here too: a SERP hit dated outside the run is a
          // prior production of a revived title, not this review.
          const _serpRegression = result && result !== '__SERP_UNAVAILABLE__'
            ? require('./lib/url-downgrade-guard').isUrlSwapRegression({ newUrl: result, show, outletId })
            : { regression: false };
          // BRO-5858: same raw-write gap for sibling ownership. A SERP hit a
          // sibling file already holds is that file's review, never this slot's.
          const _serpOwner = result && result !== '__SERP_UNAVAILABLE__' && !_serpRegression.regression
            ? require('./lib/review-slot-guards').urlHeldBySibling({ showDir, url: result, selfFilename: file })
            : null;
          if (_serpRegression.regression) {
            console.log(`✗ refused ${result}: ${_serpRegression.reason}`);
          } else if (_serpOwner) {
            console.log(`✗ refused ${result}: already ${_serpOwner.filename}'s url (${_serpOwner.criticName})`);
          } else if (result && result !== '__SERP_UNAVAILABLE__' && result !== data.url) {
            console.log(`✓ Found: ${result}`);
            // Update the review file in-place
            const filePath = path.join(showDir, file);
            data.urlCorrectedFrom = data.url;
            data.urlCorrectedReason = 'wrongUrl SERP retry via gather-reviews';
            data.url = result;
            data.urlDiscoveredAt = new Date().toISOString();
            data.urlDiscoveryMethod = 'wrongUrl-serp-retry';
            delete data.wrongUrl;
            delete data.wrongUrlReason;
            // Clear stale content from wrong URL so collect-review-texts refetches
            if (data.wrongFullText) {
              delete data.wrongFullText;
            }
            data.needsRefetch = true;
            fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
            health.wrongUrlRetry.fixed++;
            reviewFilesTouched++;
          } else {
            console.log('✗');
          }

          await sleep(DELAY_MS);
        }

        console.log(`  wrongUrl retries: ${health.wrongUrlRetry.fixed}/${health.wrongUrlRetry.retried} fixed`);
      }
    }
  }

  // Outlets that already have a scored/kept review FILE on disk from a prior run —
  // not just this run's in-memory foundReviews — so a second/third sweep on a show
  // with existing reviews doesn't re-query site-search/SERP for outlets it already
  // has real files for (#785). Shared between STEP 1c and STEP 2 below.
  const diskFoundOutletIds = getFoundOutletIds(showId, { show, market: isWestEnd ? 'west-end' : 'broadway' });
  const flaggedOnlyOutletIds = getFlaggedOnlyOutletIds(showId, { show, market: isWestEnd ? 'west-end' : 'broadway' }); // BRO-7293

  // STEP 1c: Direct Site Search (Telegraph, Variety, The Stage, Independent, Parterre, etc.)
  // Outlet-native search answers instantly (no Google indexing lag) and costs nothing for
  // SSR endpoints. This was previously wired only into opening-night-poller.js — the
  // scheduled/backfill sweep here silently skipped every SITE_SEARCH_ENDPOINTS outlet (#767).
  if (aggregatorsOnly) {
    health.siteSearch.skipped = true;
    console.log(`\n[1c/4] SKIPPED Site Search (--aggregators-only mode)`);
  } else {
    const market = isWestEnd ? 'west-end' : 'broadway';
    const alreadyFoundIds = new Set([
      ...diskFoundOutletIds,
      ...foundReviews.filter(r => claimsOutletCoverage(r, flaggedOnlyOutletIds)).map(r => (r.outletId || '').toLowerCase()),
    ]);
    const knownUrlsSoFar = new Set(foundReviews.map(r => r.url).filter(Boolean));
    const scrapingBeeKey = process.env.SCRAPINGBEE_API_KEY || '';

    // Two-phase, mirroring opening-night-poller.js: free SSR outlets fire first;
    // paid JS-rendered outlets fire only for outlets STILL missing after the SSR
    // pass. Firing everything in one flat batch (the original version of this step)
    // let sibling endpoints for the same outlet — e.g. free 'telegraph' (SSR) and
    // formerly-paid 'telegraph-search' (JS, disabled BRO-6898) — both burn a call even when the free one had
    // already found the review, and spent ScrapingBee budget with no cap (ship-check
    // finding, #767).
    const ssrIds = selectApplicableSiteSearchOutlets(market, show, alreadyFoundIds, false);
    let siteSearchResults = [];
    try {
      if (ssrIds.length > 0) {
        console.log(`\n[1c/4] Site Search (SSR): ${ssrIds.length} outlet(s) — ${ssrIds.join(', ')}`);
        siteSearchResults = await searchOutletSites(show.title, ssrIds, {
          knownUrls: knownUrlsSoFar,
          verbose: true,
          skipJs: true,
          market,
          openingDate: show.openingDate || null,
          show,
        });
        for (const r of siteSearchResults) { if (r.url) knownUrlsSoFar.add(r.url); }
      } else {
        console.log('\n[1c/4] Site Search (SSR)... no applicable outlets missing');
      }

      const foundAfterSsr = new Set(alreadyFoundIds);
      for (const r of siteSearchResults) { if (r.outletId) foundAfterSsr.add(r.outletId.toLowerCase()); }
      const jsIds = (scrapingBeeKey || jsSiteSearchAvailable())
        ? selectApplicableSiteSearchOutlets(market, show, foundAfterSsr, true)
            .filter(id => SITE_SEARCH_ENDPOINTS[id].requiresJs)
        : [];

      let jsResults = [];
      if (jsIds.length > 0) {
        console.log(`  Site Search (JS, still missing): ${jsIds.length} outlet(s) — ${jsIds.join(', ')}`);
        jsResults = await searchOutletSites(show.title, jsIds, {
          knownUrls: knownUrlsSoFar,
          verbose: true,
          skipJs: false,
          market,
          openingDate: show.openingDate || null,
          show,
        });
        siteSearchResults.push(...jsResults);
      }

      health.siteSearch.searched = ssrIds.length + jsIds.length;
      health.siteSearch.hits = siteSearchResults.length;

      for (const result of siteSearchResults) {
        // Site search is a second, structurally-separate discovery path (outlet-native
        // search, not Google) — it got none of STEP 2's wrong-production filtering.
        // Apply the same opening-night guard here so a revival/transfer can't absorb
        // an undeclared earlier production's review through this path instead (BRO-736).
        if (options.openingNight && isSerpUrlWrongProductionForOpeningNight(result.url, show)) {
          console.log(`  ✗ rejected — embedded URL year doesn't match opening year ${year} (opening-night guard, BRO-736): ${result.url}`);
          health.rejections.wrongProduction++;
          continue;
        }
        const outletMeta = outlets.find(o => o.id.toLowerCase() === (result.outletId || '').toLowerCase());
        foundReviews.push({
          showId,
          outletId: result.outletId,
          outlet: result.outlet || (outletMeta && outletMeta.name) || result.outletId,
          criticName: defaultCriticForOutlet(outletMeta),
          url: result.url,
          publishDate: result.publishDate || null,
          dateSource: result.dateSource || null,
          source: 'site-search',
        });
      }
      console.log(`  [Site Search Total] ${siteSearchResults.length} review(s) found`);
    } catch (err) {
      console.log(`  Site search error: ${err.message}`);
    }
  }

  // STEP 1d: 1 Minute Critic direct RSS (US markets only)
  // Mirrors opening-night-poller.js Layer 2b. Free, per-show, runs
  // regardless of --aggregators-only (RSS fetch, not paid SERP). Skips WE
  // markets because omc-discovery is region=us and its 80% word-overlap
  // matcher would misattribute a Broadway 1MC review to a shared-title WE
  // transfer (Cats, Chicago, Fallen Angels).
  if (isWestEnd) {
    console.log(`\n[1d/4] SKIPPED 1 Minute Critic RSS (US-only outlet; show is west-end)`);
  } else {
    try {
      const knownUrlsForOmc = new Set(foundReviews.map(r => r.url).filter(Boolean));
      const omcResults = await discoverOMCReviews(showId, show, undefined, { verbose: true });
      let added = 0;
      for (const r of omcResults) {
        if (!r.url || knownUrlsForOmc.has(r.url)) continue;
        knownUrlsForOmc.add(r.url);
        foundReviews.push({
          showId,
          outletId: r.outletId,
          outlet: r.outlet || OMC_OUTLET_NAME,
          criticName: r.criticName || 'Unknown',
          url: r.url,
          source: 'omc-discovery',
        });
        added++;
      }
      console.log(`\n[1d/4] ${OMC_OUTLET_NAME} RSS: ${added} new review(s)${omcResults.length > added ? ` (${omcResults.length - added} already known)` : ''}`);
    } catch (err) {
      console.log(`  OMC error: ${err.message}`);
    }
  }

  // Opening-night dispatches also poll Google News, whose article index can
  // precede the outlet's own listing by hours. The helper bounds the window.
  if (options.openingNight) {
    const knownNewsUrls = new Set(foundReviews.map(r => r.url).filter(Boolean));
    const showDir = path.join(REVIEW_TEXTS_DIR, showId);
    if (fs.existsSync(showDir)) {
      for (const file of fs.readdirSync(showDir).filter(f => f.endsWith('.json'))) {
        try {
          const review = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
          if (review.url) knownNewsUrls.add(review.url);
          if (review.reviewUrl) knownNewsUrls.add(review.reviewUrl);
        } catch { /* ignore unreadable records */ }
      }
    }
    foundReviews.push(...await discoverGoogleNewsReviews(show, { knownUrls: knownNewsUrls, verbose: true }));
  }

  // STEP 2: Search outlets via Google SERP (ScrapingBee / Bright Data)
  if (aggregatorsOnly) {
    health.serp.skipped = true;
    console.log(`\n[2/4] SKIPPED SERP search (--aggregators-only mode)`);
  } else {
    const scrapingBeeKey = process.env.SCRAPINGBEE_API_KEY || '';
    const brightDataKey = process.env.BRIGHTDATA_TOKEN || '';

    if (!scrapingBeeKey && !brightDataKey) {
      health.serp.skipped = true;
      console.log(`\n[2/4] SKIPPED SERP search (no SCRAPINGBEE_API_KEY or BRIGHTDATA_TOKEN)`);
    } else {
      // Build set of outlets already found by aggregators to skip.
      // Only count an outlet as "found" if the URL actually matches the outlet's expected domain.
      // Aggregators sometimes misattribute URLs (e.g. labeling a NYSR URL as "WSJ"), and trusting
      // that misattribution suppresses SERP re-discovery of the real outlet's review.
      const outletDomainMap = new Map(outlets.map(o => [o.id.toLowerCase(), (o.domain || '').toLowerCase()]));
      const foundOutletIds = new Set([
        // Outlets already on disk from a prior run (#785) — these were already
        // vetted (wrongProduction/wrongShow/not_a_review excluded) by getFoundOutletIds.
        ...diskFoundOutletIds,
        ...foundReviews
          .filter(r => claimsOutletCoverage(r, flaggedOnlyOutletIds))
          .filter(r => {
            const oid = (r.outletId || '').toLowerCase();
            const expectedDomain = outletDomainMap.get(oid);
            if (!expectedDomain || !r.url) return true; // no domain to validate against — keep
            try {
              const urlHost = new URL(r.url).hostname.toLowerCase().replace(/^www\./, '');
              const exp = expectedDomain.replace(/^www\./, '');
              const matches = urlHost === exp || urlHost.endsWith('.' + exp);
              if (!matches) {
                console.log(`  ⚠ Aggregator outlet/URL mismatch: ${oid} URL ${urlHost} ≠ expected ${exp} — will re-search via SERP`);
              }
              return matches;
            } catch { return true; }
          })
          .map(r => (r.outletId || '').toLowerCase()),
      ]);

      // Tier 1 first, then Tier 2, then Tier 3 — filtered by market
      const domainMarketMap = getDomainMarketMap();
      const allOutlets = outlets
        .filter(outlet => {
          if (domainMarketMap.size === 0) return true; // no registry = no filter
          const domain = (outlet.domain || '').toLowerCase();
          const marketInfo = domainMarketMap.get(domain);
          if (!marketInfo) return true;            // unknown outlet → keep (safe default)
          if (marketInfo.isDualMarket) return true; // dual-market → always search
          if (isWestEnd) return marketInfo.region === 'london';
          return marketInfo.region !== 'london';    // BW/OB: exclude london-only
        })
        .sort((a, b) => a.tier - b.tier);

      if (isWestEnd || isOffBroadway) {
        console.log(`  Market filter: ${outlets.length} total → ${allOutlets.length} outlets for ${show.category}`);
      }

      const SERP_BUDGET = 150;
      let serpCallCount = 0;
      // BRO-6490: pruned outlets take a budget slot without a call, so the
      // searched set stays a subset of the unpruned run's and serpCallCount
      // still means real calls (health telemetry reads it).
      let prunedSlots = 0;
      const prunedOutletIds = [];
      const _pruneCounts = _backfillOutletPoolCounts();
      const _prunePool = _backfillYield.marketPoolForCategory(show.category);
      const _pruneMin = _backfillYield.resolveMinReviews();
      // Once both SERP providers are unavailable, every subsequent call will
      // fail the same way. Short-circuit the entire SERP phase instead of
      // burning 50+ outlets × 6 critics of wasted budget + DELAY_MS sleeps.
      let serpUnavailable = false;
      // BRO-6492: abort only after 3 outlets in a row fail on every provider.
      const _serpStrikes = createSerpUnavailableStrikes();

      console.log(`\n[2/4] Searching ${allOutlets.length} outlets via SERP (budget: ${SERP_BUDGET})...`);

      for (const outlet of allOutlets) {
        if (serpUnavailable) break;
        if (serpCallCount + prunedSlots >= SERP_BUDGET) {
          console.log(`  ⚠ SERP budget exhausted (${SERP_BUDGET} slots: ${serpCallCount} calls${prunedSlots ? ` + ${prunedSlots} pruned` : ''})`);
          break;
        }

        const outletIdLower = outlet.id.toLowerCase();
        const criticList = Array.isArray(outlet.critics) ? outlet.critics : [];
        const isMultiCriticOutlet = _shouldQueryPerCritic(outletIdLower, criticList);

        if (isMultiCriticOutlet) {
          // Per-critic SERP queries: each named critic gets their own search so the
          // non-primary critic isn't silently swallowed by Google's top-result bias.
          // Aggregators may have already found 1 critic; compute which critics are
          // still uncovered and only query those (blanket-skip on foundOutletIds
          // would defeat the purpose of per-critic routing).
          const foundForOutlet = foundReviews.filter(r => claimsOutletCoverage(r, flaggedOnlyOutletIds)).filter(r => (r.outletId || '').toLowerCase() === outletIdLower);
          const criticsToQuery = _remainingCritics(criticList, foundForOutlet);
          const aggregatorCovered = foundForOutlet.length > 0;

          if (criticsToQuery.length === 0) {
            console.log(`  ${outlet.name}... ⟳ all ${criticList.length} critics already covered`);
            continue;
          }

          const coverageSuffix = aggregatorCovered
            ? `, ${criticList.length - criticsToQuery.length}/${criticList.length} already via aggregator`
            : '';
          console.log(`  ${outlet.name} (multi-critic: ${criticsToQuery.length} critics to query${coverageSuffix})...`);
          const seenUrlsForOutlet = new Set(
            foundForOutlet.map(r => _normalizeUrlForDedup(r.url)).filter(Boolean)
          );
          let outletHits = 0;
          let outletUnavailable = false;
          for (const critic of criticsToQuery) {
            if (serpCallCount + prunedSlots >= SERP_BUDGET) {
              console.log(`    ⚠ SERP budget exhausted mid-outlet`);
              break;
            }
            process.stdout.write(`    ↳ ${critic}... `);
            serpCallCount++;
            const result = await searchForReviewViaSERP(showId, outlet, scrapingBeeKey, brightDataKey, {
              historical: options.historical,
              criticName: critic,
              openingNight: options.openingNight,
            });
            if (result && result.unavailable) {
              // BRO-6534: one strike per outlet. Stop this outlet's remaining
              // critics and its fallback: the same providers just failed.
              outletUnavailable = true;
              break;
            }
            _serpStrikes.note(false);
            if (result && result.url && options.openingNight && isSerpUrlWrongProductionForOpeningNight(result.url, show)) {
              console.log(`✗ rejected — embedded URL year doesn't match opening year ${year} (opening-night guard, BRO-736): ${result.url}`);
              health.rejections.wrongProduction++;
            } else if (result && result.url) {
              const urlKey = _normalizeUrlForDedup(result.url);
              if (seenUrlsForOutlet.has(urlKey)) {
                console.log(`⟳ dup URL`);
              } else {
                seenUrlsForOutlet.add(urlKey);
                outletHits++;
                health.serp.hits++;
                console.log(`✓`);
                foundReviews.push({
                  showId,
                  outletId: outlet.id,
                  outlet: outlet.name,
                  criticName: critic,
                  url: result.url,
                  serpTitle: result.serpTitle,
                  source: 'serp-discovery-per-critic',
                });
              }
            } else {
              console.log('✗');
            }
            await sleep(DELAY_MS);
          }
          if (outletUnavailable) {
            const strike = _serpStrikes.note(true);
            if (strike.abort) {
              console.log(`✗ (SERP providers unavailable for ${strike.strikes}/${_serpStrikes.max} outlets in a row — aborting SERP phase)`);
              serpUnavailable = true;
              break;
            }
            console.log(`✗ (SERP providers unavailable, outlet ${strike.strikes}/${_serpStrikes.max})`);
            await sleep(DELAY_MS);
            continue;
          }
          // Legacy outlet-level fallback: if no per-critic query hit AND the aggregator
          // hadn't covered this outlet at all, fire a generic outlet query to catch
          // freelancer / guest-critic reviews not in critic-outlets.json. Skip when
          // the aggregator already provided coverage — that would just rediscover
          // the same URL or attribute a duplicate to Unknown.
          if (outletHits === 0 && !aggregatorCovered && serpCallCount + prunedSlots < SERP_BUDGET) {
            process.stdout.write(`    ↳ (outlet fallback)... `);
            serpCallCount++;
            const result = await searchForReviewViaSERP(showId, outlet, scrapingBeeKey, brightDataKey, { historical: options.historical, openingNight: options.openingNight });
            const _strike = _serpStrikes.note(!!(result && result.unavailable));
            if (result && result.unavailable) {
              if (_strike.abort) {
                console.log(`✗ (SERP providers unavailable for ${_strike.strikes}/${_serpStrikes.max} outlets in a row — aborting SERP phase)`);
                serpUnavailable = true;
              } else {
                console.log(`✗ (SERP providers unavailable, outlet ${_strike.strikes}/${_serpStrikes.max})`);
              }
            } else if (result && result.url && options.openingNight && isSerpUrlWrongProductionForOpeningNight(result.url, show)) {
              console.log(`✗ rejected — embedded URL year doesn't match opening year ${year} (opening-night guard, BRO-736): ${result.url}`);
              health.rejections.wrongProduction++;
            } else if (result && result.url) {
              health.serp.hits++;
              console.log('✓');
              foundReviews.push({
                showId,
                outletId: outlet.id,
                outlet: outlet.name,
                criticName: 'Unknown',
                url: result.url,
                serpTitle: result.serpTitle,
                source: 'serp-discovery',
              });
            } else {
              console.log('✗');
            }
            await sleep(DELAY_MS);
          }
          continue;
        }

        // Non-multi-critic outlets: blanket-skip when the aggregator already
        // found any review. A second generic-query SERP would just rediscover
        // the same URL and burn budget.
        if (foundOutletIds.has(outlet.id.toLowerCase())) {
          console.log(`  ${outlet.name}... ⟳ already found via aggregator`);
          continue;
        }

        if (_backfillYield.backfillOutletDecision({ outletId: outlet.id, pool: _prunePool, counts: _pruneCounts, minReviews: _pruneMin }).skip) {
          prunedSlots++;
          prunedOutletIds.push(outlet.id);
          continue;
        }

        process.stdout.write(`  ${outlet.name}... `);
        serpCallCount++;

        const result = await searchForReviewViaSERP(showId, outlet, scrapingBeeKey, brightDataKey, { historical: options.historical, openingNight: options.openingNight });

        const _strike = _serpStrikes.note(!!(result && result.unavailable));
        if (result && result.unavailable) {
          if (_strike.abort) {
            console.log(`✗ (SERP providers unavailable for ${_strike.strikes}/${_serpStrikes.max} outlets in a row — aborting SERP phase)`);
            serpUnavailable = true;
          } else {
            console.log(`✗ (SERP providers unavailable, outlet ${_strike.strikes}/${_serpStrikes.max})`);
          }
        } else if (result && result.url && options.openingNight && isSerpUrlWrongProductionForOpeningNight(result.url, show)) {
          console.log(`✗ rejected — embedded URL year doesn't match opening year ${year} (opening-night guard, BRO-736): ${result.url}`);
          health.rejections.wrongProduction++;
        } else if (result && result.url) {
          health.serp.hits++;
          // For single-critic outlets, default to that critic so saveReview doesn't route
          // to _pending (where reviews never get scored). For multi-critic outlets, leave
          // criticName as Unknown — collect will extract the real byline from the page.
          // BRO-8393: only a registry-vetted default names the byline here.
          const defaultCritic = defaultCriticForOutlet(outlet);
          console.log(defaultCritic !== 'Unknown' ? `✓ Found (default critic: ${defaultCritic})` : '✓ Found');
          foundReviews.push({
            showId,
            outletId: outlet.id,
            outlet: outlet.name,
            criticName: defaultCritic,
            url: result.url,
            serpTitle: result.serpTitle,
            source: 'serp-discovery'
          });
        } else {
          console.log('✗');
        }

        await sleep(DELAY_MS);
      }

      health.serp.calls = serpCallCount;
      console.log(`  SERP calls used: ${serpCallCount}/${SERP_BUDGET}`);
      if (prunedOutletIds.length > 0) {
        console.log(`  Backfill pruned ${prunedOutletIds.length} outlets with <${_pruneMin} past ${_prunePool} reviews (BRO-6490): ${prunedOutletIds.join(', ')}`);
      }

      if (options.openingNight) {
        const { serpCount, aggregatorCount, total, serpRatio } = computeSerpShare(foundReviews);
        health.serp.openingNightShare = { serpCount, aggregatorCount, total, serpRatio };
        if (exceedsOpeningNightSerpBudget(serpRatio)) {
          console.log(`  ⚠ Opening-night SERP budget exceeded: ${serpCount}/${total} reviews (${Math.round(serpRatio * 100)}%) came from SERP, not aggregators (BRO-736 target: ≤20%)`);
          health.serp.openingNightShare.overBudget = true;
        } else {
          console.log(`  ✓ Opening-night SERP share: ${serpCount}/${total} reviews (${Math.round(serpRatio * 100)}%)`);
        }
      }
    }
  }

  // STEP 3: Deduplicate and create review files
  console.log('\n[3/4] Deduplicating and creating review files...');

  let created = 0;
  for (const review of foundReviews) {
    // BRO-7084: an empty-body SERP hit never reaches the content verifier, so
    // the SERP headline is the only evidence it is about this show.
    {
      const { evaluateEmptyBodySerpWrite } = require('./lib/empty-body-serp-guard');
      const eb = evaluateEmptyBodySerpWrite({ source: review.source, fullText: review.fullText, excerpt: review.excerpt, serpTitle: review.serpTitle, showTitle: show.title, url: review.url, akaTitles: show.akaTitles });
      delete review.serpTitle;
      if (eb.reject) {
        console.log(`    ⊘ ${review.outletId}: ${eb.reason} — not written (BRO-7084): ${review.url}`);
        logExclusion({
          script: 'gather-reviews', showId,
          file: generateReviewFilename(review.outletId || review.outlet, review.criticName),
          reason: 'empty-body-serp-headline-mismatch',
          details: { url: review.url, criticName: review.criticName, publishDate: review.publishDate },
        });
        continue;
      }
    }
    // BRO-7084: date a body-less The Stage stub from its page HTML before the
    // writer sees it; the writer parks it when no date is found.
    if (review.url && !review.publishDate && !review.fullText && !review.excerpt
        && require('./lib/unvetted-serp-sources').isUnvettedSerpSource(review.source)
        && /thestage\.co\.uk/i.test(review.url) && !require('./lib/undated-stage-stub-guard').urlPathHasYear(review.url)) {
      try {
        const _pre = await require('./lib/discovery-prefetch').prefetchDiscoveredArticle(review.url, { outletId: review.outletId, showId });
        if (_pre && _pre.publishDate) review.publishDate = _pre.publishDate;
      } catch { /* parked below */ }
      if (!review.publishDate) {
        // BRO-6762 hole 3: archive.org first capture inside the review window, before parking.
        const _fb = await require('./lib/fallback-publish-date').fallbackDateForUndatedStub({ url: review.url, openingDate: show && show.openingDate });
        if (_fb) {
          review.publishDate = _fb.publishDate;
          review.dateSource = _fb.dateSource; // createReviewFile persists dateSource (provenance: an upper bound, not a page date)
          console.log(`    → ${review.outletId}: no page date; using ${_fb.dateSource} ${_fb.publishDate}: ${review.url}`);
        }
      }
      const _stage = require('./lib/undated-stage-stub-guard').evaluateUndatedStageStub({ outletId: review.outletId, url: review.url, publishDate: review.publishDate });
      if (_stage.park) {
        console.log(`    ⊘ ${review.outletId}: ${_stage.reason} — parked (BRO-7084): ${review.url}`);
        logExclusion({
          script: 'gather-reviews', showId,
          file: generateReviewFilename(review.outletId || review.outlet, review.criticName),
          reason: 'thestage-undated-stub',
          details: { url: review.url, criticName: review.criticName, publishDate: review.publishDate },
        });
        continue;
      }
    }
    if (review.url && !review.needsUrl) {
      // --validate-urls: fetch roundup-sourced URLs and verify the page is about this show.
      // If validation fails, null the URL but keep score/critic data.
      if (options.validateUrls && shouldValidateUrl(review)) {
        try {
          const pageResult = await fetchPage(review.url, { timeout: 15000 });
          if (pageResult && pageResult.content) {
            const validation = await validatePageMatchesShow(pageResult.content, show.title, { targetShow: show,
              openingYear: year,
            });
            health.urlValidation.checked++;
            if (!validation.valid) {
              console.log(`    ⚠ URL validation failed for ${review.outlet || review.outletId}: ${validation.reason}`);
              console.log(`      Nulling URL (keeping score/critic): ${review.url}`);
              review.url = null;
              health.urlValidation.nulled++;
            }
          }
          // fetchPage returned null/no HTML — keep URL (innocent until proven guilty)
        } catch (e) {
          // Network error, paywall, etc. — keep URL (innocent until proven guilty)
          console.log(`    ⟳ URL validation fetch failed for ${review.url}: ${e.message} — keeping URL`);
        }
      }

      const result = createReviewFile(showId, review, { allowOffBroadway: isOffBroadway, allowWestEnd: isWestEnd, allowOpera: show.type === 'opera', allowRegional: show.category === 'regional' });
      if (result === true) {
        created++;
        reviewFilesTouched++;
      } else if (shouldLogRejection(result)) {
        if (health.rejections[result] !== undefined) {
          health.rejections[result]++;
        }
        // Always log regardless of enum membership — see gather-review-stats.js
        // doc comment (BRO-931 #1): a skip reason missing from the hardcoded
        // health.rejections enum must not go uncounted AND unlogged.
        logExclusion({
          script: 'gather-reviews',
          showId,
          file: generateReviewFilename(review.outletId || review.outlet, review.criticName),
          reason: result,
          // This review was REJECTED by createReviewFile() — the payload
          // records what was actually seen so the skip can be diagnosed, it is not a
          // row-ingest identity. resolveArchiveRowOutletId() takes archive-row shape,
          // and canonicalizing a rejected row's id would make the audit trail lie.
          // audit-only: rejected-review telemetry, not a row-ingest identity
          details: { url: review.url, outletId: review.outletId || review.outlet, criticName: review.criticName, publishDate: review.publishDate },
        });
      }
    }
  }

  if (options.validateUrls && health.urlValidation.checked > 0) {
    console.log(`  URL validation: ${health.urlValidation.checked} checked, ${health.urlValidation.nulled} nulled`);
  }

  // [3b/4] Merge BWW excerpt-only reviews into existing files, create stubs for unmatched
  // BWW roundups provide excerpts but no individual URLs, so we merge them into existing files
  // or create stub files for reviews that don't match any existing file
  const rawBwwReviews = foundReviews.filter(r => r.source === 'bww-roundup' && !r.url && r.bwwExcerpt);
  if (rawBwwReviews.length > 0) {
    // Deduplicate BWW reviews by outlet+critic to prevent duplicate stubs from roundup format overlap
    const bwwSeen = new Set();
    const bwwReviews = [];
    for (const r of rawBwwReviews) {
      const key = `${normalizeOutlet(r.outlet || r.outletId)}|${normalizeCritic(r.criticName)}`;
      if (!bwwSeen.has(key)) {
        bwwSeen.add(key);
        bwwReviews.push(r);
      }
    }
    if (bwwReviews.length < rawBwwReviews.length) {
      console.log(`    Deduplicated ${rawBwwReviews.length} → ${bwwReviews.length} BWW excerpts`);
    }

    console.log(`\n[3b/4] Merging ${bwwReviews.length} BWW excerpts into existing files...`);
    const showDir = path.join(REVIEW_TEXTS_DIR, showId);
    fs.mkdirSync(showDir, { recursive: true });
    const existingFiles = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));
    let merged = 0;
    let stubsCreated = 0;

    for (const bwwReview of bwwReviews) {
      const criticNorm = normalizeCritic(bwwReview.criticName);
      const outletNorm = normalizeOutlet(bwwReview.outlet || bwwReview.outletId);

      let matched = false;
      // BRO-7293: never attach the excerpt to a flagged file (an earlier production's
      // review by the same critic); it gets its own stub under a free filename instead.
      const matchFile = findMatchingReviewFile(existingFiles.filter((f) => !isFlaggedForRoundupMerge(path.join(showDir, f))), outletNorm, criticNorm, normalizeOutlet);
      for (const file of existingFiles) {
        if (file === matchFile) {
          const filePath = path.join(showDir, file);
          const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

          if (!data.bwwExcerpt) {
            data.bwwExcerpt = bwwReview.bwwExcerpt;
            data.excerptAddedAt = new Date().toISOString(); // BRO-7505: an unstamped rewrite reads as a wiring gap
            data.bwwRoundupUrl = bwwReview.bwwRoundupUrl;
            if (bwwReview.bwwThumb) data.bwwThumb = bwwReview.bwwThumb;
            if (!data.sources) data.sources = [];
            if (!data.sources.includes('bww-roundup')) data.sources.push('bww-roundup');

            // Atomic write: .tmp then rename
            const tmpPath = filePath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n');
            fs.renameSync(tmpPath, filePath);
            console.log(`    [BWW merged] ${file}`);
            merged++;
            reviewFilesTouched++;
          }
          matched = true;
          break;
        }
      }

      // Create stub file for unmatched BWW excerpts
      if (!matched) {
        // Non-Broadway guard for BWW stubs (tours, off-Broadway, film/TV)
        if (isNotBroadway(bwwReview.outlet || bwwReview.outletId || '', { allowOffBroadway: isOffBroadway, allowWestEnd: isWestEnd || (show.category === 'regional' && isUkRegionalVenue(show.venue)), allowOpera: show.type === 'opera', allowRegional: show.category === 'regional', allowTour: show.category === 'tour' })) {
          console.log(`    [BWW skip] Non-Broadway outlet: ${bwwReview.outlet}`);
          continue;
        }

        // BRO-7293: a flagged file already owns the canonical name; use a free sibling name.
        const filename = uniqueReviewFilename(showDir, generateReviewFilename(bwwReview.outlet || bwwReview.outletId, bwwReview.criticName));
        const filePath = path.join(showDir, filename);

        // Don't overwrite existing files (could exist from a different source or variant outlet ID)
        const existingFile = findExistingReviewFile(showDir, bwwReview.outlet || bwwReview.outletId, bwwReview.criticName);
        if (!existingFile && !fs.existsSync(filePath)) {
          const stub = {
            showId,
            outletId: outletNorm,
            outlet: bwwReview.outlet || outletNorm,
            criticName: bwwReview.criticName,
            url: null,
            publishDate: null,
            fullText: null,
            isFullReview: false,
            bwwExcerpt: bwwReview.bwwExcerpt,
            bwwRoundupUrl: bwwReview.bwwRoundupUrl || null,
            bwwThumb: bwwReview.bwwThumb || null,
            showScoreExcerpt: null,
            contentTier: 'excerpt',
            contentTierReason: 'Only aggregator excerpts available',
            source: 'bww-roundup',
            sources: ['bww-roundup']
          };

          // Task #653/#816: findExistingReviewFile() above deliberately skips
          // wrongProduction/duplicateOf files, so route through saveAggregatorStub
          // instead of the raw atomic write — a flagged file living at this
          // exact canonical path (missed by the fs.existsSync guard above,
          // e.g. under a legacy outlet-id variant) must not be clobbered.
          if (!saveAggregatorStub(filePath, stub)) continue;
          console.log(`    [BWW stub] ${filename}`);
          stubsCreated++;
          reviewFilesTouched++;
        }
      }
    }
    console.log(`    Merged BWW data into ${merged} existing files, created ${stubsCreated} new stubs`);
  }

  // [3c/4] Merge LBO excerpt-only reviews (no URL) into existing files or create stubs
  const lboNoUrlReviews = foundReviews.filter(r => r.source === 'lbo-roundup' && !r.url && r.excerpt);
  if (lboNoUrlReviews.length > 0) {
    console.log(`\n[3c/4] Merging ${lboNoUrlReviews.length} LBO excerpt-only reviews...`);
    const showDir = path.join(REVIEW_TEXTS_DIR, showId);
    fs.mkdirSync(showDir, { recursive: true });
    const existingFiles = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));
    let lboMerged = 0, lboStubs = 0;

    for (const lboReview of lboNoUrlReviews) {
      const outletNorm = normalizeOutlet(lboReview.outlet || lboReview.outletId);
      const criticNorm = normalizeCritic(lboReview.criticName);

      let matched = false;
      // BRO-7293: never attach the excerpt to a flagged file (an earlier production's
      // review by the same critic); it gets its own stub under a free filename instead.
      const matchFile = findMatchingReviewFile(existingFiles.filter((f) => !isFlaggedForRoundupMerge(path.join(showDir, f))), outletNorm, criticNorm, normalizeOutlet);
      for (const file of existingFiles) {
        if (file === matchFile) {
          const filePath = path.join(showDir, file);
          const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

          if (!data.lboRoundupExcerpt) {
            data.lboRoundupExcerpt = lboReview.excerpt;
            data.excerptAddedAt = new Date().toISOString(); // BRO-7505: an unstamped rewrite reads as a wiring gap
            if (lboReview.score !== null && lboReview.score !== undefined && !data.originalScore && !data.aggregatorStars) {
              data.aggregatorStars = lboReview.score;
              data.scoreSource = 'lbo-star-rating';
              data.scorePriority = 'P0';
            }
            if (!data.sources) data.sources = [];
            if (!data.sources.includes('lbo-roundup')) data.sources.push('lbo-roundup');

            const tmpPath = filePath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n');
            fs.renameSync(tmpPath, filePath);
            console.log(`    [LBO merged] ${file}`);
            lboMerged++;
          }
          matched = true;
          break;
        }
      }

      if (!matched) {
        const filename = uniqueReviewFilename(showDir, generateReviewFilename(lboReview.outlet || lboReview.outletId, lboReview.criticName));
        const filePath = path.join(showDir, filename);
        const existingFile = findExistingReviewFile(showDir, lboReview.outlet || lboReview.outletId, lboReview.criticName);
        if (!existingFile && !fs.existsSync(filePath)) {
          const stub = {
            showId,
            outletId: outletNorm,
            outlet: lboReview.outlet || outletNorm,
            criticName: lboReview.criticName,
            url: null,
            publishDate: null,
            fullText: null,
            isFullReview: false,
            lboRoundupExcerpt: lboReview.excerpt,
            originalScore: null,
            aggregatorStars: lboReview.score || null,
            scoreSource: lboReview.score ? 'lbo-star-rating' : null,
            showScoreExcerpt: null,
            contentTier: 'excerpt',
            contentTierReason: 'Only LBO roundup excerpt available',
            source: 'lbo-roundup',
            sources: ['lbo-roundup']
          };
          // Task #653/#816: same findExistingReviewFile skip-shape as the BWW
          // stub path above — route through saveAggregatorStub so a flagged
          // file at this canonical path is never silently clobbered.
          if (!saveAggregatorStub(filePath, stub)) continue;
          console.log(`    [LBO stub] ${filename}`);
          lboStubs++;
        }
      }
    }
    console.log(`    Merged LBO data into ${lboMerged} existing files, created ${lboStubs} new stubs`);
  }

  // Per-show health warnings
  const aggHits = [health.dtli, health.showScore, health.bww, health.lbo].filter(a => a.found).length;
  if (aggHits === 0 && show.status === 'open') {
    console.log(`\n⚠️  WARNING: Zero aggregators returned results for ${showId}`);
  }
  if (health.showScore.found && health.showScore.extracted === 0) {
    console.log(`\n⚠️  WARNING: Show Score page found but 0 reviews extracted for ${showId}`);
  }

  // Enhanced summary
  console.log(`\n${'='.repeat(60)}`);
  console.log(`SUMMARY for ${showId}`);
  console.log('='.repeat(60));
  console.log(`  Aggregators: DTLI=${health.dtli.extracted}, ShowScore=${health.showScore.extracted}, BWW=${health.bww.extracted}${health.bww.skipped ? ' (skipped)' : ''}, LBO=${health.lbo.extracted}${health.lbo.skipped ? ' (skipped)' : ''}`);
  if (health.wrongUrlRetry.found > 0) {
    console.log(`  wrongUrl retry: ${health.wrongUrlRetry.fixed}/${health.wrongUrlRetry.found} fixed`);
  }
  if (!health.serp.skipped) {
    console.log(`  SERP: ${health.serp.hits}/${health.serp.calls} hits`);
  } else {
    console.log(`  SERP: skipped`);
  }
  if (!health.siteSearch.skipped) {
    console.log(`  Site-search: ${health.siteSearch.hits}/${health.siteSearch.searched} hits`);
  } else {
    console.log(`  Site-search: skipped`);
  }
  const rej = health.rejections;
  const totalRej = rej.junkOutlet + rej.nonBroadway + rej.wrongProduction + rej.duplicate + rej.crossShow + rej.domainMismatch + rej.aggregatorUrlMismatch;
  if (totalRej > 0) {
    console.log(`  Rejections: ${totalRej} (${rej.junkOutlet} junk, ${rej.nonBroadway} non-Broadway, ${rej.wrongProduction} wrongProd, ${rej.duplicate} dupes, ${rej.crossShow} crossShow, ${rej.domainMismatch} domainMismatch, ${rej.aggregatorUrlMismatch} aggregatorUrlMismatch)`);
  }
  console.log(`  Total found: ${foundReviews.length} → Created: ${created} files`);

  return {
    success: true,
    showId,
    reviewsFound: foundReviews.length,
    filesCreated: reviewFilesTouched,
    health,
  };
}

/**
 * Rebuild reviews.json from review-texts
 */
async function rebuildReviewsJson() {
  console.log('\nRebuilding reviews.json...');

  // Use the existing rebuild script if available
  const rebuildScript = path.join(__dirname, 'rebuild-all-reviews.js');
  if (!fs.existsSync(rebuildScript)) return;

  // BRO-2276: a cloud-bootstrapped worktree (or any checkout where
  // data/review-texts wasn't fully cloned) can trigger this local rebuild
  // against a stub/partial directory, folding a near-empty dataset into the
  // real, symlinked reviews.json. rebuild-all-reviews.js's own regression
  // guard is a second line of defense, but refusing to even spawn it here
  // avoids the subprocess touching disk at all. CI always checks out the
  // full review-texts clone fresh, so this preflight is local-only.
  if (!isRunningInCI()) {
    const reviewTextsDir = path.join(__dirname, '..', 'data', 'review-texts');
    const preflight = checkReviewTextsPreflight(reviewTextsDir);
    if (!preflight.ok) {
      console.log(`⚠️  Skipping local rebuild — ${preflight.reason}`);
      console.log(`   Fix: ./scripts/setup-local-data.sh --all (re-clone the full review-texts checkout)`);
      return;
    }
  }

  const { execSync } = require('child_process');
  try {
    execSync(`node "${rebuildScript}"`, { stdio: 'inherit' });
    console.log('✓ reviews.json rebuilt');
  } catch (e) {
    console.log('⚠️  Failed to rebuild reviews.json:', e.message);
  }
}

/**
 * Main entry point
 */
const { decideGatherExit } = require('./lib/gather-reviews-exit');

async function main() {
  const args = process.argv.slice(2);

  const flags = parseGatherReviewsFlags(args);
  // Multi-show batches (opening-night dispatch) were hitting the GHA
  // job timeout mid-script — a SIGKILL that skips the if: always() push
  // steps and discards every review this run found (BRO-3388). A wall-clock
  // budget lets the loop below stop starting NEW shows and exit 0 cleanly
  // instead, so the workflow's push steps actually run. Only the
  // start-a-new-show decision is gated — a show already in flight always
  // finishes; an unlucky very slow single show can still exceed the budget
  // (same residual risk accepted elsewhere in this repo, e.g.
  // audit-opening-dates.js's 5-min margin).
  const timeBudget = createRunBudget(parseTimeBudgetMin(args));
  if (!flags.showIds) {
    console.log('Usage: node scripts/gather-reviews.js --shows=show-id-1,show-id-2');
    console.log('Example: node scripts/gather-reviews.js --shows=all-out-2025');
    process.exit(1);
  }

  // BRO-4786: shows under an opening-night lane lease are the lane's to write; skip them here.
  const leaseGuard = require('./lib/opening-night-lane/lease-guard');
  // BRO-8968: resolve former ids (shows.json `aliases`) before anything keys on them.
  const aliasResolution = require('./lib/find-show-by-id').resolveShowIdAliases(JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8')), flags.showIds);
  for (const { from, to } of aliasResolution.renamed) console.log(`Show id ${from} was renamed to ${to}; gathering for ${to}.`);
  flags.showIds = aliasResolution.ids;
  const leaseSplit = leaseGuard.partitionLeased(flags.showIds);
  for (const { lease } of leaseSplit.skipped) console.log(`Opening-night lease: ${leaseGuard.describe(lease)}. Skipping in gather-reviews.`);
  const showIds = leaseSplit.kept;
  if (!showIds.length && leaseSplit.skipped.length) { console.log('All requested shows are leased; nothing to gather.');
    recordDeferredShows([]); // BRO-6743: a clean exit still reports to the follow-up job
    return; }
  const aggregatorsOnly = flags.aggregatorsOnly;
  const validateUrls = flags.validateUrls;
  const openingNight = flags.openingNight;
  /**
   * NOTE: For historical shows where SERP yields few/no hits (typically pre-2010
   * Broadway, where Google has deindexed older outlet archives), do NOT implement
   * a Wayback fallback inline here. The repo already has dedicated infrastructure:
   *
   *   - scripts/backfill-review-dates.js — CDX query patterns at ~line 206
   *     ("Archive.org Wayback Machine" fetchFromArchiveOrg) and ~line 384
   *     (date extraction from Wayback snapshots)
   *   - .github/workflows/recover-wayback-reviews.yml — workflow_dispatch
   *     entrypoint for Wayback-based review recovery, scoped by outlet domain
   *     or tier (inputs: source_mode, domain_filter, tier_filter, dry_run)
   *
   * Workflow when SERP returns <3 hits for a historical show — scope by outlet:
   *   gh workflow run recover-wayback-reviews.yml \
   *     -f source_mode=failed-fetches \
   *     -f domain_filter=nytimes.com,variety.com
   *
   * Or run dry-run first to see candidates without writing files:
   *   gh workflow run recover-wayback-reviews.yml -f dry_run=true
   *
   * Inline Wayback in this file would duplicate that infrastructure and add a
   * second discovery path to maintain. See plan-review notes from Joe Turner
   * 2009 historical recovery (2026-04-26).
   */
  const historical = flags.historical;

  console.log('========================================');
  console.log('Broadway Review Gatherer');
  console.log('========================================');
  console.log(`Shows to process: ${showIds.join(', ')}`);
  console.log(`Mode: ${aggregatorsOnly ? 'Aggregators only (fast)' : 'Full (aggregators + SERP discovery)'}`);
  if (historical) {
    console.log('Historical mode: ON (date filter skipped from first query — better for pre-2005 shows)');
  }
  if (openingNight) {
    console.log('Opening-night mode: ON (aggregators checked first, forced-fresh; SERP results with a mismatched embedded year are rejected)');
  }
  if (validateUrls) {
    console.log('URL validation: ON (roundup-sourced URLs will be content-checked)');
  }
  if (!aggregatorsOnly) {
    console.log(`SCRAPINGBEE_API_KEY: ${process.env.SCRAPINGBEE_API_KEY ? 'Set' : 'NOT SET'}`);
    console.log(`BRIGHTDATA_TOKEN: ${process.env.BRIGHTDATA_TOKEN ? 'Set' : 'NOT SET'}`);
  }

  const results = [];

  // BRO-4859: the shows not yet gathered, kept on disk for the workflow's
  // follow-up job (re-dispatch). Rewritten after each show, so a crash leaves
  // the unreached ones listed.
  recordDeferredShows(showIds);
  for (let i = 0; i < showIds.length; i++) {
    if (timeBudget.exceeded()) {
      const remaining = showIds.slice(i);
      console.log(`\n⏱ Time budget (${timeBudget.minutes}min) exceeded after ${timeBudget.elapsedMin()}min — deferring ${remaining.length} show(s) to next run: ${remaining.join(', ')}`);
      recordDeferredShows(remaining); // BRO-4859: already on disk; kept explicit
      break;
    }
    const showId = showIds[i];
    // BRO-4146: tag this show's provider-ledger rows when it is a historical
    // backfill (closed >90d) so the daily-credit probe can exclude them.
    // BRO-5914: a show inside its press-night window carries the press-night tag
    // (per-show-night spend cap, scrapingdog-caps.js); it wins over a dispatch tag.
    process.env.SCRAPER_SPEND_PURPOSE = pressNightPurposeForShow(_showsById().get(showId))
      || _DISPATCH_SPEND_PURPOSE || gatherPurposeForShow(_showsById().get(showId));
    let result;
    try {
      // BRO-3386: stamp showId on this show's spend-ledger rows.
      result = await withSpendShow(showId, () => gatherReviewsForShow(showId, aggregatorsOnly, { validateUrls, historical, openingNight }));
    } catch (err) {
      console.error(`✗ Unhandled error for ${showId}: ${err.message}`);
      result = { showId, success: false, error: err.message, reviewsFound: 0, filesCreated: 0 };
    }
    results.push(result);
    recordDeferredShows(showIds.slice(i + 1));
    await sleep(2000); // Delay between shows
  }

  // Rebuild reviews.json (skip in aggregators-only mode — caller rebuilds once at end)
  if (aggregatorsOnly) {
    console.log('\nSkipping rebuild (--aggregators-only mode)');
  } else if (shouldTriggerRebuild(results)) {
    await rebuildReviewsJson();
  } else {
    console.log('\nSkipping rebuild (no review files created this run)');
  }

  // Final per-show summary
  console.log('\n========================================');
  console.log('FINAL SUMMARY');
  console.log('========================================');
  for (const r of results) {
    if (r.skipped) {
      console.log(`⟳ ${r.showId}: skipped (${r.reason})`);
    } else if (r.success) {
      console.log(`✓ ${r.showId}: ${r.reviewsFound} found, ${r.filesCreated} created`);
    } else {
      console.log(`✗ ${r.showId}: ${r.error}`);
    }
  }

  // Batch health report — aggregator hit rates catch systemic failures
  const healthResults = results.filter(r => r.health);
  if (healthResults.length >= 1) {
    console.log(`\n${'═'.repeat(60)}`);
    console.log('BATCH HEALTH REPORT');
    console.log('═'.repeat(60));
    console.log(`Shows processed: ${results.length} (${healthResults.length} with health data)`);

    // Category breakdown
    const categories = {};
    for (const r of healthResults) {
      const cat = r.health.category || 'unknown';
      categories[cat] = (categories[cat] || 0) + 1;
    }
    console.log(`  By category: ${Object.entries(categories).map(([k, v]) => `${k}=${v}`).join(', ')}`);

    // Aggregator hit rates per category
    for (const cat of Object.keys(categories)) {
      const catResults = healthResults.filter(r => r.health.category === cat);
      const dtliHits = catResults.filter(r => r.health.dtli.found).length;
      const ssHits = catResults.filter(r => r.health.showScore.found).length;
      const ssExtracted0 = catResults.filter(r => r.health.showScore.found && r.health.showScore.extracted === 0).length;
      const bwwHits = catResults.filter(r => r.health.bww.found).length;
      const bwwSkipped = catResults.filter(r => r.health.bww.skipped).length;
      const lboHits = catResults.filter(r => r.health.lbo && r.health.lbo.found).length;
      const lboSkipped = catResults.filter(r => r.health.lbo && r.health.lbo.skipped).length;
      const zeroAgg = catResults.filter(r =>
        !r.health.dtli.found && !r.health.showScore.found && !r.health.bww.found && !(r.health.lbo && r.health.lbo.found) && r.health.status === 'open'
      ).length;

      console.log(`\n  ${cat} (${catResults.length} shows):`);
      console.log(`    DTLI: ${dtliHits}/${catResults.length} (${Math.round(100 * dtliHits / catResults.length)}%)`);
      console.log(`    ShowScore: ${ssHits}/${catResults.length} (${Math.round(100 * ssHits / catResults.length)}%)${ssExtracted0 > 0 ? ` ⚠️ ${ssExtracted0} found but 0 extracted` : ''}`);
      if (bwwSkipped === catResults.length) {
        console.log(`    BWW: skipped (all ${cat})`);
      } else {
        console.log(`    BWW: ${bwwHits}/${catResults.length - bwwSkipped} (${catResults.length - bwwSkipped > 0 ? Math.round(100 * bwwHits / (catResults.length - bwwSkipped)) : 0}%)`);
      }
      if (lboSkipped < catResults.length) {
        console.log(`    LBO: ${lboHits}/${catResults.length - lboSkipped} (${catResults.length - lboSkipped > 0 ? Math.round(100 * lboHits / (catResults.length - lboSkipped)) : 0}%)`);
      }
      if (zeroAgg > 0) {
        console.log(`    ⚠️  ${zeroAgg} open shows with ZERO aggregator hits`);
      }
    }

    // Total URL validation stats
    const totalUrlChecked = healthResults.reduce((s, r) => s + (r.health.urlValidation ? r.health.urlValidation.checked : 0), 0);
    const totalUrlNulled = healthResults.reduce((s, r) => s + (r.health.urlValidation ? r.health.urlValidation.nulled : 0), 0);
    if (totalUrlChecked > 0) {
      console.log(`\n  URL validation: ${totalUrlChecked} checked, ${totalUrlNulled} nulled (${Math.round(100 * totalUrlNulled / totalUrlChecked)}% rejection rate)`);
    }

    // Total wrongUrl retry stats
    const totalWrongUrlFound = healthResults.reduce((s, r) => s + r.health.wrongUrlRetry.found, 0);
    const totalWrongUrlFixed = healthResults.reduce((s, r) => s + r.health.wrongUrlRetry.fixed, 0);
    if (totalWrongUrlFound > 0) {
      console.log(`\n  wrongUrl retries: ${totalWrongUrlFixed}/${totalWrongUrlFound} fixed`);
    }

    // Total SERP stats
    const totalSerpCalls = healthResults.reduce((s, r) => s + r.health.serp.calls, 0);
    const totalSerpHits = healthResults.reduce((s, r) => s + r.health.serp.hits, 0);
    if (totalSerpCalls > 0) {
      console.log(`\n  SERP totals: ${totalSerpHits}/${totalSerpCalls} hits (${Math.round(100 * totalSerpHits / totalSerpCalls)}%)`);
    }

    // Total site-search stats
    const totalSiteSearchCalls = healthResults.reduce((s, r) => s + (r.health.siteSearch ? r.health.siteSearch.searched : 0), 0);
    const totalSiteSearchHits = healthResults.reduce((s, r) => s + (r.health.siteSearch ? r.health.siteSearch.hits : 0), 0);
    if (totalSiteSearchCalls > 0) {
      console.log(`  Site-search totals: ${totalSiteSearchHits}/${totalSiteSearchCalls} hits (${Math.round(100 * totalSiteSearchHits / totalSiteSearchCalls)}%)`);
    }

    // Total rejection stats
    const totalRej = healthResults.reduce((s, r) => {
      const rej = r.health.rejections || {};
      return {
        junkOutlet: s.junkOutlet + (rej.junkOutlet || 0),
        nonBroadway: s.nonBroadway + (rej.nonBroadway || 0),
        wrongProduction: s.wrongProduction + (rej.wrongProduction || 0),
        duplicate: s.duplicate + (rej.duplicate || 0),
        crossShow: s.crossShow + (rej.crossShow || 0),
      };
    }, { junkOutlet: 0, nonBroadway: 0, wrongProduction: 0, duplicate: 0, crossShow: 0, domainMismatch: 0 });
    const rejTotal = totalRej.junkOutlet + totalRej.nonBroadway + totalRej.wrongProduction + totalRej.duplicate + totalRej.crossShow + totalRej.domainMismatch;
    if (rejTotal > 0) {
      console.log(`\n  Rejections: ${rejTotal} total (${totalRej.junkOutlet} junk, ${totalRej.nonBroadway} non-Broadway, ${totalRej.wrongProduction} wrongProd, ${totalRej.duplicate} dupes, ${totalRej.crossShow} crossShow, ${totalRej.domainMismatch} domainMismatch)`);
    }

    console.log('═'.repeat(60));
  }

  // Set output for GitHub Actions
  const totalCreated = results.reduce((sum, r) => sum + (r.filesCreated || 0), 0);
  console.log(`\nshows_processed=${results.length}`);
  console.log(`reviews_created=${totalCreated}`);

  // BRO-8502: unknown ids must not look like a green run that gathered nothing.
  const exitDecision = decideGatherExit(results, showIds);
  if (exitDecision.unknownShowIds.length > 0) {
    console.log(`unknown_show_ids=${exitDecision.unknownShowIds.join(',')}`);
    console.error(`::warning::gather-reviews: unknown show id(s): ${exitDecision.unknownShowIds.join(', ')}`);
    if (process.env.GITHUB_OUTPUT) {
      try { fs.appendFileSync(process.env.GITHUB_OUTPUT, `unknown_show_ids=${exitDecision.unknownShowIds.join(',')}\n`); } catch (_) { /* best effort */ }
    }
  }
  return exitDecision.exitCode;
}

// Allow importing as a module (for opening-night-poller.js) without running CLI
if (require.main === module) {
  main().then((code) => {
    process.exit(code || 0);
  }).catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = {
  fallbackOutletIdFromHost,
  searchDTLI,
  searchShowScore,
  searchBWWRoundup,
  extractDTLIReviews,
  extractShowScoreReviews,
  fetchShowScorePaginatedReviews,
  showScoreTileOutlet,
  extractBWWRoundupReviews,
  sanitizeBwwJsonLd,
  validateBWWRoundupYear,
  productionYear,
  validateBWWRoundupGeography,
  createReviewFile,
  gatherReviewsForShow,
  saveAggregatorStub,
  loadShowData,
  getGlobalUrlIndex,
  shouldValidateUrl,
  ROUNDUP_URL_SOURCES,
  detectCrossShowUrlMismatch,
  __test__loadOutlets: loadOutlets,
};
