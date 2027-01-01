/**
 * Shared Review File Writer
 *
 * Single entry point for aggregator scrapers to create or merge review files.
 * Replaces 8 duplicate save functions with consistent guards and merge logic.
 *
 * Guards (always run):
 * - isJunkOutlet() — reject garbage outlet names
 * - validateUrlDomain() — reject URLs that don't match outlet's registered domain
 * - normalizeOutlet() — consistent outlet ID (skipped when input.outletId provided)
 * - isBroadwayUrl() — reject Broadway/US reviews on WE/OWE shows (Guard H)
 * - safeWriteReview() — preserve scored/collected fields on overwrite
 * - classifyContentTier() — tag new files with content tier
 *
 * Used by: scrape-playbill-verdict, scrape-bww-reviews, scrape-dtli,
 * scrape-nyc-theatre-roundups, scrape-london-box-office-roundups,
 * scrape-westendtheatre-roundups, re-extract-aggregator-reviews.
 */

const fs = require('fs');
const path = require('path');
const {
  normalizeOutlet,
  normalizeCritic,
  generateReviewFilename,
  findExistingReviewFile,
  isFlaggedMergeTarget,
  isJunkOutlet,
  isSuspiciousOutletId,
  maybeUpgradeUrl,
  slugLooksLikeDifferentShow,
  getOutletDisplayName,
  resolveOutletFromUrl,
  loadOutletRegistry,
  timeoutEditionMismatch,
} = require('./review-normalization');
// Lazy: scripts/lib is copied flat into fixtures and sparse checkouts that carry no subdirectory, so a top-level require would break them.
const laneBypasses = (...args) => require('./opening-night-lane/trust-model').laneBypasses(...args);
const { findSiblingUrlOwner, currentUrlOfMovedReview } = require('./review-url-collision');
const { siblingUrlHolder } = require('./sibling-same-url');
const { findMergedDuplicateOwner } = require('./merged-duplicate-urls');
const { isStaleNonReviewSlot, isAggregatorPageUrl, flaggedSlotSupersededBy, priorRunSlotSupersededBy, isNonReviewPieceSlot } = require('./review-slot-guards');
const { isSameArticleBodyUpgrade, isRejectedBodyUpgrade, isRejectedShellUpgrade, isFullerCopyOfCompleteBody } = require('./stale-merge-check');
const { isShowDirHiddenBySparseCheckout } = require('./sparse-checkout-guard');
const { validateUrlDomain } = require('./url-discovery');
const { isUnresolvableRedirectUrl } = require('./unresolvable-url');
const { approvedUrlFixListingReason } = require('./approved-url-fix');
const { safeWriteReview, safeRenameReview, invalidateWrongProductionAutoClear, invalidateWrongShowAutoClear } = require('./review-write-guard');
const { isStampedReviewTextsCopy } = require('./review-texts-dir');
const { classifyContentTier } = require('./content-quality');
const { clearFailureFlags } = require('./clear-failure-flags');
const { pickRerouteTarget, shouldSkipRoundupAudit, isRoundupPageAsReview, isRoundupUrl, isLikelyTourReview, getWrongProductionReasonForUnknownCritic, getWrongProductionReasonForBww, isWrongShowUnknownLocked } = require('./review-guards');
const { findSiblingProductionCastMismatch } = require('./sibling-production-cast');
const { findSameTitleSiblingMismatch } = require('./same-title-sibling-guard'); // BRO-9342
const { findAdultsVariantMismatch } = require('./adults-variant-guard'); // BRO-9780
const { printedBylineOverride } = require('./byline-from-text');
const { isStaleScoreInput, markRescoreNeeded } = require('./rescore-flagging');
const { captureStarFromTextOrPage, capturePublishedStar } = require('./published-star-capture');
const { isHumanClearedWrongProduction: _isHumanClearedWrongProduction, neutralizeStaleFlagsOnBodyReplacement } = require('./stale-flag-neutralization');
const { detectRoundupDigest, detectPullQuoteCompilation } = require('./roundup-digest');
const { isBroadwayUrl, isLondonMarket } = require('./venue-classification');
const { resolveWriteTarget, buildSiblingIndex, tourDecision } = require('./market-routing');
const { sanitizeCriticName } = require('./byline-normalization');
const { stripOutletFromByline } = require('./critic-display-name');
const { evaluateCreditedPersonAsCritic } = require('./creative-as-critic');

// One-shot latch for the Guard F2 inert warning (see its call site).
let _creditGuardInertWarned = false;
const { findCrossShowOwners, shouldBlockCrossShowCreate, recordUrlOwner, showDirHoldsUrl } = require('./url-ownership');
const { decodeHtmlEntities, hasUndecodedHtmlEntities, hasJsonLdArtifact } = require('./text-cleaning');
const { emitStage } = require('./stage-latency');
const { shouldSkipAggregatorUrlWrite, shouldRefuseAggregatorOutletRefinement, hasPreservableAggregatorScore, isAggregatorReviewSource, isSharedDomainOutlet } = require('./aggregator-domains');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { guardianReviewOutletId } = require('./guardian-publication');
const { isUrlSwapRegression } = require('./url-downgrade-guard');
const { loadBlocklist, findBlockedEntry } = require('./poller-blocklist');

// ── firstSeenAt: the immutable retrieval clock (S2-T4) ───────────────────────
// firstSeenAt is stamped ONCE, at the moment a review file is first created, and
// is NEVER changed on a later merge — it is the SLA clock-start for T1 retrieval
// (how fast did a review's real content reach us?). This logic is centralized
// here so EVERY writer path — this shared writer AND gather-reviews' direct
// saveReview — stamps the field and emits the `review-first-seen` latency stage
// exactly once, at creation. Backfill of pre-existing files uses git-history
// first-add dates (backfill-first-seen.js), NOT merge time, so merges must never
// stamp it (a merge-time stamp would be late + wrong).
function stampFirstSeen(review, nowIso) {
  if (review && !review.firstSeenAt) review.firstSeenAt = nowIso || new Date().toISOString();
  return review;
}

// Emit the review-first-seen stage-latency event for a freshly-created file.
// Accepts the identifying fields directly so both writer paths compute the SAME
// reviewKey (outletId:critic:url). Never throws — telemetry must not break a write.
function emitReviewFirstSeen(showId, { outletId, criticName, url }) {
  try {
    emitStage({
      showId,
      reviewKey: `${outletId}:${normalizeCritic(criticName)}:${url || ''}`,
      stage: 'review-first-seen',
    });
  } catch (e) { process.stderr.write(`[stage-latency] first-seen emit failed: ${e.message}\n`); }
}

// Save-time mirror of validate-data's [html-entity] (CHECK 5) and
// [jsonld-artifact] (CHECK 4) detectors. Mutates the review object in place:
//   • decodes undecoded HTML entities in the four display fields
//     (criticName, outlet, pullQuote, excerpt) — they're salvageable values
//     that just arrived encoded;
//   • drops a pullQuote/excerpt that is JSON-LD markup — the scraper grabbed
//     structured data instead of a real quote, so the field is garbage.
// Shares the predicates with validate-data via text-cleaning.js (CLAUDE.md §15)
// so the gate and the guard can't drift. Returns the same object for chaining.
function sanitizeDisplayFields(review) {
  if (!review) return review;
  for (const f of ['criticName', 'outlet', 'pullQuote', 'excerpt']) {
    if (hasUndecodedHtmlEntities(review[f])) review[f] = decodeHtmlEntities(review[f]);
  }
  for (const f of ['pullQuote', 'excerpt']) {
    if (hasJsonLdArtifact(review[f])) {
      console.warn(`  ⚠️  Dropping JSON-LD ${f} for ${review.showId || ''}/${review.outletId || ''} (scraper captured structured data, not a quote)`);
      delete review[f];
    }
  }
  return review;
}

const DEFAULT_REVIEW_TEXTS_DIR = path.join(__dirname, '..', '..', 'data', 'review-texts');

// BRO-5938: a stamped copy (setup-local-data.sh strips .git and writes .review-texts-sha) is
// read-only material. Nothing commits a file written there and the next re-sync replaces the
// copy, so a run that "worked" leaves nothing behind. Say so once per dir instead of in silence.
// The fix on the owner's Mac is setup-local-data.sh --all, which now links data/review-texts
// to ~/broadway-review-texts when that clone exists.
const _warnedCopyDirs = new Set();
function warnIfStampedCopy(reviewTextsDir, warn = console.warn) {
  const key = path.resolve(reviewTextsDir);
  if (_warnedCopyDirs.has(key)) return false;
  _warnedCopyDirs.add(key);
  if (!isStampedReviewTextsCopy(key) || fs.existsSync(path.join(key, '.git'))) return false;
  warn(`  ⚠️  [review-file-writer] ${key} is a COPY of broadway-review-texts (no .git): `
    + 'nothing commits files written here and the next setup-local-data.sh re-sync deletes them. '
    + 'On the Mac, run ./scripts/setup-local-data.sh --all to link it to ~/broadway-review-texts (BRO-5938).');
  return true;
}
// shows.json path resolved per call (BRO-8107): SHOWS_JSON_PATH points a test
// at a fixture. _syncShowCaches() drops every lazy shows cache below when the
// path changes, so the require() cache of each path stays the parse source.
const { showsJsonPath: _showsJsonPath } = require('./shows-json-path');
let _showCachesPath = null;
function _syncShowCaches() {
  const p = _showsJsonPath();
  if (p !== _showCachesPath) {
    _siblingIndexCache = null; _siblingCache = null; _showCategoryCache = null;
    _showTitleCache = null; _showByIdCache = null; _freshShowIds = null; _freshShowIdsMtime = null;
    _showCachesPath = p;
  }
  return p;
}
// Parsed once per path (readShowsList: fs, so a relative override resolves
// like every other reader and a missing file is a logged read, not a silent
// require() resolution failure). Accepts {shows} or a bare array.
let _showsListMemo = null;
function _requireShows() {
  const p = _syncShowCaches();
  if (!_showsListMemo || _showsListMemo.path !== p) _showsListMemo = { path: p, list: require('./shows-json-path').readShowsList(p) };
  return _showsListMemo.list;
}
// BSC_CRITIC_REGISTRY_PATH lets tests point Guard G at a fixture registry; the live
// file is rewritten by rebuild bots, so assertions against it drift (BRO-4550).
const CRITIC_REGISTRY_PATH = process.env.BSC_CRITIC_REGISTRY_PATH
  || path.join(__dirname, '..', '..', 'data', 'critic-registry.json');

// ─── Lazy-loaded critic registry for misattribution prevention ───
// Generated by audit-critic-outlets.js. Loaded once, cached for process lifetime.
let _criticRegistryCache = null;
function _getCriticRegistry() {
  if (_criticRegistryCache) return _criticRegistryCache;
  // Default path: the tracked view (BRO-8543). A test override path keeps the plain read below.
  if (!process.env.BSC_CRITIC_REGISTRY_PATH) {
    const reads = require('./critic-registry-reads');
    if (!reads.rawRegistry()) console.warn('  ⚠️  Critic registry not loaded (Guard G disabled)');
    _criticRegistryCache = reads.criticsView();
    return _criticRegistryCache;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CRITIC_REGISTRY_PATH, 'utf8'));
    _criticRegistryCache = raw.critics || {};
    return _criticRegistryCache;
  } catch (e) {
    // Registry not available (e.g. CI without data) — disable guard
    console.warn(`  ⚠️  Critic registry not loaded (Guard G disabled): ${e.message}`);
    _criticRegistryCache = {};
    return _criticRegistryCache;
  }
}

// ─── Lazy-loaded sibling index for market-routing classifier ───
// Uses scripts/lib/market-routing.js buildSiblingIndex so gather-reviews.js and
// this writer share one decision function. Loaded once, cached for process lifetime.
let _siblingIndexCache = null;
function _getSiblingIndex() {
  _syncShowCaches();
  if (_siblingIndexCache) return _siblingIndexCache;
  try {
    const shows = _requireShows();
    _siblingIndexCache = buildSiblingIndex(shows);
  } catch {
    _siblingIndexCache = new Map();
  }
  return _siblingIndexCache;
}

// ─── Legacy sibling lookup (kept for any external callers; delegates to new index) ───
let _siblingCache = null;
function _getSiblingData() {
  _syncShowCaches();
  if (_siblingCache) return _siblingCache;
  try {
    const shows = _requireShows();
    // Group by normalized title
    const byTitle = {};
    for (const s of shows) {
      const t = (s.title || '').toLowerCase().trim().replace(/[!?.,'"]/g, '');
      if (!t) continue;
      (byTitle[t] = byTitle[t] || []).push(s);
    }
    // Build map: showId → {openingDate, siblings: [{id, openingDate}]}
    const map = new Map();
    for (const s of shows) {
      const t = (s.title || '').toLowerCase().trim().replace(/[!?.,'"]/g, '');
      const sibs = (byTitle[t] || []).filter(x => x.id !== s.id);
      if (sibs.length) {
        const yearMatch = s.id.match(/-(\d{4})$/);
        const showYear = yearMatch ? parseInt(yearMatch[1]) : null;
        const opening = s.openingDate ? new Date(s.openingDate) : null;
        map.set(s.id, {
          showYear,
          openingDate: opening && !isNaN(opening.getTime()) ? opening : null,
          siblings: sibs.map(x => {
            const ym = x.id.match(/-(\d{4})$/);
            const sibOpening = x.openingDate ? new Date(x.openingDate) : null;
            return {
              id: x.id,
              year: ym ? parseInt(ym[1]) : null,
              openingDate: sibOpening && !isNaN(sibOpening.getTime()) ? sibOpening : null,
            };
          }).filter(x => x.year || x.openingDate),
        });
      }
    }
    _siblingCache = map;
    return map;
  } catch {
    // shows.json not available (e.g. CI without core data) — disable guard
    _siblingCache = new Map();
    return _siblingCache;
  }
}

// ─── Lazy-loaded show category map for cross-market guard ───
let _showCategoryCache = null;
function _getShowCategory(showId) {
  _syncShowCaches();
  if (!_showCategoryCache) {
    try {
      const shows = _requireShows();
      _showCategoryCache = {};
      for (const s of shows) {
        if (s.id && s.category) _showCategoryCache[s.id] = s.category;
      }
    } catch {
      _showCategoryCache = {};
    }
  }
  // Fallback: infer from show ID if not in shows.json (e.g. new shows)
  if (_showCategoryCache[showId]) return _showCategoryCache[showId];
  if (showId.includes('-off-west-end-')) return 'off-west-end';
  if (showId.includes('-west-end-')) return 'west-end';
  return null;
}

// ─── Lazy-loaded show title map for the maybeUpgradeUrl cross-show guard ───
let _showTitleCache = null;
function _getShowTitle(showId) {
  _syncShowCaches();
  if (!_showTitleCache) {
    try {
      const shows = _requireShows();
      _showTitleCache = {};
      for (const s of shows) {
        if (s.id && s.title) _showTitleCache[s.id] = s.title;
      }
    } catch {
      _showTitleCache = {};
    }
  }
  return _showTitleCache[showId] || null;
}

// ─── Lazy-loaded full show object map for Guard J/K (wrongProduction URL-date checks) ───
let _showByIdCache = null;
function _getShowById(showId) {
  _syncShowCaches();
  if (!_showByIdCache) {
    try {
      const shows = _requireShows();
      _showByIdCache = {};
      for (const s of shows) {
        if (s.id) _showByIdCache[s.id] = s;
      }
    } catch {
      _showByIdCache = {};
    }
  }
  return _showByIdCache[showId] || null;
}

// All shows.json entries (same lazy load as _getShowById) for the sibling-production cast check.
function _getAllShows() {
  _getShowById('');
  return Object.values(_showByIdCache || {});
}

// BRO-4317: ids read fresh from disk, so a show added earlier in the same process
// (after the require() cache above was filled) is still known. Re-read only when
// shows.json's mtime moved, so a scraper looping over one unknown id does not
// re-parse the whole file per review.
let _freshShowIds = null;
let _freshShowIdsMtime = null;
function _isKnownShowId(showId) {
  if (_getShowById(showId)) return true;
  try {
    const showsPath = _syncShowCaches();
    const mtime = fs.statSync(showsPath).mtimeMs;
    if (!_freshShowIds || mtime !== _freshShowIdsMtime) {
      const shows = require('./shows-json-path').readShowsList(showsPath);
      _freshShowIds = new Set(shows.map((s) => s && s.id).filter(Boolean));
      _freshShowIdsMtime = mtime;
    }
  } catch {
    return true; // unreadable shows.json: never block on a missing ground truth
  }
  return _freshShowIds.size === 0 || _freshShowIds.has(showId);
}

/**
 * True when this write would create a new review-texts folder for an id that is
 * not in shows.json. Enforced for the real corpus dir only (tests and tools that
 * point reviewTextsDir elsewhere opt in with options.knownShowIds); a writer that
 * genuinely stages files for a not-yet-added show passes options.allowUnknownShow.
 */
function unknownShowFolderRefused(showId, reviewTextsDir, options = {}) {
  if (options.allowUnknownShow || !showId) return false; // a missing id still fails loudly below
  if (fs.existsSync(path.join(reviewTextsDir, String(showId)))) return false;
  if (options.knownShowIds) return !new Set(options.knownShowIds).has(showId);
  if (path.resolve(reviewTextsDir) !== path.resolve(DEFAULT_REVIEW_TEXTS_DIR)) return false;
  return !_isKnownShowId(showId);
}

/**
 * Shared existing-file lookup for the wrongProduction human-clear check
 * (isHumanClearedWrongProduction, imported from stale-flag-neutralization.js)
 * — one read, reused by every URL-date guard instead of each guard hand-
 * rolling its own findExistingReviewFile call. `criticNameOrNull` is passed
 * through as-is (callers decide their own Unknown/Staff-to-null translation).
 * Guards J and K both pass `criticName !== 'Unknown' ? criticName : null` —
 * the SAME expression as the real merge-target lookup below (~line 936) — so
 * the clearance they read belongs to the file the write actually lands on.
 * Do NOT "simplify" either back to a bare `null`: that regresses BRO-3502's
 * criticName-identity fix (regression test: review-file-writer-bww-reviews-
 * guard.test.mjs, "criticName-identity fix"). Guard A passes raw
 * `input.criticName` instead only because it runs before `criticName` is
 * sanitized (line 738); the two differ solely for URL-shaped bylines.
 * @returns {object|null} the existing file's parsed data, or null if none
 */
function _lookupExistingWrongProductionData(reviewTextsDir, showId, outletId, criticNameOrNull, url) {
  const showDir = path.join(reviewTextsDir, showId);
  const existing = findExistingReviewFile(showDir, outletId, criticNameOrNull, url);
  return existing && existing.data;
}

/**
 * Create or merge a review file with consistent guards.
 *
 * @param {string} showId
 * @param {object} input
 * @param {string} input.outlet - Raw outlet name (normalized internally)
 * @param {string} [input.outletId] - Pre-normalized outlet ID (skips normalizeOutlet if provided)
 * @param {string} [input.criticName='Unknown'] - Critic name
 * @param {string} [input.url] - Review URL
 * @param {string} input.source - Source identifier (e.g. 'bww-roundup', 'dtli')
 * @param {object} [input.fields={}] - Scraper-specific fields to set/merge
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false] - Don't write files
 * @param {function} [options.onMerge] - (existing, input) => mutate existing; return false to abort write
 * @param {string} [options.reviewTextsDir] - Override default review-texts directory
 * @returns {{ action: 'new'|'updated'|'skipped', reason?: string, durable?: boolean, filepath?: string }}
 *   `durable` (skips only, BRO-2926): true when the refusal is permanent
 *   (ingest-skip-classify.js DURABLE_REJECTION_REASONS), so a poller can stop
 *   retrying it (scripts/lib/ingest-rejection-cache.js) instead of re-deriving
 *   durability from the reason string.
 */
function createOrMergeReviewFile(showId, input, options = {}) {
  const result = _createOrMergeReviewFile(showId, input, options);
  if (result && result.action === 'skipped' && result.durable === undefined) {
    result.durable = require('./ingest-skip-classify').isDurableRejection(result.reason);
  }
  // BRO-7999 R1: say WHY a held record is not on the site. Before this, a URL we
  // already held but excluded (wrongProduction, wrongShow, CV wrong-article, ...)
  // printed as a bare "Skipped: no-changes" and read as "already live".
  // Only new/updated/no-changes: a would-supersede path names the flagged file the real run
  // would retire, and a guard refusal wrote nothing (ship-check findings).
  if (result && result.filepath && (result.action === 'new' || result.action === 'updated' || result.reason === 'no-changes')) {
    // The in-memory record only where disk cannot hold the outcome: a dry run never writes, and
    // a no-op left disk equal to it. A real write classifies disk, because safeWriteReview can
    // stamp wrongProduction / wrongShow on its own copy (review-write-guard.js) after we built it.
    const useMemory = options.dryRun === true || result.reason === 'no-changes';
    // Only a rule is attached (callers compare result shapes; an included record adds nothing).
    const rule = classifyHeldOut(showId, result.filepath, useMemory ? result.record : undefined);
    if (rule) result.heldOutRule = rule;
  }
  return result;
}

/**
 * BRO-7999 R1: the per-file includability rule holding a review file out of the site,
 * or null when the per-file chain includes it (the rebuild can still drop a
 * cross-file duplicate; that pass is not visible per file). undefined = could not tell.
 * Uses the in-memory record when given (dry runs never write), else the file on disk.
 */
function classifyHeldOut(showId, filepath, record) {
  try {
    const data = record || JSON.parse(fs.readFileSync(filepath, 'utf8'));
    // The file's own show folder wins over the caller's id: a tour or cross-market reroute
    // (and a multi-show fan-out) lands the record under another show, and the show-dependent
    // rules (dates, director, unopened) must judge it against that show.
    const ownShowId = (filepath && path.basename(path.dirname(filepath))) || showId;
    const rule = require('./review-guards').explainExclusion(data, _getShowById(ownShowId) || _getShowById(showId), filepath);
    return rule || null;
  } catch (e) {
    // Never fail a write over a label, but never stay silent either (Codex ship-check).
    console.warn(`  ⚠ could not tell whether ${path.basename(filepath || '')} is held out: ${e.message}`);
    return undefined;
  }
}

// The record a result describes, for classifyHeldOut. Non-enumerable so it never
// leaks into a caller that serialises the result (ingest-outcome, logs).
function _withRecord(result, record) {
  Object.defineProperty(result, 'record', { value: record, enumerable: false });
  return result;
}

function _createOrMergeReviewFile(showId, input, options = {}) {
  const { dryRun = false, onMerge, reviewTextsDir = DEFAULT_REVIEW_TEXTS_DIR, _rerouteVisited } = options;
  // BRO-6486: a WordPress photo-attachment page is never the review; its parent
  // post is (see wordpressAttachmentParentUrl). Rewrite before every url guard.
  const attachmentParent = input && input.url ? require('./non-review-url-patterns').wordpressAttachmentParentUrl(input.url) : null;
  if (attachmentParent) input = { ...input, url: attachmentParent };
  // BRO-9840: an aggregator can keep citing an address the outlet has since redirected.
  // Use the address our own file moved to, or the same review is filed and counted twice.
  const moved = input && input.url
    ? currentUrlOfMovedReview({ showDir: path.join(reviewTextsDir, showId), url: input.url, outlet: input.outletId || input.outlet })
    : null;
  if (moved) {
    console.log(`    ↪ ${input.url} moved to ${moved.url} (already held by ${moved.filename})`);
    input = { ...input, url: moved.url };
  }
  let fields = input.fields || {};
  // A top-level input.publishDate drives the guards below but was never written:
  // only fields are spread into the file, so every ingest-urls review landed
  // undated (NY Sun on A Few Good Men, BRO-6585). Persist it like fields.publishDate.
  if (input.publishDate && !fields.publishDate) fields.publishDate = input.publishDate;
  // BRO-7149: ingest paths that skipped the extractor landed undated reviews that a person
  // then had to date. Resolve here once for every writer: page html if the caller passed it,
  // else the strict body byline (same reader the collector uses). Never overrides a date;
  // truly dateless pages stay undated. Works on a copy: the caller's `fields` is not mutated.
  if (!fields.publishDate && !input.publishDate) {
    const { resolveMissingPublishDate, undatedPageWarning } = require('./html-publish-date');
    const r = resolveMissingPublishDate({
      html: input.html || fields.html, fullText: fields.fullText || input.fullText, url: input.url, show: _getShowById(showId),
    });
    if (r) {
      input = { ...input, _publishDateResolved: true };
      fields = { ...fields, publishDate: r.date, ...(fields.dateSource ? {} : { dateSource: r.dateSource }) };
      input.fields = fields;
    } else {
      // BRO-9312: an annotation on the run, not a refusal: an undated review is still worth having.
      const warning = undatedPageWarning(input.html || fields.html, input.url);
      if (warning) console.log(warning);
    }
  }
  // BRO-4807: a lane review (provenance + productionVerified:"aggregator") is already production-verified by an
  // aggregator, so the corpus guards below stand down for it, and only for it. laneBypasses is the single predicate.
  const laneHolds = (guard) => {
    return laneBypasses({ ...input, ...fields, showId }, guard, _getShowById(showId) || {});
  };
  // Set below when a write is kept under its TRUE outlet on an aggregator URL,
  // either because it carries a preservable score OR because the write is
  // aggregator-SOURCED (task #1335) — see refiningOntoAggregator /
  // aggregatorSourceExempt below. Read again by the domain-validation guard
  // further down: that guard's job is to catch a MISTAKEN outlet/URL pairing,
  // but this pairing is a deliberate, already-vetted exception, not a mistake —
  // the outlet's own domain will never match an aggregator's domain by definition.
  let aggregatorScoreStub = false;
  let outletRegisteredForJunkCheck = true; // set by the registry guard below; true = unknown/skip

  // --- Guard: normalize outlet ---
  let outletId = input.outletId || normalizeOutlet(input.outlet);
  if (!outletId) return { action: 'skipped', reason: 'no-outlet' };

  // --- Guard: fan-archive mirror reprint (BRO-8883) ---
  // jasonraize.net reprints other papers' reviews; Show Score labels the outlet "jasonraize",
  // so each re-run of the Show Score converter re-created jasonraize--<critic>.json, the
  // cross-outlet audit's recurring suspect. Same rule gather-reviews' createReviewFile applies.
  // Asked again after the URL refinement below: a row labelled "NJ.com" on the mirror's address
  // passes here and only becomes the mirror's outlet there (BRO-10405, back on 2026-12-31).
  const isMirrorReprint = () => {
    let reg = {};
    try { reg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'outlet-registry.json'), 'utf8')).outlets || {}; } catch { /* guard fails open, like the registry-less test fixtures */ }
    return require('./archive-mirror-guard').archiveMirrorForeignCritic({ outletId, criticName: input.criticName || input.critic, url: input.url }, reg).refuse;
  };
  const labelledOutletId = outletId;
  if (isMirrorReprint()) return { action: 'skipped', reason: 'archive-mirror-reprint' };

  // --- Guard: unknown show id (BRO-4317) ---
  // rebuild-all-reviews.js skips any review-texts folder that is not a shows.json id,
  // so a write that mints a new folder for an unknown id is a review that silently never
  // counts (389 files had piled up in 120 such folders). Existing folders are left alone
  // (their fix is a move, not a refused write).
  // gather-reviews.js createReviewFile writes outside this helper; it is covered only by
  // its own shows.json check before writing.
  if (!dryRun) warnIfStampedCopy(reviewTextsDir);
  if (unknownShowFolderRefused(showId, reviewTextsDir, options)) {
    console.warn(`  ⛔ Refusing write: ${showId} is not a shows.json id, so a new ${showId}/ folder would never reach the site`);
    return { action: 'skipped', reason: 'unknown-show-id', guardRefused: true };
  }

  // --- Guard: per-show URL blocklist (BRO-3410) ---
  // _blocklist.json is what makes an operator's deletion stick. Only gather-reviews
  // and ingest-review-from-url checked it, so every other writer (scrapers, fanout,
  // recovery) could re-create a deleted file. Checking here covers all of them.
  if (input.url) {
    const blocked = findBlockedEntry(loadBlocklist(path.join(reviewTextsDir, showId)), input.url);
    if (blocked) {
      console.warn(`  ⛔ Refusing write for ${showId}: ${input.url} is blocklisted (${blocked.reason})`);
      return { action: 'skipped', reason: 'blocklisted-url' };
    }
  }

  // --- Guard: unfetchable URL (BRO-4458) ---
  // SERP discovery can hand back Google's relative redirect (/goto?url=CAE...) or a
  // cache/AMP wrapper instead of the article. No tier can fetch it, so the file
  // strands as an empty stub forever (broadwaynews/tennessean on the-body-of-mary).
  // A real URL for the same article arrives via another SERP call or source.
  if (input.url && !fields.allowNonReviewUrl && isUnresolvableRedirectUrl(input.url)) {
    return { action: 'skipped', reason: 'unresolvable-redirect-url' };
  }

  // URL-based outlet refinement. The URL is objective ground truth;
  // aggregator-supplied outlet labels can be wrong. Two cases:
  //   1. Same-domain, path-based split (e.g. timeout.com /newyork vs /london)
  //   2. Cross-domain misattribution (e.g. an aggregator credits a theguardian.com
  //      URL to "Observer" — the URL domain wins).
  // See: DTLI misattributed a Guardian review as Observer on cats-the-jellicle-ball-2026
  // (Apr 2026). That created a duplicate file and a cross-market validation failure.
  if (input.url) {
    const urlResolved = resolveOutletFromUrl(input.url);
    // NEVER refine ONTO an aggregator outlet (2026-08-09). An aggregator's domain
    // hosts ROUNDUP pages citing many outlets, so "the URL is on this domain" is
    // never evidence that the aggregator wrote this particular review. Refining
    // here would rewrite a real outlet's id to the aggregator's, which both
    // destroys the attribution AND launders the contamination past the
    // aggregator-URL write guard below: that guard permits an aggregator URL when
    // outletId IS the aggregator, so a Guardian review on a westendtheatre.com
    // roundup URL would be silently rewritten to `westendtheatre` and written as
    // the aggregator's own review.
    //
    // Keyed on the resolved OUTLET being an aggregator, not on AGGREGATOR_DOMAINS,
    // deliberately: the domain set carries westendtheatre.co.uk while every one of
    // the 395 corpus files uses westendtheatre.com (see the TLD note in
    // aggregator-domains.js). Checking the outlet catches both spellings and any
    // future aggregator domain that reaches the registry before that set.
    //
    // Genuine aggregator writes are unaffected: all four laundering display names
    // ("Did They Like It", "WestEndTheatre.com", "Theatre Reviews Limited",
    // "London Box Office") already normalize to their own outletId, so
    // urlResolved.outletId === outletId and this block never runs for them.
    const urlResolvesToAggregator = urlResolved
      && shouldRefuseAggregatorOutletRefinement(urlResolved.outletId, outletId);
    // An aggregator-SOURCE write (source='westendtheatre', 'dtli', etc.) legitimately
    // carries the roundup's own URL even when citing a real outlet's article — that's
    // the exact shape shouldSkipAggregatorUrlWrite() (below) already exempts by
    // checking isAggregatorReviewSource(source) FIRST, before ever looking at score.
    // This refusal previously had no equivalent exemption, so a genuine
    // aggregator-source citation with no extractable score (no aggregatorStars/
    // originalScore) was refused here before it ever reached that source-aware
    // guard (task #1335, found during #1325's /ship-check).
    const refiningOntoAggregator = urlResolvesToAggregator && !isAggregatorReviewSource(input.source);
    if (refiningOntoAggregator) {
      // Refuse the WRITE, not just the refinement (code review on 2c679ad4bb1).
      // Keeping the name-derived outlet leaves a real outletId on an aggregator
      // URL — which IS the zero-tolerance aggregator_url_mismatch UNLESS the file
      // carries a score sourced from the roundup, the SAME carve-out
      // shouldSkipAggregatorUrlWrite() already applies a few guards below and
      // hasAggregatorUrlMismatch() (aggregator-url-latent.js, task #1194, closed
      // 2026-08-12) applies at validation time. A scored write here is a
      // legitimate star-stub — the aggregator URL is the only URL that ever
      // existed for it — so it is allowed to land under its TRUE (name-derived)
      // outlet; outletId is deliberately left untouched, not reassigned to
      // urlResolved.outletId, so the file is never filed under the aggregator.
      //
      // An UNSCORED write stays refused: validateUrlDomain only rejects when the
      // outlet has a registered `domain`, and 361 of the 1043 registry outlets
      // have none, so letting an unscored, undomained real outlet through here
      // would still convert a mis-attributed roundup citation into a corpus file
      // with nothing worth preserving — the corpus already holds 7 files of this
      // shape on stagedoor.com from before this guard existed.
      if (!hasPreservableAggregatorScore(fields)) {
        console.warn(`  ⛔ Refusing aggregator-URL write for ${showId}: outlet "${outletId}" on roundup domain ${input.url} (URL resolves to aggregator "${urlResolved.outletId}") — not this outlet's review`);
        return { action: 'skipped', reason: 'aggregator-url-refinement-refused' };
      }
      aggregatorScoreStub = true;
      console.warn(`  ⚠️  Keeping true outlet "${outletId}" on aggregator URL ${input.url} (URL resolves to aggregator "${urlResolved.outletId}") — scored star-stub, not refining/refusing`);
    }
    if (urlResolvesToAggregator && !aggregatorScoreStub) {
      // Reached only when refiningOntoAggregator was false because the write is
      // aggregator-SOURCED (task #1335, found during #1325's /ship-check) — the
      // score-stub case already logged its own message above, inside the
      // refiningOntoAggregator branch. Keep the name-derived outletId as-is and
      // skip the general refinement logic below entirely — the Case 2
      // cross-domain branch would otherwise immediately reassign outletId to the
      // aggregator, exactly the laundering this whole block exists to prevent.
      // Also set aggregatorScoreStub so the domain-validation guard further down
      // tolerates the same EXPECTED domain mismatch it already tolerates for
      // scored star-stubs (an aggregator-sourced write on a domain-registered
      // outlet, e.g. guardian, would otherwise be re-refused there as
      // domain-mismatch immediately after being exempted here).
      aggregatorScoreStub = true;
      console.warn(`  ⚠️  Keeping true outlet "${outletId}" on aggregator URL ${input.url} (URL resolves to aggregator "${urlResolved.outletId}") — aggregator-source write, not refining/refusing`);
    }
    // refiningOntoAggregator/aggregatorScoreStub (score exemption) and the
    // isAggregatorReviewSource exemption just above both mean outletId must NOT
    // become the aggregator's — skip the general refinement logic below entirely
    // whenever the URL resolved onto an aggregator at all, or the cross-domain
    // "Case 2" branch would immediately undo that decision.
    if (!urlResolvesToAggregator && urlResolved && urlResolved.outletId !== outletId
        && !isSharedDomainOutlet(urlResolved.outletId, outletId)) {
      const registry = loadOutletRegistry();
      const urlOutlet = registry?.outlets?.[urlResolved.outletId];
      const nameOutlet = registry?.outlets?.[outletId];
      if (urlOutlet && nameOutlet && urlOutlet.domain === nameOutlet.domain) {
        // Case 1: same domain. URL is authoritative ONLY when the URL's PATH
        // informed the resolution (timeout.com/london vs /newyork). When two
        // outlets merely share a bare domain (telegraph / sunday-telegraph,
        // express-uk / sunday-express), the URL carries no edition signal —
        // overriding here would force every explicitly-labeled "Sunday
        // Telegraph" review to the daily edition (card 38b637c5 review).
        // Detect path-awareness generically: if resolving the bare origin
        // yields the same outlet as the full URL, the path added nothing and
        // the supplied name stands.
        let pathInformed = false;
        try {
          const originResolved = resolveOutletFromUrl(new URL(input.url).origin + '/');
          pathInformed = !originResolved || originResolved.outletId !== urlResolved.outletId;
        } catch { /* unparseable — keep name */ }
        if (pathInformed) {
          outletId = urlResolved.outletId;
        }
      } else if (urlOutlet) {
        // Case 2: cross-domain. URL points to a known outlet's domain, so the
        // aggregator-supplied name-derived outletId is a misattribution.
        // Prefer the URL, log the correction.
        console.warn(`  ⚠️  Outlet mismatch for ${showId}: URL=${urlResolved.outletId} (${input.url}) vs name=${outletId}. Preferring URL.`);
        outletId = urlResolved.outletId;
      }
    }
  }
  if (outletId !== labelledOutletId && isMirrorReprint()) return { action: 'skipped', reason: 'archive-mirror-reprint' };

  // --- Guard: Time Out edition (BRO-8393) ---
  // The refinement above moves a registered city edition (timeout.com/sydney)
  // onto its own outlet. A city with NO outlet (timeout.com/chicago) resolves
  // to null, so a name-derived "timeout" would be stored as T1 Time Out New
  // York. Refuse it rather than borrow that weight.
  if (input.url) {
    const editionMismatch = timeoutEditionMismatch(outletId, input.url);
    if (editionMismatch) {
      console.warn(`  ⚠️  Skipping ${showId}: ${editionMismatch.reason}`);
      return { action: 'skipped', reason: 'timeout-edition-mismatch' };
    }
  }

  // --- Guard: junk outlet ---
  if (isJunkOutlet(outletId) || isJunkOutlet(input.outlet)) {
    return { action: 'skipped', reason: 'junk-outlet' };
  }

  // --- Guard: sentence-fragment outlet IDs ---
  if (isSuspiciousOutletId(outletId)) {
    console.warn(`  ⚠️  Skipping suspicious outlet ID: "${outletId}" (likely sentence fragment from roundup parsing)`);
    return { action: 'skipped', reason: 'suspicious-outlet-id' };
  }

  // --- Guard: named non-review URL pattern (BRO-4101) ---
  // non-review-url-patterns.js's NAMED_NON_REVIEW_URL_PATTERNS (ticketing/
  // venue/event-listing host+path pairs, e.g. londontheatre.co.uk/show/NNNN)
  // was already consulted by the S5 coverage probe's classifyNonReviewUrl()
  // and audit-show-review-gap.js's discovery-time isReviewUrl() — but NOT by
  // this shared write chokepoint, so SERP discovery could still ingest and
  // score one of these pages as a "review". Confirmed live: the-last-ship-
  // west-end-2026's londontheatre.co.uk/show/47207-the-last-ship (a ticketing
  // page — synopsis + "Book tickets" copy + anonymous audience comments, no
  // critic byline) was ingested via serp-discovery, LLM-scored 82, and shipped
  // to prod before a human caught it. Checked before the aggregator-URL guard
  // below since a named non-review host is never a review regardless of what
  // outlet name/domain it happens to share.
  //
  // Scoped to isUnvettedSerpSource(input.source) — the SAME scope as
  // review-guards.js's namedNonReviewUrl rebuild-time rule, for the SAME
  // reason (ship-check adversarial review, ×2 independent reviewers): this
  // guard runs before the merge-vs-create fork below, so an UNSCOPED version
  // would silently refuse forever any future re-merge/refresh write to a
  // file like burn-this-2019/new-york-city-theatre--nicola-quinn.json — a
  // real, scored, contentTier:complete review (source: show-score-playwright)
  // whose citation URL happens to sit on a host-wide named pattern
  // (newyorkcitytheatre.com). Every OTHER source this function serves
  // (aggregator scrapers, submit-review-form) already carries its own
  // vetting elsewhere in this file (or, for submissions, in
  // validate-review-submission.js's LLM gate) — this guard's job is
  // specifically to close the gap SERP discovery had.
  if (input.url && !laneHolds('nonReview') && require('./unvetted-serp-sources').isUnvettedSerpSource(input.source)) {
    const namedReason = require('./non-review-url-patterns').namedNonReviewReason(input.url);
    if (namedReason) {
      console.warn(`  ⛔ Skipping named non-review URL: ${input.url} (${namedReason})`);
      return { action: 'skipped', reason: `named-non-review-url: ${namedReason}` };
    }
  }

  // --- Guard: aggregator URL on a real outlet (2026-08-09) ---
  // An aggregator-domain URL (theatre.reviews, show-score.com, stagedoor.com, …)
  // is a ROUNDUP page citing other outlets — not `outletId`'s own review. A file
  // written that way is the zero-tolerance `aggregator_url_mismatch` error in
  // validate-review-texts.js, and it reddens the trunk the moment an auto-clear
  // promotes it into the validated population (see lib/aggregator-url-latent.js).
  //
  // This guard already existed — but only inside gather-reviews.js createReviewFile,
  // one writer out of the ~20 that reach review-texts through this function. The
  // gap-audit ingest path (audit-show-review-gap.js → ingest-review-from-url.js →
  // here) had none, so it wrote five theatre.reviews roundups as "theatre" outlet
  // reviews and the newest held main red. Hoisting the SAME predicate to the shared
  // chokepoint is what makes the fix cover every caller rather than the two we
  // happened to read. shouldSkipAggregatorUrlWrite is deliberately narrow: it lets
  // any write carrying a real star/score through (star-stubs), and (as of task
  // #1337, see below) an aggregator-SOURCE write ONLY when it also carries a
  // score or extracted text — not on the source label alone.
  //
  // Verified against the full 42,252-file corpus before landing: it matches exactly
  // the 5 contaminated files and zero legitimate ones.
  //
  // Task #1337: the source-only exemption inside shouldSkipAggregatorUrlWrite now
  // also requires extracted text (or a score) before trusting an aggregator-source
  // label — an aggregator-source write with neither was passing this guard, only to
  // be flagged post-hoc as aggregator_url_mismatch by validate-review-texts.js. This
  // caller must therefore pass the text-signal fields through, not just source/url/
  // score, or the new gate always sees "no text" and the fix is a no-op here.
  {
    const aggregatorTextSignal = { fullText: input.fullText || fields.fullText, excerpt: input.excerpt || fields.excerpt, text: input.text || fields.text };
    for (const f of EXCERPT_FIELDS) aggregatorTextSignal[f] = input[f] || fields[f];
    if (shouldSkipAggregatorUrlWrite(
      { source: input.source, url: input.url, originalScore: fields.originalScore, aggregatorStars: fields.aggregatorStars, ...aggregatorTextSignal },
      outletId,
    )) {
      console.warn(`  ⚠️  Skipping aggregator-URL write: outletId "${outletId}" with aggregator URL ${input.url} (roundup page, not this outlet's review)`);
      return { action: 'skipped', reason: 'aggregator-url-mismatch' };
    }
  }

  // --- Guard: tour/regional review contamination (task #1150, 2026-08-09) ---
  // Regional BWW city subdirectories and local-paper tour-stop write-ups are not
  // reviews of THIS production — they're a different regional/touring mounting
  // getting filed under the original show's directory. This guard already
  // existed, but only inside gather-reviews.js's own createReviewFile — every
  // other writer reaching review-texts through this shared function had no
  // equivalent check. Hoisted after fixing two pre-existing false-positive bugs
  // in isLikelyTourReview itself (regional-category shows and BWW topic
  // verticals bwwopera/bwwdance/bwwtv were being misclassified as tour
  // contamination — see review-guards.js). Verified against the full
  // 42,251-file corpus after the fix: 201 matches, 1 plausible true positive
  // (a Dallas tour-stop review under a Broadway show entry), zero remaining
  // false positives.
  if (isLikelyTourReview(input.url, showId) && !laneHolds('tourCrossMarket')) {
    // A tour-stop review of a title with a national tour on file goes to that
    // tour instead of being dropped (BRO-4262). No tour window match = skip as before.
    const visited = _rerouteVisited || new Set();
    const tour = tourDecision(showId, _getSiblingIndex().get(showId), {
      url: input.url,
      publishDate: input.publishDate || input.fields?.publishDate,
      dateSource: input.dateSource || input.fields?.dateSource,
    });
    if (tour && !visited.has(tour.targetShowId)) {
      visited.add(showId);
      console.warn(`  ⤳ Tour reroute: ${showId} → ${tour.targetShowId} (${tour.reason})`);
      return createOrMergeReviewFile(tour.targetShowId, input, { ...options, _rerouteVisited: visited });
    }
    console.warn(`  ⚠️  Skipping tour/regional review: ${input.url} for ${showId}`);
    return { action: 'skipped', reason: 'tour-review' };
  }

  // --- Guard: unregistered outlet + empty stub (2026-05-25) ---
  // Reject writes where outletId isn't in outlet-registry AND the file carries
  // no review signal (no fullText, no excerpt). This kills the contamination
  // pattern where discovery scripts slugify an unrecognized domain (reddit,
  // metopera.org, lincolncenterfestival.org) or a title text fragment into
  // outletId and write an empty stub. Registered-but-stub files (e.g. NYSR
  // pending URL resolution) still pass because their outletId resolves.
  // Real new outlets must be added to outlet-registry.json first — that's
  // the system of record for what counts as a valid outlet.
  {
    const registry = loadOutletRegistry();
    const aliasMap = registry ? new Map() : null;
    if (registry && registry.outlets) {
      for (const [oid, odata] of Object.entries(registry.outlets)) {
        if (oid.startsWith('_')) continue;
        aliasMap.set(oid.toLowerCase(), true);
        for (const a of (odata.aliases || [])) aliasMap.set(String(a).toLowerCase(), true);
      }
      if (registry._aliasIndex) {
        for (const k of Object.keys(registry._aliasIndex)) {
          if (k !== '_note') aliasMap.set(k.toLowerCase(), true);
        }
      }
    }
    const outletKnown = aliasMap ? aliasMap.has(String(outletId).toLowerCase()) : true;
    // Keep in sync with Guard F (empty-stub detection) at lines ~345-347 —
    // aggregator scrapers can populate per-source excerpt variants instead of
    // the generic fullText/excerpt/text fields. Treat any of them as "has text"
    // so the guard doesn't drop legit aggregator-extracted reviews.
    //
    // Sourced from the canonical EXCERPT_FIELDS list (excerpt-fields.js), not a
    // second hand-rolled subset: this used to hardcode only 6 of the 10 canonical
    // fields (missing westEndTheatreExcerpt/theatreReviewsExcerpt/theStageExcerpt/
    // playbillVerdictExcerpt), so a write with ONLY one of those 4 could pass the
    // aggregator-URL guard above (which does use the full list) only to be
    // rejected here as an "empty stub" — a silent, field-name-dependent trap
    // (Codex adversarial finding, #1337 ship-check).
    const hasText = !!(
      input.fullText || fields.fullText ||
      input.excerpt || fields.excerpt ||
      input.text || fields.text ||
      EXCERPT_FIELDS.some((f) => input[f] || fields[f])
    );
    outletRegisteredForJunkCheck = outletKnown;
    if (!outletKnown && !hasText) {
      console.warn(`  ⚠️  Skipping empty stub for unregistered outlet "${outletId}" (showId=${showId}, url=${input.url || 'null'})`);
      return { action: 'skipped', reason: 'unregistered-outlet-empty-stub' };
    }
  }

  // --- Guard: domain validation ---
  const domainCheck = validateUrlDomain(input.url, outletId);
  if (!domainCheck.valid) {
    // aggregatorScoreStub means outletId is deliberately kept as the TRUE outlet
    // on an aggregator-domain URL — either a scored star-stub (see
    // refiningOntoAggregator above, task #1325) or an aggregator-SOURCED write
    // (see aggregatorSourceExempt above, task #1335) — a mismatch here is
    // EXPECTED (the outlet's real domain, e.g. theguardian.com, will never
    // match the aggregator's, e.g. westendtheatre.com), not a defect. Without
    // this, the domain guard would silently re-refuse the exact write the
    // relaxation above was just made to allow through, for every outlet that
    // HAS a registered domain — i.e. most of the target population.
    if (!aggregatorScoreStub) {
      return { action: 'skipped', reason: `domain-mismatch: ${domainCheck.reason}`, guardRefused: true };
    }
    fields.domainUnvalidated = true;
    fields.domainUnvalidatedReason = `aggregator-url stub (expected mismatch): ${domainCheck.reason}`;
    console.warn(`  ⚠️  Tolerating expected domain mismatch for aggregator-url stub: ${showId}/${outletId} — ${domainCheck.reason}`);
  }
  // Domainless registry outlet (task #782, cousin of #766's read-path fix): the guard
  // above passed with nothing actually checked. Stamp + log so this stays visible for
  // outlet-registry backfill instead of vanishing into a silent valid:true, same as any
  // real WE ghost outlet (guardian-uk/telegraph-uk class) would otherwise do on write.
  if (domainCheck.unvalidated) {
    fields.domainUnvalidated = true;
    fields.domainUnvalidatedReason = domainCheck.reason;
    console.warn(`  ⚠️  Unvalidated domain for ${showId}/${outletId}: ${domainCheck.reason}`);
  }

  // --- Guard N: adults-only review offered to the family twin (BRO-9780) ---
  // Reroute before any lookup or merge, so no family-row record is touched.
  if (input.source !== 'manual-entry') {
    const variant = findAdultsVariantMismatch(input.url, _getShowById(showId), _getAllShows());
    if (variant) {
      console.warn(`  ⚠️  Adults-variant reroute: ${showId} → ${variant.routeTo} (${variant.reason})`);
      return createOrMergeReviewFile(variant.routeTo, input, options);
    }
  }

  // --- Guard A: Cross-market sibling reroute (+ Guard H URL rejection) ---
  // Delegated to scripts/lib/market-routing.js so gather-reviews.js and this
  // writer share one decision function. Thresholds preserved: sibling ≤30d,
  // current >90d (full-date Tier 1); pickRerouteTarget (Tier 2 by year).
  // Visited set prevents recursion cycles. See card 34c637c5-416f-81cf.
  {
    const pubDateStr = input.publishDate || input.fields?.publishDate;
    const showCategory = _getShowCategory(showId);
    const visited = _rerouteVisited || new Set();
    // BRO-2110: deliberately no existingRecord / recordMisroute here (this path
    // never had either); adding them is a separate behavior change.
    const decision = laneHolds('tourCrossMarket') ? { action: 'accept' } : resolveWriteTarget({
      showId,
      url: input.url,
      outletId,
      publishDate: pubDateStr,
      dateSource: input.dateSource || input.fields?.dateSource,
      category: showCategory,
      allowCrossMarket: fields.allowCrossMarket === true,
      visited,
      siblingIndex: _getSiblingIndex(),
      text: fields.fullText || null,
    });
    if (decision.action === 'reject') {
      console.warn(`  ⛔ Cross-market guard: rejecting ${outletId}/${input.criticName || 'Unknown'} for ${showId} — ${decision.reason}`);
      return { action: 'skipped', reason: decision.reason };
    }
    if (decision.action === 'reroute') {
      console.warn(`  ⚠️  Cross-market reroute: ${showId} → ${decision.targetShowId} (${decision.reason})`);
      return createOrMergeReviewFile(decision.targetShowId, input, { ...options, _rerouteVisited: visited });
    }
    // Accept-with-flag: classifier wants the file written but with a flag stamped
    // on the payload (e.g. ambiguous same-title-different-production cases where
    // we can't confidently reroute but the production likely doesn't match the
    // current show). Follow-up to a169936e48 — wires the dead code path through.
    if (decision.action === 'accept' && decision.flag) {
      if (decision.flag === 'wrongProduction') {
        // Guard: don't stamp wrongProduction if a human has already made a
        // manual decision on this file. The downstream merge in
        // _mergeIntoExisting() uses `!existing[key]` to gate writes — and
        // `!false === true`, so stamping here would CLOBBER a human's
        // explicit `wrongProduction: false` (the inverse of the bug we're
        // fixing). See _isHumanClearedWrongProduction's doc for the 4 signals.
        const existingData = _lookupExistingWrongProductionData(
          reviewTextsDir, showId, outletId,
          (input.criticName && input.criticName !== 'Unknown') ? input.criticName : null,
          input.url
        );
        const humanCleared = _isHumanClearedWrongProduction(existingData);
        if (humanCleared) {
          console.warn(`  ⏭️  Skipping wrongProduction stamp for ${showId}/${outletId}: human override in place`);
        } else {
          fields.wrongProduction = true;
          fields.wrongProductionReason = decision.reason || 'ambiguous-production';
          if (decision.signalsByCandidate) {
            fields.ambiguousProductionSignals = decision.signalsByCandidate;
          }
          console.warn(`  ⚠️  Ambiguous production for ${showId}/${outletId}: stamping wrongProduction (${fields.wrongProductionReason})`);
        }
      } else {
        console.warn(`  ⚠️  Unknown decision.flag from resolveWriteTarget: "${decision.flag}" (showId=${showId}, outletId=${outletId}) — proceeding without flag`);
      }
    }
  }

  // --- Guard E0: roundup PAGE ingested as the host outlet's own review → refuse ---
  // A multi-outlet roundup page (Playbill "what do the critics think of",
  // WOS/Stage/LBO/WET round-ups, BWW Review-Roundup and /reviews/{slug}) filed
  // under the roundup host's OWN outletId is not a review: its fullText quotes
  // other critics and its byline is the compiler. Guards E/E1 used to stamp
  // isRoundupArticle and write anyway, which left a "complete" file that any
  // later flag-clear, re-ingest or fast-path rebuild could ship as a review
  // (other-desert-cities-2026/playbill--meg.json, 2026-10). Refuse the write.
  // isRoundupPageAsReview is keyed on outletId, so a review merely SOURCED from
  // a roundup under a different outlet still writes (stamped below if needed),
  // and it honours a human clear (isRoundupArticle:false / clearedNote) passed in.
  if (input.url && !laneHolds('roundupUrlSwap')
      && isRoundupPageAsReview({ ...fields, url: input.url, outletId })) {
    const why = isRoundupUrl(input.url).reason || 'roundup page';
    console.warn(`  ⏭️  Refusing roundup page as ${outletId} review for ${showId}: ${input.url} (${why})`);
    return { action: 'skipped', reason: `roundup-page-as-review: ${why}`, guardRefused: true };
  }

  // --- Guard E: BWW Review-Roundup page detection ---
  // If the URL IS a BWW Review-Roundup page itself (not a review discovered FROM
  // a roundup), auto-flag it. The CI audit (audit-review-contamination.js) catches
  // these after the fact, but this prevents them at write time.
  // Distinct from isRoundupUrl() which handles site-specific aggregator roundup pages.
  if (input.url && !laneHolds('roundupUrlSwap') && /\/article\/Review-Roundup-/i.test(input.url)) {
    // Allow through but mark as roundup so rebuild excludes from scoring
    fields.isRoundupArticle = true;
    fields.roundupArticleReason = 'auto: URL matches BWW Review-Roundup page pattern';
  }

  // --- Guard E1: BWW /reviews/{slug} critics-aggregation page detection ---
  // BWW's /reviews/{slug} page is a critics-average widget quoting OTHER
  // outlets, not an individual BWW review (distinct from /article/... which
  // IS a BWW-authored review). Ingested as a 13th T1 review on
  // the-whoopi-monologues-off-broadway-2026 (2026-07-14): score came from the
  // average widget, criticName from a quoted outlet's JSON-LD Person markup.
  // Gated on outletId (via isRoundupPageAsReview), not URL alone, so a review
  // legitimately SOURCED from this page under a different outlet still writes —
  // same policy the rebuild-time gate already applies to WOS/Stage/LBO/WET.
  // Skip when Guard E already flagged — since isRoundupUrl gained the
  // /article/Review-Roundup- pattern (df046f73aaa), isRoundupPageAsReview
  // also matches those URLs and was overwriting E's more specific reason
  // (broke the Guard E unit test on main, 2026-07-19).
  if (!fields.isRoundupArticle && !laneHolds('roundupUrlSwap') && isRoundupPageAsReview({ url: input.url, outletId })) {
    fields.isRoundupArticle = true;
    fields.roundupArticleReason = `auto: roundup page ingested as review (${isRoundupUrl(input.url).reason})`;
  }

  // --- Guard E2: LBO Review-Round-Up page detection ---
  // London Box Office publishes aggregator roundups at /news/post/Review-Round-Up%3A-...
  // (and `review-round-up-...`) URLs. The actual roundup pages alternate hyphenation;
  // the older `review-roundup` (1-hyphen) form was already caught by isRoundupUrl.
  // NOTE: The `source: lbo-roundup` field is a discovery-path tag — many files with
  // that tag are full Stuart King individual reviews at `/news/post/{show-slug}-review`
  // URLs. Don't auto-flag on source — only on URL pattern.
  if (input.url && !laneHolds('roundupUrlSwap') && /\/news\/post\/(?:review-round[-_ ]?up|Review-Round-?Up)/i.test(input.url)) {
    fields.isRoundupArticle = true;
    fields.roundupArticleReason = 'auto: URL matches LBO Review-Round-Up page pattern';
  }

  // --- Guard E3: review-roundup DIGEST detection (content/byline, outlet-agnostic) ---
  // Catches roundup compilations stored under an individual outlet id — chiefly
  // WestEndTheatre.com roundup landing pages mis-attributed to telegraph/timeout/
  // standard with the WET staff byline (63 found 2026-06-30). Guard E/E2 only
  // covered BWW/LBO URL patterns. Detection is content-based (digest phrasing /
  // publication-name-as-critic / known WET roundup author) so it won't fire on a
  // real critic's excerpt relayed via an aggregator. Skip if already flagged.
  if (!fields.isRoundupArticle && !laneHolds('roundupUrlSwap')) {
    const digest = detectRoundupDigest({
      fullText: input.fullText || fields.fullText,
      criticName: input.criticName || fields.criticName,
      url: input.url,
      outletId,
    });
    if (digest) {
      fields.isRoundupArticle = true;
      fields.roundupArticleReason = `auto: ${digest.reason}`;
    }
  }

  // --- Guard E4: "critical consensus" pull-quote compilation (outlet-agnostic) ---
  // Catches compilation pages stored under an individual critic's OWN byline
  // that quote several OTHER outlets' reviews verbatim with no "Roundup"
  // wording anywhere — e.g. New York Theater's (newyorktheater.me) "critical
  // consensus" posts, bylined to the site's own writer (task #1888). Unlike
  // Guard E3 above, not gated to one aggregator host: detection is purely
  // content-based (3+ distinct outlet attributions — comma-shape "{Name},
  // {Outlet}.", prose "{Outlet}'s {Critic}", or "{Critic} of {Outlet}", each
  // requiring a quoted excerpt in the trailing span — or a consensus-intro
  // phrase corroborated by 2+; BRO-2520 added the possessive/"of"-prose
  // shapes after Gold Derby's "sampling of the critical reaction"
  // compilation slipped past the original comma-only shape), so it won't
  // fire on a real critic's review that quotes one rival in passing. Skip if
  // already flagged.
  if (!fields.isRoundupArticle && !laneHolds('roundupUrlSwap')) {
    const compilation = detectPullQuoteCompilation({
      fullText: input.fullText || fields.fullText,
      outletId,
      criticName: input.criticName || fields.criticName,
    });
    if (compilation) {
      fields.isRoundupArticle = true;
      fields.roundupArticleReason = `auto: ${compilation.reason}`;
    }
  }

  // --- Guard F: Empty unknown rejection ---
  // Don't create files for unknown critics with no URL and no text content.
  // These are pure scrape garbage that clutter the directory.
  // Sanitize first: a URL-shaped byline (scraper grabbed the link href, not the
  // text — e.g. "https://observer.com/author/rex-reed") is coerced to a clean
  // personal name or 'Unknown' BEFORE filename/dedup/guards run, so a URL can
  // never be persisted as criticName. Save-time mirror of validate-data's
  // [headline-critic]/[url-critic] gate. See byline-normalization.js.
  // BRO-9034: then drop a publication run onto the name ("Scott L. Miley For The Herald Bulletin").
  let criticName = stripOutletFromByline(sanitizeCriticName(input.criticName) || 'Unknown', outletId);
  // BRO-5499: where the article prints its own byline line (TheaterScene.net "Posted on <date> by X in"),
  // that line beats a scraped / aggregator-supplied name (the site editor is credited on other critics' pages).
  const printedByline = printedBylineOverride(outletId, input.fullText || fields.fullText, input.url, criticName === 'Unknown' ? null : criticName);
  if (printedByline && sanitizeCriticName(printedByline) && normalizeCritic(printedByline) !== normalizeCritic(criticName)) {
    console.warn(`  ✎ Byline: ${outletId} page prints "${printedByline}", replacing "${criticName}"`);
    criticName = sanitizeCriticName(printedByline);
  }
  // BRO-10332: a show title read as the byline names nobody. Settle it before the filename is chosen, so the
  // record lands as --unknown and applyPageByline can still fill in the real critic.
  const titleShow = require('./review-write-guard')._getShowById(showId);
  if (titleShow && require('./critic-name-title').isTitleByline(criticName, titleShow.title)) criticName = 'Unknown';
  // Guardian hosts the Observer too. Use the final byline before naming the
  // file, including SERP and roundup inputs without publication metadata.
  outletId = guardianReviewOutletId({ outletId, criticName, url: input.url, guardianApi: fields.guardianApi });
  if (!laneHolds('scraperGarbage') && criticName === 'Unknown' && !input.url && !fields.fullText
      && !require('./aggregator-excerpt-labels').getAggregatorExcerpts(fields).length) {
    return { action: 'skipped', reason: 'empty-unknown: no URL, no text, unknown critic' };
  }
  // --- Guard F3 (BRO-7569): an Unknown-critic row with no URL is a placeholder, not a second review ---
  // The NYC Theatre roundup writes `<outlet>--unknown.json` (no url, no critic, excerpt only) for every
  // outlet it lists, even when a named review of that show by that outlet is already stored. 95 of the
  // 217 open 2025-26 full-text gaps were such placeholders beside a complete named review; each reads as
  // a stub forever because it has nothing to fetch. Skip when this outlet already has a usable named
  // file for the show (its own url, not flagged away): the placeholder adds no review.
  if (criticName === 'Unknown' && !input.url && !fields.fullText && !input.fullText && outletId && showId) {
    try {
      const dir = path.join(reviewTextsDir, showId);
      const covered = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => {
        if (!f.startsWith(`${outletId}--`) || !f.endsWith('.json') || f === `${outletId}--unknown.json`) return false;
        let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; }
        return !!d.url && !d.wrongShow && !d.wrongProduction && !d.isRoundupArticle && !d.duplicateOf && !d.isNonReview
          && (d.contentTier === 'complete' || String(d.fullText || '').length >= 800); // a stub/excerpt sibling is not coverage (same rule as cleanup-unknown-placeholders)
      });
      if (covered) return { action: 'skipped', reason: 'unknown-no-url-outlet-already-covered: a named review by this outlet exists for the show' };
    } catch { /* fail open: the guard only prevents a placeholder */ }
  }
  // --- Guard F2: credited-person-as-critic rejection ---
  // A byline that is a CREATIVE TEAM member of this same show is not a review;
  // it is a mis-parsed roundup row. how-to-dance-in-ohio-2023 produced exactly
  // this file three times ("Sammi Cannold", the show's Director, with an article
  // headline as outletId and null url/publishDate/fullText). validate-data.js
  // already ERRORS on it, so each occurrence reddened main and was deleted by
  // hand — twice — while the source archive kept the row and the next extraction
  // re-wrote it. Detection after ingest cannot break that loop; refusing the
  // WRITE can. Same predicate object as the validator (CLAUDE.md §15), so the
  // two can never drift apart.
  //
  // Scoped to the CREATIVE match only, deliberately. The validator treats a CAST
  // match as a WARNING, not an error, because performer-bylined pieces are a real
  // (if rare) genre and a stricter save-time rule than the validation rule would
  // silently discard data no gate ever objected to.
  //
  // Operator-supplied rows are exempt: a human who typed this in has already made
  // the judgement, and BRO-2916's lesson is that manual entries must never be
  // dropped by an automated dedup/rejection pass. The SOURCE is the load-bearing
  // half of this test — scripts/ingest-manual-review.js sets only
  // `source: 'manual-entry'` and its score is optional, so keying the exemption
  // on humanReviewScore alone would exit(1) on an unscored operator ingest of a
  // genuine dual-role author. A review round caught that; the test that "proved"
  // the exemption had supplied a score and so could never have seen it.
  // (the guard itself runs further down, in the NEW-file region beside Guard I —
  // see "Guard F2" there. It must not reject MERGES into files that already
  // exist: audit-show-review-gap.js re-ingests an empty-bodied flagged review
  // under that file's own criticName specifically so the writer merges and the
  // file self-heals, and rejecting there would burn all three recovery attempts
  // in flagged-recovery.js without ever filling the body.)

  const criticSlug = normalizeCritic(criticName);

  // --- Guard G: Critic-registry misattribution detection ---
  // If a non-freelancer critic has a known primaryOutlet and the incoming
  // outletId isn't in their knownOutlets, this is likely a misattribution
  // from an aggregator or SERP. Flag the file rather than skipping, so we
  // don't lose data — the flag causes rebuild to exclude it from scoring.
  // Note: _misattributionDetected is set here but the flag is only written to
  // NEW files (below). On merge, we skip setting it to avoid re-flagging files
  // where suspectedMisattribution was manually cleared to false (the merge
  // logic treats false as falsy and would overwrite it).
  let _misattributionDetected = false;
  let _misattributionReason = '';
  if (criticSlug !== 'unknown' && outletId) {
    const registry = _getCriticRegistry();
    const entry = registry[criticSlug];
    const knownOutlets = entry?.knownOutlets || [];
    // Until the registry is regenerated, this critic's history can sit under the long byline's key (BRO-9034).
    const knownAsLongByline = () => Object.values(registry).some((e) => e && e !== entry && (e.knownOutlets || []).includes(outletId)
      && normalizeCritic(stripOutletFromByline(e.displayName, outletId)) === criticSlug);
    if (entry && !entry.isFreelancer && knownOutlets.length > 0 && !knownOutlets.includes(outletId) && !knownAsLongByline()) {
      _misattributionDetected = true;
      _misattributionReason = `critic "${entry.displayName}" has primaryOutlet="${entry.primaryOutlet}" (${entry.totalReviews} reviews); found at "${outletId}" which is not in knownOutlets`;
      console.warn(`  ⚠️  Misattribution guard: ${entry.displayName} at ${outletId} (primary: ${entry.primaryOutlet}) for ${showId}`);
    }
  }

  // Guard H (URL/outlet rejection) merged into Guard A above via classifyMarketRouting.

  // --- Guard J: unknown-critic wrongProduction via URL date (task #1150, 2026-08-09) ---
  // When a review has no named critic, extract the publish date from the URL
  // path and flag wrongProduction if it falls outside the show's window — the
  // same URL-date fallback other guards apply, but scoped (inside the helper
  // itself) to Unknown/Staff bylines only, since named critics legitimately
  // carry pre-transfer/out-of-town coverage a bare date can't distinguish from
  // a different production. This guard already existed only in gather-reviews.js
  // (called right before its own write); every other writer reaching
  // review-texts through this function had no equivalent. Flag-not-skip, same
  // as Guard A's wrongProduction stamp below — the file is still written, just
  // excluded from scoring until reviewed. Runs before the create-vs-merge
  // fork below (mirrors gather's placement); on a merge, the default field
  // merge only fills wrongProduction if the existing file doesn't already
  // have it, so an existing human/CV verdict is never clobbered.
  // Corpus-scanned against the full 42,251-file review-texts corpus (task
  // #1150): 2 unknown-critic files match this predicate, 1 "legit" (a 2013
  // file, low-stakes) — matches gather's own existing behavior on identical
  // inputs today, so hoisting introduces no new false-positive class. Called
  // unconditionally — the helper self-gates on criticName internally, so no
  // outer Unknown check is needed here.
  if (!fields.wrongProduction && !laneHolds('wrongProduction')) {
    const wpReason = getWrongProductionReasonForUnknownCritic(
      { url: input.url, criticName },
      _getShowById(showId),
    );
    if (wpReason) {
      // Same human-clear guard as the classifyMarketRouting flag stamp above —
      // `!existing.wrongProduction` in the merge loop is `true` for an explicit
      // `wrongProduction: false`, so stamping here unconditionally would clobber
      // a verified-correct human decision. Uses the SAME criticName resolution
      // as the real merge-target lookup below (`criticName !== 'Unknown' ? ... : null`)
      // — passing a bare `null` here would risk checking a different file's
      // clearance than the one the merge step actually writes to, for the rare
      // case this guard fires on a non-Unknown/Staff byline it wasn't gated on.
      const existingWpData = _lookupExistingWrongProductionData(
        reviewTextsDir, showId, outletId, criticName !== 'Unknown' ? criticName : null, input.url
      );
      const humanClearedWp = _isHumanClearedWrongProduction(existingWpData);
      if (humanClearedWp) {
        console.warn(`  ⏭️  Skipping unknown-critic wrongProduction stamp for ${showId}/${outletId}: human override in place`);
      } else {
        fields.wrongProduction = true;
        fields.wrongProductionReason = wpReason;
        console.warn(`  ⚠️  ${wpReason} (${showId}/${outletId})`);
      }
    }
  }

  // --- Guard L: sibling-production cast mismatch (BRO-5499) ---
  // A review whose text names two or more cast members of a same-title sibling production
  // (same market) and none of THIS production's cast/creatives is a review of the other
  // production. Sea Wall 2026 (Andrew Scott) held the 2019 Gyllenhaal/Sturridge review, scored 88:
  // no publishDate, Unknown critic, so Guards J/K (URL-date) failed open. Flag-not-skip, with the
  // same human-clear exemption as Guard J. Pure predicate: sibling-production-cast.js.
  if (!fields.wrongProduction && !laneHolds('wrongProduction')) {
    const siblingMismatch = findSiblingProductionCastMismatch(
      input.fullText || fields.fullText, _getShowById(showId), _getAllShows(),
      { publishDate: input.publishDate || fields.publishDate },
    );
    if (siblingMismatch) {
      const existingSibData = _lookupExistingWrongProductionData(
        reviewTextsDir, showId, outletId, criticName !== 'Unknown' ? criticName : null, input.url
      );
      if (_isHumanClearedWrongProduction(existingSibData)) {
        console.warn(`  ⏭️  Skipping sibling-cast wrongProduction stamp for ${showId}/${outletId}: human override in place`);
      } else if (existingSibData && existingSibData.assignedScore != null) {
        // A merge into a file that is already scored and live is not re-judged here: the content
        // verifier and the audit own it (a good review that cites the original cast must not be
        // excluded by a later re-collect). The guard is for NEW reviews (BRO-5499 review).
        console.warn(`  ⏭️  Skipping sibling-cast wrongProduction stamp for ${showId}/${outletId}: existing file is already scored`);
      } else {
        fields.wrongProduction = true;
        fields.wrongProductionReason = siblingMismatch.reason;
        console.warn(`  ⚠️  ${siblingMismatch.reason} (${showId}/${outletId})`);
      }
    }
  }

  // --- Guard M: same-title sibling named in the text (BRO-9342) ---
  // Bourne's Cinderella (Sadler's Wells) reviews landed live on the Lyric Hammersmith panto:
  // Guard L needs this show's cast on file and its title match misses "Matthew Bourne's X".
  // Text-only evidence (sibling venue / possessive creator, concurrent runs), see
  // same-title-sibling-guard.js. Flag-not-skip with Guard L's human-clear and already-scored exemptions.
  if (!fields.wrongProduction && !fields.wrongShow && !laneHolds('wrongProduction')
      && input.source !== 'manual-entry') {
    const sameTitleSib = findSameTitleSiblingMismatch(
      input.fullText || fields.fullText, _getShowById(showId), _getAllShows(),
    );
    if (sameTitleSib) {
      const existingM = _lookupExistingWrongProductionData(
        reviewTextsDir, showId, outletId, criticName !== 'Unknown' ? criticName : null, input.url
      );
      if (_isHumanClearedWrongProduction(existingM) || (existingM && (existingM.assignedScore != null || existingM.wrongShow === false))) {
        console.warn(`  ⏭️  Skipping same-title-sibling wrongShow stamp for ${showId}/${outletId}: human override or already scored`);
      } else {
        fields.wrongShow = true;
        fields.wrongShowReason = sameTitleSib.reason;
        if (sameTitleSib.routeTo) fields.wrongShowNote = `BRO-9342: belongs to ${sameTitleSib.routeTo}`;
        console.warn(`  ⚠️  ${sameTitleSib.reason} (${showId}/${outletId})`);
      }
    }
  }

  // --- Guard K: BWW cross-production wrongProduction via URL date (BRO-3502) ---
  // Extends BRO-916 (originally only wired into gather-reviews.js's own
  // createReviewFile) to this shared write chokepoint. Two BWW-sourced review
  // shapes reach createOrMergeReviewFile today with zero URL-date protection
  // beyond Guard J's Unknown/Staff-only check above:
  //   • source: 'bww-roundup'  — scrape-bww-reviews.js's own roundup-page
  //     extraction (extractBwwRoundupData, saveReview()), a SEPARATE producer
  //     of 'bww-roundup' entries from gather-reviews.js's extractBWWRoundupReviews
  //     (which already gets the BRO-916 guard, but only at its own inline
  //     write call — never at this chokepoint).
  //   • source: 'bww-reviews'  — scrape-bww-reviews.js's dedicated /reviews/
  //     {slug} page extraction (extractBwwReviewsPageData), which never had
  //     any BWW-specific date guard at all.
  // Both are BWW-assembled PAGES (roundup anchor/JSON-LD parsing, or the
  // per-show /reviews/ page's div.one-feed blocks) — the same page-assembly
  // contamination risk BRO-916's incident (Alexander Cohen / "The Fear of
  // 13") documented, independent of whether the byline is BWW's own or a
  // real named critic. getWrongProductionReasonForBww (review-guards.js)
  // self-gates on review.source, so it is safe to call unconditionally here.
  // Mirrors gather-reviews.js:3895-3904's field-write pattern exactly: sets
  // ONLY wrongProductionNote (never wrongProductionReason), so a later
  // priorRuns declaration can still auto-clear it via wrong-production-
  // autoclear.js's DATE_GUARD_PREFIXES match on the "Auto-flagged:" prefix.
  //
  // Corpus-scanned against the full data/review-texts corpus (BRO-3502,
  // 2026-09-15): of 7,063 existing bww-roundup/bww-reviews files, 4 hit this
  // predicate (3,803 after excluding files already wrongProduction:true).
  // Spot-checked all 4: 2 were confirmed LIVE contamination this guard's
  // predicate correctly identifies but — being write-time-only — cannot
  // retroactively fix on its own: a Guardian/Lyn Gardner "Jesus Christ
  // Superstar" review dated 84 days after the 2012 Broadway production
  // closed (a different, later production/tour, scored as if it were this
  // one) and a "Life of Pi" review dated 573 days after the 2023 Broadway
  // closing (the touring production, same contamination shape) — both
  // remediated by a one-off stamp in the same BRO-3502 pass, matching this
  // guard's exact field-write pattern. The other 2 hits are already excluded
  // from scoring by unrelated content-quality flags (contentTier: invalid /
  // nonReviewType: preview, contentVerification.wrongArticle: true) before
  // this guard ever runs, so
  // stamping wrongProduction on them is additive, not newly harmful — same
  // "hoist introduces no new false-positive class" bar Guard J's own comment
  // above documents for task #1150 (42,251-file scan, 2 hits, 1 legit).
  //
  // Known limitation shared with Guard J above (not new to this guard): this
  // check runs on `input.url` — the INCOMING candidate URL — before the
  // create-vs-merge fork below decides whether that candidate is even
  // accepted (maybeUpgradeUrl, in _mergeIntoExisting) or rejected in favor of
  // an existing file's already-correct URL. A rejected candidate can still
  // leave its wrongProduction stamp behind on the existing (correct) file.
  // Pre-existing architectural shape of this chokepoint, not something
  // BRO-3502 restructures (Codex adversarial review flagged this; fixing it
  // needs reordering guards around the merge decision for both Guard J and K
  // together, out of this fix's scope).
  if (!fields.wrongProduction && !laneHolds('wrongProduction')) {
    const bwwReason = getWrongProductionReasonForBww(
      { url: input.url, source: input.source },
      _getShowById(showId),
    );
    if (bwwReason) {
      // Same criticName resolution as the real merge-target lookup below
      // (the `findExistingReviewFile` call that feeds _mergeIntoExisting,
      // `criticName !== 'Unknown' ? criticName : null`) — unlike
      // Guard J above, Guard K commonly fires with a REAL named critic (a
      // roundup/reviews page entry with a genuine byline), so a bare `null`
      // here could find a different existing file than the one this write
      // will actually merge into (e.g. a second critic at the same outlet),
      // missing that file's human-clear breadcrumb (Codex adversarial review,
      // BRO-3502 ship-check).
      const existingBwwData = _lookupExistingWrongProductionData(
        reviewTextsDir, showId, outletId, criticName !== 'Unknown' ? criticName : null, input.url
      );
      const humanClearedBww = _isHumanClearedWrongProduction(existingBwwData);
      if (humanClearedBww) {
        console.warn(`  ⏭️  Skipping BWW cross-production stamp for ${showId}/${outletId}: human override in place`);
      } else {
        fields.wrongProduction = true;
        fields.wrongProductionNote = `${bwwReason} (BWW cross-production)`;
        console.warn(`  ⚠️  ${bwwReason} (BWW cross-production) (${showId}/${outletId})`);
      }
    }
  }

  const showDir = path.join(reviewTextsDir, showId);

  // --- Guard: show directory hidden by a sparse checkout ---
  // Nothing on disk to merge into does not mean nothing exists: in a sparse
  // clone the show's real files are on origin, and a create here would
  // replace them wholesale on the next commit (2026-09-25, the-children-2017
  // WSJ review; see sparse-checkout-guard.js). Refuse instead of guessing.
  if (isShowDirHiddenBySparseCheckout(reviewTextsDir, showId)) {
    console.warn(`  ⛔ Refusing write: ${showId}/ is tracked but outside this sparse checkout — add it to the sparse set and re-run`);
    return { action: 'skipped', reason: 'show-dir-outside-sparse-checkout', guardRefused: true };
  }

  // --- Guard N: same-title sibling production already holds this url (BRO-5298) ---
  // Guard I below refuses a NEW file whose url another show holds, but a write
  // that MERGES into an existing file here (outlet + critic match) and fills or
  // swaps its url only checked this show's own folder, so one article ended up
  // counted on two productions of the same title (BRO-4674: 10 pairs, e.g. the
  // 2025 Times review on the-comedy-about-spies-west-end-2026). Runs before the
  // create/merge fork so both paths are covered; decision in
  // sibling-same-url.js siblingUrlHolder (exemptions documented there). Same
  // escape hatches as Guard I (fields.allowCrossShowUrl) plus operator entries
  // and aggregator-verified lane reviews. Shows with no same-title sibling
  // never reach the corpus-wide url index.
  if (input.url && fields.allowCrossShowUrl !== true && input.source !== 'manual-entry'
      && fields.wrongProduction !== true && !laneHolds('wrongProduction')) {
    const siblingIndex = _getSiblingIndex();
    const sibEntry = siblingIndex.get(showId);
    if (sibEntry && sibEntry.siblings && sibEntry.siblings.length) {
      const owners = findCrossShowOwners(input.url, showId, reviewTextsDir);
      const holder = owners.length ? siblingUrlHolder({
        showId,
        owners,
        siblingIndex,
        visited: _rerouteVisited,
        targetHoldsUrl: showDirHoldsUrl(showDir, input.url),
      }) : null;
      if (holder) {
        console.warn(`  ⛔ Sibling-production URL: ${input.url} is live at ${holder.showId}/${holder.file} (same title) — refusing write under ${showId}`);
        return { action: 'skipped', reason: `cross-show-url-owned:${holder.showId}`, siblingFile: path.join(holder.showId, holder.file) };
      }
    }
  }

  // --- Try to find existing file ---
  // Use the (possibly URL-refined) outletId for the filename, not the raw input.outletId
  let filename = generateReviewFilename(outletId, criticName);
  let filepath = path.join(showDir, filename);

  // Cross-scraper dedup: find by outlet+critic regardless of filename format.
  // Use the refined outletId (not input.outlet) so URL-based disambiguation is respected —
  // e.g. after refinement, outletId='timeout-london' not 'timeout' for timeout.com/london URLs.
  let existing = findExistingReviewFile(showDir, outletId, criticName !== 'Unknown' ? criticName : null, input.url);
  // BRO-9034: a flagged file under the long byline is found only by its own filename, so the
  // stripped name must not mint a clean twin beside it.
  const rawName = sanitizeCriticName(input.criticName) || 'Unknown';
  if (!existing && rawName !== criticName && !fs.existsSync(filepath)) {
    const rawPath = path.join(showDir, generateReviewFilename(outletId, rawName));
    if (fs.existsSync(rawPath)) { filename = path.basename(rawPath); filepath = rawPath; }
  }

  // --- BRO-6747: junk body parked under the WRONG outlet slot ---
  // An explicit-url ingest of a clean article whose url is already held by a
  // sibling file whose body is a page dump (a raw HTML document filed under
  // broadway-blog for a 1minutecritic.com url): findExistingReviewFile's pass 0
  // is outlet-gated, so the clean fetch would become a second file and the
  // url-collision guard would keep the junk one primary. Move the junk file to
  // the right slot (safeRenameReview, retagging its outlet) so the body
  // replacement in _mergeIntoExisting lands on it. Same url, junk-vs-clean, not
  // locked/manual; anything else is left to the normal path.
  if (!existing && input && input.replaceBadBody === true && input.url && typeof fields.fullText === 'string'
      && !fs.existsSync(filepath)) {
    const junk = require('./junk-body');
    const { sameArticleUrl } = require('./review-url-collision');
    let siblings = [];
    try { siblings = fs.readdirSync(showDir).filter((f) => f.endsWith('.json')); } catch { /* no dir yet */ }
    for (const f of siblings) {
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8')); } catch { continue; }
      if (!data || !data.url || String(data.outletId || '') === String(outletId)) continue;
      if (data._locked === true || data.manualContentTier || data.multiShowSplitParent === true) continue;
      if (data.humanReviewScore != null || data.wrongProduction || data.wrongShow || data.duplicateOf
          || /^(manual|human|audit)[-_]/i.test(String(data.rejectedBy || ''))) continue;
      if (String(data.criticName || '').trim().toLowerCase() !== String(criticName || '').trim().toLowerCase()) continue;
      if (!sameArticleUrl(data.url, input.url) || !junk.isCleanReplacementForJunk(data.fullText, fields.fullText)) continue;
      if (dryRun) { existing = { path: path.join(showDir, f), data }; break; }
      const moved = { ...data, outletId };
      const outletLabel = input.outlet || fields.outlet;
      if (outletLabel) moved.outlet = outletLabel;
      moved.outletRelocatedFrom = data.outletId || null;
      const rename = safeRenameReview(path.join(showDir, f), filepath, { newData: moved });
      if (rename && rename.wrote !== false) {
        console.log(`  ↪ Moved junk-body file ${f} to ${filename} (url belongs to ${outletId})`);
        existing = { path: filepath, data: moved };
        break;
      }
    }
  }

  // --- Slot collision for a LANE review (BRO-4805, BRO-4782 wiring A) ---
  // The slot (outlet + critic) already holds a DIFFERENT review that the corpus flagged (wrongProduction, rejected,
  // duplicateOf...). Merging the lane review into it would inherit the flag and hide a review an aggregator already
  // verified for tonight; refusing would drop it. It gets its OWN file named by outlet + critic + night instead, and a
  // re-run finds that file again (idempotent). Only a lane review is redirected, and only off a flagged file (or another
  // lane file) with a different URL: the same URL is the same review and merges as always, an unflagged ordinary slot
  // merges as always.
  let laneRedirected = false;
  if (laneHolds('wrongProduction')) {
    const night = ((input.openingNightLane || fields.openingNightLane) || {}).night;
    let slot = existing && existing.data ? existing : null;
    if (!slot && fs.existsSync(filepath)) {
      try { slot = { path: filepath, data: JSON.parse(fs.readFileSync(filepath, 'utf8')) }; } catch { /* unreadable: the normal path decides */ }
    }
    const { normalizeReviewUrl } = require('./ingest-collision');
    // A flagged file is walked around; so is another LANE file for a different review (two reviews by the same critic on
    // one night must not overwrite each other: laneReviewFilename adds a URL hash for exactly that).
    if (night && slot && slot.data && (isFlaggedMergeTarget(slot.data) || slot.data.openingNightLane) && input.url
        && normalizeReviewUrl(slot.data.url || '') !== normalizeReviewUrl(input.url)) {
      const sameOutlet = new Map();
      for (const f of fs.readdirSync(showDir)) {
        if (!f.startsWith(`${outletId}--`) || !f.endsWith('.json')) continue;
        try { sameOutlet.set(f, JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8')).url || ''); } catch { /* skip unreadable */ }
      }
      const picked = require('./opening-night-lane/trust-model').laneReviewFilename({ outletId, criticName, night, url: input.url, existing: sameOutlet });
      filename = picked.filename;
      filepath = path.join(showDir, filename);
      console.warn(`  ↪ Lane review: ${path.basename(slot.path)} holds a different, flagged review; writing ${filename} instead of merging`);
      if (picked.reuse) {
        return _mergeIntoExisting(filepath, JSON.parse(fs.readFileSync(filepath, 'utf8')), { showId, outletId, input, fields, criticName, dryRun, onMerge });
      }
      laneRedirected = true;
      existing = null; // the redirected create is judged as a create: the junk-outlet and listing guards below apply to it
    }
  }

  // --- Guard: unregistered outlet on a non-review URL (BRO-2717) ---
  // An UNREGISTERED outlet on a blocked/listing/ticketing/venue/PR-shaped URL is
  // never a review outlet; refuse before it becomes a new outletId that turns
  // audit-outlet-registry --strict red. Create-only (re-merges into an existing
  // file are left alone, like BRO-4596 below); aggregator-sourced writes keep the
  // aggregator's own URL by design; submit-review-form has its own, more specific
  // guard. Escape hatch: allowNonReviewUrl (input or fields).
  if (input.url && !outletRegisteredForJunkCheck && !(existing && existing.data) && !fs.existsSync(filepath)
    && input.source !== 'submit-review-form' && !isAggregatorReviewSource(input.source) && !aggregatorScoreStub
    && !input.allowNonReviewUrl && fields.allowNonReviewUrl !== true) {
    const junk = require('./review-normalization').classifyJunkOutletForUrl(outletId, input.url, { outletKnown: false });
    if (junk.junk) {
      console.warn(`  ⛔ Skipping unregistered outlet "${outletId}" on non-review URL ${input.url} (${junk.reason})`);
      return { action: 'skipped', reason: `unregistered-outlet-non-review-url:${junk.reason}`, guardRefused: true };
    }
  }

  // --- Guard: listing / section-index page (BRO-4596) ---
  // A section page (express.co.uk/entertainment/theatre) is not a review. Four
  // express-uk rows were created on one and scored off a text-pattern star.
  // The read-time exclusion (review-guards 'listingPageUrl') already hides such
  // a row; this stops it being CREATED. Create-only: a re-merge into an existing
  // file is left alone so a human-cleared record (listingPageUrlManualClear)
  // can still be refreshed. Pattern-matched listings only: the bare-host case
  // is left to the read side. Escape hatch: fields.allowNonReviewUrl.
  if (input.url && fields.allowNonReviewUrl !== true && !(existing && existing.data) && !fs.existsSync(filepath)) {
    const nonReviewPatterns = require('./non-review-url-patterns');
    // BRO-4270: a BWW show hub (/shows/<Title>-<id>.html) is the production page, not an
    // article; serp-discovery filed 22 of 31 such rows. Aggregator and BWW roundup/stub rows keep
    // their fallback URL by design, so only discovery-style sources are refused.
    if (!isAggregatorReviewSource(input.source) && !/^(bww-|theatre-record|reviews-json-stub)/.test(String(input.source || '')) && nonReviewPatterns.isBwwShowHubUrl(input.url)) {
      console.warn(`  ⛔ Skipping BroadwayWorld show hub page: ${input.url}`);
      return { action: 'skipped', reason: 'listing-page-url: bww-show-hub', guardRefused: true };
    }
    // BRO-7472: a BWW/Playbill section landing page (broadwayworld.com/rhode-island).
    // opening-night-discovery filed four; each became a "silent review gap" health row.
    if (!isAggregatorReviewSource(input.source) && !/^(bww-|theatre-record|reviews-json-stub)/.test(String(input.source || '')) && nonReviewPatterns.isAggregatorSectionRootUrl(input.url)) {
      console.warn(`  ⛔ Skipping BroadwayWorld/Playbill section page: ${input.url}`);
      return { action: 'skipped', reason: 'listing-page-url: aggregator-section-root', guardRefused: true };
    }
    const listingReason = nonReviewPatterns.listingPageUrlReason(input.url);
    if (listingReason && listingReason !== 'bare-host') {
      console.warn(`  ⛔ Skipping listing/section page: ${input.url} (${listingReason})`);
      return { action: 'skipped', reason: `listing-page-url: ${listingReason}`, guardRefused: true };
    }
  }

  // --- Superseded flagged slot (BRO-4956) ---
  // The outlet+critic slot holds a flagged record about another show or
  // production (LBO's 2025 Juniper Blood review in the Blood of my Blood
  // folder), and the incoming review is provably this production. Merging
  // would refuse ("Stale merge") or inherit the flag, and the real review was
  // lost. Retire the flagged file to the graveyard and write the review clean.
  // A manual entry carries its own clear-and-protect fields and merges onto the flagged file by design.
  // The flagged file moves out first so the write below lands clean, and moves
  // back if any later guard refuses the write (nothing is ever lost).
  if (!laneRedirected && input.url && !options._supersedeRetired
      && fields.wrongProductionManualClear !== true && fields.wrongProductionManualClear !== 'true') {
    const _supShow = options.show || _getShowById(showId);
    const _incoming = {
      url: input.url, publishDate: fields.publishDate || input.publishDate, outletId,
      criticNamed: !!(criticName && criticName.toLowerCase() !== 'unknown'),
    };
    const _target = existing && existing.data ? existing
      : (fs.existsSync(filepath) ? (() => { try { return { path: filepath, data: JSON.parse(fs.readFileSync(filepath, 'utf8')) }; } catch { return null; } })() : null);
    // Only the canonical slot: a flagged file found elsewhere leaves the canonical
    // name to whatever already sits there.
    if (_supShow && _target && _target.data && (_target.path === filepath || !fs.existsSync(filepath))
        && (flaggedSlotSupersededBy(_target.data, _incoming, _supShow) || priorRunSlotSupersededBy(_target.data, _incoming, _supShow))) {
      if (dryRun) return { action: 'would-supersede', filepath: _target.path, supersededUrl: _target.data.url || null };
      const grave = _retireSupersededSlot(reviewTextsDir, showId, _target, input.url,
        !flaggedSlotSupersededBy(_target.data, _incoming, _supShow)
          ? 'prior-run-slot-superseded: unflagged review of an earlier run (url dated long before previews) held the outlet+critic slot of this run\'s review (BRO-8504)'
          : (isNonReviewPieceSlot(_target.data)
            ? 'non-review-slot-superseded: an earlier piece rejected as not_a_review (preview, interview) held the outlet+critic slot of the same critic\'s review at a different url (BRO-8830)'
            : undefined));
      let res;
      try {
        res = createOrMergeReviewFile(showId, input, { ...options, _supersedeRetired: true });
      } catch (e) {
        _restoreSupersededSlot(grave, _target);
        throw e;
      }
      if (!res || res.action === 'skipped' || res.guardRefused) _restoreSupersededSlot(grave, _target);
      else res.supersededTo = grave;
      return res;
    }
  }

  // --- BRO-9696: a dated Theatre Record print row is one production's review ---
  // Another article by the same critic a year+ away is a different review; merging it would
  // swap the url and the date onto the old text. Runs after the lane redirect and the
  // flagged/prior-run supersession above (they give such a review its own slot), and only
  // where the write would merge into that row. The old row stays as it is.
  if (!laneRedirected) {
    let slot = existing && existing.data ? existing.data : null;
    if (!slot && fs.existsSync(filepath)) { try { slot = JSON.parse(fs.readFileSync(filepath, 'utf8')); } catch { /* the normal path decides */ } }
    const why = require('./review-slot-guards').printRowOtherYearArticle(slot, {
      url: input.url,
      publishDate: fields.publishDate || input.publishDate,
      urlManualOverride: input.urlManualOverride ?? fields.urlManualOverride,
    });
    if (why) {
      console.warn(`  ⊘ ${filename}: ${why}`);
      return { action: 'skipped', reason: why, guardRefused: true };
    }
  }

  if (!laneRedirected && existing && existing.data) {
    return _mergeIntoExisting(existing.path, existing.data, { showId, outletId, input, fields, criticName, dryRun, onMerge });
  }

  // Belt-and-suspenders: exact filename fallback
  if (!laneRedirected && fs.existsSync(filepath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filepath, 'utf8'));
      // BRO-3182 (Codex ship-check finding): an UNRESOLVED incoming critic
      // ('Unknown'/null) reaching this exact "outlet--unknown.json" path
      // proves nothing about identity — many different unknown-byline pieces
      // could collide there — so refuse when the target is flagged. A REAL
      // named critic reaching this path is a DIFFERENT situation: the
      // filename was constructed FROM that name (generateReviewFilename), so
      // matching it here already IS a confirmed identity match, exactly as
      // strong as findExistingReviewFile's own pass-1 same-critic match.
      // Refusing those too (an earlier version of this fix did) broke real
      // self-heal/override flows this exact fallback exists to serve:
      // maybeUpgradeUrl's #1695 stale-wrongProduction-on-genuine-stub clear,
      // and ingest-manual-review.js's operator-override escape hatch for a
      // duplicateOf-flagged file (test: review-file-writer-preserves-flags-
      // on-url-change.test.mjs) — both regressed until this was narrowed to
      // the unresolved-critic case only.
      const incomingCriticUnresolved = !criticName || criticName.toLowerCase() === 'unknown';
      // BRO-4430: a flagged file whose own url is a non-review page (cast
      // announcement, show page) is not an identity for this review; the
      // merge below replaces its url (maybeUpgradeUrl) instead of refusing.
      if (incomingCriticUnresolved && isFlaggedMergeTarget(data)
          && !isStaleNonReviewSlot(data, input.url)) {
        console.warn(`  ⛔ Refusing write: ${filename} is a flagged/rejected record (wrongProduction/duplicateOf/rejectionReason) and the incoming critic is unresolved — a human/override flow must clear it first`);
        return { action: 'skipped', reason: 'flagged-filename-collision', guardRefused: true, filepath };
      }
      return _mergeIntoExisting(filepath, data, { showId, outletId, input, fields, criticName, dryRun, onMerge });
    } catch { /* unreadable — fall through to create */ }
  }

  // --- Guard: site utility page, any source (NEW files only, BRO-3106) ---
  // /submit/, /contact-us, /subscribe ... at a site's path root is never a
  // review. outlet-listing-poller wrote The Spectator's /submit/ contact page
  // as a review; every writer reaches this function, so one guard covers all.
  if (input.url && fields.allowNonReviewUrl !== true) {
    const urlPatterns = require('./non-review-url-patterns');
    const utilityReason = urlPatterns.siteUtilityPathReason(input.url);
    if (utilityReason) {
      console.warn(`  ⛔ Refusing site utility page: ${input.url} (${utilityReason})`);
      return { action: 'skipped', reason: `site-utility-url: ${utilityReason}`, guardRefused: true };
    }
    // BRO-6082: sport/obituary/film-news sections, NEW files only (a re-merge
    // into an existing file is left alone, as with the listing guard above).
    const offTopicReason = !(existing && existing.data) && !fs.existsSync(filepath)
      ? urlPatterns.offTopicSectionReason(input.url) : null;
    if (offTopicReason) {
      console.warn(`  ⛔ Refusing off-topic newspaper section: ${input.url} (${offTopicReason})`);
      return { action: 'skipped', reason: `off-topic-section-url: ${offTopicReason}`, guardRefused: true };
    }
  }

  // --- Guard: non-review page submitted through the review form (NEW files only) ---
  // validate-review-submission.js's LLM gate let through ticket resellers
  // (tickpick, eventticketscenter, stuborder), venue "what's on" pages,
  // listing pages, a DVD review and press releases; each became a review
  // file a human later had to flag (≈60 of 1,887 submission-created files on
  // 2026-09-25), and a Theatricalia production page (BRO-5065). The rule is
  // deliberately narrow; see submissionNonReviewReason. NEW files only, like
  // Guard F2 below, so a merge into an existing vetted file is never blocked
  // (the burn-this-2019 lesson noted at the named-non-review-url guard above).
  // Human escape hatch: fields.allowNonReviewUrl.
  if (input.source === 'submit-review-form' && input.url && fields.allowNonReviewUrl !== true) {
    // One shared decision with validate-review-submission.js (BRO-5065); its
    // exemptions (ugc-platform, newyorkcitytheatre.com /reviews/NNNN) live there.
    const submissionReason = require('./non-review-url-patterns').submissionNonReviewReason(input.url);
    if (submissionReason) {
      console.warn(`  ⛔ Refusing submitted non-review page: ${input.url} (${submissionReason})`);
      return { action: 'skipped', reason: `submitted-non-review-url: ${submissionReason}`, guardRefused: true };
    }
  }

  // --- Guard: pre-opening news page on a review-slug outlet (BRO-6588) ---
  // An EW first look, a Variety news item or a NYT feature dated weeks before
  // opening, on an outlet whose reviews usually say "review" in the url (the
  // date carries the rule: 453 real reviews there lack the word, 3 are dated
  // early). Twelve reached A Few Good Men's folder through serp/rss/site-search/
  // listing-poller stubs and url ingest, each burning a fetch and an LLM call
  // before the rebuild excluded it. Any non-aggregator source, on NEW files here
  // and on a merge that swaps a file's url (_mergeIntoExisting); the rule and
  // its exemptions (prior runs, grace days, body-text dates) are in
  // preOpeningNonReviewReason. A SERP stub has no date yet and passes; the
  // collector's anticipatory gate still judges it after the fetch. A write that
  // carries a roundup's score (bww-roundup etc.) is a cited review: exempt.
  if (!(existing && existing.data) && !fs.existsSync(filepath)) {
    const refusal = _preOpeningNewsRefusal(showId, outletId, input, fields);
    if (refusal) return refusal;
  }

  // --- Guard: old-production review on a newer row (BRO-7210) ---
  // A review dated over a year before the row's first date is another production's.
  // NEW files only (a merge into a vetted file is never blocked); a cited aggregator
  // score row is exempt like the guards above. Overrides: allowEarlyDate,
  // humanReviewedEarlyPublish, wrongProductionManualClear, declared priorRuns.
  if (!(existing && existing.data) && !fs.existsSync(filepath)
    && !isAggregatorReviewSource(input.source) && !hasPreservableAggregatorScore(fields)
    && fields.humanReviewScore == null) {
    const oldReason = require('./review-guards').oldProductionReviewReason(
      { ...input, ...fields, publishDate: fields.publishDate || input.publishDate }, _getShowById(showId));
    if (oldReason) {
      console.warn(`  ⛔ Refusing old-production review: ${input.url || filepath} (dated ${fields.publishDate || input.publishDate}, over a year before ${showId} starts)`);
      return { action: 'skipped', reason: oldReason, guardRefused: true };
    }
  }

  // --- Guard: undated The Stage stub (BRO-7084) ---
  // No year in the URL, no body (paywall) and no date: nothing ties it to this
  // production. Callers date it from the page first (discovery-prefetch); with
  // no date found it is parked. Aggregator rows carrying a score are cited
  // reviews and exempt.
  if (!(existing && existing.data) && !fs.existsSync(filepath)
    && !isAggregatorReviewSource(input.source) && !hasPreservableAggregatorScore(fields)
    && require('./unvetted-serp-sources').isUnvettedSerpSource(input.source)
    && fields.humanReviewScore == null && fields.allowUndatedStageStub !== true && !input.allowUndatedStageStub) {
    const stage = require('./undated-stage-stub-guard').evaluateUndatedStageStub({
      outletId, url: input.url,
      publishDate: fields.publishDate || input.publishDate,
      fullText: input.fullText || fields.fullText,
      excerpt: input.excerpt || fields.excerpt,
    });
    if (stage.park) {
      console.warn(`  ⛔ Parking undated The Stage stub: ${input.url}`);
      return { action: 'skipped', reason: stage.reason, guardRefused: true };
    }
  }

  // --- Guard M: merged-away URL (BRO-4414) ---
  // A sibling file already absorbed this URL in an earlier merge and the
  // duplicate was deleted. Creating a file for it re-manufactures that duplicate
  // (and the next merge pass repeats the cycle). NEW files only: writes that
  // resolve to an existing file are covered by mergeReviews/maybeUpgradeUrl.
  if (input.url && fields.allowMergedDuplicateUrl !== true) {
    const owner = findMergedDuplicateOwner({ showDir, url: input.url, outletId, normalizeOutletId: normalizeOutlet });
    if (owner) {
      console.warn(`  ⛔ Refusing create: ${input.url} was merged into ${owner.filename}`);
      return { action: 'skipped', reason: `merged-duplicate-url: already merged into ${owner.filename}`, guardRefused: true };
    }
  }

  // --- Guard F2: credited-person-as-critic rejection (BRO-2915) ---
  // A byline that is a CREATIVE TEAM member of this same show is not a review;
  // it is a mis-parsed roundup row. how-to-dance-in-ohio-2023 produced exactly
  // this file three times ("Sammi Cannold", the show's Director, with an article
  // headline as outletId and null url/publishDate/fullText). validate-data.js
  // already ERRORS on it, so each occurrence reddened main and was deleted by
  // hand — twice — while the source archive kept the row and the next extraction
  // re-wrote it. Detection after ingest cannot break that loop; refusing the
  // CREATE can. Same predicate object as the validator (CLAUDE.md §15), so the
  // two can never drift apart.
  //
  // NEW files only, like Guard I below: the resurrection is a re-CREATE after a
  // delete, so blocking creates is sufficient, and blocking merges would stop
  // the two existing matching files from ever self-healing.
  //
  // Scoped to the CREATIVE match only, deliberately. The validator treats a CAST
  // match as a WARNING, not an error, and a save-time rule stricter than the
  // validation rule would silently discard data no gate ever objected to.
  //
  // Operator-supplied rows are exempt. The SOURCE is the load-bearing half:
  // ingest-manual-review.js sets only `source: 'manual-entry'` and its score is
  // optional, so keying on humanReviewScore alone would exit(1) on an unscored
  // operator ingest of a genuine dual-role author. (`fields.manualEntry` has no
  // producer today and is kept only as forward compatibility.)
  const _operatorSupplied = input.source === 'manual-entry'
    || fields.humanReviewScore != null
    || fields.manualEntry === true;
  if (!_operatorSupplied) {
    const creditVerdict = evaluateCreditedPersonAsCritic(_getShowById(showId), criticName);
    // _getShowById swallows every load/parse error and caches {} for the life of
    // the process, so a missing or briefly-unreadable shows.json turns this guard
    // into a silent no-op that looks exactly like a clean pass. Fail OPEN is the
    // right call (refusing every write because the catalogue is unreadable would
    // be far worse), but it must not be SILENT. Warned once per process.
    if (creditVerdict.reason === 'no-show-record' && !_creditGuardInertWarned) {
      _creditGuardInertWarned = true;
      console.warn(`  ⚠️  Credited-person guard inert: no show record for ${showId} (not in shows.json, or shows.json is missing/unreadable) — this write is not being checked against creative credits`);
    }
    if (creditVerdict.kind === 'creative' && !laneHolds('scraperGarbage')) {
      // Loud, like the misattribution guard above. A silent skip is how a
      // wrongly-scraped creativeTeam credit would veto a real review forever
      // with nobody ever seeing why.
      console.warn(`  ⚠️  Credited-person guard: "${criticName}" is a creative team member of ${showId} — refusing the write`);
      return {
        action: 'skipped',
        reason: `credited-person-as-critic: "${criticName}" is a creative team member of ${showId}`,
      };
    }
  }

  // --- Guard I: cross-show URL ownership (Notion 39a637c5-416f-8167) ---
  // A URL already held LIVE (unflagged, non-roundup) by another show belongs
  // to that show. Same-title siblings otherwise churn forever: discovery
  // title-matches the OPEN sibling (closed shows are filtered out of the
  // candidate set), a new file is created here, the cross-show audit re-flags
  // it, and the next poll re-creates it (tender-off-west-end-2026 vs
  // tender-by-dave-harris-off-west-end-2026, 2026-07-10/11). Re-homes stay
  // possible: when every cross-show copy is itself flagged wrongShow/
  // wrongProduction, creation proceeds. Manual escape hatch:
  // fields.allowCrossShowUrl. NEW files only — merges into this show's own
  // existing file were handled above.
  if (input.url && fields.allowCrossShowUrl !== true) {
    const owners = findCrossShowOwners(input.url, showId, reviewTextsDir);
    const verdict = shouldBlockCrossShowCreate(owners, null, showId);
    // Reroute exemption: if Guard A just rerouted this write AWAY from the
    // owning show (owner is in the visited chain), the market-routing decision
    // explicitly supersedes the owner's copy — blocking here would discard the
    // review entirely (rerouted write skipped, nothing written anywhere; both
    // ship-check reviewers flagged this interaction). The origin's stale copy
    // is the cross-show audit's to reconcile.
    if (verdict.block && _rerouteVisited && _rerouteVisited.has(verdict.owner.showId)) {
      console.warn(`  ⚠️  Cross-show URL ownership: owner ${verdict.owner.showId} is in this write's reroute chain — allowing create under ${showId} (routing supersedes ownership)`);
    } else if (verdict.block) {
      console.warn(`  ⛔ Cross-show URL ownership: ${input.url} is live at ${verdict.owner.showId}/${verdict.owner.file} — refusing new file under ${showId}`);
      return { action: 'skipped', reason: `cross-show-url-owned:${verdict.owner.showId}` };
    }
  }

  // --- Create new file ---
  const outletDisplay = getOutletDisplayName(outletId) || input.outlet || outletId;
  const newReview = {
    showId,
    outletId,
    outlet: outletDisplay,
    criticName,
    url: input.url || null,
    source: input.source,
    sources: [input.source],
    ...fields,
  };
  require('./paywall-detector').stampSubscriberPaywall(newReview, input.html, input.url, fields.fullText);
  // BRO-3908 (Codex adversarial ship-check finding): `fields` is caller-owned
  // and can echo back a stale wrongProductionAutoCleared breadcrumb (e.g. an
  // import/replay payload) alongside the wrongProduction:true classifyMarketRouting/
  // Guard J/Guard K can set on it (see the merge-path comment below) — this
  // brand-new-file create path spreads `fields` directly into `newReview` and
  // never goes through _mergeIntoExisting's deferred invalidate, so it never
  // got the fix either. A NEW file can carry the exact self-contradictory
  // shape just as easily as a merged one.
  if (newReview.wrongProduction === true) {
    invalidateWrongProductionAutoClear(newReview);
  }

  // BRO-8349: a create that replaces a retired flagged slot (BRO-4956/BRO-8504)
  // usually lands at the SAME path. Without this stamp the push-time "Protected"
  // restore (push-review-texts action, restore-protected-fields.js) reads HEAD at
  // that path, i.e. the retired record, and copies its wrongProduction flags back
  // onto the clean review, so collection skipped it on opening night (Theatre and
  // Tonic, A Christmas Carol 2026-11-25). committedHistoryFor honors the stamp.
  if (options._supersedeRetired) {
    newReview._recreatedAfterDelete = require('./rename-identity').recreateStamp('flagged-slot-superseded');
  }

  // Apply misattribution flag to new files only (not merges — see Guard G note)
  if (_misattributionDetected) {
    newReview.suspectedMisattribution = true;
    newReview.misattributionReason = _misattributionReason;
  }

  // Classify content tier
  const tierResult = classifyContentTier(newReview);
  if (tierResult && tierResult.contentTier) {
    newReview.contentTier = tierResult.contentTier;
  }

  // BRO-4486: a star printed in the text anchors the first scoring. BRO-10032: or on the page itself.
  captureStarFromTextOrPage(newReview, input.html, { show: _getShowById(showId) || undefined, filePath: filepath, sectionOfPage: input.sectionOfPage === true });

  // Immutable creation clock — stamped here so it lands in the written JSON.
  stampFirstSeen(newReview);

  if (!dryRun) {
    if (!fs.existsSync(showDir)) {
      fs.mkdirSync(showDir, { recursive: true });
    }
    sanitizeDisplayFields(newReview);
    const writeResult = safeWriteReview(filepath, newReview, { merge: false });
    // BRO-3182 (Codex ship-check finding): same false-success bug as the
    // merge path below — safeWriteReview can quarantine/refuse a brand-new
    // file too (date-implausible, cross-market contamination), and this
    // create branch reported action:'new' unconditionally regardless.
    if (!writeResult || writeResult.wrote === false) {
      return {
        action: 'skipped',
        // BRO-10209: `reason:detail` shape (ingest-skip-classify) names the other run's file.
        reason: writeResult && writeResult.siblingFile
          ? `${writeResult.skipped}:${writeResult.siblingFile}`
          : (writeResult && writeResult.skipped) || 'write-guard-refused',
        // Authoritative refusal signal (Codex ship-check finding): a caller
        // should check THIS, not maintain its own copy of every possible
        // `reason` string — the set of guard reasons can grow independently.
        guardRefused: true,
        filepath,
        quarantinedPath: writeResult && writeResult.quarantinedPath,
      };
    }
    // Keep the process-wide ownership index current so a later create in this
    // same run (another show, same URL) hits Guard I without an fs rescan.
    // Pass the record so blocking state reflects any wrongProduction flag
    // Guard A stamped above — a flagged create must not poison the cache as a
    // live owner and block the legitimate destination show mid-run.
    if (newReview.url) recordUrlOwner(newReview.url, showId, filename, reviewTextsDir, newReview);
    // review-first-seen fires exactly once, on creation (never on merge).
    emitReviewFirstSeen(showId, { outletId, criticName, url: newReview.url });
  }

  return _withRecord({ action: 'new', filepath }, newReview);
}

/**
 * Move a superseded flagged record to <review-texts>/_superseded-misattributed/
 * (the graveyard every corpus sweep skips), stamped with what replaced it.
 * Never deletes: the record stays recoverable.
 */
function _retireSupersededSlot(reviewTextsDir, showId, target, byUrl, why) {
  const graveyard = path.join(reviewTextsDir, '_superseded-misattributed');
  fs.mkdirSync(graveyard, { recursive: true });
  let dest = path.join(graveyard, `${showId}--${path.basename(target.path)}`);
  if (fs.existsSync(dest)) dest = dest.replace(/\.json$/, `--${Date.now()}.json`);
  const record = {
    ...target.data,
    supersededAt: new Date().toISOString(),
    supersededBy: byUrl,
    supersededReason: why || 'flagged-slot-superseded: flagged record about another show/production held the outlet+critic slot of a review of this production (BRO-4956)',
  };
  fs.writeFileSync(dest, JSON.stringify(record, null, 2) + '\n');
  fs.unlinkSync(target.path);
  console.warn(`  ↪ Superseded flagged slot ${showId}/${path.basename(target.path)} (${target.data.url || 'no url'}) → graveyard; writing ${byUrl}`);
  return dest;
}

/** Undo _retireSupersededSlot when the replacing write was refused. */
function _restoreSupersededSlot(graveyardPath, target) {
  // Another writer recreated the path meanwhile: keep the graveyard copy, it is the only one left (BRO-8830 ship-check).
  if (fs.existsSync(target.path)) { console.warn(`  ↩ Replacing write refused and ${path.basename(target.path)} was recreated meanwhile; the retired copy stays at ${graveyardPath}`); return; }
  fs.writeFileSync(target.path, JSON.stringify(target.data, null, 2) + '\n');
  try { fs.unlinkSync(graveyardPath); } catch { /* already gone */ }
  console.warn(`  ↩ Replacing write refused; restored ${path.basename(target.path)}`);
}

// "Broadway World" / "The Arts Desk" read as a byline: an outlet's name
// from data/outlet-registry.json (display name or alias), compared with
// "the", parentheticals and punctuation folded away. normalizeOutlet can't
// answer this: it maps some critic names to their outlet ("Jesse Green").
let _outletNameSet = null;
function _compactName(n) {
  const { foldDiacritics } = require('./title-match');
  return foldDiacritics(String(n || '')).toLowerCase()
    .replace(/\([^)]*\)/g, '').replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');
}
// Known people whose names ALSO sit in the outlet registry: a self-branded
// site's displayName ("Aleks Sierz", "Carole Di Tosti", "Tim Teeman") or a
// legacy critic-slug alias ("jesse-green" under nytimes, "chris-jones" under
// chicagotribune). These are real bylines wherever they appear: Sierz writes
// for The Arts Desk, Teeman for the Daily Beast, Cote for Time Out (BRO-5572).
let _knownPersonSet = null;
let _ownCritics = null; // outletId -> compacted own critic
function _loadOutletNameSets() {
  if (!_outletNameSet) {
    _outletNameSet = new Set();
    // Page-confirmed people at self-named outlets that also publish guests.
    // This only admits a supplied byline; defaultCritic would auto-credit unread
    // or unsigned posts in other callers (BRO-10011).
    _ownCritics = new Map([
      ['jonathan-baz', 'Jonathan Baz'],
      // RULE21 cousins: printed or previously page-extracted names, not defaults.
      ['andrew-j-stillman', 'Andrew J. Stillman'],
      ['colin-thomas', 'Colin Thomas'],
      ['ashleyhajimirsadeghi', 'Ashley Hajimirsadeghi'],
      ['gauravnijjer', 'Gaurav Singh Nijjer'],
    ].map(([outlet, name]) => [outlet, _compactName(name)]));
    _knownPersonSet = new Set(_ownCritics.values());
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'outlet-registry.json'), 'utf8'));
      const outlets = reg.outlets || reg;
      for (const [outletKey, e] of Object.entries(outlets)) {
        if (!e || typeof e !== 'object') continue;
        // Any outlet's defaultCritic is a person (registry-curated), never an outlet-only name.
        const person = _compactName(e.defaultCritic);
        if (person) { _knownPersonSet.add(person); _ownCritics.set(String(outletKey).toLowerCase(), person); }
        for (const a of [e.displayName, e.name, ...(e.aliases || [])]) {
          const c = _compactName(a);
          if (c) _outletNameSet.add(c);
        }
      }
    } catch { /* no registry: fall back to the name checks alone */ }
    try {
      const { CRITIC_ALIASES } = require('./review-normalization');
      for (const [slug, aliases] of Object.entries(CRITIC_ALIASES || {})) {
        for (const a of [slug, ...(Array.isArray(aliases) ? aliases : [])]) {
          const c = _compactName(a);
          if (c) _knownPersonSet.add(c);
        }
      }
    } catch { /* no critic table: defaultCritic names still count */ }
  }
}
function isOutletRegistryName(name) {
  _loadOutletNameSets();
  const c = _compactName(name);
  if (!c || _knownPersonSet.has(c)) return false;
  return _outletNameSet.has(c);
}
// A name that is both a registry outlet name and a known person ("Aleks Sierz"): admitted as a byline only when
// the article text carries it, so a recirc widget on an unrelated outlet cannot stamp a known critic onto it.
function isKnownPersonOutletName(name, outletId) {
  _loadOutletNameSets();
  const c = _compactName(name);
  if (_ownCritics.get(String(outletId || '').toLowerCase()) === c) return false; // the outlet's own critic
  return !!c && _knownPersonSet.has(c) && _outletNameSet.has(c);
}

/**
 * Whether a merge may write the incoming byline onto a file stored as Unknown
 * (BRO-4485). Opt-in only: the caller must have read the name off this same
 * page (input.bylineFromOwnPage, set by ingest-urls) or a listing naming it for
 * this URL (input.bylineFromListing), and the incoming URL
 * must be the file's URL. Aggregator rows and URL-less writes never qualify:
 * their names are untrusted and pass 1 of findExistingReviewFile can match an
 * --unknown file with no URL check at all. Also refuses a hand-set or locked
 * file, a non-name (byline-recovery's isPlausiblePersonName), a credited
 * creative/cast member, and any same-outlet sibling holding this URL or this
 * critic: giving an --unknown file the same name+URL as a sibling is what let
 * the rebuild's dedup drop a scored review (#27 incident, byline-recovery.js).
 */
function shouldUpgradeUnknownByline(filepath, existing, ctx) {
  const { input } = ctx;
  // bylineFromListing (BRO-6518): the caller's listing named this critic for this
  // exact URL (theatreinchicago.com), which is as specific as the page itself.
  if (!input || (input.bylineFromOwnPage !== true && input.bylineFromListing !== true) || !input.url) return false;
  const { canonicalReviewUrl } = require('./review-url-clusters');
  if (!existing || !existing.url || canonicalReviewUrl(existing.url) !== canonicalReviewUrl(input.url)) return false;
  const pageText = input.fields && typeof input.fields.fullText === 'string' ? input.fields.fullText : null;
  return pageBylineRefusal(filepath, existing, { ...ctx, pageText }) === null;
}

// Outlets whose pages carry other critics' bylines in recirc widgets, so the
// first byline match on a fetch can be someone else's (review-normalization
// findExistingReviewFile pass 0: one WhatsOnStage URL produced 9 bylines).
const ROTATING_BYLINE_OUTLETS = new Set(['whatsonstage', 'times-uk', 'sunday-times']);

/**
 * Why a byline read off a file's own page may NOT be written onto that
 * --unknown file, or null when it may. Shared by the merge path above and
 * applyPageByline (backfill-unknown-critics.js).
 */
function pageBylineRefusal(filepath, existing, ctx) {
  const { showId, criticName } = ctx;
  if (!existing || existing.criticNameManual || existing._locked === true) return 'locked-or-manual';
  if (existing.wrongProduction || existing.duplicateOf) return 'flagged';
  const { isPlausiblePersonName, isJunkCriticName } = require('./byline-recovery');
  // BRO-4502: a file stored under a junk byline ("Read more articles by X",
  // "Sam - Admin") is as unnamed as an --unknown file, and gets the same
  // guarded rename. A real stored name is never replaced.
  // BRO-5572: placeholderNamed is the caller's verified claim that the stored name is the outlet's
  // own name ("All That Dazzles" at All That Dazzles), which names nobody, like a junk byline.
  const junkNamed = isJunkCriticName(existing.criticName) || ctx.placeholderNamed === true;
  if (!junkNamed && !/--unknown\.json$/.test(path.basename(filepath))) return 'not-unknown-file';
  if (!junkNamed && existing.criticName && !/^unknown$/i.test(String(existing.criticName).trim())) return 'already-named';
  if (isJunkCriticName(criticName)) return 'implausible-name';
  const { isValidAuthorName } = require('./content-quality');
  if (!isPlausiblePersonName(criticName) || !isValidAuthorName(criticName)) return 'implausible-name';
  if (isOutletRegistryName(criticName)) return 'outlet-name';
  const showDir = path.dirname(filepath);
  const self = path.basename(filepath);
  const outletId = normalizeOutlet(existing.outletId || self.split('--')[0]);
  // An aggregator / round-up page, or a URL on another outlet's domain, names
  // whoever wrote that page, not this outlet's critic.
  if (!existing.url || isAggregatorPageUrl(existing.url)) return 'aggregator-url';
  const urlOutlet = resolveOutletFromUrl(existing.url);
  if (urlOutlet && urlOutlet.outletId && normalizeOutlet(urlOutlet.outletId) !== outletId) return 'url-other-outlet';
  if (ROTATING_BYLINE_OUTLETS.has(outletId) || isKnownPersonOutletName(criticName, outletId)) {
    // The article body (this fetch's extracted text, or the stored copy) must
    // carry the name; a recirc-widget byline is outside the body.
    const name = String(criticName).toLowerCase();
    const bodies = [ctx.pageText, existing.fullText].map(t => String(t || '').toLowerCase());
    if (!bodies.some(t => t.includes(name))) return 'rotating-byline-unconfirmed';
  }
  const show = _getShowById(showId);
  const titleShow = require('./review-write-guard')._getShowById(showId);
  if (titleShow && require('./critic-name-title').isTitleByline(criticName, titleShow.title)) return 'show-title';
  if (show && evaluateCreditedPersonAsCritic(show, criticName).match) return 'credited-creative';
  const namedPath = path.join(showDir, generateReviewFilename(outletId, criticName));
  if (fs.existsSync(namedPath)) return 'named-file-exists';
  if (require('./sparse-checkout-guard').isPathHiddenBySparseCheckout(namedPath)) return 'sparse-hidden';
  const { canonicalReviewUrl } = require('./review-url-clusters');
  const canon = canonicalReviewUrl(existing.url);
  const wanted = normalizeCritic(criticName);
  for (const f of fs.readdirSync(showDir)) {
    if (f === self || !f.endsWith('.json')) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
      if (!d || normalizeOutlet(d.outletId || f.split('--')[0]) !== outletId) continue;
      if (d.url && canonicalReviewUrl(d.url) === canon) return 'sibling-same-url';
      if (d.criticName && normalizeCritic(stripOutletFromByline(d.criticName, outletId)) === wanted) return 'sibling-same-critic';
    } catch { /* unreadable sibling: not evidence either way */ }
  }
  return null;
}

/**
 * Write a byline read off the file's own page onto an --unknown file and
 * rename it to the named slug, or change nothing. For callers that already
 * hold the file (backfill-unknown-critics.js) rather than an incoming write.
 * @returns {{ applied: boolean, reason?: string, newPath?: string }}
 */
function applyPageByline(filepath, existing, { showId, criticName: rawName, source, pageText = null, dryRun = false, placeholderNamed = false }) {
  // A page byline can carry the outlet run onto the name, as an incoming write can (BRO-9034).
  const criticName = stripOutletFromByline(rawName, normalizeOutlet((existing && existing.outletId) || path.basename(filepath).split('--')[0]));
  const reason = pageBylineRefusal(filepath, existing, { showId, criticName, pageText, placeholderNamed });
  if (reason) return { applied: false, reason };
  const named = path.join(path.dirname(filepath), generateReviewFilename(normalizeOutlet(existing.outletId || path.basename(filepath).split('--')[0]), criticName));
  if (dryRun) return { applied: true, newPath: named };
  const updated = { ...existing, criticName, criticEnrichedFrom: `page-byline:${source || 'unknown-source'}` };
  const rename = safeRenameReview(filepath, named, { newData: updated });
  if (!rename || !rename.wrote) return { applied: false, reason: `rename-${(rename && rename.skipped) || 'failed'}` };
  return { applied: true, newPath: named };
}

/**
 * Merge incoming data into an existing review file.
 * @private
 */
// Body fields a write carries for the url it fetched (BRO-4132 Gap 2).
// NEW_ERA_FETCH_FIELDS plus the article's own date.
const URL_BODY_FIELDS = [
  ...require('./url-change-invariant').NEW_ERA_FETCH_FIELDS,
  'publishDate',
  'pagePublishedAt', // BRO-8035
  'dateSource', 'dateReadAt', // BRO-9922: they describe that date, so they go with it
  // BRO-5169: Guards E/E1/E2/digest/compilation stamp the roundup flag from
  // the WRITE's url/page. When the file keeps its own url, that verdict
  // describes a page this file does not point at: a BWW Review-Roundup SERP hit
  // merged onto broadwayworld--aliya-al-hassan.json (the-standard-of-living)
  // and excluded her real single-critic review as a roundup.
  'isRoundupArticle',
  'roundupArticleReason',
];

/**
 * After the url decision: when the file kept a url canonically different from
 * the write's url, undo the body fields the field merge filled from the write
 * (blank before the merge, now equal to the incoming value). Mutates `existing`.
 * @param {object} before   pre-merge snapshot
 * @param {object} existing merged record (mutated)
 * @param {object} input    write input ({url})
 * @param {object} fields   incoming fields
 * @returns {string[]} keys reverted
 */
function revertBodyFromRefusedUrl(before, existing, input, fields) {
  if (!input || !input.url || !fields) return [];
  if (existing.url) {
    const { urlCanonicallyChanged } = require('./url-change-invariant');
    if (!urlCanonicallyChanged(existing.url, input.url)) return [];
  } else if (!isAggregatorPageUrl(input.url)) {
    // BRO-7091: a url-less file whose first-set url was refused as an
    // aggregator/roundup page keeps no body or date from that roundup either.
    return [];
  }
  const reverted = [];
  for (const key of URL_BODY_FIELDS) {
    if (fields[key] == null || before[key]) continue;
    if (JSON.stringify(existing[key]) !== JSON.stringify(fields[key])) continue;
    if (key in before) existing[key] = before[key]; else delete existing[key];
    reverted.push(key);
  }
  // BRO-7613: a manual entry forces publishDate/dateSource over a non-blank
  // stored value (protectedFields), so the blank-only rule above never undoes
  // it. When the operator's url was refused, that date belongs to the refused
  // article: put the file's own date back.
  if (Array.isArray(fields.protectedFields) && fields.protectedFields.includes('publishDate')) {
    for (const key of ['publishDate', 'dateSource']) {
      if (fields[key] == null || reverted.includes(key)) continue;
      if (JSON.stringify(existing[key]) !== JSON.stringify(fields[key])) continue;
      if (JSON.stringify(before[key]) === JSON.stringify(existing[key])) continue;
      if (key in before) existing[key] = before[key]; else delete existing[key];
      reverted.push(key);
    }
  }
  return reverted;
}

// BRO-6588: the pre-opening news-page refusal, shared by the create path and
// the merge path (a news url replacing a stub's url via maybeUpgradeUrl).
function _preOpeningNewsRefusal(showId, outletId, input, fields) {
  if (!input.url || isAggregatorReviewSource(input.source)
    || hasPreservableAggregatorScore(fields) || fields.allowNonReviewUrl === true || input.allowNonReviewUrl) return null;
  const show = _getShowById(showId);
  // Same lane predicate as createOrMergeReviewFile's laneHolds('nonReview').
  if (laneBypasses({ ...input, ...fields, showId }, 'nonReview', show || {})) return null;
  const publishDate = fields.publishDate || input.publishDate || null;
  const reason = require('./non-review-url-patterns').preOpeningNonReviewReason(input.url, {
    publishDate,
    dateSource: fields.dateSource || null,
    outletId,
    show,
    humanReviewedEarlyPublish: fields.humanReviewedEarlyPublish === true,
    allowEarlyDate: fields.allowEarlyDate === true,
  });
  if (!reason) return null;
  console.warn(`  ⛔ Refusing pre-opening news page: ${input.url} (dated ${publishDate}, show opens ${(show || {}).openingDate})`);
  return { action: 'skipped', reason, guardRefused: true };
}

function _mergeIntoExisting(filepath, existing, ctx) {
  const { showId, input, criticName, dryRun, onMerge } = ctx;
  let { fields } = ctx;
  // BRO-7149: a date WE resolved never certifies or replaces what the file already carries.
  if (input._publishDateResolved && existing.publishDate) {
    fields = { ...fields };
    delete fields.publishDate;
    delete fields.dateSource;
  }
  // BRO-5693: the create-only listing guard cannot protect a repaired slot
  // from being refilled by aggregator refresh or URL discovery. Check both
  // existing-file routes here before merging any candidate body or score.
  const listingReason = approvedUrlFixListingReason(existing, input.url);
  if (listingReason && fields.allowNonReviewUrl !== true) {
    console.warn(`  Skipping listing URL after approved URL fix: ${input.url} (${listingReason})`);
    return { action: 'skipped', reason: `listing-page-url: ${listingReason}`, guardRefused: true };
  }
  if (existing.url && input.url && existing.url !== input.url) {
    const refusal = _preOpeningNewsRefusal(showId, ctx.outletId, input, fields);
    if (refusal) return { ...refusal, filepath };
  }
  let changed = false;
  // Self-heal: legacy/nonstandard writers occasionally leave files without a
  // showId, which validate-data hard-errors on (allegra-west-end-2026
  // whatsonstage file, 2026-07-14). The containing directory IS the show, so
  // stamp it on the next merge instead of failing validation forever.
  if (!existing.showId) {
    existing.showId = showId;
    changed = true;
  }
  // Full snapshot BEFORE any merge mutation runs (BRO-4130). Handed to
  // maybeUpgradeUrl below as opts.preMergeSnapshot so applyUrlChangeInvariant
  // judges staleness against the true on-disk state, not a copy taken after
  // the field-merge loop already blended this write's own incoming fields
  // into `existing` — see maybeUpgradeUrl's opts.preMergeSnapshot doc.
  const preMergeSnapshot = { ...existing };
  // A real byline read off this file's own page (BRO-4485): ingest-urls read
  // "Helen Shaw" off the NYT Degenerates page, findExistingReviewFile matched
  // the existing nytimes--unknown.json by URL, and the merge dropped the name.
  // The file is renamed to the named slug after the write below, as the
  // collector's 1B-iii enrichment does, so no "named --unknown" file is left
  // for the rebuild's rename/merge to act on.
  const bylineUpgrade = shouldUpgradeUnknownByline(filepath, existing, { showId, input, criticName });
  const priorCriticName = existing.criticName;
  if (bylineUpgrade) {
    existing.criticName = criticName;
    existing.criticEnrichedFrom = `writer:${input.source || 'unknown-source'}`;
    changed = true;
  }
  // Snapshot the body BEFORE the field merge so the reclassify step below can
  // tell "this merge just filled/replaced the text" apart from an unrelated
  // metadata merge.
  const fullTextBefore = existing.fullText || '';

  // BRO-4431: an explicit single-url ingest (input.replaceBadBody) may swap a
  // truncated stored body for a longer copy of the same article; the field
  // loop below would otherwise keep the short one because it is non-blank.
  // The reclassify step further down then sees the changed body.
  // The candidate must also classify no worse than the stored body: a
  // longer fetch of the same paywalled page (lede + "Continue reading" + a
  // related-links list) is not an upgrade (Golden Boy Daily Mail, 908).
  // Tier order is the codebase's (complete > truncated > excerpt > stub >
  // invalid, merge-reviews-json TIER_RANK). A split parent's section is
  // complete, so its whole article must be complete too; any other stored
  // body must be strictly beaten, or matched only by 'complete'.
  const _bodyUpgradeTierOk = ({ requireComplete = false } = {}) => {
    const { tierRank } = require('./merge-reviews-json');
    const r = classifyContentTier({ ...existing, fullText: fields.fullText, contentTier: undefined });
    const cand = r && r.contentTier;
    if (!cand) return false;
    if (requireComplete && cand !== 'complete') return false;
    if (existing.multiShowSplitParent === true) {
      if (cand !== 'complete') return false;
      // The fan-out that follows must be able to act on the whole article
      // (re-trim it, or undo a wrong split); otherwise the parent would be
      // left holding every show's text.
      const fan = require('./multi-show-review-fanout');
      const { loadShows } = require('./multi-show-splitter');
      const shows = loadShows();
      const candidate = { ...existing, fullText: fields.fullText };
      return !!fan.planMultiShowFanout(candidate, shows, { ownShowId: showId })
        || fan.isWholeArticleBackOnBadSplit(candidate, shows)
        || fan.isStaleJointSplitOnWholeText(candidate, shows, showId);
    }
    return cand === 'complete' || tierRank({ contentTier: cand }) > tierRank(existing);
  };
  // BRO-6744: a stored body that is one show's half of a multi-show article
  // (Vulture's Night Side Songs / Bigfoot! double, stored cut off before the
  // Bigfoot! review) passes every "bad body" test, so a re-ingest of the
  // whole article was never taken and the other show never got its review.
  // Take the whole article when the fan-out can split it: the fan-out that
  // runs after this write trims the file back to its own section and files
  // the rest under the other show.
  const _multiShowWhole = () => {
    if (existing.multiShowSplitParent === true) return false;
    try {
      const fan = require('./multi-show-review-fanout');
      const { loadShows } = require('./multi-show-splitter');
      const r = classifyContentTier({ ...existing, fullText: fields.fullText, contentTier: undefined });
      if (!r || r.contentTier !== 'complete') return false;
      const plan = fan.planMultiShowFanout({ ...existing, fullText: fields.fullText }, loadShows(), { ownShowId: showId });
      if (!plan) return false;
      // The fan-out only trims this file when some other section lands
      // somewhere; when every sibling slot is blocked or holds a different
      // review it leaves the article whole, and this file would then carry
      // the other show's review too. Take the whole article only when a
      // sibling slot will take its section.
      const { loadBlocklist, findBlockedEntry } = require('./poller-blocklist');
      const root = path.dirname(path.dirname(filepath));
      const url = existing.url || fields.url;
      return plan.otherSections.some((sec) => {
        const childDir = path.join(root, sec.showId);
        if (url && findBlockedEntry(loadBlocklist(childDir), url)) return false;
        const childPath = path.join(childDir, path.basename(filepath));
        let child = null;
        if (fs.existsSync(childPath)) {
          try { child = JSON.parse(fs.readFileSync(childPath, 'utf8')); } catch { return false; }
        }
        return fan.childWriteDecision(child, { ...existing, url }) !== 'skip';
      });
    } catch { return false; }
  };
  // BRO-10439: what the stored half lacks may be the other show's review (its slot is taken, so _multiShowWhole said no).
  // When the planner can't say, keep the stored body.
  const _reviewsSecondShow = () => {
    try {
      return !!require('./multi-show-review-fanout').planMultiShowFanout({ ...existing, fullText: fields.fullText }, require('./multi-show-splitter').loadShows(), { ownShowId: showId });
    } catch { return true; }
  };
  // BRO-7131: the same-url teaser rule skips the lede/shingle proof, so it only takes a COMPLETE incoming body (a
  // consent or paywall page at the same url must not beat a stored excerpt on length alone).
  const _sameUrl = () => !!(existing.url && input.url && require('./review-url-collision').sameArticleUrl(existing.url, input.url));
  // BRO-10453: decided before any branch below changes the body, so a shell of any size lapses its not_a_review verdict.
  const _shellUpgrade = !!(input && input.replaceBadBody === true) && _sameUrl() && isRejectedShellUpgrade(existing, fields.fullText);
  const _teaserOnly = () => !isSameArticleBodyUpgrade(existing, fields.fullText);
  if (input && input.replaceBadBody === true && typeof fields.fullText === 'string'
      && ((isSameArticleBodyUpgrade(existing, fields.fullText, { sameUrl: _sameUrl() })
        && (!_teaserOnly() || _bodyUpgradeTierOk({ requireComplete: true })))
        || (_multiShowWhole() && isSameArticleBodyUpgrade(existing, fields.fullText, { multiShowWhole: true })))
      && _bodyUpgradeTierOk()) {
    console.log(`  ↑ Replacing stored body (${fullTextBefore.length} chars) with a longer copy of the same article (${fields.fullText.length} chars)`);
    existing.fullText = fields.fullText;
    // BRO-10322: a garbage_text verdict judged the old body, and so did any score beside it. Without this,
    // clearFailureFlags below lifts the reason and the old score publishes against text nobody scored.
    const verdicts = require('./stale-automated-text-verdict');
    if (_shellUpgrade || (existing.rejectionReason === 'garbage_text' && verdicts.isAutomatedRejecter(existing.rejectedBy))) {
      if (fields.textFetchedAt) existing.textFetchedAt = fields.textFetchedAt;
      verdicts.voidRejectionOnBodyReplacement(existing, undefined, 'longer-body-replacement');
    }
    changed = true;
  }
  // BRO-6747: a stored body that is a page dump (a consent banner glued to the
  // article, or a raw HTML document) is replaced by a clean fetch of the SAME
  // url, whatever its length. The block above wants a longer body of the same
  // article, which a 2k review never is against a 9k banner. Both halves of
  // junk-body.isCleanReplacementForJunk must hold, and the stored url must be
  // this ingest's url, so one real review never replaces another.
  else if (input && input.replaceBadBody === true && typeof fields.fullText === 'string'
      && fullTextBefore && existing.fullText === fullTextBefore
      && !existing.manualContentTier && existing._locked !== true
      && existing.multiShowSplitParent !== true
      && (!existing.url || !input.url || require('./review-url-collision').sameArticleUrl(existing.url, input.url))
      && (require('./junk-body').isCleanReplacementForJunk(fullTextBefore, fields.fullText)
        || (existing.url && input.url && require('./review-url-collision').sameArticleUrl(existing.url, input.url)
          // BRO-10322: or a body the scoring models rejected as garbage, against a fuller copy of the article.
          && (require('./junk-body').isCleanReplacementForInvalidGarbage(existing, fields.fullText)
            || isRejectedBodyUpgrade(existing, fields.fullText) || _shellUpgrade)
          && (classifyContentTier({ ...existing, fullText: fields.fullText, contentTier: undefined }) || {}).contentTier === 'complete'))) {
    console.log(`  ↑ Replacing junk stored body (${require('./junk-body').junkBodyReason(fullTextBefore) || (existing.rejectionReason === 'garbage_text' ? 'rejected as garbage' : 'invalid garbage')}, ${fullTextBefore.length} chars) with a clean fetch (${fields.fullText.length} chars)`);
    // The old tier reason described the junk. Overwrite rather than delete it:
    // the write guard restores a deleted contentTierReason from disk.
    if (existing.contentTier === 'invalid' && existing.contentTierReason) existing.contentTierReason = 'junk body replaced by a clean same-url fetch';
    existing.fullText = fields.fullText;
    existing.junkBodyReplacedAt = new Date().toISOString();
    if (fields.textFetchedAt) existing.textFetchedAt = fields.textFetchedAt;
    require('./stale-automated-text-verdict').voidRejectionOnBodyReplacement(existing);
    changed = true;
  }
  // BRO-10439: a body that reads as complete but is a cut copy of this page. The old score stays up until the rescore.
  else if (input && input.replaceBadBody === true && typeof fields.fullText === 'string'
      && fullTextBefore && existing.fullText === fullTextBefore
      && _sameUrl() && isFullerCopyOfCompleteBody(existing, fields.fullText)
      && !_reviewsSecondShow() && _bodyUpgradeTierOk({ requireComplete: true })) {
    console.log(`  ↑ Replacing a cut copy (${fullTextBefore.length} chars) with the whole article (${fields.fullText.length} chars)`);
    existing.fullText = fields.fullText;
    if (fields.textFetchedAt) existing.textFetchedAt = fields.textFetchedAt;
    if (existing.assignedScore != null && require('./is-scoreable').isScoreable(existing, _getShowById(showId) || undefined, filepath)) markRescoreNeeded(existing, 'scored on a cut copy of the article');
    changed = true;
  }
  // BRO-6716: a stored body that is a DIFFERENT real article (an automated
  // verdict on the file already says so) is replaced by a fetch of the same
  // url that names this show in its opening and the old body never did. The
  // flags stay; the stale content check lets the existing heals decide them.
  else if (input && input.replaceBadBody === true && typeof fields.fullText === 'string'
      && fullTextBefore && existing.fullText === fullTextBefore
      && existing.multiShowSplitParent !== true
      && (!existing.url || !input.url || require('./review-url-collision').sameArticleUrl(existing.url, input.url))
      && require('./junk-body').isRightArticleReplacementForWrongBody(fullTextBefore, fields.fullText, input.showTitle || _getShowTitle(showId), existing)) {
    console.log(`  ↑ Replacing a wrong-article stored body (${fullTextBefore.length} chars, flagged as the wrong content) with a fetch that names the show (${fields.fullText.length} chars)`);
    existing.fullText = fields.fullText;
    existing.wrongBodyReplacedAt = new Date().toISOString();
    if (fields.textFetchedAt) existing.textFetchedAt = fields.textFetchedAt;
    require('./stale-automated-text-verdict').voidRejectionOnBodyReplacement(existing, undefined, 'wrong-body-replacement', { allowCvNonReview: true });
    changed = true;
  }

  // Snapshot the score BEFORE the field merge too (BRO-4128 ship-check/Codex
  // finding): the merge loop below can plant fields.originalScore/
  // aggregatorStars onto `existing` when the file was previously unscored,
  // and that happens BEFORE maybeUpgradeUrl runs below. Without this
  // snapshot, maybeUpgradeUrl's score-loss guard would see its own incoming
  // score and refuse to also apply the incoming url — stranding a
  // freshly-discovered score on the file's OLD, still-bad url.
  const scoreBeforeMerge = {
    originalScore: existing.originalScore,
    aggregatorStars: existing.aggregatorStars,
  };

  // Clear a stored JSON-LD pullQuote/excerpt BEFORE the field merge. The merge
  // below only copies an incoming field when `!existing[key]`; a JSON-LD blob is
  // truthy, so it would block a clean incoming quote from landing — and then
  // sanitizeDisplayFields() would drop the blob at write, leaving the field
  // empty even though a good replacement was available. Clearing it here lets
  // the real incoming value win.
  for (const f of ['pullQuote', 'excerpt']) {
    if (hasJsonLdArtifact(existing[f])) { delete existing[f]; changed = true; }
  }

  // Fields that are FINAL once set by a human — never overwrite regardless of
  // whether the stored value is truthy or falsy. The !existing[key] guard below
  // already protects truthy values, but humanReviewedWrongProduction:false (human
  // explicitly verified it IS the right production) is falsy and must not be clobbered.
  // Exception: manual-entry source (ingest-manual-review.js) is intentional human
  // override and must be able to update or correct these fields.
  const HUMAN_PROTECTED = new Set([
    'humanReviewedWrongProduction',
    'humanReviewScore',
    'humanReviewedScore',
  ]);
  const isManualEntry = input.source === 'manual-entry';
  const mergedFields = new Set();

  // Manual-entry protection-field force-override (ST-1, 2026-07): the generic
  // merge loop below only writes a field when the EXISTING value is falsy —
  // correct for scraper writes (never clobber a value someone already set), but
  // wrong for an intentional human correction. A manual ingest onto an existing
  // wrongProduction:true file left the stale flag in place because
  // `!existing.wrongProduction` is false, so the merge skipped it — the review
  // kept blocking rebuild despite the operator's override (live-broken on Grace
  // Pervades). buildManualReviewFields() lists every field it guarantees in
  // fields.protectedFields; for manual-entry merges those fields always win,
  // regardless of the existing value.
  if (isManualEntry && Array.isArray(fields.protectedFields)) {
    for (const key of fields.protectedFields) {
      if (!(key in fields)) continue;
      const val = fields[key];
      if (val === undefined) continue;
      if (JSON.stringify(existing[key]) !== JSON.stringify(val)) {
        existing[key] = val;
        mergedFields.add(key);
        changed = true;
      }
    }
  }

  // Default field merge: set scraper-specific fields if existing value is falsy.
  // Exception: skip isRoundupArticle if it was manually cleared — !false would otherwise
  // re-flag the file even though a human explicitly cleared it.
  // BRO-9922: where a date came from belongs to that date. When the file keeps its own day, this write's source is not its source.
  const keepsOwnDate = !!(existing.publishDate && fields.publishDate && existing.publishDate !== fields.publishDate);
  for (const [key, val] of Object.entries(fields)) {
    if (key === 'isRoundupArticle' && shouldSkipRoundupAudit(existing)) continue;
    if (keepsOwnDate && (key === 'dateSource' || key === 'dateReadAt')) continue;
    if (HUMAN_PROTECTED.has(key)) {
      // Scrapers: skip once set (even if stored value is falsy — e.g. humanReviewedWrongProduction:false).
      // Manual entry: always update (intentional human correction should win).
      if (!isManualEntry && existing[key] != null) continue;
      if (val != null && existing[key] !== val) {
        existing[key] = val;
        changed = true;
      }
      continue;
    }
    if (val != null && !existing[key]) {
      existing[key] = val;
      mergedFields.add(key);
      changed = true;
    }
  }

  // BRO-3911: invalidate after BOTH merge paths so a later payload key cannot
  // reintroduce a stale breadcrumb. Track flags AND breadcrumbs: a clear can
  // arrive on an already-flagged record without the flag itself changing.
  // Unrelated merges and manual clears retain their existing clear history.
  for (const [flag, invalidate] of [
    ['wrongProduction', invalidateWrongProductionAutoClear],
    ['wrongShow', invalidateWrongShowAutoClear],
  ]) {
    if (existing[flag] === true && [flag, `${flag}AutoCleared`, `${flag}AutoClearedAt`]
      .some(key => mergedFields.has(key))) {
      invalidate(existing);
    }
  }

  // wrongShow-unknown URL lock (task #1150, 2026-08-09; DoaS Apr 9-10 #13). When
  // an existing wrongShow=true file's critic AND the incoming critic both
  // normalize to unknown/unnamed, outlet+"unknown" is too weak an identity
  // match to justify reassigning the URL — an Unknown-byline discovery loop
  // (RSS, SERP) can otherwise repeatedly overwrite a flagged file's URL with
  // another wrong one. This guard already existed only in gather-reviews.js's
  // own merge logic; every other writer reaching review-texts through this
  // function had no equivalent. Named-critic URL upgrades are unaffected —
  // only the both-unknown case is locked, and only the URL field (other
  // fields still merge normally below). Corpus-scanned (task #1150): 260
  // existing wrongShow=true + unknown-critic files in the corpus — informational
  // only, since this guard only affects a FUTURE merge attempt onto one of
  // those files, not any existing state retroactively.
  // BRO-4430: the lock protects a flagged review url from being reassigned;
  // a flagged non-review page (The Pass NYTG show page) has nothing to protect.
  const urlLocked = existing.wrongShow === true && isWrongShowUnknownLocked(existing, { criticName })
    && !isStaleNonReviewSlot(existing, input.url);
  if (urlLocked) {
    console.warn(`  ⊘ wrongShow lock: refusing to reassign URL on ${filepath} (both critics unknown)`);
  }

  // URL upgrade — pass the show title so the cross-show guard can reject a
  // candidate URL that belongs to a different show (combined-roundup
  // contamination), and the full show record so the regression guard (#1416)
  // can reject a candidate dated outside the current run (a prior production).
  // Decided BEFORE the swap: only a stale non-review slot's byline came from
  // the page being replaced (913); an ordinary url upgrade (amp->canonical,
  // round-up->direct) keeps the file's enriched byline.
  // An interview slot's byline is the same critic's, so it is not reset (BRO-6742).
  const staleSlotMove = !!(input.url && isStaleNonReviewSlot(preMergeSnapshot, input.url));
  if (!urlLocked && input.url && maybeUpgradeUrl(existing, input.url, input.source, {
    showTitle: _getShowTitle(showId),
    show: _getShowById(showId),
    // BRO-3092: sibling URL-collision guard. findExistingReviewFile's pass-0
    // URL dedup skips wrongProduction/duplicateOf files, so a flagged sibling
    // that already owns input.url routes the write here by outlet+critic
    // instead — the swap would duplicate the URL and wipe this file.
    showDir: path.dirname(filepath),
    selfFilename: path.basename(filepath),
    // BRO-4128: pre-merge score snapshot — see maybeUpgradeUrl's docstring.
    preMergeScore: scoreBeforeMerge,
    // BRO-4130: full pre-merge snapshot, used as applyUrlChangeInvariant's
    // "before" — see maybeUpgradeUrl's opts.preMergeSnapshot docstring.
    preMergeSnapshot,
  })) {
    changed = true;
    // BRO-4431: the url change just cleared the OLD page's body/date
    // (applyUrlChangeInvariant), after the field loop above had already
    // skipped this write's own values because those fields were non-blank.
    // They describe the new url, so fill them now (issue 913: a news post's
    // slot moved to the real review and was left with no text).
    if (existing.url === input.url) {
      for (const key of ['fullText', 'publishDate']) {
        const val = fields[key];
        if (val != null && val !== '' && !existing[key]) existing[key] = val;
      }
      if (fields.dateSource && !existing.dateSource && existing.publishDate === fields.publishDate) {
        existing.dateSource = fields.dateSource;
        if (fields.dateReadAt) existing.dateReadAt = fields.dateReadAt;
      }
      // A byline read from the OLD page's content went with that page (913:
      // "News Desk" from a broadcast post stayed on the moved review).
      if (staleSlotMove && existing.criticEnrichedFrom) {
        const incoming = criticName && criticName.toLowerCase() !== 'unknown' ? criticName : 'Unknown';
        if (existing.criticName !== incoming) {
          existing.criticName = incoming;
          delete existing.criticEnrichedFrom;
        }
      } else if (staleSlotMove && criticName && criticName.toLowerCase() !== 'unknown'
          && /^(?:unknown|staff writer)?$/i.test(String(existing.criticName || '').trim())) {
        // BRO-8618: the replaced news page had no critic, so the moved review keeps the one this write names.
        existing.criticName = criticName;
      }
    }
  }
  if (!urlLocked && input.url && !existing.url &&
      !slugLooksLikeDifferentShow(input.url, { showTitle: _getShowTitle(showId) })) {
    // Same regression guard as the upgrade path above (#1416 ship-check
    // finding): an empty-url record accepted maybeUpgradeUrl's refusal
    // silently, then fell through to this first-set branch, which only ever
    // checked the cross-show slug guard — a wrong-production candidate on a
    // brand-new file bypassed the date-window check entirely.
    const _show = _getShowById(showId);
    const _swapVerdict = _show
      ? isUrlSwapRegression({ newUrl: input.url, show: _show, outletId: existing.outletId })
      : { regression: false };
    // BRO-3092 ship-check (Codex): this first-set branch is a bypass of the
    // maybeUpgradeUrl guard above, exactly as it was of the #1416 date-window
    // guard. An empty-url record accepts the refusal silently and then falls
    // through here, which only checked the cross-show slug + date guards — so a
    // URL a sibling already owns lands on a brand-new/empty-url file and the
    // duplicate is created anyway, with the operator having seen a "refused
    // colliding swap" warning.
    const _collisionOwner = findSiblingUrlOwner({
      showDir: path.dirname(filepath),
      url: input.url,
      selfOutletId: existing.outletId,
      selfCriticName: existing.criticName,
      selfFilename: path.basename(filepath),
    });
    if (isAggregatorPageUrl(input.url)) {
      // BRO-4430: an aggregator/round-up page is never this outlet's own
      // review url; the rebuild drops any file carrying one (isBlockedReviewUrl).
      console.warn(`  ⊘ aggregator-url guard: refusing first-set url on ${filepath}: ${input.url} is an aggregator/round-up page`);
    } else if (_swapVerdict.regression) {
      console.warn(`  ⊘ url-downgrade guard: refusing first-set url on ${filepath}: ${_swapVerdict.reason}`);
    } else if (_collisionOwner) {
      console.warn(`  ⊘ url-collision guard: refusing first-set url on ${filepath}: ${input.url} is already owned by ${_collisionOwner.filename}`);
    } else {
      existing.url = input.url;
      changed = true;
    }
  }

  // BRO-4132 Gap 2: the field loop above merged this write's body onto
  // `existing` BEFORE the url decision. When that decision kept the old url,
  // the body (and its date) describe a page this file does not point at, so
  // they come back off: a textless stub is recoverable, another article's
  // text under this url is contamination.
  for (const key of revertBodyFromRefusedUrl(preMergeSnapshot, existing, input, fields)) {
    console.warn(`  ⊘ url kept: dropping ${key} merged from refused ${input.url} on ${filepath}`);
    changed = true;
  }

  // Custom merge callback — scraper can mutate existing, return false to abort
  if (onMerge) {
    const result = onMerge(existing, input);
    if (result === false) {
      return { action: 'skipped', reason: 'onMerge-aborted', filepath };
    }
    // If onMerge ran, assume it made changes
    changed = true;
  }

  // Update sources array. Compare before/after — the old `_prevSourcesLen`
  // sentinel was read but never written, so any file that already had a
  // sources array reported changed on EVERY merge and was rewritten with
  // identical content (idempotency bug, found via convert-show-score parity
  // testing, card 38b637c5).
  if (input.source) {
    const before = JSON.stringify(existing.sources || null);
    const sources = new Set(existing.sources || [existing.source || '']);
    sources.add(input.source);
    const next = Array.from(sources).filter(Boolean);
    if (JSON.stringify(next) !== before) {
      existing.sources = next;
      changed = true;
    }
  }
  delete existing._prevSourcesLen;

  // Reclassify content tier when THIS merge changed the body. The default
  // field merge fills fullText into a previously-empty file (self-heal
  // refetch, url-ingest onto a stub) but left the OLD body's verdict in
  // place: contentTier 'stub' + incompleteReason 'scraper_garbage' from a
  // garbage first fetch survived a clean refetch, so the healed review
  // stayed excluded from rebuild forever (Sukkot / Theater Pizzazz
  // 2026-07-25 — the missing half of the #362 self-heal chain). Manual tier
  // locks (manualContentTier) always win; stale incompleteness metadata is
  // dropped only when the fresh body actually classifies as usable.
  if (existing.fullText && existing.fullText !== fullTextBefore && !existing.manualContentTier) {
    // BRO-1431: neutralize stale exclusion state BEFORE reclassifying content
    // tier below — classifyContentTier()'s T5/invalid check
    // (isEffectivelyWrongProductionOrShow) reads wrongProduction/
    // wrongProductionAutoCleared directly, so clearing the flag AFTER
    // classification would classify against the stale flag and stay
    // 'invalid' for one extra merge. See stale-flag-neutralization.js for
    // the full reasoning and the guardrails against over-clearing.
    const neutralized = neutralizeStaleFlagsOnBodyReplacement(existing, fullTextBefore);
    if (neutralized.length > 0) changed = true;

    const tierResult = classifyContentTier(existing);
    const newTier = tierResult && tierResult.contentTier;
    if (newTier && newTier !== existing.contentTier) {
      existing.contentTier = newTier;
      changed = true;
    }
    // Stale failure metadata (incompleteReason 'scraper_garbage', fetch
    // counters, garbage_text rejections) describes the OLD body. Clear it via
    // the canonical helper, NOT a hand-rolled delete — clearFailureFlags owns
    // the per-reason semantics (paywall/wrong_content/no_url each have their
    // own release condition), so a truncated paywall refetch keeps its retry
    // context while a genuinely-healed body sheds the garbage verdict.
    if (clearFailureFlags(existing).length > 0) changed = true;

    // BRO-4486: the new body may carry the critic's star; late-star-anchor
    // then re-anchors a file that was already scored without it.
    if (capturePublishedStar(existing, { show: _getShowById(showId) || undefined, filePath: filepath })) changed = true;

    // Card #1902: this fullText change may have just made a prior
    // excerpt-based score stale. isStaleScoreInput() is the single gate
    // shared with rebuild-all-reviews.js's wrongProduction auto-clear sites
    // — it already requires a prior assignedScore (so a never-scored file
    // is untouched) and isScoreable() (so a non-includable file can never
    // become a stuck flag, the 278-file guard from card #1902's audit).
    if (isStaleScoreInput(existing, undefined, filepath)) {
      markRescoreNeeded(existing, 'fullText added after excerpt-based score');
      changed = true;
    }
  }

  // BRO-10032: the caller's page can print the star only as images, which no text read sees. Outside the
  // body-changed block above: a same-text refetch still brings the page. Only this record's own page counts.
  if (input.html && _sameUrl()
      && captureStarFromTextOrPage(existing, input.html, { show: _getShowById(showId) || undefined, filePath: filepath, sectionOfPage: input.sectionOfPage === true })) changed = true;

  // A same-body refetch still needs to persist newly observed wall evidence.
  if (require('./paywall-detector').stampSubscriberPaywall(existing, input.html, input.url, fields.fullText)) changed = true;

  if (!changed) {
    return _withRecord({ action: 'skipped', reason: 'no-changes', filepath }, existing);
  }

  if (!dryRun) {
    sanitizeDisplayFields(existing);
    const writeResult = safeWriteReview(filepath, existing, {
      merge: false,
      manualUrlChangeFields: isManualEntry && existing.url === input.url ? fields : undefined,
    });
    // BRO-3182: safeWriteReview can refuse/redirect a write entirely (e.g.
    // date-implausible or cross-market-contamination quarantine to
    // _pending/) and return `wrote: false` — nothing on disk changed. This
    // return value went unchecked, so a guard-dropped write still reported
    // 'updated' here, and the caller printed "Updated" and exited 0 with no
    // actual diff on disk. Surface the refusal instead of masking it.
    if (!writeResult || writeResult.wrote === false) {
      return {
        action: 'skipped',
        reason: (writeResult && writeResult.skipped) || 'write-guard-refused',
        guardRefused: true,
        filepath,
        quarantinedPath: writeResult && writeResult.quarantinedPath,
      };
    }
    if (bylineUpgrade) {
      const named = path.join(path.dirname(filepath), generateReviewFilename(normalizeOutlet(existing.outletId || path.basename(filepath).split('--')[0]), criticName));
      const rename = safeRenameReview(filepath, named);
      if (rename && rename.wrote) {
        console.log(`  ↑ Byline from page: ${path.basename(filepath)} → ${path.basename(named)}`);
        // renamedFrom: callers that stage paths must stage the deletion too,
        // and safeRenameReview may have rewritten sibling pointers in this dir.
        return _withRecord({ action: 'updated', filepath: named, renamedFrom: filepath }, existing);
      }
      // Never leave a named --unknown file behind (the rebuild's rename/merge
      // is the #27 drop path): put the byline back and keep the rest.
      console.warn(`  ⚠ Rename of ${path.basename(filepath)} skipped (${(rename && rename.skipped) || 'unknown'}); byline not applied`);
      // Restore what the file held ('Unknown', or a BRO-4502 junk byline that
      // still matches its filename).
      existing.criticName = priorCriticName || 'Unknown';
      delete existing.criticEnrichedFrom;
      safeWriteReview(filepath, existing, { merge: false });
    }
  }

  return _withRecord({ action: 'updated', filepath }, existing);
}

// Skip reasons from createOrMergeReviewFile that mean the requested write
// was actively REFUSED or REDIRECTED — by safeWriteReview's own guards
// (date-implausible/cross-market quarantine to _pending/) or by
// createOrMergeReviewFile itself refusing to touch a flagged/rejected file
// with no confirmed identity match (BRO-3182) — distinct from a benign
// no-op ('no-changes', 'onMerge-aborted') where nothing new was ever
// attempted. A caller reporting success to an operator (a script printing
// "Updated"/"Created", an automated ingest) must treat these as failures.
const WRITE_GUARD_REFUSED_REASONS = new Set([
  'write-guard-refused',
  'date_implausible',
  'cross_market_contamination',
  'flagged-filename-collision',
  'show-dir-outside-sparse-checkout',
  'unknown-show-id',
]);

module.exports = { createOrMergeReviewFile, classifyHeldOut, unknownShowFolderRefused, warnIfStampedCopy, stampFirstSeen, emitReviewFirstSeen, WRITE_GUARD_REFUSED_REASONS, shouldUpgradeUnknownByline, pageBylineRefusal, applyPageByline, revertBodyFromRefusedUrl, isOutletRegistryName, isKnownPersonOutletName };
