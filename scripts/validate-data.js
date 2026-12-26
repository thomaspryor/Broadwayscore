#!/usr/bin/env node
// shared-art-guard-ok: writes JSON only (BRO-7390 coverage test)
/**
 * validate-data.js
 *
 * Comprehensive data validation for Broadway Scorecard.
 * Runs automatically in CI to catch issues before they reach production.
 *
 * Checks:
 * 1. JSON is valid and parseable
 * 2. No duplicate shows (using deduplication module)
 * 3. Required fields present on all shows
 * 4. Data format validation (dates, slugs, URLs)
 * 5. Logical consistency (status vs dates)
 * 6. Catastrophic change detection
 *
 * Usage: node scripts/validate-data.js [--strict] [--dry-run] [--write]
 * Exit codes: 0 = OK, 1 = Errors found
 */

const { hasWikiMarkup } = require('./lib/wikitext-clean');
const { isCastRole, isPlaceholderCreditName } = require('./lib/creative-roles');
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { findWrongProductionShows } = require('./lib/wrong-production-show-check');
const { isPlausibleShowScorePercent } = require('./lib/show-score-rating-scale'); // BRO-8960
const fs = require('fs');
const path = require('path');
const { showsMissingOrigin, ORIGIN_GRACE_DAYS } = require('./lib/show-origins');
const { liveShowsMissingRuntime } = require('./lib/live-runtime-gaps');
const { tourImageProblems, tourLinkProblems } = require('./lib/tour-family');
const { transferLinkProblems } = require('./lib/transfer-link-rules');
const { tourAggregateProblems } = require('./lib/tour-aggregate-rules');
const { findCrossShowImages, CROSS_SHOW_IMAGES_BASELINE } = require('./lib/cross-show-images');
const { findSharedSources } = require('./lib/shared-image-source');
const { auditDuplicateImages } = require('./lib/duplicate-images');
const { loadImageSources } = require('./lib/image-sources-store');
const { createShowsWriteGuard } = require('./lib/shows-write-guard');
const { hasStoredStaleUpcomingTag, stripUpcomingTag } = require('./lib/opening-night-completeness');
const { movedToSiblingRuns, reviewKeysByShow } = require('./lib/baseline-review-drops');
const { loadRetiredIdsSafe, checkRetiredIds } = require('./lib/validate-retired-ids');
const { checkIdYearDrift, checkIngestionYearStamps } = require('./lib/id-year-drift');
const { findPlaceholderCastRoles } = require('./lib/cast-role');

// --dry-run (Sprint 0 / S0-T1): run every check, print every verdict, exit with
// the same code — but never touch disk. Three write paths honour it: the
// push-refusal sentinel (below), the shows.json write guard (its dryRun
// option swallows the four auto-fix saveShows() sites), and writeAuditArtifact
// (the tracked data/audit/ files). Parsed and declared up here, ahead of the
// sentinel functions, because the uncaughtException handler can reach them
// before the rest of the module has evaluated — everything the summary needs
// must already exist at that point (no TDZ on a crash path).
const { commercialFileErrors, commercialFileWarnings } = require('./lib/commercial-record-checks');
const { breakevenBelowCost } = require('./lib/commercial-breakeven');
const { taxCreditNoteConflicts } = require('./lib/ny-tax-credit');
const { closedStillTbd, recoupedModelDisagreements, recoupedDateNoteConflicts } = require('./lib/commercial-consistency');
const { nonSundayWeekKeys } = require('./lib/grosses-history-repair');
const { checkGrossOutsideRun } = require('./lib/grosses-integrity');
const auditMode = require('./lib/cloud-data-copy').cloudAuditDryRun(process.argv);
if (auditMode.note) console.log(auditMode.note);
const DRY_RUN = auditMode.dryRun;
const dryRunLedger = { showsWrites: null, artifactWrites: [] };
let dryRunSummaryPrinted = false;

// Canonical "would rebuild include this review-text file?" predicate, shared
// with scripts/check-review-count-drift.js so both stay in sync. isIncludable
// ForRebuild is the flag/context filter; hasValidScore is the score-presence
// half. (Sprint 1 unification — the the deleted scoreable-mirror mirror is deleted.)
const { isIncludableForRebuild, hasValidScore } = require('./lib/review-guards');

// Canonical valid-tier list — propagates when TIER_WEIGHTS changes.
const { VALID_TIERS } = require('./lib/outlet-tiers');
const { normalizeShowTitle, buildVenueVocabulary, buildKnownWriters } = require('./lib/show-title-normalize');
const { urlFragmentReason } = require('./lib/url-fragment-title');
const { outletFieldShapeErrors } = require('./lib/outlet-registry-field-shape');
// Same critic-identity function the rebuild's manual-entry merge uses — a gate
// that normalizes differently from the writer cannot catch the writer's dupes.
const { criticKey } = require('./lib/manual-entry-merge');
const { sameUrlDuplicateKey } = require('./lib/review-url-collision');
const { loadSameUrlBaseline } = require('./lib/final-key-dedup');
const { hasRealImage, PLACEHOLDER_FILE_HASHES } = require('./lib/show-images');
const { findImagePointerProblems, imagePointerSeverity } = require('./lib/image-pointers');
const { buildOutletMaps } = require('./lib/outlet-region-map');
const { previewsAfterOpening, excessivePreviewGap, longPreviewGap, inheritedDateFromSibling, suspiciousInheritedYear, normTitle } = require('./lib/show-date-integrity');

// Canonical Broadway-category predicate. Treats null category as Broadway
// per historical-import convention; use this instead of raw string compare.
const { isBroadwayCategory, isMisCategorisedNonNycRow, isUnreviewedNonTheatreRow } = require('./lib/venue-classification');
const { classifyReverseCrossMarket, classifyUsOnWeCrossMarket } = require('./lib/cross-market-guard');
const { earliestShowDate, evaluatePreWindowInclusion } = require('./lib/date-guard');
const { listShowDirs } = require('./lib/list-show-dirs');
const { detectRefusalPattern, SCRAPED_PAGE_CHROME_RE } = require('./lib/synopsis-validation');
const { synopsisSourceProblem } = require('./lib/synopsis-source');
const { checkAwardClaims, findSharedSentences, loadAwardsByShow, ledeTitleMismatch } = require('./lib/synopsis-fact-check');
const { openingDateSourceHint, venuePageDomainSourceProblem } = require('./lib/opening-date-sources');
const { needsOpeningDate, loadBaselineIds, findStaleBaselineIds } = require('./lib/opening-date-required');
const MISSING_OPENING_BASELINE = loadBaselineIds();
const { looksLikeUrlCriticName } = require('./lib/byline-normalization');
const { hasUndecodedHtmlEntities, hasJsonLdArtifact } = require('./lib/text-cleaning');
const { isBlockedOfficialUrl, officialUrlOffMarketCity } = require('./lib/official-url-discovery');

// Notion 362637c5-416f-8174 — sentinel file consumed by .github/actions/push-core-data
// to refuse pushing when validation failed. The composite action used `if: always()`
// across 64 workflows, which meant validate-data.js exit-1 didn't prevent corrupt rows
// from reaching the private repo. The sentinel lets every caller opt-in to gated pushes
// without per-workflow edits: any workflow that runs validate-data.js before push-core-data
// is now automatically protected. Workflows that don't validate are unaffected.
//
// Path: prefer RUNNER_TEMP (GitHub Actions per-runner temp, isolated between jobs);
// fall back to /tmp for local dev. Composite action mirrors this fallback logic.
const PUSH_REFUSAL_SENTINEL = path.join(
  process.env.RUNNER_TEMP || '/tmp',
  '.skip-push-core-data'
);
function writePushRefusalSentinel(reason) {
  if (DRY_RUN) {
    info(`DRY RUN: would write push-refusal sentinel ${PUSH_REFUSAL_SENTINEL} (reason: ${reason}) — suppressed`);
    return;
  }
  try {
    fs.writeFileSync(PUSH_REFUSAL_SENTINEL,
      `validate-data.js refused push at ${new Date().toISOString()}\nreason: ${reason}\n`);
  } catch (e) {
    // Non-fatal: if temp dir isn't writable we can't gate, but the script still exits 1.
    console.error(`Could not write push refusal sentinel at ${PUSH_REFUSAL_SENTINEL}: ${e.message}`);
  }
}
function clearPushRefusalSentinel() {
  try {
    if (!fs.existsSync(PUSH_REFUSAL_SENTINEL)) return;
    if (DRY_RUN) {
      info(`DRY RUN: would clear stale push-refusal sentinel ${PUSH_REFUSAL_SENTINEL} — suppressed`);
      return;
    }
    fs.unlinkSync(PUSH_REFUSAL_SENTINEL);
  } catch (_) { /* non-fatal */ }
}
// Single exit-with-error path so every error site reaches the sentinel — not just the
// late "summary errors" path. Codex found 2 early process.exit(1) sites that bypassed
// the sentinel (missing shows.json + parse error). Route them through this.
function exitWithError(reason) {
  writePushRefusalSentinel(reason);
  printDryRunSummary();
  process.exit(1);
}
// Also catch unexpected crashes — uncaughtException doesn't fire on process.exit, but it
// does fire on throws. Belt-and-suspenders against future code paths that throw without
// reaching the summary block.
process.on('uncaughtException', (err) => {
  writePushRefusalSentinel(`uncaughtException: ${err.message}`);
  console.error(err);
  printDryRunSummary();
  process.exit(1);
});

// --dry-run exit summary. Reached from every exit path (success, exitWithError,
// uncaughtException) and prints at most once. Reads the ledgers off
// `dryRunLedger` (declared at the top of the module) so it is safe to call
// even when a crash happens before the write guard below is constructed.
function printDryRunSummary() {
  if (!DRY_RUN || dryRunSummaryPrinted) return;
  dryRunSummaryPrinted = true;
  const showsWrites = dryRunLedger.showsWrites || [];
  const artifactWrites = dryRunLedger.artifactWrites;
  console.log('');
  console.log(`DRY RUN: ${showsWrites.length} shows.json writes suppressed`);
  showsWrites.forEach((w, i) => {
    const payload = w.showCount != null ? ` — ${w.showCount} shows in payload` : '';
    console.log(`   ${i + 1}. ${w.reason || 'saveShows() (no reason given)'}${payload}`);
  });
  console.log(`DRY RUN: ${artifactWrites.length} audit artifact writes suppressed`);
  artifactWrites.forEach((a, i) => console.log(`   ${i + 1}. ${a.label} → ${a.file} (${a.bytes} bytes)`));
}
// Verb for the auto-fix result lines: in a dry run the in-memory fix still
// happened (later checks see the corrected value) but nothing reached disk.
function autoFixVerb() {
  return DRY_RUN ? 'Would auto-fix (dry run)' : 'Auto-fixed';
}

// Stuck-vs-fresh classification for pending-score gap records.
// Extracted + unit-tested in tests/unit/pending-gap-classification.test.mjs.
const { classifyPendingGapsByAge, DEFAULT_STUCK_PENDING_DAYS } = require('./lib/pending-gap-classification');

// Import deduplication module for duplicate detection
const { isLondonMarket } = require('./lib/venue-classification');
const { settledLondonCategory } = require('./lib/london-category');
const { settledLondonGenre } = require('./lib/genre-classification');
const { VENUE_ADDRESSES } = require('./lib/venue-addresses');
const { reportVenueNameTypos, lowercaseVenues } = require('./lib/venue-typo-guard');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `validate-data.js — Comprehensive data validation for Broadway Scorecard.

Usage:
  node scripts/validate-data.js [options]
  node scripts/validate-data.js --help, -h    print this usage and exit

Options:
  --dry-run   Run every check and exit with the same code, but write nothing:
              shows.json auto-fixes (stale status, slugs, venue/category,
              theaterAddress), the tracked data/audit/ artifacts and the
              push-refusal sentinel are all suppressed. Each suppressed write
              is logged where it would have happened and summarised at exit as
              "DRY RUN: N shows.json writes suppressed" (0 when none).
  --write     In a cloud session (CLAUDE_CODE_REMOTE=true, outside CI) the
              default is --dry-run; --write turns writes back on.
  --critic-log-slugs=PATH  Check an additional JSON array of retired critic route
              slugs seen in logs; unregistered live outlet twins fail validation.
  --strict    Label the run STRICT in the header. Accepted for CI/workflow
              compatibility; no check currently changes severity under it.

Exit codes: 0 = OK, 1 = errors found (unchanged by --dry-run).
`;

// --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
let checkForDuplicate;
try {
  const dedup = require('./lib/deduplication');
  checkForDuplicate = dedup.checkForDuplicate;
} catch (e) {
  console.warn('Deduplication module not found, using basic duplicate check');
  checkForDuplicate = null;
}

// Import review normalization for critic-outlet validation
let normalizeCritic, normalizeOutlet, validateCriticOutlet;
try {
  const normalization = require('./lib/review-normalization');
  normalizeCritic = normalization.normalizeCritic;
  normalizeOutlet = normalization.normalizeOutlet;
  validateCriticOutlet = normalization.validateCriticOutlet;
} catch (e) {
  console.warn('Review normalization module not found, skipping critic-outlet validation');
}

const DATA_DIR = path.join(__dirname, '..', 'data');
// REVIEW_TEXTS_DIR points every review-texts read at another clone (the same
// env var browser-recovery-helpers.js and the gap audit honour), so a run from
// the main checkout can validate ~/broadway-review-texts. ack-landed.js
// --data-repo review-texts sets it for its verify run (BRO-5219). Never
// hardcode path.join(DATA_DIR, 'review-texts') again — a test refuses it.
const REVIEW_TEXTS_ROOT = process.env.REVIEW_TEXTS_DIR || path.join(DATA_DIR, 'review-texts');
const { BASELINE_NAME, createReviewValidationScope } = require('./lib/review-validation-scope');
// Override lets tests point validate-data.js at a throwaway fixture instead of
// the real data/shows.json (Notion — validate-data sentinel test corruption risk).
// Every other data file still resolves under the real DATA_DIR.
const SHOWS_FILE = process.env.VALIDATE_DATA_SHOWS_JSON || path.join(DATA_DIR, 'shows.json');
const reviewValidationScope = createReviewValidationScope(
  REVIEW_TEXTS_ROOT,
  path.join(process.env.RUNNER_TEMP || '/tmp', BASELINE_NAME),
  '/tmp/core-data-snapshot/reviews.json',
  { showsFile: SHOWS_FILE }
);
const GROSSES_FILE = path.join(DATA_DIR, 'grosses.json');
const SCHEDULES_FILE = path.join(DATA_DIR, 'show-schedules.json');
const { archiveLagWeeks } = require('./lib/merge-show-schedule-history');
const COMMERCIAL_FILE = path.join(DATA_DIR, 'commercial.json');
const BASELINE_FILE = path.join(DATA_DIR, 'audit', 'validation-baseline.json');
// Loud, unmissable signal that the override is active — if VALIDATE_DATA_SHOWS_JSON
// ever leaked into a real CI/push run, validate-data.js would silently pass on a
// file that isn't the one push-core-data actually pushes. Print on both streams so
// it survives stdout-only or stderr-only log capture.
if (process.env.VALIDATE_DATA_SHOWS_JSON) {
  const warning = `⚠️  VALIDATE_DATA_SHOWS_JSON override active — validating ${SHOWS_FILE}, NOT the real data/shows.json. This must be set only by tests, never in a real CI/push run.`;
  console.warn(warning);
  console.error(warning);
}
// Every shows.json write in this file goes through this guard, so --dry-run
// is enforced at the seam rather than at each of the four auto-fix sites:
// under dryRun, saveShows() records the intended write and returns.
const showsGuard = createShowsWriteGuard(SHOWS_FILE, { dryRun: DRY_RUN });
const { loadShows, saveShows } = showsGuard;
dryRunLedger.showsWrites = showsGuard.suppressedWrites;

// FIXTURE RUNS MUST NOT WRITE TRACKED AUDIT ARTIFACTS.
//
// VALIDATE_DATA_SHOWS_JSON redirects shows.json only; every other path still
// resolved under the real DATA_DIR, so a fixture run recomputed the corpus-wide
// audit artifacts FROM THE FIXTURE and overwrote the real ones in place. On
// 2026-09-05 a single fixture run cut data/audit/london-only-nyc-accumulation.json
// from 3,357 lines to 161 — 3,286 deletions of real telemetry — in the shared
// checkout that ~20 parallel sessions and several auto-committing CI jobs share.
// It was caught before anything committed the degraded file, but only because a
// reviewer md5'd it; nothing in the pipeline would have objected.
//
// The three artifacts below are all pure derivations of the corpus, so under the
// override the honest value is "don't write" rather than "write something
// wrong". Reads are untouched — a fixture run still compares against the real
// baseline, which is what the sentinel and wiring tests actually assert on.
//
// This closes the hazard for every fixture-based test, not just the one that
// tripped it: tests/unit/validate-data-push-refusal-sentinel.test.mjs has spawned
// validate-data.js under the same override since long before this.
const FIXTURE_MODE = !!process.env.VALIDATE_DATA_SHOWS_JSON;
function writeAuditArtifact(file, contents, label) {
  if (DRY_RUN) {
    // Checked ahead of FIXTURE_MODE so a dry run always reports what it
    // would have written, even under the fixture override.
    const bytes = Buffer.byteLength(contents);
    const rel = path.relative(path.join(__dirname, '..'), file);
    dryRunLedger.artifactWrites.push({ label, file: rel, bytes });
    info(`DRY RUN: would write ${label} → ${rel} (${bytes} bytes) — suppressed`);
    return false;
  }
  if (FIXTURE_MODE) {
    info(`Skipping ${label} write — VALIDATE_DATA_SHOWS_JSON override active, so this run's corpus is a fixture and would corrupt the tracked file.`);
    return false;
  }
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, contents);
  return true;
}

const strictMode = process.argv.includes('--strict');

// Hardcoded fallback thresholds (used only if baseline file doesn't exist)
const FALLBACK_THRESHOLDS = {
  MIN_TOTAL_SHOWS: 30,
  MIN_OPEN_SHOWS: 15,
};

// Maximum allowed decline from baseline before flagging as error
const MAX_DECLINE_PCT = 0.25;  // 25% for shows
const MAX_REVIEW_DECLINE_PCT = 0.10;  // 10% for reviews

// Load previous baseline if available
let baseline = null;
try {
  if (fs.existsSync(BASELINE_FILE)) {
    baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  }
} catch (e) {
  // Baseline file corrupt or unreadable, use fallback
}

// Safety thresholds
const THRESHOLDS = {
  MAX_DELETED_SHOWS: 0,
  REQUIRED_FIELDS: ['id', 'title', 'slug', 'status'],
  REQUIRED_FIELDS_OPEN: ['id', 'title', 'slug', 'status', 'venue'],
};

let errors = [];
let warnings = [];

function error(msg) {
  errors.push(msg);
  console.error(`❌ ERROR: ${msg}`);
}

function reviewFileError(msg, relativeFile, review) {
  reviewValidationScope.reportError(msg, relativeFile, review, { error, warn });
}

function reviewRowError(msg, review) {
  reviewValidationScope.reportRowError(msg, review, { error, warn });
}

function warn(msg) {
  warnings.push(msg);
  console.warn(`⚠️  WARNING: ${msg}`);
}

function ok(msg) {
  console.log(`✅ ${msg}`);
}

function info(msg) {
  console.log(`ℹ️  ${msg}`);
}

// ===========================================
// DUPLICATE DETECTION
// ===========================================

function validateNoDuplicates(shows) {
  info('Checking for duplicate shows...');

  // Exclude _devOnly test shows — they intentionally share IDs/slugs/titles with
  // real shows for Express E2E pipeline testing and must not fail production validation.
  shows = shows.filter(s => !s._devOnly);

  // Check duplicate IDs
  const ids = shows.map(s => s.id);
  const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupIds.length > 0) {
    error(`Duplicate show IDs: ${[...new Set(dupIds)].join(', ')}`);
  } else {
    ok('No duplicate IDs');
  }

  // BRO-9476: one upcoming run listed twice under two houses (Evita 2027). Advisory (warn) first, CLAUDE.md 19.
  const { findUpcomingSameTitlePairs } = require('./lib/upcoming-same-title-dupes.js');
  const sameTitlePairs = findUpcomingSameTitlePairs(shows);
  if (sameTitlePairs.length > 0) {
    warn(`Upcoming same-title rows with overlapping runs (one run listed twice?): ${sameTitlePairs.map(p => p.join(' + ')).join('; ')}`);
  } else {
    ok('No same-title upcoming duplicates');
  }

  // gate-arm-ok: node scripts/validate-data.js on live tree prints "All show IDs valid for show-refresh store" (0 offenders of 6520)
  // BRO-9553: every show id must be writable by the show-refresh store (a 128-char
  // id once failed its ID_RE and broke every Publish Show Refresh run).
  const { ID_RE: SHOW_REFRESH_ID_RE } = require('./lib/show-refresh/store.js');
  const badStoreIds = ids.filter(id => !SHOW_REFRESH_ID_RE.test(String(id)));
  if (badStoreIds.length > 0) {
    error(`Show IDs rejected by the show-refresh store (lowercase a-z0-9-, max 128 chars): ${badStoreIds.join(', ')}`);
  } else {
    ok('All show IDs valid for show-refresh store');
  }

  // Check duplicate slugs
  const slugs = shows.map(s => s.slug);
  const dupSlugs = slugs.filter((slug, i) => slugs.indexOf(slug) !== i);
  if (dupSlugs.length > 0) {
    error(`Duplicate slugs: ${[...new Set(dupSlugs)].join(', ')}`);
  } else {
    ok('No duplicate slugs');
  }

  // Transfer pairs (regional tryout -> transfer, or Broadway <-> West End,
  // BRO-6400): transferOf (on the later production) and transferredTo (on
  // the earlier one) must reference existing shows AND
  // point back at each other — a dangling or one-way link renders a dead
  // cross-link chip on the show page.
  {
    const transferProblems = transferLinkProblems(shows);
    for (const p of transferProblems) error(p);
    if (transferProblems.length === 0) ok('All transfer pairs (transferOf/transferredTo) reciprocal');
  }

  // Tour roll-ups (tourParent, BRO-7192): an aggregate may only group the legs of ONE
  // touring production. Gun & Powder's 2020 Signature and 2024 Paper Mill runs (different
  // directors, four years apart) were grouped as a "national tour" and their reviews
  // shown twice. Advisory first (CLAUDE.md §19): arm it as an error once the live data is clean.
  {
    const tourAggProblems = tourAggregateProblems(shows);
    for (const p of tourAggProblems) warn(p);
    if (tourAggProblems.length === 0) ok('Every tourParent roll-up groups the legs of one production');
  }

  // National tours (category:'tour', BRO-4211, BRO-4931): a tour names the
  // production it tours via tourOf, which may be any non-tour category
  // (Broadway, Off-Broadway, regional, West End, Off-West End). A standalone
  // touring show has no tourOf (the field is absent, never null) and is anchored
  // by tourScheduleSlug. The parent side derives its tours from these links, so
  // a dangling or tour-to-tour tourOf hides the tour entirely.
  {
    let tourIssues = 0;
    for (const s of shows) {
      if (s.category !== 'tour' && s.tourOf === undefined) continue;
      if (s.category !== 'tour') {
        error(`Show "${s.id}" has tourOf but is category "${s.category}" — only category:'tour' shows carry tourOf`);
        tourIssues++;
        continue;
      }
      for (const p of tourLinkProblems(s, shows)) {
        (p.level === 'error' ? error : warn)(p.msg);
        if (p.level === 'error') tourIssues++;
      }
      for (const problem of tourImageProblems(s, shows)) {
        error(`Tour "${s.id}" image: ${problem}`);
        tourIssues++;
      }
    }
    if (tourIssues === 0) ok('All tours (category:tour) link to a production (or stand alone with a schedule page) and use their own or its art');
  }

  // Check duplicate ibdbUrl — each IBDB production maps to exactly one show entry.
  // Two shows sharing an ibdbUrl means a revival was cloned from the original
  // production's IBDB page and silently inherited its opening/preview dates (and
  // sometimes status). This is exactly how the 2026 Other Desert Cities / Evita /
  // Dreamgirls revivals landed in the "currently on Broadway" section with their
  // 2011/1979/1981 opening dates and a bogus "14+ years on Broadway" label.
  // Fix: null the stale ibdbUrl on the newer entry (or set the correct production URL).
  const ibdbGroups = new Map();
  for (const s of shows) {
    if (!s.ibdbUrl) continue;
    if (!ibdbGroups.has(s.ibdbUrl)) ibdbGroups.set(s.ibdbUrl, []);
    ibdbGroups.get(s.ibdbUrl).push(s.id);
  }
  const dupIbdb = [...ibdbGroups.entries()].filter(([, idsArr]) => idsArr.length > 1);
  if (dupIbdb.length > 0) {
    for (const [url, idsArr] of dupIbdb) {
      error(`Shared ibdbUrl ${url} across ${idsArr.length} shows: ${idsArr.join(', ')} — each IBDB production maps to one show; null the stale url on the revival entry so it can't inherit the original production's dates`);
    }
  } else {
    ok('No shared ibdbUrls across shows');
  }

  // BRO-6279: backfill-cast.js copies data/cast/<id>.json ibdbUrl back into shows.json, so a
  // cast file on a different production page (e.g. the 1964 page on a 2020 revival)
  // reverts any ibdbUrl correction. Advisory first (CLAUDE.md §19).
  const castDir = path.join(__dirname, '..', 'data', 'cast');
  if (fs.existsSync(castDir)) {
    const castMismatch = [];
    for (const s of shows) {
      if (!s.ibdbUrl) continue;
      const cf = path.join(castDir, `${s.id}.json`);
      if (!fs.existsSync(cf)) continue;
      try {
        const cu = JSON.parse(fs.readFileSync(cf, 'utf8')).ibdbUrl;
        if (cu && cu !== s.ibdbUrl) castMismatch.push(s.id);
      } catch { /* unreadable cast file is not this check's concern */ }
    }
    if (castMismatch.length > 0) warn(`${castMismatch.length} cast file(s) carry a different ibdbUrl than shows.json (backfill-cast.js will revert shows.json): ${castMismatch.slice(0, 10).join(', ')}`);
    else ok('Cast-file ibdbUrls match shows.json');
  }

  // Wrong-production IBDB links. A show opening 2006+ whose ibdbUrl id predates that era (or has no
  // id) points at an older run of the same title; its cast, dates and creative team are that run's
  // (wanted-2022 listed a 1928 play's cast, reader report #1186). Blocking since BRO-7302 (0 hits over
  // a week of clean runs); writer-side guards (ibdb-year-guard.js) are the prevention, this is the net.
  const { badIbdb, disjointCast } = findWrongProductionShows(shows);
  // gate-arm-ok: node scripts/validate-data.js on live data/shows.json reports 0 ibdb/cast hits (BRO-7302, 2026-12-09)
  // One error per show with the id in parentheses, so the discovery set-diff attributes each to its show.
  for (const x of badIbdb) error(`Show "${x.show.title}" (${x.show.id}): ibdbUrl points at a different/older production (${x.why})`);
  if (badIbdb.length === 0) ok('No ibdbUrl points at an older production');
  // Work identity (BRO-7429). A title is not a work: a row with no writers and no workKey beside a
  // same-title musical/play sibling that lists writers (the Galileo shape) is listed under the
  // sibling's Other Productions. Advisory first (CLAUDE.md §19), scoped to rows discovered on or after
  // 2026-11-13; the existing groups are in docs/audits/same-title-works.md. A malformed workKey also only warns (§19).
  {
    const { undistinguishableSibling } = require('./lib/work-identity');
    const { workKeyValueProblem } = require('./lib/feedback-pipeline-fields.js');
    for (const s of shows) {
      const p = s.workKey === undefined ? null : workKeyValueProblem(s.workKey);
      if (p) warn(`Show "${s.title}" (${s.id}): ${p}`);
    }
    const fresh = shows.filter(s => (s.discoveredAt || '') >= '2026-11-13');
    const indistinct = fresh.map(s => ({ s, sib: undistinguishableSibling(s, shows) })).filter(x => x.sib);
    if (indistinct.length > 0) warn(`${indistinct.length} new show(s) cannot be told apart from a same-title musical/play (no writers, no workKey): ${indistinct.slice(0, 8).map(x => `${x.s.id} vs ${x.sib}`).join(', ')}. Add creativeTeam writers (cited), workKey or sameWorkAs.`);
    else ok('No new same-title row is indistinguishable from a different kind of work');
  }
  for (const s of disjointCast) error(`Show "${s.title}" (${s.id}): cast array has zero overlap with its Playbill castBilling (wrong-production cast)`);
  if (disjointCast.length === 0) ok('Every cast array overlaps its Playbill billing');

  // Use the market-expansion validator's legacy-slug policy (BRO-9660).
  // Stable West End URLs do not imply a West End production category.
  const { findSlugMarkerMisses } = require('./lib/market-expansion-validator');
  const weShowsMissing = findSlugMarkerMisses(shows.filter(s => s.category === 'west-end'), 'west-end');
  const oweShowsMissing = findSlugMarkerMisses(shows.filter(s => s.category === 'off-west-end'), 'off-west-end');
  if (oweShowsMissing.length > 0) {
    warn(`${oweShowsMissing.length} Off-West End shows missing "west-end" in slug (legacy slugs accepted): ${oweShowsMissing.slice(0, 3).map(s => s.slug).join(', ')}${oweShowsMissing.length > 3 ? '...' : ''}`);
  } else {
    ok('All Off-West End slugs contain "off-west-end" or legacy "west-end"');
  }
  const obShowsMissing = findSlugMarkerMisses(shows.filter(s => s.category === 'off-broadway'), 'off-broadway');
  if (weShowsMissing.length > 0) {
    warn(`${weShowsMissing.length} West End shows missing "west-end" in slug: ${weShowsMissing.slice(0, 3).map(s => s.slug).join(', ')}${weShowsMissing.length > 3 ? '...' : ''}`);
  } else {
    ok('All West End slugs contain "west-end"');
  }
  if (obShowsMissing.length > 0) {
    warn(`${obShowsMissing.length} Off-Broadway shows missing "off-broadway" in slug: ${obShowsMissing.slice(0, 3).map(s => s.slug).join(', ')}${obShowsMissing.length > 3 ? '...' : ''}`);
  } else {
    ok('All Off-Broadway slugs contain "off-broadway"');
  }

  // Use deduplication module for comprehensive title matching
  if (checkForDuplicate) {
    info('Running comprehensive duplicate detection...');
    const duplicatesFound = [];

    // Fast-path: Set-based O(1) lookup to skip shows already caught as exact ID/slug dupes
    const dupIdSet = new Set(dupIds);
    const dupSlugSet = new Set(dupSlugs);

    for (let i = 1; i < shows.length; i++) {
      const show = shows[i];
      if (dupIdSet.has(show.id) || dupSlugSet.has(show.slug)) continue;

      const check = checkForDuplicate(show, shows.slice(0, i));

      if (check.isDuplicate) {
        duplicatesFound.push({
          show: show.title,
          showId: show.id,
          existingShow: check.existingShow?.title,
          existingId: check.existingShow?.id,
          reason: check.reason,
        });
      }
    }

    if (duplicatesFound.length > 0) {
      for (const dup of duplicatesFound) {
        error(`Duplicate: "${dup.show}" (${dup.showId}) matches "${dup.existingShow}" (${dup.existingId}) - ${dup.reason}`);
      }
    } else {
      ok('No duplicate titles detected by deduplication module');
    }
  }
}

// ===========================================
// RETIRED SHOW IDS (Sprint 0 / S0-T5)
// ===========================================
// A show id that was deliberately retired (data/retired-show-ids.json in the
// core-data repo, read via scripts/lib/retired-show-ids.js) must not quietly
// come back through discovery or reconcile. Warn, not error: the registry is
// the guard's source of truth and a resurrection needs a human, not a red
// trunk. Decision logic lives in scripts/lib/validate-retired-ids.js (§15);
// a missing registry module or file is an empty list, never a failure.

function validateRetiredIds(shows) {
  info('Checking for retired show ids...');
  const { retired, error: loadError } = loadRetiredIdsSafe();
  if (loadError) warn(`Retired-id registry could not be loaded (${loadError}) — treating as empty`);
  checkRetiredIds(shows, retired, { warn, ok });
}

// BRO-4204 S5-T4: a non-closed show whose id year matches neither its opening
// year nor its previews year (evita-2026 opening 2027-03-25, wanted-2022
// opening 2026-11-08). WARN only — the id is a live URL; renaming it is
// S8-T1's tooled job (rename-show-id.js + redirects), never an auto-fix here.
// Decision logic: scripts/lib/id-year-drift.js (unit-tested with real rows).
function validateIdYearDrift(shows) {
  info('Checking id year against opening/previews dates...');
  checkIdYearDrift(shows, { warn, ok });
  checkIngestionYearStamps(shows, { warn, ok });
}

// BRO-6477: a cast role like "role not specified" is an LLM "no answer", not a
// role. The excerpt guards tokenize roles into name cues, so one such row made
// the former-cast sweep fail main. WARN: writers drop these via cleanRole.
function validateCastRolePlaceholders(shows) {
  info('Checking cast roles for placeholder text...');
  const bad = findPlaceholderCastRoles(shows);
  if (bad.length === 0) return ok('No placeholder cast roles');
  warn(`${bad.length} cast row(s) across ${new Set(bad.map((b) => b.id)).size} show(s) carry a placeholder role`);
  for (const b of bad.slice(0, 20)) warn(`${b.id}: cast "${b.name}" has placeholder role "${b.role}" (clear it; see scripts/lib/cast-role.js)`);
}

// ===========================================
// FIELD VALIDATION
// ===========================================

function validateRequiredFields(shows) {
  info('Checking required fields...');
  let missingCount = 0;

  for (const show of shows) {
    const fields = show.status === 'open' ? THRESHOLDS.REQUIRED_FIELDS_OPEN : THRESHOLDS.REQUIRED_FIELDS;

    for (const field of fields) {
      if (!show[field]) {
        if (field === 'venue' && show.status === 'open') {
          warn(`Open show "${show.title}" (${show.id}) missing venue`);
        } else {
          error(`Show "${show.title || show.id}" missing required field: ${field}`);
        }
        missingCount++;
      }
    }
  }

  if (missingCount === 0) {
    ok('All shows have required fields');
  }
}

/**
 * BRO-3863 / BRO-3920 — stored show titles must not carry scrape artifacts.
 *
 * Two classes, both produced by taking a source site's DISPLAY string as the
 * title: a venue/producing company appended as a disambiguator ("The Cherry
 * Orchard (Park Avenue Armory)"), and a heading captured shouted rather than
 * from the source's structured metadata ("AMERICA, WHO HURT YOU?").
 *
 * The gate asks the SAME function the ingestion path and the sweep script
 * ask — normalizeShowTitle() — so "what validate-data rejects" and "what the
 * fixer produces" cannot drift apart.
 *
 * Venue-suffix strips are auto-fixable (deterministic — a matched venue name
 * is removed), so those error with an exact expected title and a one-command
 * fix. Shouted casing is NOT auto-fixable as of BRO-3920 — algorithmic
 * title-casing already shipped wrong titles ("JUST FOR US" -> "Just for
 * US"), so title-display-case.js is detection-only now. A shouted title
 * still ERRORS (this is real, user-visible wrong casing, not something to
 * warn-and-ignore forever), but the fix it names is a human re-deriving the
 * true title from the source's structured metadata (JSON-LD `name` /
 * `og:title`), not a command that guesses for them.
 */
function validateShowTitles(shows) {
  info('Checking show titles for scrape artifacts (URL fragment / venue suffix / Roman-numeral case / ALL-CAPS)...');
  const venueVocabulary = buildVenueVocabulary(shows);
  const knownWriters = buildKnownWriters(shows);
  let bad = 0;

  for (const show of shows) {
    // BRO-3915: a title that is a URL fragment is a PHANTOM SHOW, not a
    // mis-cased one — normalising it would only produce a tidier phantom. It
    // gets a slug, a browse card, an images directory and a slot in every
    // coverage denominator, and with a null openingDate it is invisible to
    // the date-windowed checks that would otherwise catch it. Check first and
    // skip the case machinery entirely.
    const fragmentReason = urlFragmentReason(show.title);
    if (fragmentReason) {
      bad++;
      error(`Show "${show.title}" (${show.id}) has a URL fragment as its title — it ${fragmentReason}. This is a phantom row minted by a listing scraper that followed a tab/pagination control and treated the link's query string as a production (tabdates-off-west-end-2026, Hampstead Theatre). DELETE the row (write via scripts/lib/shows-write-guard.js, not a bare edit) and fix the discovery path that created it so it rejects non-production links.`);
      continue;
    }

    const result = normalizeShowTitle(show, { venueVocabulary, knownWriters });

    if (result.manualReview) {
      bad++;
      error(`Show "${show.title}" (${show.id}) looks shouted (scrape/source artifact, not real stylisation). Look up the source's structured metadata (JSON-LD "name" or og:title — never a rendered heading) and correct the stored title (write via scripts/lib/shows-write-guard.js, not a bare edit). If the ALL-CAPS is genuinely the show's branding, add the id to KEEP_SHOUTED_IDS in scripts/lib/title-display-case.js instead.`);
      continue;
    }

    if (!result.changed) continue;
    // BRO-8051 / CLAUDE.md 19: playwright-byline lands advisory first (0 corpus hits at landing).
    if (result.steps.every(st => st.kind === 'playwright-byline')) {
      warn(`Show "${show.title}" (${show.id}) has a trailing playwright byline in its title. Expected: "${result.title}". Fix with: node scripts/fix-show-titles.js --apply`);
      continue;
    }
    bad++;
    const how = result.steps.map(st => st.kind).join(' + ');
    error(`Show "${show.title}" (${show.id}) has a scrape artifact in its title (${how}). Expected: "${result.title}". Fix with: node scripts/fix-show-titles.js --apply. If the current title is genuinely correct, widen the exemptions in scripts/lib/title-venue-suffix.js for the parenthetical case, or ROMAN_TITLE_CASE_EXCLUDED in scripts/lib/title-display-case.js for a title-cased Roman numeral.`);
  }

  // titleCaseNormalizedAt/From were written by fix-shouted-titles.js, deleted
  // under BRO-3920 when the algorithmic title-caser was retired (BRO-4157).
  // Nothing reads them; the current provenance record for a title change is
  // titleNormalizedFrom/titleNormalizedAt (see fix-show-titles.js). If this
  // fires, something reintroduced the retired fields — strip them again
  // rather than reviving the deleted writer.
  for (const show of shows) {
    if (show.titleCaseNormalizedAt || show.titleCaseNormalizedFrom) {
      bad++;
      error(`Show "${show.title}" (${show.id}) has titleCaseNormalizedAt/From — these fields have no reader and their writer was deleted under BRO-3920. Strip them (write via scripts/lib/shows-write-guard.js).`);
    }
  }

  if (bad === 0) ok('No scrape artifacts in show titles');
}

function validateOfficialUrls(shows) {
  info('Checking official URLs for blocked listing, ticket and review domains...');
  let blocked = 0;
  for (const show of shows) {
    if (!show.officialUrl || !isBlockedOfficialUrl(show.officialUrl)) continue;
    blocked++;
    // BRO-5345 / CLAUDE.md section 19: landed advisory, armed (BRO-5703) once
    // core data held 0 blocked rows (gate-arm-ok: 0 of 4181 shows blocked 2026-10-27).
    error(`Show "${show.title}" (${show.id}) has a blocked officialUrl: ${show.officialUrl}. Use the show's own site, a known venue site or null.`);
  }
  if (blocked === 0) ok('No blocked official URLs (known venue fallbacks allowed)');
  // BRO-8764: advisory (CLAUDE.md section 19). A NY/London show whose officialUrl path names another
  // city is another production's page (To The Playground carried a Nashville play space's).
  let offMarket = 0;
  for (const show of shows) {
    const city = officialUrlOffMarketCity(show.officialUrl, show);
    if (!city) continue;
    offMarket++;
    warn(`Show "${show.title}" (${show.id}) officialUrl names another city (${city}): ${show.officialUrl}. Use this production's own or venue page, or null.`);
  }
  if (offMarket === 0) ok('No official URLs naming another city');
}

function validateStatus(shows) {
  info('Checking status values...');
  const validStatuses = ['open', 'closed', 'previews', 'upcoming', 'announced'];
  // Single source: src/config/markets.json (BRO-4211).
  const validCategories = require('./lib/markets').VALID_CATEGORIES;
  let invalid = 0;

  for (const show of shows) {
    if (!validStatuses.includes(show.status)) {
      error(`Show "${show.title}" has invalid status: "${show.status}"`);
      invalid++;
    }
    // Active shows MUST have explicit category AND market — implicit default to 'broadway'
    // causes silent failures in market filtering (opening night orchestrator, poller).
    // Open shows = hard fail: Cats/Giant/Schmig/Balusters all shipped opening night with
    // status='open' + category=null (or market=null), making the orchestrator fall back
    // to broadway with warnings. Balusters postmortem CLASS 5 (2026-04-21).
    // See memory/feedback_shows_json_category_at_schedule.md.
    if (show.status === 'open' && !show.category) {
      error(`Open show "${show.title}" (${show.id}) missing category — opening-night pipeline will misroute. Set category to 'broadway' or 'west-end'.`);
      invalid++;
    } else if (['previews', 'upcoming'].includes(show.status) && !show.category) {
      // Upgraded from warn→error 2026-04-22: previews-state shows ship to
      // production and flip to status=open on opening day. By the time the
      // 'open' check errors, the bug is already live. Catch at discovery.
      error(`Active show "${show.title}" (${show.id}) missing category — discover-new-shows.js must set category+market on create. Fix the creator, not the data.`);
      invalid++;
    } else if (show.status === 'announced' && !show.category) {
      // Added 2026-07-14: 8 announced shows (incl. dolly-an-original-musical-2026)
      // sat with null category for months — invisible on every category-scoped
      // browse page (getBroadwayShows() filters on category), and when Check 2e
      // in update-show-status.js promotes them to 'upcoming' they'd hit the
      // error above anyway. Catch at the announced stage, same rationale as
      // the previews/upcoming upgrade: fail at discovery, not at open.
      error(`Announced show "${show.title}" (${show.id}) missing category — it is invisible on all browse pages and will fail validation on promotion. Set category+market at create.`);
      invalid++;
    } else if (show.status === 'closed' && !show.category) {
      // Extended to closed shows 2026-05-16 (Notion 362637c5-416f-81ee follow-up):
      // historical bulk inserts ship as status='closed' and slipped past the open/
      // previews/upcoming gate. Found only 1 offender (she-loves-me-1994, fixed in
      // d2 separately) before tightening. Closed shows with null category still
      // surface in UI filters (browse pages, search, market routing on archive
      // pages), and they're a leading indicator of a discover-historical-shows.js
      // regression.
      error(`Closed show "${show.title}" (${show.id}) missing category — historical insert path regressed; check scripts/discover-historical-shows.js + lib/classify-show.js wiring.`);
      invalid++;
    }
    // A Broadway/Off-Broadway row whose VENUE name says it is in another state
    // (BRO-3211). Both are New York City designations, so this is always a
    // mis-categorisation — and an expensive one, because build-ob-venues.js
    // derives the Off-Broadway venue allowlist FROM these rows and
    // isKnownOffBroadwayVenue() then admits future TodayTix rows at that venue,
    // so one bad row teaches the classifier a touring house and mints more.
    // State Theatre New Jersey rode that loop to three bogus rows before anyone
    // noticed. discover-new-shows.js and promote-ob-venue-candidates.js reject
    // the confirmed venues by name; this catches the ones they do not know
    // about, and any row a human or a future importer writes directly.
    // isNonNycLocale's matching rationale (structural, not city keywords) and
    // its measured false-positive rate live with the predicate.
    // The decision itself lives in scripts/lib/venue-classification.js as
    // isMisCategorisedNonNycRow() — extracted so the colocated test can
    // require the REAL function instead of re-implementing it (CLAUDE.md rule
    // 15). BRO-3211 shipped this check as a raw `category === 'broadway'`
    // literal, which reddened main on the very next run against
    // audit-broadway-category-predicate.js --strict.
    if (isMisCategorisedNonNycRow(show)) {
      error(`Show "${show.title}" (${show.id}) has category="${show.category ?? 'null (treated as broadway)'}" but venue "${show.venue}" is outside New York — Broadway and Off-Broadway are NYC designations, so this is a mis-categorised touring/regional date. Remove the row or recategorise it (category="regional"), and fix the creator: if it came from TodayTix, add the venue to NON_NYC_VENUE_RE in scripts/lib/venue-classification.js so discovery stops re-minting it.`);
      invalid++;
    }
    if (['open', 'previews', 'upcoming', 'closed', 'announced'].includes(show.status) && show.category && !show.market) {
      error(`Show "${show.title}" (${show.id}, status=${show.status}) has category="${show.category}" but market=null — scripts/backfill-market.js can fill this from category, but also fix the creator that dropped it.`);
      invalid++;
    }
    if (show.category && !validCategories.includes(show.category)) {
      error(`Show "${show.title}" has invalid category: "${show.category}"`);
      invalid++;
    }
    // Market must be consistent with category when both present
    const expectedMarket = show.category === 'off-broadway' ? 'broadway'
      : show.category === 'off-west-end' ? 'west-end'
      : show.category || null;
    if (show.market && show.category && show.market !== expectedMarket) {
      error(`Show "${show.title}" (${show.id}) has market="${show.market}" inconsistent with category="${show.category}" (expected market="${expectedMarket}").`);
      invalid++;
    }
  }

  if (invalid === 0) {
    ok('All status values are valid');
  }
}

function validateDates(shows) {
  info('Checking date formats and logic...');
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const today = new Date().toISOString().split('T')[0];
  let issues = 0;
  let staleStatusFixes = 0;
  const flippedIds = new Set();
  const { announcedRunWindowProblem, undatedUpcomingFinding, undatedSeasonProblems } = require('./lib/undated-show-guard');

  // Same-title groups for the inherited-date check (distinct productions of one title).
  const sameTitleGroups = new Map();
  for (const s of shows) {
    const k = normTitle(s.title);
    if (!k) continue;
    if (!sameTitleGroups.has(k)) sameTitleGroups.set(k, []);
    sameTitleGroups.get(k).push(s);
  }

  // BRO-7929: baseline ids that no longer need an openingDate (backfilled/removed) would silently tolerate a
  // regression; advisory, prune with the ratchet. Ids are plain strings from the tracked baseline.
  const staleOpeningBaseline = findStaleBaselineIds(shows, MISSING_OPENING_BASELINE);
  if (staleOpeningBaseline.length) {
    warn(`missing-opening-date baseline has ${staleOpeningBaseline.length} stale id(s) (now dated/removed): ${staleOpeningBaseline.slice(0, 5).join(', ')}${staleOpeningBaseline.length > 5 ? ', ...' : ''}. Prune data/audit/missing-opening-date-baseline.json (BRO-7929).`);
  }

  for (const show of shows) {
    // BRO-9596: no run dates means announced, including provisional NY rows.
    // A season envelope is evidence for triage, never a fabricated run date.
    const undatedFinding = undatedUpcomingFinding(show);
    if (undatedFinding) {
      const message = `Show "${show.title}" (${show.id}) ${undatedFinding.message}`;
      if (undatedFinding.severity === 'warning') {
        warn(`${message} (existing offender awaiting BRO-9596 repair plan)`);
      } else {
        error(message);
        issues++;
      }
    }
    if (show.announcedRunWindow != null) {
      const windowProblem = announcedRunWindowProblem(show.announcedRunWindow);
      // gate-arm-ok: BRO-9596, 2026-12-19 scan of 6,519 real shows: 0 malformed windows; pending plan's two windows pass announcedRunWindowProblem().
      if (windowProblem) { error(`Show "${show.title}" (${show.id}) ${windowProblem}`); issues++; }
    }
    for (const reason of undatedSeasonProblems(show, shows, today)) {
      warn(`Show "${show.title}" (${show.id}) ${reason}`);
    }
    // Format + validity check (catches "TBD", "2026-13-45", non-ISO strings)
    const isValidDate = (d) => dateRegex.test(d) && !isNaN(new Date(d).getTime());
    if (show.openingDate && !isValidDate(show.openingDate)) {
      error(`Show "${show.title}" has invalid openingDate: "${show.openingDate}"`);
      issues++;
    }
    if (show.closingDate && !isValidDate(show.closingDate)) {
      error(`Show "${show.title}" has invalid closingDate: "${show.closingDate}"`);
      issues++;
    }
    // BRO-7252: extension history must be a well-formed chain (shape + ordering).
    if (show.closingExtensions != null) {
      const extProblem = require('./lib/feedback-pipeline-fields.js').closingExtensionsValueProblem(show.closingExtensions);
      if (extProblem) {
        error(`Show "${show.title}" (${show.id}) ${extProblem}`);
        issues++;
      } else if (show.closingExtensions.length && show.closingDate && show.closingExtensions[show.closingExtensions.length - 1].to !== show.closingDate) {
        warn(`Show "${show.title}" (${show.id}) closingDate ${show.closingDate} differs from the last recorded extension (${show.closingExtensions[show.closingExtensions.length - 1].to}): the date moved without an extension event`);
      }
    }
    if (show.previewsStartDate && !isValidDate(show.previewsStartDate)) {
      error(`Show "${show.title}" has invalid previewsStartDate: "${show.previewsStartDate}"`);
      issues++;
    }
    // BRO-4768: earlier run of the same production; the video-review date rule
    // starts there, so a bad value silently keeps or drops reviews.
    if (show.firstRunStart !== undefined && show.firstRunStart !== null) {
      const { firstRunStartValueProblem } = require('./lib/feedback-pipeline-fields.js');
      const problem = firstRunStartValueProblem(show.firstRunStart, show, today);
      if (problem) {
        error(`Show "${show.title}" (${show.id}) ${problem}`);
        issues++;
      }
    }

    // BRO-6769: Met Live in HD cinema dates are sourced from metopera.org; a hand edit
    // must pass the same rules as a data-edit plan (sourceUrl is rendered as an href).
    if (show.liveInHd !== undefined && show.liveInHd !== null) {
      const { liveInHdValueProblem } = require('./lib/feedback-pipeline-fields.js');
      const problem = liveInHdValueProblem(show.liveInHd);
      if (problem) {
        error(`Show "${show.title}" (${show.id}) ${problem}`);
        issues++;
      }
    }

    // Logic checks
    if (show.status === 'closed' && show.closingDate && show.closingDate > today) {
      // Show id in parens (not just the title) so validation-setdiff.js's
      // per-show attribution (task #1439) can hold back just this show
      // instead of falling back to blocking the whole discovery batch
      // (BRO-4099 — this exact error was unattributable and, worse, the
      // update-show-status.yml pre-validate snapshot ran AFTER the writer
      // that introduces it, so it read as "pre-existing" every time).
      error(`Show "${show.title}" (${show.id}) marked closed but closingDate is future: ${show.closingDate}`);
      issues++;
    }

    // BRO-4883: a closed West End show with no closingDate is never revisited
    // (audit-we-closing-dates.js only scans open rows), and the unit test
    // tests/unit/audit-we-closing-dates.test.mjs ("BRO-3792: closed West End
    // shows always carry a closingDate") reads data/shows.json on main. Failing
    // here makes the writer's own validate step refuse the push instead of
    // turning main test.yml red after the data has already landed.
    if (show.category === 'west-end' && show.status === 'closed' && !show.closingDate) {
      error(`Show "${show.title}" (${show.id}) is a closed West End show with no closingDate — set the real closing date or do not mark it closed`);
      issues++;
    }

    if (show.status === 'open' && show.closingDate && show.closingDate < today) {
      warn(`Show "${show.title}" still open but closingDate has passed: ${show.closingDate}`);
    }

    if (show.status === 'previews' && show.openingDate && show.openingDate < today) {
      show.status = 'open';
      // The flip moves it past 'upcoming'; drop the tag now so this same run
      // does not warn about a stale tag it just created (BRO-3208).
      stripUpcomingTag(show);
      flippedIds.add(show.id);
      staleStatusFixes++;
      info(`Auto-fixed "${show.title}": previews → open (openingDate ${show.openingDate} has passed)`);
    }

    // Status drift class: a show stuck in 'upcoming' after its openingDate has
    // passed will be excluded from the opening-night orchestrator's filter
    // (orchestrator gates on status open|upcoming|previews + openingDate>=cutoff
    // AND <=lookAhead). Indian Princesses sat in 'upcoming' with null openingDate
    // for >1 week post-opening, blocking all review discovery for that show.
    // Treat as auto-fix (same as previews→open) when the openingDate is in the
    // past, since 'upcoming' is only legitimate before opening.
    if (show.status === 'upcoming' && show.openingDate && show.openingDate < today) {
      show.status = 'open';
      stripUpcomingTag(show);
      flippedIds.add(show.id);
      staleStatusFixes++;
      info(`Auto-fixed "${show.title}": upcoming → open (openingDate ${show.openingDate} has passed)`);
    }

    // Missing-images surfacing: manual stubs (Broken Snow, Bedlam Othello, IP
    // on 2026-05-27) bypass the discover-new-shows → fetch-show-images auto-
    // trigger chain in update-show-status.yml (which only fires on previews→
    // open transitions). Such stubs render image-less on the site until the
    // twice-weekly Mon/Thu fetch-all-image-formats cron runs. Surface as warn
    // so the human sees the gap; force with:
    //   gh workflow run "Fetch Show Images" -f show_id=<id> -f only_missing=false
    if (['open', 'previews', 'upcoming'].includes(show.status)) {
      // hasRealImage(), not truthiness — the-gin-game-2026 went live with
      // phantom add-time paths that satisfied a truthiness check while the site
      // rendered the placeholder, so this warn never fired (2026-07-31).
      // Shared predicate (scripts/lib/show-images.js) so this agrees with
      // check-show-freshness.js and fetch-show-images --missing.
      if (!hasRealImage(show)) {
        warn(`Show "${show.title}" (${show.id}, status=${show.status}) has no images (or paths with no file behind them) — Mon/Thu fetch-show-images cron will pick it up; force now: gh workflow run "Fetch Show Images" -f show_id=${show.id} -f only_missing=false`);
      }
    }

    // Soft check: status='upcoming' with null openingDate is a stuck-state
    // anti-pattern. Indian Princesses sat in 'upcoming' for >1 week post-
    // opening (Notion 36d637c5-416f-81d4-9ead-e8b69574a25b), blocking the
    // orchestrator from ever picking it up. We warn loudly so the daily
    // audit-aggregator-gap workflow can prioritize Playbill cross-check.
    // Not a hard error (yet) because ~27 legitimate future-announced shows
    // are in this state — auto-fix requires per-show Playbill verification
    // which the validate-show-venue.js audit handles separately.
    if (show.status === 'upcoming' && !show.openingDate && !show.provisional) {
      const discoveredAt = show.discoveredAt ? new Date(show.discoveredAt) : null;
      const ninetyDaysAgo = new Date(Date.now() - 90 * 86400000);
      const stale = discoveredAt && discoveredAt < ninetyDaysAgo;
      warn(`Show "${show.title}" (${show.id}) is status:upcoming with null openingDate${stale ? ' AND stale discoveredAt (>90d)' : ''} — orchestrator/gather will never fire for it. Backfill openingDate from Playbill or mark closed/announced.`);
    }

    // Soft check: status='open' with null openingDate is a stranded state — the
    // show's "Opened {date}" line renders blank and opening-night-reviews.yml
    // (keyed on an openingDate lookback) can't discover its reviews. Surfaced by
    // the Check-2d review-driven flip, which intentionally leaves openingDate null
    // rather than fabricate one when every review is dateless. Market-aware: the
    // fill source differs (IBDB is Broadway-only; OB/WE/OWE each have their own
    // enricher). Suggestion-only — like the opening-date audit, we never auto-write
    // an opening date without a confirming signal.
    // NOTE: unlike the upcoming sibling above, we do NOT exempt provisional shows.
    // `provisional` is a discovery-confidence flag, not opening-date completeness;
    // an *open* (live, scored) show with no opening date is the stranded state we
    // want regardless of how it was discovered — doubly so if also provisional.
    if (show.status === 'open' && !show.openingDate) {
      warn(`Show "${show.title}" (${show.id}, ${show.category || 'no-category'}) is status:open with null openingDate — score shows but "Opened …" is blank and opening-night review discovery can't anchor. Backfill from ${openingDateSourceHint(show.category)}.`);
    }

    // BRO-7929: open/closed show with no openingDate. ADVISORY (warn) per CLAUDE.md §19: update-show-status.js
    // Check 2d intentionally leaves openingDate null on a review-driven flip when every review is dateless, so an
    // error here would turn test.yml and every core-data push red on a legitimate state. Arm as an error only once
    // Check 2d always writes a date. Legacy ids frozen in data/audit/missing-opening-date-baseline.json.
    if (needsOpeningDate(show)) {
      if (!MISSING_OPENING_BASELINE.has(show.id)) {
        warn(`Show "${show.title}" (${show.id}) is status:${show.status} with no openingDate — backfill from ${openingDateSourceHint(show.category)} (BRO-7929; reviews of a later same-title production get parked on it as wrongProduction).`);
      }
    }

    // Previews with no opening date AND old previewsStartDate = likely stale/bogus entry
    if (show.status === 'previews' && !show.openingDate && show.previewsStartDate) {
      const previewYear = new Date(show.previewsStartDate).getFullYear();
      const currentYear = new Date().getFullYear();
      if (currentYear - previewYear > 1) {
        warn(`Show "${show.title}" (${show.id}) has status "previews" with no openingDate and stale previewsStartDate ${show.previewsStartDate} — likely a duplicate or stale entry`);
      }
    }

    // Closing before opening = data error (or COVID show that never opened — should null openingDate)
    if (show.openingDate && show.closingDate && show.closingDate < show.openingDate) {
      warn(`Show "${show.title}" has closingDate (${show.closingDate}) before openingDate (${show.openingDate}). If it never opened, set openingDate to null.`);
    }

    // Previews after opening — unambiguous data error (previews always precede opening).
    // Hard error as of 2026-06-28: three-houses-off-broadway-2026 shipped with previews
    // 2024-12-04 after its 2024-05-22 opening because this was only a warning.
    if (previewsAfterOpening(show)) {
      error(`Show "${show.title}" (${show.id}) has previewsStartDate (${show.previewsStartDate}) AFTER openingDate (${show.openingDate}) — previews precede opening.`);
    }

    // Previews implausibly far BEFORE opening = wrong-production previews date (cross-source
    // backstop for the sunset-baby class: previews 2013-12-17 on a 2024 revival). COVID-delayed
    // shows are exempt. The primary OB enricher already vetoes >60d shifts; this catches the
    // diffuse/older writers that bypass it.
    else if (excessivePreviewGap(show)) {
      error(`Show "${show.title}" (${show.id}) has previewsStartDate (${show.previewsStartDate}) implausibly far before openingDate (${show.openingDate}) — likely a wrong-production previews date.`);
    }

    // BRO-7131: >120 days of previews on a 2024+ opening is usually a stale record (a moved
    // venue or postponed run kept the old previews date). Warning: a few long runs are real.
    else if (longPreviewGap(show)) {
      warn(`Show "${show.title}" (${show.id}) has previewsStartDate (${show.previewsStartDate}) over 120 days before openingDate (${show.openingDate}). Check the current listing: a moved or postponed run often keeps its old previews date.`);
    }

    // Collapsed press night: West End openingDate === previewsStartDate with a
    // todaytix source. TodayTix's "first performance" is the first PREVIEW, not
    // press night — discover-new-shows.js now leaves openingDate null for WE
    // unless ShowScore supplies a real "Opens" date, but legacy entries stored
    // the preview date as both. enrich-west-end-dates.js --fix-unconfirmed
    // backfills these from review-date clustering (Phase 4). Warn so new ones
    // don't slip through silently before the cron corrects them. (West End /
    // Off-West End only — Broadway cold-opens legitimately have previews ===
    // opening.)
    if (
      (show.category === 'west-end' || show.category === 'off-west-end') &&
      show.openingDate &&
      show.openingDate === show.previewsStartDate &&
      show.openingDateSource === 'todaytix'
    ) {
      warn(`Show "${show.title}" (${show.id}) has openingDate === previewsStartDate (${show.openingDate}) with source "todaytix" — likely the first-preview date stored as press night. Run: node scripts/enrich-west-end-dates.js --fix-unconfirmed (Phase 4 infers press night from review dates).`);
    }

    // BRO-3793: advisory (new gates land warn-only, CLAUDE.md rule 19).
    const domainSourceProblem = show.openingDate ? venuePageDomainSourceProblem(show) : null;
    if (domainSourceProblem) warn(`Show "${show.title}" (${show.id}) ${domainSourceProblem}`);

    // Inherited namesake date: this show's opening/previews date is byte-identical to a
    // DIFFERENT same-title production's — the date cloned from the namesake (a-few-good-men-2026
    // carried a-few-good-men-1989's 1989-11-15, 2026-06-28). An exact OPENING-night match is
    // airtight (distinct productions never open the same night) → hard ERROR. A previews-only
    // match is lower-confidence (placeholder/announced previews can coincide) → WARNING.
    const sameTitleSibs = (sameTitleGroups.get(normTitle(show.title)) || []).filter(o => o.id !== show.id);
    const inherited = inheritedDateFromSibling(show, sameTitleSibs);
    if (inherited && inherited.field === 'openingDate') {
      // siblingId is parenthesized (not bare prose) so validation-setdiff.js's
      // discovery-commit-gate attribution can extract it — this error can name
      // a candidate this run touched (the sibling) while show.id itself is a
      // pre-existing, untouched row, and only the parenthesized/quoted forms
      // are extracted (card #1786: a bare mention here left the whole error
      // unattributable and blocked every unrelated status flip in the run).
      error(`Show "${show.title}" (${show.id}) has openingDate identical to same-title sibling (${inherited.siblingId}) — date was cloned from the wrong production. Set this production's real dates.`);
    } else if (inherited) {
      warn(`Show "${show.title}" (${show.id}) has ${inherited.field} identical to same-title sibling (${inherited.siblingId}) — possible cloned date; verify.`);
    }

    // Inherited-year heuristic (SOFT/warn): recent {title}-{YYYY} id with a decades-older
    // opening while still pre-open, when the namesake isn't a separate DB entry (so the hard
    // check above can't catch it, e.g. awake-and-sing-2026 / 1935). Warns only — a legit
    // long-runner imported with a recent id-year (book-of-mormon-west-end-2024 / 2013) trips
    // it too, and that's acceptable noise, not a build blocker.
    else if (suspiciousInheritedYear(show, new Date().getFullYear())) {
      warn(`Show "${show.title}" (${show.id}) is status:${show.status} with openingDate ${show.openingDate} — id year implies a recent production but opening is decades earlier. Verify it isn't a namesake's date cloned onto a new revival.`);
    }
  }

  if (staleStatusFixes > 0) {
    const showsData = loadShows();
    for (const show of shows) {
      const match = showsData.shows.find(s => s.id === show.id);
      if (!match) continue;
      match.status = show.status;
      if (flippedIds.has(show.id)) stripUpcomingTag(match);
    }
    saveShows(showsData, { reason: 'validateDates (stale previews/upcoming → open)' });
    ok(`${autoFixVerb()} ${staleStatusFixes} stale previews → open`);
  }

  if (issues === 0 && staleStatusFixes === 0) {
    ok('All dates are valid');
  }
}

// BRO-6614: a per-show reviewEmbargoAt moves the press-night probe and lane shadow start. An invalid one is
// ignored at runtime (press-night-record.embargoInfo falls back to the market hour); flag it here. Advisory.
function validateReviewEmbargoAt(shows) {
  const lib = require('./lib/press-night-record');
  for (const s of shows) {
    const problem = lib.embargoOverrideProblem(s);
    if (problem) warn(`${s.id}: ${problem}; it is ignored and the market default embargo is used`);
    const reach = lib.embargoOverrideReachWarning(s);
    if (reach) warn(`${s.id}: ${reach}`);
  }
}

/**
 * Coverage Verdict S4 rails: every declared show.tourLegs entry must carry a
 * corroborationUrl (no leg from memory) and must not overlap a declared
 * priorRuns window at the same venue (a venue stop can't simultaneously be a
 * past distinct production and a current tour leg). Both build-blocking —
 * an uncorroborated or contradictory leg would let the tourLeg exemption in
 * wrong-production-autoclear.js wave through contamination.
 */
function validateTourLegs(shows) {
  info('Checking tourLegs corroboration + priorRuns overlap...');
  const { validateShowTourLegs } = require('./lib/tour-legs-validation');
  let issues = 0;
  for (const show of shows) {
    if (!Array.isArray(show.tourLegs) || show.tourLegs.length === 0) continue;
    for (const msg of validateShowTourLegs(show)) {
      error(`Show "${show.title}" (${show.id}): ${msg}`);
      issues++;
    }
  }
  if (issues === 0) {
    ok('All tourLegs entries corroborated and non-overlapping');
  }
}

/** BRO-6811: advisory. An opera priorRuns link with no inheritReviews flag pulls the earlier staging's reviews onto the newer entry. */
function validateOperaPriorRunFlags(shows) {
  const bad = require('./lib/prior-run-sibling').operaLinksMissingFlag(shows);
  for (const b of bad) warn(`Opera ${b.showId}: priorRuns link to ${b.runId} has no inheritReviews flag (unflagged links carry the earlier staging's reviews; owner rule BRO-6767 says opera past runs stay separate)`);
}

/** BRO-8714: advisory. A priorRuns run in another country with no inheritReviews flag carries that country's reviews onto this show. */
function validateCrossCountryPriorRunFlags(shows) {
  const bad = require('./lib/prior-run-market').crossCountryRunsMissingFlag(shows);
  for (const b of bad) warn(`${b.showId}: priorRuns[${b.index}] (${b.venue}, ${b.runCountry}) is in another country from the show (${b.showCountry}) and has no inheritReviews flag; set inheritReviews:false so its reviews stay off this show's score (BRO-8714), or true to count them on purpose`);
}

function validateSlugs(shows) {
  info('Checking slug formats...');
  const slugRegex = /^[a-z0-9-]+$/;
  let invalid = 0;
  let autoFixed = 0;

  // Track each fix keyed by the ORIGINAL id — the slug fix can also rename
  // show.id (below), so we must match the on-disk record by the id it had
  // BEFORE mutation, not the new one.
  const slugFixes = [];
  for (const show of shows) {
    if (show.slug && !slugRegex.test(show.slug)) {
      const originalId = show.id;
      const fixed = show.slug.replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
      warn(`Show "${show.title}" had invalid slug "${show.slug}" — auto-fixed to "${fixed}"`);
      show.slug = fixed;
      // Also fix the id if it contains the same invalid characters
      if (show.id && !slugRegex.test(show.id.replace(/-\d{4}$/, ''))) {
        const fixedId = show.id.replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
        show.id = fixedId;
      }
      slugFixes.push({ originalId, slug: show.slug, id: show.id });
      autoFixed++;
    }
  }

  if (autoFixed > 0) {
    warn(`${autoFixVerb()} ${autoFixed} invalid slug(s) — ${DRY_RUN ? 'shows.json write suppressed' : 'saving corrected shows.json'}`);
    // shows.json is { shows: [...] } — read the wrapper and index into .shows.
    // (Previously did JSON.parse(...).find(), treating the wrapper object as a
    // bare array → TypeError if this ever fired; and matched by non-unique
    // title. Match by the original id captured above.)
    const showsData = loadShows();
    for (const fix of slugFixes) {
      const match = showsData.shows.find(s => s.id === fix.originalId);
      if (match) {
        match.slug = fix.slug;
        match.id = fix.id;
      }
    }
    saveShows(showsData, { reason: 'validateSlugs (URL-safe slug/id fixes)' });
  }

  if (autoFixed === 0) {
    ok('All slugs are URL-safe');
  }
}

function validateLastUpdatedFormats() {
  info('Checking lastUpdated timestamp formats in data files...');
  // Full ISO 8601 with time component (e.g. 2026-03-29T01:23:45.678Z)
  const isoDatetimeRegex = /^\d{4}-\d{2}-\d{2}T/;
  // Date-only (e.g. 2026-03-29) — lossy, no intra-day resolution
  const dateOnlyRegex = /^\d{4}-\d{2}-\d{2}$/;
  let dateOnlyCount = 0;
  let isoCount = 0;

  let files;
  try {
    files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
  } catch (e) {
    warn(`Could not read data directory: ${e.message}`);
    return;
  }

  for (const filename of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, filename), 'utf8'));
      const candidates = [
        data._meta?.lastUpdated,
        data.lastUpdated,
        data._meta?.updatedAt,
        data.updatedAt,
      ].filter(Boolean);
      for (const val of candidates) {
        if (dateOnlyRegex.test(val) && !isoDatetimeRegex.test(val)) {
          warn(`${filename}: timestamp is date-only "${val}" — run the generating script to update to full ISO 8601`);
          dateOnlyCount++;
        } else if (isoDatetimeRegex.test(val)) {
          isoCount++;
        }
      }
    } catch (e) { /* skip unreadable files */ }
  }

  if (dateOnlyCount === 0) {
    ok(`All ${isoCount} data file timestamps use full ISO 8601 format`);
  } else {
    // Warn only — existing files have date-only values; they update naturally on next script run
    warn(`${dateOnlyCount} data file(s) still using date-only timestamps (${isoCount} already use full ISO 8601)`);
  }
}

function validateImageUrls(shows) {
  info('Checking image URLs...');
  // Accept both external URLs (https://) and local paths (/images/)
  const urlRegex = /^(https?:\/\/.+|\/images\/.+)/;
  let invalid = 0;

  // Known "Coming Soon" placeholder asset IDs from TodayTix/Contentful.
  // Keep in sync with COMING_SOON_ASSET_IDS in fetch-show-images-auto.js.
  const COMING_SOON_ASSET_IDS = new Set([
    '74xXALpVG4Bdn59x8L9OYN', '42EOxYmUHQE0Xuza0dUlJm', '1Ya0iMOMWjrOvnZPMv9y8k',
    '6W6O3eG33mXg3uJes4DBQ2', 'Y2lDO0gaKjUKp333ZG3zW', '3khjL5U7k9860pnRWY6wxe',
    '3kXlmb7NIDQUq2fEi8FK8C', '2NXMbF8ZGgylEVESpiUIlf', '4dVF8DYwWDn4B5OFSi3x3c',
  ]);
  const getAssetId = (url) => { const m = url && url.match(/ctfassets\.net\/[^/]+\/([^/]+)/); return m ? m[1] : null; };
  let placeholders = 0;

  for (const show of shows) {
    if (show.images) {
      for (const [key, url] of Object.entries(show.images)) {
        if (url && typeof url === 'string' && !urlRegex.test(url)) {
          error(`Show "${show.title}" has invalid ${key} URL: "${url}"`);
          invalid++;
        }
        // Check for known placeholder images that slipped through
        if (url && typeof url === 'string') {
          const aid = getAssetId(url);
          if (aid && COMING_SOON_ASSET_IDS.has(aid)) {
            error(`Show "${show.title}" (${show.id}) has "Coming Soon" placeholder ${key} image — needs re-fetch`);
            placeholders++;
          }
        }
      }
    }
  }

  if (invalid === 0 && placeholders === 0) {
    ok('All image URLs are valid (no placeholders)');
  }
}

// ===========================================
// VENUE vs CATEGORY CROSS-CHECK
// ===========================================

function validateVenueCategory(shows) {
  info('Cross-checking venue against category...');
  let mismatches = 0;
  let autoFixed = 0;

  for (const show of shows) {
    // The venue decides, whatever the genre (owner, 2026-12-21). The rule lives in scripts/lib/london-category.js so
    // add-show-action.js mints ids for the category this pass settles on (BRO-9069).
    const { category: fixed, reason, held } = settledLondonCategory(show);
    if (held) warn(`Show "${show.title}" (${show.id}) stays ${show.category} until it has a closingDate, then moves to ${held}`);
    if (fixed !== show.category) {
      info(`Auto-fixed "${show.title}" (${show.id}): ${show.category} → ${fixed} (${reason})`);
      show.category = fixed;
      autoFixed++;
    }
    // Dance, magic, circus etc. that intake left untagged: tag it, so it is listed under Comedy, Dance & Events.
    const genre = settledLondonGenre(show);
    if (genre) {
      info(`Auto-tagged "${show.title}" (${show.id}): genre ${genre}`);
      show.genre = genre;
      autoFixed++;
    }
  }

  if (autoFixed > 0) {
    // Write back the fixes
    const showsData = loadShows();
    for (const show of shows) {
      const match = showsData.shows.find(s => s.id === show.id);
      if (match) match.category = show.category;
      if (match && show.genre && !match.genre) match.genre = show.genre;
    }
    saveShows(showsData, { reason: 'validateVenueCategory (London venue/category and genre fixes)' });
    ok(`${autoFixVerb()} ${autoFixed} venue/category/genre mismatches`);
  } else {
    ok('All London show venues match their category');
  }
}

// ===========================================
// VENUE-COMPLEX SUB-VENUE SLUG RESOLUTION
// ===========================================

// Why this lives in validate-data.js and not only in a unit test.
//
// The orphan check already existed, but ONLY inside
// scripts/audit-venue-complex-slugs.test.mjs. That test reads shows.json,
// which is a symlink into the PRIVATE core-data repo — so the corpus it
// asserts against changes without any commit in THIS repo. On 2026-09-05 a
// core-data commit (ff60cf592, "merge duplicate show amaze-off-broadway-2026
// into amaze-magic-off-broadway-2025") deleted the only show carrying the
// venue "New World Stages – Stage 5". That orphaned the
// new-world-stages-stage-5 sub-venue slug at 16:40Z. Nothing failed then: the
// data-repo session ran validate-data.js, which exits 0, and pushed. main went
// red 4h42m later on the NEXT unrelated push to this repo (runs 33980744001
// and 33981854174), where the failure looked like it belonged to whoever had
// pushed — a crown session spent a cycle suspecting its own unrelated
// ticketing-identity change before reproducing it.
//
// Running the same pure function here moves the signal to the moment the data
// changes, where the session that caused it can still see why.
//
// SEVERITY — advisory warn(), not error(), and that distinction was reviewed.
//
// An orphaned sub-venue slug is cosmetic. src/lib/data-core.ts:885-887 does
// `def.subVenueSlugs.map(slug => bySlug.get(slug)).filter(t => !!t)`, so an
// unresolvable slug is silently dropped at render: the complex still groups
// every show that uses its own venue string, no score moves, no build breaks.
// An error() here would reach exitWithError -> ${RUNNER_TEMP}/.skip-push-core-data
// (validate-data.js:64-84), which .github/actions/push-core-data/action.yml:30
// and the workflows using it consult — wedging automated core-data pushes out of
// the PRIVATE data repo over a cosmetic defect in a file only a human editing
// THIS repo can fix. That impact mismatch is the same one the cross-market
// ADVISORY at validate-data.js:4780 was written to avoid, so this follows that
// pattern, including folding the count into the ok()/summary line so it is
// visible above the (long) numbered warning dump.
//
// The hard gate is unchanged and still exists where it belongs:
// scripts/audit-venue-complex-slugs.test.mjs fails CI on the same condition.
// What this adds is TIMING and ATTRIBUTION, not a second blocker.
//
// STATE THE RESIDUAL PLAINLY, because an advisory can read as a fix and is not
// one: this does NOT prevent the delayed red. Automation ignores a warning, so a
// core-data push that orphans a slug still lands, and main still goes red on the
// next unrelated push to this repo. What changes is that the session or workflow
// that CAUSED it sees it in its own output, named, at the moment it happens,
// instead of someone else inheriting the blame hours later. Actually closing the
// gap needs a trigger-layer change (core-data push -> repository_dispatch running
// the data-dependent suite), which covers all ~40 core-data-reading tests at once
// but multiplies Test Suite runs against a ~30-minute rebuild cadence. That is a
// CI-spend decision for the owner and is parked on BRO-2880.
//
// EVERY finding here is advisory, malformed definitions included. A malformed
// def does break the Next build (data-core.ts's unguarded .map() above), but the
// two places that can act on that already fail loudly — the unit test reddens CI
// and the build itself throws — while error() here would only stop core-data
// pushes out of a repo that cannot fix the file. See the comment inside the
// function for the reproduced failure that settled this.
//
// Rule 15: this require()s the real audit functions and the market registry, it
// does not restate them, so this gate and
// scripts/audit-venue-complex-slugs.test.mjs cannot drift apart.
//
// Ordering note: this runs after validateVenueCategory's saveShows write-back
// (validate-data.js:847), which only ever flips west-end <-> off-west-end. Both
// sit inside the London market's own predicate, so the result cannot depend on
// call position.
//
// Known false-negatives, all in the same direction — this audit's view of the
// corpus is WIDER than the site's, so a slug can look alive here and still be
// absent from the rendered complex. The site drops shows this does not:
// HIDDEN_LONDON_IDS (data-core.ts:319), the `!show._devOnly` filter in
// getAllShows (data-core.ts:122), and buildStubTheaterIndex's `_`-prefix /
// STUB_THEATER_PLACEHOLDER_VENUES skip. Measured 2026-09-05: 3 _devOnly shows
// exist and none of them props up a def slug, so all three are latent. None can
// produce a FALSE POSITIVE, and scripts/audit-venue-complex-slugs.test.mjs uses
// the same predicates, so the two never disagree.
function validateOrphanSubVenueSlugs(shows) {
  info('Checking venue-complex sub-venue slugs resolve to real venues...');
  const {
    findOrphanSubVenueSlugs,
    findMalformedComplexDefs,
    VENUE_COMPLEX_MARKETS,
  } = require('./lib/venue-complex-audit.js');

  let orphanCount = 0;
  let malformedCount = 0;
  let orphanLinesPrinted = 0;
  let orphanLinesSuppressed = 0;
  // Cap matches the cross-market validator's at validate-data.js:4757, but it
  // applies to ORPHAN lines only. A malformed def is the one finding here that
  // actually breaks the Next build (data-core.ts:885 calls .map() on it
  // unguarded), and markets are iterated off-Broadway first — so a shared cap
  // let five cosmetic off-Broadway orphan lines silently swallow a West End
  // malformed-def line. Never suppress the build-breaking kind to make room for
  // the cosmetic one.
  const ORPHAN_PRINT_CAP = 5;

  const blocking = (msg) => warn(`Venue-complex ADVISORY: ${msg}`);
  // Counts SUPPRESSED MESSAGES, not findings. orphanCount counts individual
  // slugs while one line lists every missing slug for a complex, so counting
  // findings made the summary claim "(2 not listed above)" when one complex with
  // three orphaned slugs had printed its single line and nothing was withheld.
  const orphanAdvisory = (msg) => {
    if (orphanLinesPrinted >= ORPHAN_PRINT_CAP) { orphanLinesSuppressed++; return; }
    orphanLinesPrinted++;
    warn(`Venue-complex ADVISORY: ${msg}`);
  };

  for (const market of VENUE_COMPLEX_MARKETS) {
    // EVERY failure path here is advisory, including a malformed or unreadable
    // file, and that is deliberate rather than an oversight. Both reviewers
    // landed on the same impact mismatch: error() reaches exitWithError and
    // writes the push-core-data refusal sentinel, so it would stop automated
    // pushes out of the PRIVATE core-data repo because of a file that ONLY a
    // human editing THIS repo can fix. A malformed def already fails loudly in
    // the two places that can act on it — scripts/audit-venue-complex-slugs.test.mjs
    // reddens CI, and src/lib/data-core.ts:885 throws during the Next build.
    // Blocking the data pipeline as well adds no protection and removes a
    // working one.
    let parsed;
    try {
      // require(), not fs.readFileSync. These files are small, immutable for the
      // life of the process, and require's module cache reads each exactly once
      // at first touch. A re-read mid-validation, on a machine running ~20
      // parallel worktree sessions, can observe a concurrently-rewritten file
      // torn mid-write and turn a healthy run into a spurious parse error
      // (adversarial review). src/lib/data-core.ts imports these the same way.
      parsed = require(path.join(__dirname, '..', market.defsFile));
    } catch (e) {
      malformedCount++;
      blocking(`${market.defsFile} could not be read or parsed (${e.message}). src/lib/data-core.ts imports this file directly, so the site build fails on the same problem — fix it there.`);
      continue;
    }

    // Shape-check the TOP LEVEL before handing it to anything. A reviewer
    // reproduced this end to end: with `complexes` renamed, absent or null,
    // `parsed.complexes` is undefined, Object.entries(undefined) throws inside
    // findMalformedComplexDefs, validate-data.js:87-91's uncaughtException
    // handler writes the push-refusal sentinel, and the run dies at exit 1 with
    // a bare stack trace — the exact "one JSON typo hard-blocks every automated
    // core-data push" failure this validator was supposed to have removed. A
    // top-level ARRAY parses fine and is equally wrong: its complex slugs would
    // be "0", "1", ... and every check would pass clean.
    const defs = parsed && parsed.complexes;
    if (!defs || typeof defs !== 'object' || Array.isArray(defs)) {
      malformedCount++;
      const found = Array.isArray(defs) ? 'an array' : defs === undefined ? 'missing' : `of type ${defs === null ? 'null' : typeof defs}`;
      blocking(`${market.defsFile} has no usable top-level "complexes" object (it is ${found}). src/lib/data-core.ts reads .complexes from this file, so the site build breaks on the same problem — fix it there.`);
      continue;
    }

    for (const [complexSlug, found] of Object.entries(findMalformedComplexDefs(defs))) {
      malformedCount++;
      blocking(`${market.defsFile} complex "${complexSlug}" has subVenueSlugs of type ${found}, expected an array. src/lib/data-core.ts:885 calls .map() on it with no guard, so this throws during the Next build.`);
    }

    for (const [complexSlug, missing] of Object.entries(findOrphanSubVenueSlugs(shows, defs, market.matches))) {
      orphanCount += missing.length;
      orphanAdvisory(
        `${market.defsFile} complex "${complexSlug}" lists sub-venue slug(s) ` +
          `${missing.map(s => `"${s}"`).join(', ')} that no ${market.label} show's venue resolves to. ` +
          `Usually a show that used that venue string was removed or renamed (drop the slug); ` +
          `occasionally a typo. It DOES fail scripts/audit-venue-complex-slugs.test.mjs, ` +
          `so main goes red on the next push to the web repo.`
      );
    }
  }

  const findings = orphanCount + malformedCount;
  if (findings === 0) {
    ok('All venue-complex sub-venue slugs resolve to a real venue');
  } else {
    // Single summary path, and never a green tick while findings exist.
    warn(
      `Venue-complex ADVISORY SUMMARY: ${orphanCount} orphaned sub-venue slug(s), ` +
        `${malformedCount} malformed definition(s)` +
        (orphanLinesSuppressed > 0 ? ` (${orphanLinesSuppressed} further orphan line(s) not listed above)` : '') +
        `. Advisory here — the blocking gate is scripts/audit-venue-complex-slugs.test.mjs in CI.`
    );
  }
}

// ===========================================
// VENUE / THEATER ADDRESS CONSISTENCY
// ===========================================
// Reddit 2026-05-26: Liberation showed Lena Horne Theatre's address (256 W 47th)
// while venue field correctly said James Earl Jones Theatre (138 W 48th).
// scripts/lib/venue-addresses.js is the canonical registry — autofix mismatches
// from it and warn when a Broadway venue lacks any address.
function validateTheaterAddress(shows) {
  info('Cross-checking theaterAddress against venue registry...');
  // Hard cap: if more than 5 shows mismatch, refuse to autofix and fail loud.
  // A stale entry in venue-addresses.js would otherwise silently rewrite every
  // matching show on the next CI run with no diff alarm.
  const AUTOFIX_CAP = 5;
  let mismatches = 0;
  const mismatchExamples = [];

  for (const show of shows) {
    if (!show.venue || show.venue === 'TBA') continue;
    // Only autofix Broadway shows. Same-name venues exist in London (Palace
    // Theatre, Lyceum) and would otherwise get a NYC address forced onto them.
    if (!isBroadwayCategory(show)) continue;
    const canonical = VENUE_ADDRESSES[show.venue];
    if (!canonical) continue; // venue not in Broadway registry
    if (show.theaterAddress && show.theaterAddress !== canonical) {
      if (mismatchExamples.length < 10) {
        mismatchExamples.push(`"${show.title}" (${show.id}): venue="${show.venue}" but theaterAddress="${show.theaterAddress}" — canonical "${canonical}"`);
      }
      show.theaterAddress = canonical;
      mismatches++;
    }
  }

  if (mismatches > AUTOFIX_CAP) {
    mismatchExamples.forEach(m => error('  ' + m));
    error(`${mismatches} theaterAddress/venue mismatches exceed cap ${AUTOFIX_CAP} — refusing to autofix. A wrong entry in scripts/lib/venue-addresses.js could be silently rewriting correct data; investigate before continuing.`);
    return;
  }

  if (mismatches > 0) {
    const showsData = loadShows();
    for (const show of shows) {
      const match = showsData.shows.find(s => s.id === show.id);
      if (match && match.theaterAddress !== show.theaterAddress) {
        match.theaterAddress = show.theaterAddress;
      }
    }
    saveShows(showsData, { reason: 'validateTheaterAddress (canonical theaterAddress fixes)' });
    mismatchExamples.forEach(m => info('  ' + m));
    ok(`${autoFixVerb()} ${mismatches} theaterAddress/venue mismatches from registry`);
  } else {
    ok('All Broadway theaterAddress fields match venue registry');
  }
}

// ===========================================
// IMAGE FILE EXISTENCE CHECK
// ===========================================

function validateImageFiles(shows) {
  const problems = findImagePointerProblems(shows, {
    publicDir: path.join(__dirname, '..', 'public'),
    remotePatterns: require('../next.config.js').images.remotePatterns,
  });
  for (const problem of problems) {
    const { id, key, value, reason } = problem;
    const report = imagePointerSeverity(problem) === 'warn' ? warn : error;
    report(`Show "${id}" images.${key}: ${reason} (${JSON.stringify(value)})`);
  }
  info('Checking local image files exist on disk...');
  const IMAGES_DIR = path.join(__dirname, '..', 'public');
  let missing = 0;
  let upgradeable = 0;

  for (const show of shows) {
    if (!show.images) continue;
    for (const [key, url] of Object.entries(show.images)) {
      // Hero/poster were checked above, including remote URL restrictions.
      if (key === 'hero' || key === 'poster') continue;
      if (!url || typeof url !== 'string' || !url.startsWith('/images/')) continue;
      const filePath = path.join(IMAGES_DIR, url);
      if (!fs.existsSync(filePath)) {
        // Check if a .webp version exists when .jpg is referenced
        if (url.endsWith('.jpg')) {
          const webpPath = path.join(IMAGES_DIR, url.replace(/\.jpg$/, '.webp'));
          if (fs.existsSync(webpPath)) {
            warn(`"${show.title}" (${show.id}) ${key} points to missing .jpg but .webp exists — should upgrade`);
            upgradeable++;
            continue;
          }
        }
        warn(`"${show.title}" (${show.id}) ${key} references missing file: ${url}`);
        missing++;
      }
    }
  }

  if (problems.length === 0 && missing === 0 && upgradeable === 0) {
    ok('All local image paths resolve to files on disk');
  }
}

// ===========================================
// CROSS-SHOW IMAGE PATHS (BRO-4380)
// ===========================================
// images.* under /images/shows/<another id>/ renders that show's art on this
// page. Only linked productions (transferredTo/transferOf/tourParent/tourOf)
// or an ALLOWED_SHARED_IMAGES entry in scripts/lib/cross-show-images.js may share.
// Every offender is an error (CROSS_SHOW_IMAGES_BASELINE, the warn-only list,
// is empty since the BRO-4380 data fix applied).

function validateCrossShowImages(shows) {
  info('Checking images.* paths use the show\'s own image directory...');
  const found = findCrossShowImages(shows);
  for (const { id, problems } of found) {
    const report = CROSS_SHOW_IMAGES_BASELINE.has(id) ? warn : error;
    for (const p of problems) {
      report(`Show "${id}" images.${p.key} points at another show's art (${p.path}, owner "${p.owner}"): clear it or link/allowlist the productions in scripts/lib/cross-show-images.js`);
    }
  }
  if (found.length === 0) ok('No show uses another show\'s image directory');
}

// ===========================================
// ONE IMAGE SOURCE, ONE SHOW (BRO-4996)
// ===========================================
// A source URL data/image-sources.json records for two unrelated live rows
// (or a known placeholder) means one of them shows the other's art. Warn-only
// (CLAUDE.md §19); scripts/audit-shared-image-sources.js lists them.

function validateSharedImageSources(shows) {
  info('Checking no two unrelated shows record the same image source...');
  let found;
  try {
    found = findSharedSources(loadImageSources(), shows);
  } catch (e) {
    warn(`Could not check shared image sources: ${e.message}`);
    return;
  }
  for (const f of found) {
    warn(`Image source ${f.placeholder ? 'is a known placeholder, used by' : 'recorded for unrelated shows'} ${f.ids.join(', ')}: ${f.source} (node scripts/audit-shared-image-sources.js)`);
  }
  if (found.length === 0) ok('No image source is shared by unrelated shows');
}

// ===========================================
// BYTE-IDENTICAL ART ACROSS UNRELATED SHOWS (BRO-4393)
// ===========================================
// Two unrelated, unlinked shows whose own image files are byte-identical: one
// of them shows the other's poster. Warn-only (CLAUDE.md §19); allowlist
// inspected pairs in scripts/lib/duplicate-images.js DUPLICATE_IMAGE_ALLOWLIST.

function validateDuplicateImageFiles(shows) {
  info('Checking no two unrelated shows have byte-identical image files...');
  const publicDir = path.join(__dirname, '..', 'public');
  if (!fs.existsSync(path.join(publicDir, 'images', 'shows'))) {
    ok('No local images directory (skip)');
    return;
  }
  let groups;
  try {
    ({ groups } = auditDuplicateImages(shows, publicDir));
  } catch (e) {
    warn(`Could not check duplicate image files: ${e.message}`);
    return;
  }
  for (const g of groups) {
    warn(`Byte-identical image shared by unrelated shows ${g.ids.join(', ')}: ${g.files.map((f) => f.path).join(', ')} (clear/re-fetch the wrong one, or allowlist in scripts/lib/duplicate-images.js after viewing it)`);
  }
  if (groups.length === 0) ok('No byte-identical image files across unrelated shows');
}

// ===========================================
// PLACEHOLDER IMAGE FILE HASH SCAN
// ===========================================

function validatePlaceholderImageHashes(shows) {
  info("Scanning local image files for placeholder hashes...");

  const IMAGES_DIR = path.join(__dirname, "..", "public", "images", "shows");
  const openStatuses = new Set(["open", "previews"]);
  const showStatusMap = new Map(shows.map(s => [s.id, s.status]));

  let knownPlaceholders = 0;

  if (!fs.existsSync(IMAGES_DIR)) {
    ok("No local images directory (skip)");
    return;
  }

  for (const showDir of listShowDirs(IMAGES_DIR)) {
    const dirPath = path.join(IMAGES_DIR, showDir);
    if (!fs.statSync(dirPath).isDirectory()) continue;
    const status = showStatusMap.get(showDir);
    if (!status) continue; // orphan dir — not in shows.json, skip

    for (const file of fs.readdirSync(dirPath)) {
      if (!/\.(webp|jpg|png)$/.test(file)) continue;
      const filePath = path.join(dirPath, file);
      let buf;
      try { buf = fs.readFileSync(filePath); } catch { continue; }
      const hash = require("crypto").createHash("md5").update(buf).digest("hex");

      if (PLACEHOLDER_FILE_HASHES.has(hash)) {
        if (openStatuses.has(status)) {
          error(`"${showDir}" (${status}) has placeholder image ${file} — needs re-fetch`);
        } else {
          warn(`"${showDir}" (${status}) has placeholder ${file} — expected for upcoming shows`);
        }
        knownPlaceholders++;
      }
    }
  }

  if (knownPlaceholders === 0) {
    ok("No placeholder images found in open/preview shows");
  }
}

// ===========================================
// SHOW TYPE VALIDATION
// ===========================================

function validateShowTypes(shows) {
  info('Checking show types...');
  const validTypes = ['musical', 'play', 'special', 'opera'];
  let issues = 0;

  for (const show of shows) {
    if (show.type === 'revival') {
      error(`Show "${show.title}" (${show.id}) has type "revival" - use isRevival flag instead`);
      issues++;
    } else if (show.type && !validTypes.includes(show.type)) {
      error(`Show "${show.title}" (${show.id}) has invalid type "${show.type}" (must be one of: ${validTypes.join(', ')})`);
      issues++;
    }

    if (show.isRevival !== undefined && typeof show.isRevival !== 'boolean') {
      warn(`Show "${show.title}" (${show.id}) has isRevival of type ${typeof show.isRevival}, expected boolean`);
    }

    // engine.ts computes isRevival as `show.isRevival || tags.includes('revival')`,
    // so a 'revival' tag OVERRIDES an explicit isRevival:false everywhere on the
    // site. Paddington was corrected to isRevival:false on 2026-08-13 but kept its
    // stale tag, and the Tony season page still filed it under Musical Revivals.
    // A correction that the renderer silently ignores is worse than no correction.
    if (show.isRevival === false && Array.isArray(show.tags) && show.tags.includes('revival')) {
      error(`Show "${show.title}" (${show.id}) has isRevival:false but a "revival" tag — engine.ts ORs the tag in, so the flag is ignored. Remove the tag or set isRevival:true.`);
      issues++;
    }

    // BRO-9364: a title-only IBDB revival flag on a show whose own copy says it
    // is a new work (Wild Rose 2026 vs the 1926 "The Wild Rose"). Advisory
    // (CLAUDE.md §19): auto-fix-show-data.js clears these daily.
    if (require('./lib/revival-cross-reference').clearNewWorkIbdbRevival({ ...show, tags: [...(show.tags || [])] })) {
      warn(`Show "${show.title}" (${show.id}) is flagged a revival from an IBDB title match, but its own copy describes a new work. auto-fix-show-data.js clears it; check the IBDB match if it keeps coming back.`);
    }

    // Mirror of the check above (BRO-7080): engine.ts reads isRevival:true as a
    // revival, so a "new" tag on the same row shows a revival labelled new
    // (Arias with a Twist 2026: isRevival:true, tags:["new"]).
    if (show.isRevival === true && Array.isArray(show.tags) && show.tags.includes('new')) {
      // Advisory first (CLAUDE.md §19): the bro-7080-return-engagement plan
      // clears the 6 live rows; promote to error() once it has applied.
      warn(`Show "${show.title}" (${show.id}) has isRevival:true but a "new" tag — self-contradictory. Remove the tag or set isRevival:false.`);
    }

    // A show tagged both "new" and "revival" is self-contradictory — a later
    // automated revival check (e.g. detect-revivals-ibdb.js) flipped isRevival
    // and pushed "revival" without removing the "new" tag set at creation
    // (Galileo 2026-08-14: isRevival:true, tags:["new","revival"]).
    if (Array.isArray(show.tags) && show.tags.includes('new') && show.tags.includes('revival')) {
      error(`Show "${show.title}" (${show.id}) has both "new" and "revival" tags — self-contradictory. Remove whichever no longer applies.`);
      issues++;
    }
  }

  // BRO-3208: advisory. The daily fix-stale-upcoming-tags.js step in
  // update-show-status.yml clears these; a status flip by any other path can
  // leave one for up to a day, and the compare page already hides the tag.
  const staleUpcoming = shows.filter(hasStoredStaleUpcomingTag);
  if (staleUpcoming.length > 0) {
    warn(`${staleUpcoming.length} show(s) keep an 'upcoming' tag after their status moved on (e.g. ${staleUpcoming.slice(0, 3).map(s => s.id).join(', ')}). Fix: node scripts/fix-stale-upcoming-tags.js --apply`);
  }

  if (issues === 0) {
    ok('All show types are valid');
  }
}

// ===========================================
// SYNOPSIS QUALITY VALIDATION
// ===========================================

function validateSynopsisQuality(shows) {
  info('Checking synopsis quality...');
  let issues = 0;
  const awardsByShow = loadAwardsByShow();
  const showsById = Object.fromEntries(shows.map(s => [s.id, s]));

  const accessibilityPattern = /\bwheelchair\b|\bhearing assist\b|\belevator access\b|\baccessible seating\b|\bada seating\b|\brestrooms\b|\bclosed captioning\b|\bassistive listening\b/i;

  for (const show of shows) {
    // BRO-4856: provenance stamp must be a known writer (unstamped legacy rows are allowed).
    const srcProblem = synopsisSourceProblem(show);
    if (srcProblem) { error(`Show "${show.title}" (${show.id}) ${srcProblem}`); issues++; } // armed BRO-9464 (clean week after BRO-4856) // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
    if (!show.synopsis) continue;

    if (accessibilityPattern.test(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis contains accessibility text`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    if (show.synopsis.length < 30) {
      error(`Show "${show.title}" (${show.id}) synopsis is very short (${show.synopsis.length} chars)`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    if (/,\s*$/.test(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis ends mid-sentence (trailing comma)`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Wiki markup remnants
    if (/\{\{|\}\}|\[\[|\]\]|\|\s*\w+\s*=/.test(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis contains wiki markup`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Wikipedia disambiguation page content
    if (/may refer to:/i.test(show.synopsis.substring(0, 200))) {
      error(`Show "${show.title}" (${show.id}) synopsis is a disambiguation page`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // LLM refusal text instead of a synopsis ("I'm afraid I don't have enough
    // information about..."). 16 of these shipped to prod pages + JSON-LD
    // before the 2026-07-14 sweep. Uses the canonical detector shared with
    // auto-fix-show-data.js / pre-deploy-check.js — do NOT inline a second
    // regex here (its FP history lives in scripts/lib/synopsis-validation.js).
    // ERROR not warn: a refusal is never a valid synopsis.
    if (detectRefusalPattern(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis is an LLM refusal, not a synopsis — delete it or write a real one`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Film description instead of stage show
    if (/^.{0,30}is a \d{4} American .* film/i.test(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis describes a film, not a stage show`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Song list instead of plot
    if (/^Act [12I]/i.test(show.synopsis) && /[""\u201C\u201D][^"""\u201C\u201D]+[""\u201C\u201D]\s*[-–—]\s*/.test(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis is a song list, not a plot summary`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Scraped page chrome (cookie banner) saved as the synopsis — BRO-4853.
    if (SCRAPED_PAGE_CHROME_RE.test(show.synopsis)) {
      error(`Show "${show.title}" (${show.id}) synopsis is scraped page chrome (cookie banner / JS notice)`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Wikipedia lede about a different work or a person's biography saved as the
    // synopsis (Linda Vista -> Buena Vista Social Club) — BRO-4853.
    const ledeSubject = ledeTitleMismatch(show);
    if (ledeSubject) {
      error(`Show "${show.title}" (${show.id}) synopsis is about "${ledeSubject.slice(0, 60)}", not this show`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }

    // Tony category claim ("won Best Play revival") not backed by awards.json for
    // the show or its lineage — BRO-4853 (Other Desert Cities, Fela!). Armed to error() in BRO-9464.
    for (const claim of checkAwardClaims(show, { awardsByShow, showsById }).unsupported) {
      error(`Show "${show.title}" (${show.id}) synopsis claims a Tony win for Best ${claim.category} that awards.json does not show: "${claim.sentence.slice(0, 90)}"`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
      issues++;
    }
  }

  // One long sentence on unrelated titles = a synopsis landed on the wrong show.
  for (const hit of findSharedSentences(shows)) {
    error(`Synopsis sentence shared by unrelated shows (${hit.ids.join(', ')}): "${hit.sentence.slice(0, 80)}"`); // gate-arm-ok: node scripts/validate-data.js on live tree = 0 synopsis errors (BRO-9464)
    issues++;
  }

  if (issues === 0) {
    ok('All synopses pass quality checks');
  }
}

// ===========================================
// CREATIVE TEAM QUALITY VALIDATION
// ===========================================

function validateCreativeTeamQuality(shows) {
  info('Checking creative team quality...');
  let issues = 0;

  for (const show of shows) {
    if (!show.creativeTeam || !Array.isArray(show.creativeTeam)) continue;

    const seenNameRoles = new Set();

    for (const member of show.creativeTeam) {
      if (!member.name) continue;

      if (member.name.length > 100) {
        error(`Show "${show.title}" (${show.id}) creative team member name too long (${member.name.length} chars): "${member.name.substring(0, 50)}..."`);
        issues++;
      } else if (member.name.length > 80) {
        warn(`Show "${show.title}" (${show.id}) creative team member name is suspiciously long (${member.name.length} chars): "${member.name.substring(0, 50)}..."`);
        issues++;
      }

      // BRO-7426: a wiki list template leaked into a name ("{{plainlist | Zoe
      // Sarnak Michael Weiner"). Advisory first (CLAUDE.md rule 19).
      if (hasWikiMarkup(member.name)) {
        warn(`Show "${show.title}" (${show.id}) creative team member "${member.name}" still has wiki markup`);
        issues++;
      }

      if (/\s{2,}/.test(member.name)) {
        warn(`Show "${show.title}" (${show.id}) creative team member "${member.name}" has excessive whitespace`);
        issues++;
      }

      if (/^(The |A |An )/.test(member.name)) {
        warn(`Show "${show.title}" (${show.id}) creative team member "${member.name}" starts with an article`);
        issues++;
      }

      // BRO-8655: a performer label ("Starring") is cast, not a creative credit, and
      // a role word is not a name. Advisory first (CLAUDE.md rule 19); flip to
      // error() once plan bro-8655-cast has cleared the 8 existing rows.
      if (isPlaceholderCreditName(member.name)) {
        warn(`Show "${show.title}" (${show.id}) creative team member name "${member.name}" is a role word or placeholder, not a person`);
        issues++;
      }
      if (isCastRole(member.role)) {
        warn(`Show "${show.title}" (${show.id}) creative team lists "${member.name}" as "${member.role}": performers belong in cast[], not creativeTeam`);
        issues++;
      }

      // Check for duplicate name+role combinations
      const key = `${member.name.toLowerCase().trim()}::${(member.role || '').toLowerCase().trim()}`;
      if (seenNameRoles.has(key)) {
        warn(`Show "${show.title}" (${show.id}) has duplicate creative team entry: "${member.name}" as "${member.role}"`);
        issues++;
      }
      seenNameRoles.add(key);
    }
  }

  if (issues === 0) {
    ok('All creative team entries pass quality checks');
  }
}

// ===========================================
// CREATIVE TEAM STRUCTURAL COMPLETENESS
// ===========================================
//
// Catches the class of bug where IBDB scraping misses principal credits
// (composers, lyricists, playwrights, book writers). This is a STRUCTURAL
// check — "does this musical have a composer?" — not a data-quality check.
//
// Three layers:
//   1. Every musical must have at least one songwriter role (Music/Lyrics/combo)
//   2. Every play must have at least one writer role (Playwright/Book/Author)
//   3. Asymmetry detection: Music without Lyrics or vice versa
//
// Known exceptions are explicitly listed with explanations so they don't
// generate noise, but new shows with the same gap will be flagged.

function validateCreativeTeamCompleteness(shows) {
  info('Checking creative team structural completeness...');
  let issues = 0;

  // --- Role detection helpers ---
  function rolesOf(team) {
    return (team || []).map(m => (m.role || '').toLowerCase());
  }
  function hasAny(roles, ...patterns) {
    return roles.some(r => patterns.some(p => r.includes(p)));
  }
  function hasMusic(roles) {
    return hasAny(roles, 'music', 'composer', 'original score', 'original music');
  }
  function hasLyrics(roles) {
    return hasAny(roles, 'lyrics', 'lyricist');
  }
  function hasAnySongwriter(roles) {
    return hasMusic(roles) || hasLyrics(roles);
  }
  function hasBook(roles) {
    return hasAny(roles, 'book');
  }
  // IBDB often lists musical librettists as "Playwright" instead of "Book"
  function hasBookOrPlaywright(roles) {
    return hasAny(roles, 'book', 'playwright');
  }
  function hasWriter(roles) {
    return hasAny(roles, 'playwright', 'author', 'co-writer', 'adaptation',
      'translator', 'written by', 'book', 'writer');
  }
  function hasDirector(roles) {
    return hasAny(roles, 'director');
  }

  // --- Known exceptions (verified correct — won't generate warnings) ---
  // Each entry: show ID + reason it's legitimately missing the role
  const KNOWN_MUSICAL_NO_SONGWRITER = new Set([
    'burn-the-floor-2009',       // Dance extravaganza, no original songs
    'contact-2000',              // Dance show with recorded music, no original songs
    'tango-argentino-1985', 'tango-argentino-1999', // Traditional tango, no single songwriter
    'flamenco-puro-1986',        // Flamenco dance, traditional music
    'canciones-de-mi-padre-1988', // Linda Ronstadt folk concert
    'andre-hellers-wonderhouse-1991', // Spectacle/variety
    'it-aint-nothin-but-the-blues-1999', // Blues catalog, no single songwriter
    'pacific-paradise-1972',     // Polynesian variety show, sparse IBDB data
    'a-party-with-betty-comden-and-adolph-green-1977', // Concert, sparse IBDB data
    'the-three-sisters-1996',    // Chekhov play with incidental music (likely misclassified)
  ]);

  const KNOWN_MUSICAL_NO_BOOK = new Set([
    // Sung-through musicals / operas (no spoken dialogue = no book)
    'cats-1982', 'cats-2016', 'cats-the-jellicle-ball-2026',
    'les-miserables-1987',
    'the-phantom-of-the-opera-1988',
    'evita-2012',
    'jesus-christ-superstar-2012', 'jesus-christ-superstar-1971', 'jesus-christ-superstar-1977', 'jesus-christ-superstar-2000',
    'miss-saigon-2017',
    'godspell-2011', 'godspell-1976',
    'the-gershwins-porgy-and-bess-2012', 'porgy-and-bess-1976',
    'pirates-the-penzance-musical-2025',
    'joseph-and-the-amazing-technicolor-dreamcoat-1993',
    'amahl-and-the-night-visitors-1970', 'help-help-the-globolinks-1970', // Menotti operas
    'amour-2002',                      // Legrand sung-through
    'aspects-of-love-1990',            // ALW sung-through
    'chess-2003',                      // Sung-through (ABBA)
    'inner-city-1971',                 // Sung-through (Eve Merriam)
    'la-boheme-2002',                  // Puccini opera
    'la-tragedie-de-carmen-1983',      // Bizet opera adaptation
    'song-and-dance-1985',             // ALW sung-through + dance
    'starlight-express-1987',          // ALW sung-through
    'the-human-comedy-1984',           // Sung-through
    'treemonisha-1975',                // Joplin opera
    'boccaccio-1975',                  // Operetta
    'the-desert-song-1973',            // Operetta
    'the-mikado-1976', 'the-mikado-1987', // G&S operettas
    'the-three-sisters-1996',          // Chekhov adaptation with music
    'here-lies-love-2023',             // Immersive concept album musical
    'songs-for-a-new-world-off-broadway-1995', // JRB song cycle, no book (BRO-3986)
    'the-pirate-queen-2007',
    // Revues / concert shows / jukebox compilations (no narrative book)
    'after-midnight-2013',
    'rain-2010',
    'sondheim-on-sondheim-2010',
    'stephen-sondheims-old-friends-2025',
    'bob-fosses-dancin-2023', 'dancin-1978',
    'burn-the-floor-2009',
    'cirque-du-soleil-paramour-2016',
    'cirque-dreams-2008',
    'chita-rivera-the-dancers-life-2005',
    'ring-of-fire-2006',
    'the-times-they-are-achangin-2006',
    'all-about-me-2010',
    'aint-misbehavin-1978', 'aint-misbehavin-1988',
    'an-evening-with-jerry-herman-1998',
    'beatlemania-1977',
    'black-and-blue-1989',
    'broadway-follies-1981',
    'dream-1997',
    'eubie-1978',
    'fosse-1999',
    'jerrys-girls-1985',
    'me-and-bessie-1975',
    'oh-coward-1986',
    'oh-calcutta-1976',
    'putting-it-together-1999',
    'riverdance-on-broadway-2000',
    'rock-n-roll-the-first-5000-years-1982',
    'rodgers-and-hart-1975',
    'shakespeares-cabaret-1981',
    'side-by-side-by-sondheim-1977',
    'smokey-joes-cafe-1995',
    'sophisticated-ladies-1981',
    'stardust-1987',
    'swing-1999',
    'thats-entertainment-1972',
    'the-gershwins-fascinating-rhythm-1999',
    'the-look-of-love-2003',
    'the-night-that-made-america-famous-1975',
    'tintypes-1980',
    'truly-blessed-1990',
    'your-arms-too-short-to-box-with-god-1980', 'your-arms-too-short-to-box-with-god-1982',
    'jerome-robbins-broadway-1989',
    'it-aint-nothin-but-the-blues-1999',
    'movin-out-2002',                  // Billy Joel jukebox/dance
    'five-guys-named-moe-1992',        // Louis Jordan jukebox
    'marilyn-1983',                    // Biographical compilation
    'street-corner-symphony-1997',     // Doo-wop revue
    'jacques-brel-is-alive-and-well-and-living-in-paris-1972',
    // Dance / performance shows (no narrative book)
    'swan-lake-1998',
    'tango-argentino-1985', 'tango-argentino-1999',
    'tango-pasion-1993',
    'oba-oba-1988', 'oba-oba-93-1992',
    'andre-hellers-wonderhouse-1991',
    'flamenco-puro-1986',
    'canciones-de-mi-padre-1988',      // Linda Ronstadt folk concert
    'from-israel-with-love-1972',
    'pacific-paradise-1972',
    // Revivals where IBDB didn't scrape Book (Playwright-as-Book handled by hasBookOrPlaywright)
    '42nd-street-1980', 'carousel-1994', 'oklahoma-1979', 'oklahoma-2002',
    'over-here-1974', 'peter-pan-1998', 'peter-pan-1999',
    'show-boat-1983', 'the-king-and-i-1977', 'the-king-and-i-1985', 'the-king-and-i-1996',
    'wind-in-the-willows-1985', 'platinum-1978', 'reggae-1980',
    // Misc — sparse IBDB data or format exceptions
    'hard-job-being-god-1972',
    'the-news-1985',
    'a-party-with-betty-comden-and-adolph-green-1977',
  ]);

  const KNOWN_MUSICAL_NO_DIRECTOR = new Set([
    'rain-2010',                 // Concert show, no traditional director credit
    // Dance/concert shows — no traditional director
    'oba-oba-1988', 'oba-oba-93-1992',
    'tango-pasion-1993',
    'a-kurt-weill-cabaret-1979',
    'a-party-with-betty-comden-and-adolph-green-1977',
    // IBDB scraping gaps — shows definitely had directors but credit wasn't captured
    'a-broadway-musical-1978', 'big-river-1985', 'chu-chem-1989',
    'dude-1972', 'fiddler-on-the-roof-1990', 'late-nite-comic-1987',
    'man-of-la-mancha-1992', 'my-one-and-only-1983', 'once-on-this-island-2002',
    'peter-pan-1979', 'prince-of-central-park-1989', 'somethings-afoot-1976',
    'soon-1971', 'street-corner-symphony-1997', 'wind-in-the-willows-1985',
  ]);

  const KNOWN_PLAY_NO_WRITER = new Set([
    'mark-twain-tonight-2005',       // One-man show (Hal Holbrook as Mark Twain)
    'mark-twain-tonight-1977',       // One-man show (Hal Holbrook)
    'is-this-a-room-2021',           // Verbatim theatre — transcript, no traditional playwright
    'the-encounter-2016',            // Devised piece by Complicite/Simon McBurney
    'primo-2005',                    // Solo show adapted from Primo Levi's memoir
    'latinologues-2005',             // Comedy sketch show
    'here-are-ladies-1973',          // Solo performance show
    'ian-mckellen-acting-shakespeare-1984', // Solo Shakespeare performance
    'jack-a-night-on-the-town-with-john-barrymore-1996', // Solo show
    'sid-caesar-and-company-1989',   // Sketch/variety show
    'heartaches-of-a-pussycat-1980', // Variety/sketch show
    'short-talks-on-the-universe-2002', // Experimental (Annie Dorsen / Anne Carson)
    'quick-change-1980',             // Variety/magic show
    'summer-brave-1975',             // Adaptation — IBDB missing playwright
    'medea-and-jason-1974',          // Classic adaptation — IBDB missing
    'ulysses-in-nighttown-1974',     // Joyce adaptation — IBDB missing
  ]);

  const KNOWN_MUSIC_NO_LYRICS = new Set([
    // Jukebox musicals where "Music" credit is catalog/compilation, lyrics from various songs
    'bullets-over-broadway-2014',
    'the-cher-show-2018',
    'priscilla-queen-of-the-desert-2011',
    'bob-fosses-dancin-2023',
    'everyday-rapture-2010',
    'buena-vista-social-club-2025',  // Cuban catalog music, no single songwriter
    'titanique-2026',                // Céline Dion catalog parody
    'mystic-pizza-regional-2025',    // '80s/'90s pop catalog jukebox score, no single lyricist
    // Instrumental / dance shows (no singing = no lyrics)
    'swan-lake-1998',
    'oba-oba-1988', 'oba-oba-93-1992',
    'tango-pasion-1993',
    'from-israel-with-love-1972',
    // Compilation / cabaret — multiple lyricists, no single credit
    'a-kurt-weill-cabaret-1979',
    'a-musical-jubilee-1975',
    'band-in-berlin-1999',
    'beatlemania-1977',
    'got-tu-go-disco-1979',
    'oh-calcutta-1976',
    'only-fools-are-sad-1971',
    'shakespeares-cabaret-1981',
    // Opera/operetta — libretto combined with score
    'la-boheme-2002',
    'chronicle-of-a-death-foretold-1995',
    // IBDB scraping gaps — Lyrics credit exists but wasn't captured (R&H revivals etc.)
    'carousel-1994',
    'oklahoma-1979', 'oklahoma-2002',
    'the-king-and-i-1977', 'the-king-and-i-1985', 'the-king-and-i-1996',
    'music-is-1976',
    'platinum-1978',
    'reggae-1980',
  ]);

  for (const show of shows) {
    const team = show.creativeTeam || [];
    if (team.length === 0) continue; // Empty teams handled elsewhere
    const roles = rolesOf(team);

    if (show.type === 'musical') {
      // Check 1: Musical must have at least one songwriter
      if (!hasAnySongwriter(roles) && !KNOWN_MUSICAL_NO_SONGWRITER.has(show.id)) {
        warn(`[creative-completeness] Musical "${show.title}" (${show.id}) has NO Music or Lyrics credit — likely missing songwriter data from IBDB`);
        issues++;
      }

      // Check 2: Musical should have a Book credit (IBDB often uses "Playwright" for librettist)
      if (!hasBookOrPlaywright(roles) && !KNOWN_MUSICAL_NO_BOOK.has(show.id)) {
        warn(`[creative-completeness] Musical "${show.title}" (${show.id}) has no Book credit — verify if sung-through/revue (add to exceptions) or genuinely missing`);
        issues++;
      }

      // Check 3: Musical should have a Director
      if (!hasDirector(roles) && !KNOWN_MUSICAL_NO_DIRECTOR.has(show.id)) {
        warn(`[creative-completeness] Musical "${show.title}" (${show.id}) has no Director credit`);
        issues++;
      }

      // Check 4: Asymmetry — Music without Lyrics suggests incomplete scrape
      if (hasMusic(roles) && !hasLyrics(roles) && !KNOWN_MUSIC_NO_LYRICS.has(show.id)) {
        warn(`[creative-completeness] Musical "${show.title}" (${show.id}) has Music but no Lyrics credit — likely incomplete`);
        issues++;
      }
    } else {
      // Play
      // Check 5: Play must have a playwright/writer
      if (!hasWriter(roles) && !KNOWN_PLAY_NO_WRITER.has(show.id)) {
        warn(`[creative-completeness] Play "${show.title}" (${show.id}) has no Playwright or Writer credit`);
        issues++;
      }
    }
  }

  if (issues === 0) {
    ok('All shows pass creative team completeness checks');
  } else {
    info(`Creative team completeness: ${issues} warning(s) — review and fix data or add to known exceptions`);
  }
}

// ===========================================
// SAFETY CHECKS
// ===========================================

function validateMinimumCounts(shows) {
  info('Checking minimum counts...');

  const openShows = shows.filter(s => s.status === 'open');

  if (baseline) {
    // Dynamic thresholds from baseline
    const minTotal = Math.floor(baseline.totalShows * (1 - MAX_DECLINE_PCT));
    const minOpen = Math.floor(baseline.openShows * (1 - MAX_DECLINE_PCT));

    if (shows.length < minTotal) {
      error(`Only ${shows.length} shows (baseline: ${baseline.totalShows}, min allowed: ${minTotal} = -${Math.round(MAX_DECLINE_PCT * 100)}%)`);
    } else {
      ok(`Total shows: ${shows.length} (baseline: ${baseline.totalShows}, min: ${minTotal})`);
    }

    if (openShows.length < minOpen) {
      error(`Only ${openShows.length} open shows (baseline: ${baseline.openShows}, min allowed: ${minOpen} = -${Math.round(MAX_DECLINE_PCT * 100)}%)`);
    } else {
      ok(`Open shows: ${openShows.length} (baseline: ${baseline.openShows}, min: ${minOpen})`);
    }
  } else {
    // First run: use hardcoded fallback
    info('No baseline file found, using fallback thresholds');
    if (shows.length < FALLBACK_THRESHOLDS.MIN_TOTAL_SHOWS) {
      error(`Only ${shows.length} shows (fallback minimum: ${FALLBACK_THRESHOLDS.MIN_TOTAL_SHOWS})`);
    } else {
      ok(`Total shows: ${shows.length} (fallback minimum: ${FALLBACK_THRESHOLDS.MIN_TOTAL_SHOWS})`);
    }

    if (openShows.length < FALLBACK_THRESHOLDS.MIN_OPEN_SHOWS) {
      error(`Only ${openShows.length} open shows (fallback minimum: ${FALLBACK_THRESHOLDS.MIN_OPEN_SHOWS})`);
    } else {
      ok(`Open shows: ${openShows.length} (fallback minimum: ${FALLBACK_THRESHOLDS.MIN_OPEN_SHOWS})`);
    }
  }
}

function checkForCatastrophicChanges() {
  info('Checking for suspicious changes...');

  // Meaningless (and can error) against a fixture path outside the repo —
  // this check is about pending changes to the real tracked file.
  if (process.env.VALIDATE_DATA_SHOWS_JSON) {
    ok('Skipped git diff check (VALIDATE_DATA_SHOWS_JSON override active)');
    return;
  }

  try {
    const { execSync, spawnSync } = require('child_process');
    // BRO-5033: shows.json is gitignored core data, so `git diff` on it is
    // always empty. In CI, diff against the checkout-core-data snapshot (the
    // file as this job started with it). Advisory (warn) while this check is
    // new (§19); it never fired before.
    const snapshot = path.join(process.env.CORE_DATA_SNAPSHOT_DIR || '/tmp/core-data-snapshot', 'shows.json');
    const useSnapshot = fs.existsSync(snapshot);
    let diff;
    if (useSnapshot) {
      // realpath: --no-index diffs a symlink's target string, not its content
      // (local data/ is symlinked by setup-local-data.sh --link-only).
      const r = spawnSync('git', ['diff', '--no-index', '--numstat', '--',
        fs.realpathSync(snapshot), fs.realpathSync(SHOWS_FILE)], { encoding: 'utf8' });
      // 0 = same, 1 = differ; anything else is a git error, not "no changes".
      if (r.status !== 0 && r.status !== 1) throw new Error(`git diff --no-index exited ${r.status}`);
      diff = r.stdout;
    } else {
      diff = execSync('git diff --numstat data/shows.json 2>/dev/null || echo ""', { encoding: 'utf8' });
    }

    if (diff.trim()) {
      const [additions, deletions] = diff.trim().split('\t');
      const adds = parseInt(additions) || 0;
      const dels = parseInt(deletions) || 0;

      if (dels > 500 && dels > adds * 2) {
        (useSnapshot ? warn : error)(`Suspicious deletion: ${dels} lines deleted vs ${adds} added`);
      } else {
        ok(`Changes look reasonable: +${adds} -${dels} lines`);
      }
    } else {
      ok('No pending changes to shows.json');
    }
  } catch (e) {
    warn(`Skipped shows.json deletion check: ${e.message}`);
  }
}

// ===========================================
// GROSSES VALIDATION
// ===========================================

function validateGrossesJson() {
  info('Checking grosses.json...');

  if (!fs.existsSync(GROSSES_FILE)) {
    warn('grosses.json does not exist (optional)');
    return;
  }

  try {
    const data = JSON.parse(fs.readFileSync(GROSSES_FILE, 'utf8'));
    ok('grosses.json is valid JSON');

    if (!data.shows || typeof data.shows !== 'object') {
      warn('grosses.json missing "shows" object');
    } else {
      ok(`Grosses data for ${Object.keys(data.shows).length} shows`);
    }
  } catch (e) {
    error(`grosses.json parse error: ${e.message}`);
  }
}

function validateSchedulesJson(shows) {
  info('Checking show-schedules.json multi-week coverage...');

  if (!fs.existsSync(SCHEDULES_FILE)) {
    info('show-schedules.json does not exist, skipping');
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8'));
  } catch (e) {
    error(`show-schedules.json parse error: ${e.message}`);
    return;
  }
  if (!data.shows || typeof data.shows !== 'object') {
    warn('show-schedules.json missing "shows" object');
    return;
  }

  // Shows that should have multi-week data: Broadway, open-status only (bwayrush is Broadway-only).
  // Canonical predicate, not an inlined `!s.category || s.category === 'broadway'`
  // — this file imports isBroadwayCategory and this was the last raw copy in it
  // (ship-check finding on the BRO-3211 follow-up; clears validate-data.js from
  // audit-broadway-category-predicate.js's frozen baseline entirely).
  const broadwayOpen = shows.filter(s => s.status === 'open' && isBroadwayCategory(s));
  const openIds = new Set(broadwayOpen.map(s => s.id));

  let multiWeek = 0;
  let singleWeek = 0;
  const singleWeekIds = [];
  for (const [showId, entry] of Object.entries(data.shows)) {
    if (!openIds.has(showId)) continue;
    const weekCount = entry.weeks ? Object.keys(entry.weeks).length : 0;
    if (weekCount >= 2) multiWeek++;
    else {
      singleWeek++;
      singleWeekIds.push(`${showId} (${weekCount})`);
    }
  }

  const totalCovered = multiWeek + singleWeek;
  if (totalCovered === 0) {
    warn('No open Broadway shows found in show-schedules.json (fresh scrape pending?)');
    return;
  }

  // Fail if the majority of open shows have only 1 week — matches the week-nav bug's symptom.
  // Threshold: >50% of open shows must have multi-week data.
  const ratio = multiWeek / totalCovered;
  if (ratio < 0.5) {
    error(`show-schedules.json has only ${multiWeek}/${totalCovered} open Broadway shows with multi-week data ` +
          `(bwayrush /api/calendar likely blocked). Week-nav arrows on Showtimes card will be disabled.`);
    if (singleWeekIds.length <= 10) {
      error(`Single-week shows: ${singleWeekIds.join(', ')}`);
    } else {
      error(`Single-week shows (first 10 of ${singleWeekIds.length}): ${singleWeekIds.slice(0, 10).join(', ')}`);
    }
  } else if (singleWeek > 0) {
    warn(`show-schedules.json: ${singleWeek}/${totalCovered} open Broadway shows have only 1 week of data`);
  } else {
    ok(`show-schedules.json: all ${multiWeek} open Broadway shows have multi-week schedule data`);
  }

  // BRO-6877: the past-week archive must keep up with the live file, or past
  // diary dates silently lose their times. Advisory: warn, never block.
  const historyFile = path.join(DATA_DIR, 'show-schedule-history.json');
  if (fs.existsSync(historyFile)) {
    try {
      const lag = archiveLagWeeks(JSON.parse(fs.readFileSync(historyFile, 'utf8')), data.currentMonday);
      if (lag === null) warn('show-schedule-history.json: lastWeek or currentMonday missing or not a date');
      else if (lag > 0) warn(`show-schedule-history.json is ${lag} week(s) behind show-schedules.json (archiving stopped? rerun scripts/backfill-show-schedule-history.js)`);
      else if (lag < 0) warn(`show-schedules.json currentMonday ${data.currentMonday} is ${-lag} week(s) before the archive's lastWeek (a stale writer rolled it back)`);
      else ok('show-schedule-history.json is current');
    } catch (e) {
      warn(`show-schedule-history.json parse error: ${e.message}`);
    }
  }
}

// ===========================================
// REVIEW DATA VALIDATION
// ===========================================

function validateReviewData(shows) {
  info('Checking review-texts directories...');
  const reviewTextsDir = REVIEW_TEXTS_ROOT;

  if (!fs.existsSync(reviewTextsDir)) {
    info('No review-texts directory found, skipping');
    return;
  }

  const showIds = new Set(shows.map(s => s.id));
  const reviewDirs = fs.readdirSync(reviewTextsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => d.name);

  let orphaned = 0;
  for (const dir of reviewDirs) {
    if (!showIds.has(dir)) {
      warn(`Orphaned review directory: ${dir}`);
      orphaned++;
    }
  }

  if (orphaned === 0) {
    ok('All review directories match show IDs');
  }

  // BRO-7996: showId field vs folder. Advisory (warn) per CLAUDE.md §19.
  // Live records must agree (the rebuild trusts the folder, the gap gate once
  // trusted the field). wrongProduction:true records keep the field as their
  // true origin show and are excluded by the rebuild, so they are info only.
  const { findShowIdFolderMismatches } = require('./lib/review-showid-folder');
  let mm = [];
  try { mm = findShowIdFolderMismatches(reviewTextsDir); } catch (e) { warn(`showId/folder scan failed (advisory): ${e.message}`); }
  const live = mm.filter(x => !x.wrongProduction);
  if (live.length > 0) {
    warn(`${live.length} live review-text files have showId != folder (BRO-7996): ${live.slice(0, 5).map(x => `${x.folder}/${x.file}<-${x.showId}`).join(', ')}${live.length > 5 ? '...' : ''}`);
  } else {
    ok(`Review-text showId matches folder for all live records (${mm.length} wrongProduction records keep their origin showId by design)`);
  }
}

function validateReviewsJson() {
  info('Checking reviews.json for duplicate outlet+critic combos...');
  const reviewsFile = path.join(DATA_DIR, 'reviews.json');

  if (!fs.existsSync(reviewsFile)) {
    info('reviews.json does not exist, skipping');
    return 0;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
  } catch (e) {
    error(`reviews.json parse error: ${e.message}`);
    return 0;
  }

  const reviews = data.reviews || [];
  ok(`Loaded ${reviews.length} reviews from reviews.json`);

  // Orphan review check: every showId in reviews.json must exist in shows.json
  const showsFile = SHOWS_FILE;
  let shows = [];
  if (fs.existsSync(showsFile)) {
    try {
      const showsJson = JSON.parse(fs.readFileSync(showsFile, 'utf8'));
      shows = showsJson.shows || [];
      const allShowIds = new Set((showsJson.shows || []).map(s => s.id));
      const reviewShowIds = new Set(reviews.map(r => r.showId));
      const orphanIds = [...reviewShowIds].filter(id => !allShowIds.has(id));
      if (orphanIds.length > 0) {
        error(`${orphanIds.length} orphan showIds in reviews.json (no matching show): ${orphanIds.slice(0, 10).join(', ')}${orphanIds.length > 10 ? '...' : ''}`);
      } else {
        ok('No orphan showIds in reviews.json');
      }
    } catch (e) {
      warn(`Could not check orphan reviews: ${e.message}`);
    }
  }

  // Review count delta check against baseline
  if (baseline && baseline.totalReviews) {
    const minReviews = Math.floor(baseline.totalReviews * (1 - MAX_REVIEW_DECLINE_PCT));
    if (reviews.length < minReviews) {
      error(`Review count dropped: ${reviews.length} reviews (baseline: ${baseline.totalReviews}, min allowed: ${minReviews} = -${Math.round(MAX_REVIEW_DECLINE_PCT * 100)}%)`);
    } else {
      ok(`Review count: ${reviews.length} (baseline: ${baseline.totalReviews}, min: ${minReviews})`);
    }
  }

  // Per-show review count regression check (catches cross-show contamination cleanup)
  if (baseline && baseline.perShowReviews) {
    const currentPerShow = {};
    for (const r of reviews) {
      const sid = r.showId || 'unknown';
      currentPerShow[sid] = (currentPerShow[sid] || 0) + 1;
    }
    const bigDrops = [];
    // BRO-9829: reviews refiled to another run of the same title are not lost.
    const moved = movedToSiblingRuns(shows, reviews, baseline);
    for (const [showId, prevCount] of Object.entries(baseline.perShowReviews)) {
      const currCount = currentPerShow[showId] || 0;
      if (prevCount >= 3 && currCount + (moved.get(showId) || 0) < prevCount * 0.5) {
        bigDrops.push({ showId, prev: prevCount, curr: currCount, pct: Math.round((1 - currCount / prevCount) * 100) });
      }
    }
    if (bigDrops.length > 0) {
      warn(`${bigDrops.length} show(s) lost >50% of reviews (may indicate contamination cleanup or scraper regression):`);
      for (const d of bigDrops.slice(0, 10)) {
        warn(`  ${d.showId}: ${d.prev} → ${d.curr} (-${d.pct}%)`);
      }
    } else {
      ok('Per-show review counts stable (no shows lost >50% of reviews)');
    }
  }

  // Check for duplicate outlet+critic per show.
  // criticKey() is the SAME identity function the rebuild's manual-entry merge
  // uses. Sharing it is the point: this gate previously did a bare
  // toLowerCase().trim(), so "R. Scott Reedy" and "R Scott Reedy" were distinct
  // keys and it reported "no duplicates" while a real double-counted
  // BroadwayWorld review was live on wonder-regional-2026 (2026-08-02). A
  // writer and its gate that normalize differently cannot catch each other.
  const byShow = {};
  const duplicates = [];

  for (const r of reviews) {
    const showId = r.showId || 'unknown';
    const outletKey = (r.outlet || 'unknown').toLowerCase().trim();
    const key = `${outletKey}|${criticKey(r.criticName)}`;

    if (!byShow[showId]) {
      byShow[showId] = new Set();
    }

    if (byShow[showId].has(key)) {
      duplicates.push({ showId, outlet: r.outlet, critic: r.criticName });
    } else {
      byShow[showId].add(key);
    }
  }

  if (duplicates.length > 0) {
    error(`Found ${duplicates.length} duplicate outlet+critic combos in reviews.json:`);
    duplicates.slice(0, 10).forEach(d => {
      error(`  ${d.showId}: ${d.outlet} + ${d.critic}`);
    });
    if (duplicates.length > 10) {
      error(`  ...and ${duplicates.length - 10} more`);
    }
  } else {
    ok('No duplicate outlet+critic combos in reviews.json');
  }


  // Check for outletId inconsistencies (same display name → different outletIds)
  const outletIdByName = {};
  for (const r of reviews) {
    const name = (r.outlet || '').toLowerCase().trim();
    if (!name) continue;
    if (!outletIdByName[name]) outletIdByName[name] = new Set();
    outletIdByName[name].add(r.outletId);
  }
  const inconsistent = Object.entries(outletIdByName).filter(([, ids]) => ids.size > 1);
  if (inconsistent.length > 0) {
    error(`Found ${inconsistent.length} outlets with inconsistent outletIds in reviews.json:`);
    inconsistent.forEach(([name, ids]) => {
      error(`  "${name}": ${[...ids].join(', ')}`);
    });
  } else {
    ok('No outlet ID inconsistencies in reviews.json');
  }

  // Check for outlets not in outlet-registry.json (truly unknown outlets)
  try {
    const registryPath = path.join(DATA_DIR, 'outlet-registry.json');
    if (fs.existsSync(registryPath)) {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      const outlets = registry.outlets || registry;
      const unknownOutlets = {};
      for (const r of reviews) {
        if (!r.outletId) continue;
        // Resolve through normalizeOutlet() first (BRO-1343) — an outletId that's
        // been folded into another outlet's `aliases` array (registry merge, not
        // deletion) has no literal top-level key anymore but still resolves to a
        // real, domained entry via the same alias map rebuild-all-reviews.js uses
        // before every registry lookup. A raw `outlets[r.outletId]` check would
        // otherwise mislabel every merged-away id as "unknown" forever.
        const canonical = normalizeOutlet ? normalizeOutlet(r.outletId) : r.outletId;
        if (!outlets[r.outletId] && !outlets[canonical]) {
          if (!unknownOutlets[r.outletId]) unknownOutlets[r.outletId] = 0;
          unknownOutlets[r.outletId]++;
        }
      }
      const unknownCount = Object.keys(unknownOutlets).length;
      if (unknownCount > 0) {
        const sorted = Object.entries(unknownOutlets).sort((a, b) => b[1] - a[1]);
        const top10 = sorted.slice(0, 10).map(([id, n]) => `${id}(${n})`).join(', ');
        info(`${unknownCount} outlet IDs in reviews.json not in outlet-registry.json (top: ${top10})`);
      } else {
        ok('All review outlet IDs exist in outlet-registry.json');
      }
    }
  } catch (e) {
    info(`Skipped outlet registry check: ${e.message}`);
  }

  // Cross-outlet same-critic detection: flag when same critic appears at 2+ outlets for same show
  if (normalizeCritic && normalizeOutlet) {
    const byCriticShow = {};
    for (const r of reviews) {
      const critic = normalizeCritic(r.criticName || 'unknown');
      const outlet = normalizeOutlet(r.outlet || 'unknown');
      if (critic === 'unknown' || outlet === 'unknown') continue;

      const key = `${r.showId}:${critic}`;
      if (!byCriticShow[key]) byCriticShow[key] = new Set();
      byCriticShow[key].add(outlet);
    }

    const crossOutlet = Object.entries(byCriticShow)
      .filter(([, outlets]) => outlets.size > 1)
      .map(([key, outlets]) => {
        const [showId, critic] = key.split(':');
        return { showId, critic, outlets: [...outlets] };
      });

    if (crossOutlet.length > 0) {
      warn(`Found ${crossOutlet.length} cases where same critic appears at multiple outlets for same show:`);
      crossOutlet.slice(0, 10).forEach(c => {
        warn(`  ${c.showId}: ${c.critic} at ${c.outlets.join(', ')}`);
      });
      if (crossOutlet.length > 10) {
        warn(`  ...and ${crossOutlet.length - 10} more`);
      }
    } else {
      ok('No cross-outlet same-critic duplicates in reviews.json');
    }
  }

  // URL uniqueness check: same URL at same outlet for same show should not appear twice
  const urlDuplicates = [];
  const seenUrls = {};
  for (const r of reviews) {
    if (!r.url) continue;
    // Keyed on show + URL WITHOUT outletId. An outlet-scoped key misses the
    // case where the outlet ID itself drifts: a canonical registry entry on a
    // bare domain (suntimes.com) plus an article on a subdomain
    // (chicago.suntimes.com) mints a provisional second outlet, and the same
    // article then counts twice under two IDs at two different scores
    // (iceboy-regional-2026, Steven Oxman, 75 + 65 — found 2026-08-02).
    // Shared with the writer-side guard in lib/review-url-collision.js
    // (BRO-3092) so the gate and the thing that prevents the gate tripping can
    // never disagree about what "the same URL" means.
    const key = sameUrlDuplicateKey(r.showId, r.url);
    // The old inline expression THREW on a truthy non-string url (r.url.toLowerCase
    // is not a function); the shared helper returns null instead. Skipping null
    // keeps that input out of the map rather than letting every such record
    // collide under one "null" key and report spurious duplicates.
    if (key === null) continue;
    if (seenUrls[key]) {
      const prev = seenUrls[key];
      urlDuplicates.push({
        key, showId: r.showId, outlet: r.outlet, url: r.url,
        critics: [prev.criticName, r.criticName],
        crossOutlet: prev.outletId !== r.outletId,
        outlets: prev.outletId !== r.outletId ? [prev.outletId, r.outletId] : null,
      });
    } else {
      seenUrls[key] = r;
    }
  }
  // One article at one outlet for one show is exactly one review, so a same-URL
  // pair is always a double-counted score, never a judgement call. This detector
  // already existed as a warn() — it correctly found the wonder-regional-2026 and
  // iceboy-regional-2026 duplicates and CI stayed green anyway. A detector nothing
  // fails on is not a gate (2026-08-02).
  //
  // Baselined rather than bare-error: 17 real pre-existing double-counts (byline
  // typos, scraper junk, misattribution) are awaiting cleanup in tasks #241/#137,
  // and failing on those would just park main red. NEW pairs fail immediately, so
  // the class cannot grow while the backlog drains.
  // Same loader the rebuild's final same-URL pass uses (BRO-8228), so the
  // producer and this gate tolerate exactly the same pairs.
  let urlDupeBaseline = new Set();
  try {
    urlDupeBaseline = loadSameUrlBaseline();
  } catch (e) {
    warn(`Could not read same-URL duplicate baseline: ${e.message}`);
  }

  const newUrlDuplicates = urlDuplicates.filter(d => !urlDupeBaseline.has(d.key));
  const baselinedCount = urlDuplicates.length - newUrlDuplicates.length;

  if (newUrlDuplicates.length > 0) {
    error(`Found ${newUrlDuplicates.length} NEW duplicate URL(s) within same show+outlet in reviews.json:`);
    newUrlDuplicates.slice(0, 10).forEach(d => {
      const where = d.crossOutlet ? `${d.outlets.join(' vs ')} [CROSS-OUTLET]` : d.outlet;
      error(`  ${d.showId}: ${where} | ${d.url} (${d.critics.join(', ')})`);
    });
    if (newUrlDuplicates.length > 10) {
      error(`  ...and ${newUrlDuplicates.length - 10} more`);
    }
    error('  One URL per outlet per show = one review. Fix the byline/attribution;');
    error('  do NOT add the pair to data/audit/same-url-duplicate-baseline.json.');
  } else {
    ok(`No new duplicate URLs within same show+outlet in reviews.json${baselinedCount ? ` (${baselinedCount} known pre-existing, tracked in tasks #241/#137)` : ''}`);
  }

  // Schema validation: assignedScore must be null or a finite number.
  // Schmigadoon 2026 shipped with nypost assignedScore="2/4 stars" because the
  // range check below uses `< 0` which silently passes for strings (NaN < 0 = false).
  const badType = reviews.filter(r =>
    r.assignedScore !== null &&
    r.assignedScore !== undefined &&
    (typeof r.assignedScore !== 'number' || !Number.isFinite(r.assignedScore))
  );
  if (badType.length) {
    badType.forEach(r => reviewRowError(`${r.showId}/${r.outletId}/${r.criticName}: non-numeric assignedScore (must be null or finite number): ${JSON.stringify(r.assignedScore)}`, r));
  } else {
    ok('All assignedScore values are numeric or null (no schema drift)');
  }

  // Score range validation: assignedScore must be 0-100
  const outOfRange = reviews.filter(r =>
    typeof r.assignedScore === 'number' &&
    Number.isFinite(r.assignedScore) &&
    (r.assignedScore < 0 || r.assignedScore > 100)
  );
  if (outOfRange.length) {
    outOfRange.forEach(r => reviewRowError(`${r.showId}/${r.outletId}: assignedScore outside 0-100 range: ${r.assignedScore}`, r));
  } else {
    ok('All assignedScore values in 0-100 range');
  }

  // Content tier / scoring inconsistency: reviews with contentTier='invalid' that still have scores
  const invalidScored = reviews.filter(r => r.contentTier === 'invalid' && r.assignedScore != null);
  if (invalidScored.length) {
    warn(`${invalidScored.length} reviews have contentTier='invalid' but still have assignedScore:`);
    invalidScored.slice(0, 5).forEach(r => warn(`  ${r.showId}/${r.outletId}: score=${r.assignedScore}`));
  }

  // Field consistency: contentTier=complete but no fullText (source files)
  const completeNoText = reviews.filter(r => r.contentTier === 'complete' && (!r.fullText || !r.fullText.trim()));
  if (completeNoText.length) {
    warn(`${completeNoText.length} reviews have contentTier='complete' but no fullText`);
    completeNoText.slice(0, 5).forEach(r => warn(`  ${r.showId}/${r.outletId}`));
  }

  // needsReview tracking
  const needsReviewCount = reviews.filter(r => r.needsReview).length;
  if (needsReviewCount > 0) {
    info(`${needsReviewCount} reviews flagged needsReview`);
  }

  // publishDate format check (BRO-7890): a calendar day (YYYY-MM-DD) or a deliberate month-only date (YYYY-MM).
  // Anything else is a raw timestamp the app shows as "Invalid Date" and the rebuild mis-days. Advisory (CLAUDE.md
  // §19) until the two Blue Man Group lane rows from 2026-11-18 are repaired; then make it error().
  const { classifyPublishDateFormat } = require('./lib/date-utils');
  const badDates = reviews.filter(r => r.publishDate && classifyPublishDateFormat(r.publishDate) === 'other');
  const monthOnly = reviews.filter(r => r.publishDate && classifyPublishDateFormat(r.publishDate) === 'month');
  if (badDates.length) {
    warn(`[publishDate-format] ${badDates.length} review(s) have a publishDate that is not YYYY-MM-DD or YYYY-MM:`);
    badDates.slice(0, 10).forEach(r => warn(`  ${r.showId}/${r.outletId}: "${r.publishDate}"`));
  } else {
    ok(`All publishDate values are YYYY-MM-DD (or month-only YYYY-MM: ${monthOnly.length})`);
  }

  // Phase 1 quality flag validation: check that new flags exist on review-text files
  // and that rebuild-all-reviews.js passes them through correctly
  info('Checking Phase 1 quality flags in review-texts...');
  const reviewTextsDir2 = REVIEW_TEXTS_ROOT;
  let flagCounts = { showNotMentioned: 0, misattributedFullText: 0, duplicateTextOf: 0 };
  if (fs.existsSync(reviewTextsDir2)) {
    try {
      const showDirsForFlags = fs.readdirSync(reviewTextsDir2, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('.'))
        .map(d => d.name);

      for (const showDir of showDirsForFlags) {
        const dirPath = path.join(reviewTextsDir2, showDir);
        const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.json'));
        for (const file of files) {
          try {
            const fileData = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));
            if (fileData.showNotMentioned === true) flagCounts.showNotMentioned++;
            if (fileData.misattributedFullText === true) flagCounts.misattributedFullText++;
            if (fileData.duplicateTextOf) flagCounts.duplicateTextOf++;

            // Validate flag data types
            if (fileData.showNotMentioned !== undefined && typeof fileData.showNotMentioned !== 'boolean') {
              warn(`${showDir}/${file}: showNotMentioned should be boolean, got ${typeof fileData.showNotMentioned}`);
            }
            if (fileData.misattributedFullText !== undefined && typeof fileData.misattributedFullText !== 'boolean') {
              warn(`${showDir}/${file}: misattributedFullText should be boolean, got ${typeof fileData.misattributedFullText}`);
            }
            if (fileData.misattributedFullText === true && !fileData.extractedByline) {
              warn(`${showDir}/${file}: misattributedFullText=true but missing extractedByline`);
            }
            // `!= null` (loose), NOT `!== undefined`: an explicit `duplicateTextOf: null`
            // means "not a duplicate" and is as absent as a missing key, but
            // `typeof null === 'object'` so the strict-undefined form reported all 31
            // of them as `should be string, got object` (62 lines in the run — warn()
            // prints immediately AND the end-of-run summary re-prints every warning).
            // Corpus-wide on 2026-09-03 the field is 1305 strings + 31 nulls and
            // nothing else, so this silences only false positives — and it restores
            // the check's actual purpose, which is to make a genuine non-string
            // pointer (array, object, number) visible instead of burying it in a wall
            // of identical noise.
            if (fileData.duplicateTextOf != null && typeof fileData.duplicateTextOf !== 'string') {
              warn(`${showDir}/${file}: duplicateTextOf should be string, got ${typeof fileData.duplicateTextOf}`);
            }
            // Validate that duplicateTextOf points to an existing file in the same dir.
            // Broken refs cause silent dedup failures (the duplicate slips through and
            // double-counts the same review under a misattributed critic).
            if (typeof fileData.duplicateTextOf === 'string') {
              // dirPath, NOT showDir. showDir is the bare directory NAME from the
              // readdir above; dirPath (line 1948) is the resolved
              // <DATA_DIR>/review-texts/<show> the loop's own reader uses. Joining
              // against showDir produced "<show-id>/<target>.json" relative to
              // process.cwd(), which never exists, so this warned on 100% of
              // pointers — 1305 of 1305 measured on 2026-09-03, zero of them
              // genuinely dangling. A grep over the run's output counts 2610
              // because warn() prints each line immediately AND the end-of-run
              // summary re-prints every warning; one root, printed twice, not
              // two roots. Either way it dominated the report, and it meant a
              // REAL broken ref would have arrived as one more indistinguishable
              // line in a wall of identical false ones.
              // All 1305 pointer values are bare basenames (none contains "/",
              // "\", ".." or a leading "/"), matching this check's own
              // same-directory contract, so nothing legitimate is lost.
              const refPath = path.join(dirPath, fileData.duplicateTextOf);
              if (!fs.existsSync(refPath)) {
                warn(`${showDir}/${file}: duplicateTextOf points to non-existent file "${fileData.duplicateTextOf}"`);
              }
            }
            // Validate human review score fields
            if (fileData.humanReviewScore !== undefined && (typeof fileData.humanReviewScore !== 'number' || fileData.humanReviewScore < 0 || fileData.humanReviewScore > 100)) {
              warn(`${showDir}/${file}: humanReviewScore should be number 0-100`);
            }
            // Note: assignedScore is an OUTPUT of rebuild — setting it manually has
            // no effect. To override a score, use humanReviewScore (P0b priority).
            // See rebuild-all-reviews.js header comment for the full priority chain.
          } catch (e) {
            // Skip unreadable files
          }
        }
      }
    } catch (e) {
      // Skip if can't read directory
    }

    const totalFlags = flagCounts.showNotMentioned + flagCounts.misattributedFullText + flagCounts.duplicateTextOf;
    if (totalFlags > 0) {
      info(`Quality flags: ${flagCounts.showNotMentioned} showNotMentioned, ${flagCounts.misattributedFullText} misattributed, ${flagCounts.duplicateTextOf} duplicateText`);
    } else {
      ok('No quality flags found (run backfill-review-flags.js to populate)');
    }
  }

  // Registry-based critic-outlet misattribution detection
  if (validateCriticOutlet) {
    const misattributed = [];
    for (const r of reviews) {
      const validation = validateCriticOutlet(r.criticName, r.outletId || r.outlet);
      if (validation.isSuspicious && (validation.confidence === 'high' || validation.confidence === 'medium')) {
        misattributed.push({
          showId: r.showId,
          outlet: r.outlet,
          critic: r.criticName,
          confidence: validation.confidence,
          reason: validation.reason,
        });
      }
    }

    if (misattributed.length > 0) {
      warn(`Found ${misattributed.length} suspected critic-outlet misattributions:`);
      misattributed.slice(0, 10).forEach(m => {
        warn(`  [${m.confidence}] ${m.showId}: ${m.critic} at ${m.outlet}`);
        if (m.reason) warn(`    ${m.reason}`);
      });
      if (misattributed.length > 10) {
        warn(`  ...and ${misattributed.length - 10} more`);
      }
    } else {
      ok('No critic-outlet misattributions detected (registry-based)');
    }
  } else {
    info('Skipping registry-based misattribution check (validateCriticOutlet not available)');
  }

  return reviews.length;
}

// ===========================================
// OUTLET FRAGMENTATION DETECTION
// ===========================================

/**
 * Detect outlet fragmentation: outlet_ids that SHOULD normalize to the same
 * canonical outlet but don't, because they're missing from OUTLET_ALIASES.
 * This catches the root cause of duplicate outlets before they accumulate.
 */
function validateOutletFragmentation() {
  if (!normalizeOutlet) {
    info('Skipping outlet fragmentation check (normalizeOutlet not available)');
    return;
  }

  info('Checking for outlet fragmentation...');
  const reviewsFile = path.join(DATA_DIR, 'reviews.json');
  if (!fs.existsSync(reviewsFile)) return;

  let data;
  try {
    data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
  } catch { return; }

  const reviews = data.reviews || [];

  // Group by outlet_id, tracking display name and review count
  const outletIndex = {};  // outlet_id -> { displayName, count }
  for (const r of reviews) {
    const oid = r.outletId || normalizeOutlet(r.outlet || 'unknown');
    if (!outletIndex[oid]) {
      outletIndex[oid] = { displayName: r.outlet || oid, count: 0 };
    }
    outletIndex[oid].count++;
  }

  // Known-bad outlets that are scraping artifacts (not real outlets)
  const KNOWN_BAD_OUTLETS = ['advertisement'];

  let fragIssues = 0;

  // Check 1: Known bad outlets still present
  for (const bad of KNOWN_BAD_OUTLETS) {
    if (outletIndex[bad]) {
      warn(`Scraping artifact outlet "${bad}" still has ${outletIndex[bad].count} reviews — these need outlet reassignment`);
      fragIssues++;
    }
  }

  // Check 2: Same display name, different outlet_id (exact match)
  const byDisplayName = {};
  for (const [oid, info] of Object.entries(outletIndex)) {
    const display = info.displayName.toLowerCase().trim();
    if (!byDisplayName[display]) byDisplayName[display] = [];
    byDisplayName[display].push({ oid, count: info.count });
  }

  for (const [display, entries] of Object.entries(byDisplayName)) {
    if (entries.length > 1) {
      const total = entries.reduce((sum, e) => sum + e.count, 0);
      const ids = entries.map(e => `${e.oid}(${e.count})`).join(', ');
      warn(`Outlet fragmentation: "${display}" split across ${entries.length} IDs: ${ids} (${total} total reviews)`);
      fragIssues++;
    }
  }

  // Check 3: outlet_id doesn't survive round-trip normalization
  // If normalizeOutlet(outlet_id) returns a DIFFERENT id, that means the
  // outlet_id was created before its alias was added
  for (const [oid, info] of Object.entries(outletIndex)) {
    const canonical = normalizeOutlet(oid);
    if (canonical !== oid && outletIndex[canonical]) {
      // This outlet_id normalizes to a different existing outlet
      warn(`Outlet "${oid}" (${info.count} reviews) normalizes to "${canonical}" (${outletIndex[canonical].count} reviews) — will merge on next rebuild`);
      fragIssues++;
    }
  }

  if (fragIssues === 0) {
    ok('No outlet fragmentation detected');
  } else {
    info(`${fragIssues} outlet fragmentation issue(s) found — run rebuild to resolve`);
  }
}

/**
 * Detect duplicate outlet entries in outlet-registry.json.
 * Each outlet should have ONE canonical entry. Duplicates cause:
 * - Inconsistent tier assignments (last entry wins)
 * - Duplicate reviews in reviews.json after rebuild
 * - Unreliable cross-market guard decisions
 */
function validateOutletRegistryDuplicates() {
  info('Checking outlet-registry.json for duplicate entries...');
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (!fs.existsSync(registryFile)) {
    info('outlet-registry.json does not exist, skipping');
    return;
  }

  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const outlets = registry.outlets || registry;
  const aliasIndex = registry._aliasIndex || {};

  // Build a map of displayName → list of outlet IDs
  const byDisplayName = {};
  for (const [id, entry] of Object.entries(outlets)) {
    if (id === '_aliasIndex' || id === '_meta') continue;
    if (!entry || !entry.displayName) continue;
    const key = entry.displayName.toLowerCase().trim();
    if (!byDisplayName[key]) byDisplayName[key] = [];
    byDisplayName[key].push({ id, tier: entry.tier });
  }

  let dupeCount = 0;
  for (const [name, entries] of Object.entries(byDisplayName)) {
    if (entries.length > 1) {
      const ids = entries.map(e => `${e.id} (tier ${e.tier})`).join(', ');
      error(`[registry-duplicate] "${name}" has ${entries.length} entries: ${ids} — merge into one canonical`);
      dupeCount++;
    }
  }

  // Also check for outlet IDs that are aliases of each other
  for (const [id, entry] of Object.entries(outlets)) {
    if (id === '_aliasIndex' || id === '_meta') continue;
    if (!entry || !entry.aliases) continue;
    for (const alias of entry.aliases) {
      if (outlets[alias] && alias !== id) {
        error(`[registry-duplicate] "${id}" lists "${alias}" as alias, but "${alias}" also exists as a separate outlet entry — remove one`);
        dupeCount++;
      }
    }
  }

  if (dupeCount === 0) {
    ok('No duplicate outlet entries in outlet-registry.json');
  } else {
    error(`Found ${dupeCount} duplicate outlet entries in outlet-registry.json`);
  }
}

/**
 * BRO-5336: displayNames that are just the capitalized run-together id
 * ("Hackneycitizen"). They render under every review on the site. Advisory
 * warning; the count ceiling lives in
 * tests/unit/outlet-registry-live-data.test.mjs (data-health, BRO-5728). Fix with the real
 * masthead (node scripts/audit-registry-slug-displaynames.js --fetch --apply),
 * or stamp displayNameReviewed:true when the one-word name is genuine.
 */
function validateOutletRegistrySlugDisplayNames() {
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (!fs.existsSync(registryFile)) return;
  const { findRunTogetherSlugDisplayNames } = require('./lib/outlet-auto-register');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const rows = findRunTogetherSlugDisplayNames(registry.outlets || registry);
  if (rows.length === 0) {
    ok('No slug-shaped outlet displayNames in outlet-registry.json');
    return;
  }
  const sample = rows.slice(0, 10).map((r) => `${r.outletId} -> "${r.displayName}"`).join(', ');
  warn(`[registry-slug-displayname] ${rows.length} outlet displayName(s) are the capitalized id, not the masthead (${sample}${rows.length > 10 ? ', ...' : ''}). Run node scripts/audit-registry-slug-displaynames.js --fetch --apply`);
}

/**
 * Primary-domain collisions must be declared edition pairs.
 * Logic lives in scripts/lib/outlet-registry-domain-collisions.js (§15);
 * colocated test: tests/unit/outlet-registry-domain-collisions.test.mjs.
 */
function validateOutletRegistryDomainCollisions() {
  info('Checking outlet-registry.json for undeclared primary-domain collisions...');
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (!fs.existsSync(registryFile)) {
    info('outlet-registry.json does not exist, skipping');
    return;
  }
  const { findUndeclaredDomainCollisions } = require('./lib/outlet-registry-domain-collisions');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const collisions = findUndeclaredDomainCollisions(registry.outlets || registry);
  for (const c of collisions) {
    error(`[domain-collision] ${c.domain} is claimed by ${c.outletIds.length} outlets (${c.outletIds.join(', ')}) — URL resolution is ambiguous. Merge the duplicates, fix the domain/domainAlias, or declare the pair in EDITION_PAIRS/DECLARED_ALIAS_OVERLAPS (scripts/lib/outlet-registry-domain-collisions.js)`);
  }
  if (collisions.length === 0) {
    ok('No undeclared primary-domain collisions in outlet-registry.json');
  } else {
    error(`Found ${collisions.length} undeclared primary-domain collision(s) in outlet-registry.json`);
  }
}

/**
 * Validate outlet-registry.json field shapes:
 *  - starScale must be a number in {4, 5, 10, 100} when present
 *  - multiAuthor must be boolean (true or false) when present
 *
 * Without this, "5" (string) or 7 (unsupported) silently accept, and
 * shouldFillDefaultCritic / parseStarRating/extractor silently misbehave.
 * Ship-check (2026-05-22) caught the gap before any bad data shipped.
 */
function validateOutletRegistryFields() {
  info('Checking outlet-registry.json field shapes (starScale, multiAuthor)...');
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (!fs.existsSync(registryFile)) {
    info('outlet-registry.json does not exist, skipping');
    return;
  }
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const outlets = registry.outlets || registry;

  let badFields = 0;
  for (const [id, entry] of Object.entries(outlets)) {
    if (id === '_aliasIndex' || id === '_meta') continue;
    if (!entry || typeof entry !== 'object') continue;

    for (const message of outletFieldShapeErrors(id, entry)) {
      error(message);
      badFields++;
    }
  }
  if (badFields === 0) {
    ok('outlet-registry.json starScale + multiAuthor field shapes are valid');
  } else {
    error(`Found ${badFields} invalid starScale/multiAuthor fields in outlet-registry.json`);
  }
}

/**
 * Validate outlet alias integrity in outlet-registry.json.
 * Catches: cross-outlet alias collisions, _aliasIndex conflicts with aliases arrays.
 */
function validateOutletAliasIntegrity() {
  info('Checking outlet alias integrity...');
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (!fs.existsSync(registryFile)) {
    info('outlet-registry.json does not exist, skipping');
    return;
  }

  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const outlets = registry.outlets || {};
  const aliasIndex = registry._aliasIndex || {};
  let issues = 0;

  // Build alias → outlet ID map from aliases arrays
  const aliasOwners = {}; // alias string → [outletId, outletId, ...]
  for (const [id, entry] of Object.entries(outlets)) {
    if (id === '_aliasIndex' || id === '_meta' || !entry) continue;
    for (const alias of (entry.aliases || [])) {
      const key = alias.toLowerCase().trim();
      if (!aliasOwners[key]) aliasOwners[key] = [];
      aliasOwners[key].push(id);
    }
  }

  // Check 1: Cross-outlet alias collision (same alias in 2+ DIFFERENT outlets)
  for (const [alias, owners] of Object.entries(aliasOwners)) {
    const unique = [...new Set(owners)];
    if (unique.length > 1) {
      error(`[alias-collision] "${alias}" claimed by ${unique.length} outlets: ${unique.join(', ')} — assign to one only`);
      issues++;
    }
  }

  // Check 2: _aliasIndex conflicts with aliases arrays
  for (const [alias, indexTarget] of Object.entries(aliasIndex)) {
    if (alias === '_note') continue;
    const key = alias.toLowerCase().trim();
    const arrayOwners = aliasOwners[key];
    if (arrayOwners && arrayOwners.length === 1 && arrayOwners[0] !== indexTarget) {
      error(`[alias-conflict] "${alias}" → "${indexTarget}" in _aliasIndex, but "${arrayOwners[0]}" claims it in aliases array`);
      issues++;
    }
  }

  if (issues === 0) {
    ok('No outlet alias integrity issues');
  } else {
    error(`Found ${issues} outlet alias integrity issue(s)`);
  }
}

/**
 * Near-duplicate outlet detector (the-la-times class, task #1838 / BRO-90).
 * Logic lives in scripts/lib/outlet-alias-collision.js (§15); colocated
 * test: tests/unit/outlet-alias-collision.test.mjs.
 *
 * Catches what validateOutletRegistryDuplicates/validateOutletAliasIntegrity
 * don't: a new outlet whose id/displayName/alias, once "the "/"the-"
 * prefix-stripped, lands on text a DIFFERENT outlet already owns —
 * buildRegistryAliasMap() (review-normalization.js) resolves that stripped
 * form too, so the duplicate silently steals byline-matched reviews without
 * ever tripping an exact-string collision check.
 */
function validateOutletAliasNearDuplicates() {
  info('Checking outlet-registry.json for near-duplicate outlets (the-la-times class)...');
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (!fs.existsSync(registryFile)) {
    info('outlet-registry.json does not exist, skipping');
    return;
  }
  const { findOutletAliasCollisions } = require('./lib/outlet-alias-collision');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const collisions = findOutletAliasCollisions(registry.outlets || registry, registry._aliasIndex);
  for (const c of collisions) {
    error(`[near-duplicate-outlet] "${c.key}" resolves to ${c.outletIds.length} outlets (${c.outletIds.join(', ')}) — one is a semantic duplicate of the other (the-la-times class). Merge the duplicate into the canonical outlet (see scripts/merge-outlet-alias-duplicates.js for the pattern) or rename to remove the collision.`);
  }
  if (collisions.length === 0) {
    ok('No near-duplicate outlets in outlet-registry.json');
  } else {
    error(`Found ${collisions.length} near-duplicate outlet collision(s) in outlet-registry.json`);
  }
}

/**
 * Validate sync between outlet mapping systems.
 * Post April 2026 refactor: OUTLET_TIERS is loaded from src/config/outlet-tiers.json
 * (both scoring.ts and scripts/lib/compute-critic-score.js import from this single file).
 * This check now verifies (a) the JSON is loadable and structurally valid, and
 * (b) every key in OUTLET_TIERS also exists in outlet-registry.json (so that long-tail
 * outlets resolved via the registry don't silently disagree — when they do, the JSON wins).
 */
function validateOutletMapperSync() {
  info('Checking OUTLET_TIERS ↔ registry sync...');

  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  const outletTiersFile = path.join(__dirname, '..', 'src', 'config', 'outlet-tiers.json');

  if (!fs.existsSync(registryFile) || !fs.existsSync(outletTiersFile)) {
    info('Skipping OUTLET_TIERS sync check (files not found)');
    return;
  }

  let registry, tiers;
  try {
    registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    tiers = JSON.parse(fs.readFileSync(outletTiersFile, 'utf8'));
  } catch (e) {
    error(`[tier-sync] Failed to parse outlet-tiers.json or outlet-registry.json: ${e.message}`);
    return;
  }
  const registryOutlets = registry.outlets || registry;

  const tierKeys = Object.keys(tiers);

  // Structural sanity — each entry must have tier/name/scoreFormat
  let structuralIssues = 0;
  for (const [id, entry] of Object.entries(tiers)) {
    if (!VALID_TIERS.includes(entry.tier)) {
      warn(`[tier-sync] outlet-tiers.json: "${id}" has invalid tier ${entry.tier}`);
      structuralIssues++;
    }
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      warn(`[tier-sync] outlet-tiers.json: "${id}" missing name`);
      structuralIssues++;
    }
  }

  // Registry coverage — every override must also exist in the registry as a known outlet
  let missingFromRegistry = 0;
  const tierDisagreements = [];
  for (const [id, entry] of Object.entries(tiers)) {
    if (!registryOutlets[id]) {
      warn(`[tier-sync] outlet-tiers.json key "${id}" not found in outlet-registry.json — tier override is orphaned`);
      missingFromRegistry++;
    } else if (registryOutlets[id].tier !== undefined && registryOutlets[id].tier !== entry.tier) {
      // Not an error — outlet-tiers.json wins by design (layered in scripts/lib/outlet-tiers.js)
      // but we report disagreements so the user knows one side will override the other.
      tierDisagreements.push(`${id}: tiers=${entry.tier}, registry=${registryOutlets[id].tier}`);
    }
  }

  if (tierDisagreements.length > 0) {
    info(`[tier-sync] ${tierDisagreements.length} outlet(s) have different tiers in outlet-tiers.json vs outlet-registry.json — the JSON overrides the registry: ${tierDisagreements.join(', ')}`);
  }

  if (structuralIssues === 0 && missingFromRegistry === 0) {
    ok(`All ${tierKeys.length} outlet-tiers.json entries valid and present in registry`);
  }
}

/**
 * Validate that review outlet IDs resolve to known scoring tiers.
 * Catches: unresolvable outlets (silently default to Tier 3) and potential typo outlets.
 */
function validateReviewOutletTiers() {
  info('Checking review outlet tier resolution...');

  const reviewsFile = path.join(DATA_DIR, 'reviews.json');
  if (!fs.existsSync(reviewsFile)) return;

  let data;
  try {
    data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
  } catch { return; }

  const reviews = data.reviews || [];

  // Read OUTLET_TIERS keys directly from scoring.ts (now lowercase registry IDs)
  const scoringFile = path.join(__dirname, '..', 'src', 'config', 'scoring.ts');
  if (!fs.existsSync(scoringFile)) {
    info('scoring.ts not found, skipping');
    return;
  }

  const scoringSrc = fs.readFileSync(scoringFile, 'utf8');
  const tierKeys = new Set();
  const tierPattern = /['"]([\w-]+)['"]\s*:\s*\{\s*tier:\s*\d/g;
  let match;
  while ((match = tierPattern.exec(scoringSrc)) !== null) {
    tierKeys.add(match[1].toLowerCase());
  }

  // Count reviews per outlet and check tier resolution
  const outletCounts = {};
  for (const r of reviews) {
    const oid = (r.outletId || '').toLowerCase();
    if (!oid) continue;
    outletCounts[oid] = (outletCounts[oid] || 0) + 1;
  }

  const unresolvable = [];
  const lowCount = [];

  for (const [oid, count] of Object.entries(outletCounts)) {
    if (!tierKeys.has(oid)) {
      unresolvable.push({ oid, count });
    }
    // Flag outlets with very few reviews as potential typos
    if (count < 3) {
      lowCount.push({ oid, count });
    }
  }

  if (unresolvable.length > 0) {
    // Only warn about unresolvable outlets — many are legitimate Tier 3 blogs
    const total = unresolvable.reduce((s, o) => s + o.count, 0);
    info(`${unresolvable.length} outlet IDs in reviews.json don't resolve to known scoring tiers (${total} reviews, defaulting to Tier 3)`);
    // Show top 10 by review count
    unresolvable.sort((a, b) => b.count - a.count);
    for (const { oid, count } of unresolvable.slice(0, 10)) {
      info(`  ${oid}: ${count} reviews`);
    }
  } else {
    ok('All review outlet IDs resolve to known scoring tiers');
  }

  if (lowCount.length > 0) {
    info(`${lowCount.length} outlets have fewer than 3 reviews (potential typos — verify if new)`);
  }
}

// ===========================================
// P0 EXPLICIT SCORE COVERAGE
// ===========================================

/**
 * Monitor P0 (explicit score) coverage by outlet. Flags outlets with
 * dedicated score extractors but low P0 rates — indicates collection gap
 * (reviews collected via aggregators without HTML for extraction).
 */
function validateP0ScoreCoverage() {
  info('Checking P0 explicit score coverage by outlet...');

  const reviewsFile = path.join(DATA_DIR, 'reviews.json');
  if (!fs.existsSync(reviewsFile)) return;

  let data;
  try {
    data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
  } catch { return; }

  const reviews = data.reviews || [];

  // Outlets that have dedicated score extractors (not noScoreExtractor)
  // These SHOULD have high P0 rates when HTML is available
  const extractorOutlets = new Set([
    'timeout', 'ew', 'usatoday', 'guardian', 'standard', 'independent',
    'culturesauce', 'whatsonstage', 'telegraph', 'thestage', 'times-uk', 'sunday-times',
    'nysr', 'theater-pizzazz', 'theater-life', 'uk-theatre-web',
    'londontheatre', 'broadwayworld'
  ]);

  const stats = {};
  for (const r of reviews) {
    const oid = (r.outletId || '').toLowerCase();
    if (!extractorOutlets.has(oid)) continue;
    if (!stats[oid]) stats[oid] = { total: 0, p0: 0, llm: 0, other: 0 };
    stats[oid].total++;
    const src = r.scoreSource || '';
    if (src.startsWith('originalScore')) stats[oid].p0++;
    else if (src.startsWith('llm') || src.startsWith('starBand-content-score')) stats[oid].llm++; // BRO-9343: in-band content score is an LLM score
    else stats[oid].other++;
  }

  let lowP0 = 0;
  const entries = Object.entries(stats).sort((a, b) => b[1].total - a[1].total);

  for (const [oid, s] of entries) {
    if (s.total < 5) continue; // Skip outlets with too few reviews
    const p0Rate = s.p0 / s.total;
    if (p0Rate < 0.5) {
      lowP0++;
      warn(`P0 coverage gap: ${oid} — ${s.p0}/${s.total} P0 (${(p0Rate * 100).toFixed(0)}%), ${s.llm} LLM-scored`);
    }
  }

  if (lowP0 === 0) {
    ok('All extractor outlets have >50% P0 coverage');
  } else {
    info(`${lowP0} extractor outlet(s) below 50% P0 — re-collection may help`);
  }

  // Summary stats
  const totalP0 = entries.reduce((s, [, v]) => s + v.p0, 0);
  const totalAll = entries.reduce((s, [, v]) => s + v.total, 0);
  info(`Extractor outlet P0 rate: ${totalP0}/${totalAll} (${totalAll > 0 ? (totalP0 / totalAll * 100).toFixed(0) : 0}%)`);
}

// ===========================================
// REVIEW-TEXT DUPLICATE DETECTION
// ===========================================

/**
 * Detect duplicate review-text files:
 * 1. Per-show: files with the same normalized outlet+critic (filename-based, no file reads)
 * 2. Cross-show: files sharing the same URL (requires reading file contents)
 *
 * Skips flagged files (wrongProduction, wrongShow, isRoundupArticle, etc.) for URL checks.
 */
/**
 * Detect unflagged tour/regional reviews attributed to Broadway productions.
 * Scans review-text source files for regional BWW URLs and local paper tour indicators
 * that don't have wrongProduction set. Warns if >30% of a show's reviews are regional.
 */
/**
 * Tour reviews still sitting on a Broadway show that has a tour entry
 * (BRO-4211). scripts/sweep-tour-reviews.js moves them and is run by hand when
 * a tour entry is added, so a forgotten run would leave them stranded silently
 * (excluded from Broadway, missing from the tour). Warning only.
 */
function validateTourSweepPending(shows = []) {
  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  if (!fs.existsSync(reviewTextsDir)) return;
  const { planTourSweep, decideTourSweep, loadSweepContext } = require('./lib/tour-backfill');
  const listFiles = (showId) => {
    const dir = path.join(reviewTextsDir, showId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(x => x.endsWith('.json')).map(file => {
      try { return { file, data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) }; } catch { return { file, data: null }; }
    });
  };
  let pending = 0;
  for (const plan of planTourSweep(shows || [], loadSweepContext(path.join(DATA_DIR, '..')))) {
    const n = decideTourSweep(plan, listFiles).filter(r => r.key === 'tour-review').length;
    if (n > 0) {
      pending += n;
      warn(`Tour sweep pending: ${n} tour review(s) on ${plan.fromIds.join('/')} belong to "${plan.tourId}". Run: node scripts/sweep-tour-reviews.js --tour=${plan.tourId} (dry-run, then --execute)`);
    }
  }
  if (pending === 0) ok('No tour reviews waiting to move to a tour entry');
}

/**
 * Closed tours must carry a closingDate and have no stop ahead (BRO-4939: Mincemeat was closed with
 * no date while it still had stops). Warning only (new check lands advisory first).
 */
function validateTourClosureInvariants(shows = []) {
  let schedules = {};
  let schedulesOk = true;
  try { schedules = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tour-schedules.json'), 'utf8')).tours || {}; } catch { schedules = {}; schedulesOk = false; warn('tour-schedules.json unreadable: only the closingDate half of the tour closure check ran'); }
  const { tourClosureProblems } = require('./lib/tour-closure-guards');
  const today = new Date().toISOString().slice(0, 10);
  const { noClosingDate, futureStops } = tourClosureProblems(shows || [], schedules, today);
  for (const id of noClosingDate) warn(`Tour "${id}" is status=closed with no closingDate: some job closed it without dating the close. Reopen it or set closingDate.`);
  for (const f of futureStops) warn(`Tour "${f.id}" is status=closed but data/tour-schedules.json has a stop ending ${f.lastEnd} (after today): it is probably still running.`);
  if (schedulesOk && !noClosingDate.length && !futureStops.length) ok('Closed tours all carry a closingDate and have no stops ahead');
}

function validateTourReviewContamination(shows = []) {
  info('Checking for unflagged tour/regional review contamination...');

  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  if (!fs.existsSync(reviewTextsDir)) {
    info('review-texts directory not found, skipping');
    return;
  }

  let isLikelyTourReview;
  try {
    isLikelyTourReview = require('./lib/review-guards').isLikelyTourReview;
  } catch {
    info('review-guards.js not found, skipping tour contamination check');
    return;
  }

  // A national-tour entry's reviews ARE tour reviews (BRO-4211), so its
  // folder is not contaminated by them. Same exemption as rebuild-all-reviews.
  const tourIds = new Set((shows || []).filter(s => s && s.category === 'tour').map(s => s.id));
  const showDirs = listShowDirs(reviewTextsDir).filter(d => !tourIds.has(d));

  let totalUnflagged = 0;
  const contaminated = [];

  for (const showDir of showDirs) {
    const showPath = path.join(reviewTextsDir, showDir);
    const files = fs.readdirSync(showPath).filter(f => f.endsWith('.json'));
    let tourCount = 0;
    let activeCount = 0;

    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(showPath, f), 'utf8'));
        if (data.wrongProduction || data.wrongShow || data.isRoundupArticle) continue;
        activeCount++;
        if (isLikelyTourReview(data.url, showDir)) {
          tourCount++;
        }
      } catch { /* skip malformed */ }
    }

    if (tourCount > 0) {
      totalUnflagged += tourCount;
      const pct = activeCount > 0 ? Math.round((tourCount / activeCount) * 100) : 0;
      if (pct > 30 || tourCount >= 5) {
        contaminated.push({ show: showDir, tour: tourCount, active: activeCount, pct });
      }
    }
  }

  if (totalUnflagged === 0) {
    ok('No unflagged tour/regional reviews found');
  } else if (contaminated.length > 0) {
    for (const c of contaminated) {
      warn(`Tour contamination: "${c.show}" has ${c.tour}/${c.active} unflagged tour reviews (${c.pct}%)`);
    }
  } else {
    info(`${totalUnflagged} minor tour reviews detected (below warning thresholds)`);
  }
}

/**
 * Detect review files where aggregator star ratings leaked into originalScore.
 * These should be stored as aggregatorStars metadata only.
 */
function validateAggregatorScoreContamination() {
  info('Checking for aggregator scores stored as originalScore...');

  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  if (!fs.existsSync(reviewTextsDir)) return;

  const { AGGREGATOR_SCORE_SOURCES } = require('./lib/review-normalization');

  const showDirs = listShowDirs(reviewTextsDir).filter(d => d !== 'aggregator-archive');

  let contaminated = 0;
  const examples = [];

  for (const showDir of showDirs) {
    const showPath = path.join(reviewTextsDir, showDir);
    const files = fs.readdirSync(showPath).filter(f => f.endsWith('.json'));
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(showPath, f), 'utf8'));
        if (data.scoreSource && AGGREGATOR_SCORE_SOURCES.has(data.scoreSource) && data.originalScore != null) {
          contaminated++;
          reviewFileError(`[aggregator-score] ${showDir}/${f}: aggregator scores as originalScore (should be aggregatorStars)`, `${showDir}/${f}`, data);
          if (examples.length < 5) examples.push(`${showDir}/${f}`);
        }
      } catch { /* skip */ }
    }
  }

  if (contaminated === 0) {
    ok('No aggregator scores stored as originalScore');
  } else {
    info(`${contaminated} review files have aggregator scores as originalScore (should be aggregatorStars). Examples: ${examples.join(', ')}`);
  }
}

/**
 * Detect Broadway/US reviews incorrectly in West End show directories.
 * Catches: NYC outlet URLs, "broadway" in URL path, known US-only outlets.
 * Only checks unflagged files (wrongProduction/wrongShow not set).
 */
function validateCrossMarketSourceFiles() {
  info('Checking review source files for cross-market contamination (Broadway in WE)...');

  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  if (!fs.existsSync(reviewTextsDir)) return;

  // Use shared patterns from venue-classification.js (single source of truth)
  const { isBroadwayUrl } = require('./lib/venue-classification');

  const showDirs = listShowDirs(reviewTextsDir).filter(d => d.includes('west-end'));

  const problems = [];

  for (const showDir of showDirs) {
    const showPath = path.join(reviewTextsDir, showDir);
    const files = fs.readdirSync(showPath).filter(f => f.endsWith('.json'));

    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(showPath, f), 'utf8'));
        if (data.wrongProduction || data.wrongShow || data.fabricatedEntry) continue;

        const reason = isBroadwayUrl(data.url, data.outletId);
        if (reason) {
          problems.push({ show: showDir, file: f, reason });
        }
      } catch { /* skip malformed */ }
    }
  }

  if (problems.length === 0) {
    ok('No cross-market contamination found (Broadway reviews in WE shows)');
  } else {
    for (const p of problems) {
      warn(`Cross-market: "${p.show}/${p.file}" — ${p.reason}`);
    }
    warn(`${problems.length} unflagged Broadway/US reviews in WE show directories`);
  }
}

function validateReviewTextDuplicates(shows) {
  info('Checking for duplicate review-text files...');

  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  if (!fs.existsSync(reviewTextsDir)) {
    info('No review-texts directory');
    return;
  }

  // Aggregator sources legitimately share URLs across shows (roundup pages)
  const AGGREGATOR_SOURCES = new Set([
    'bww-roundup', 'bww-reviews', 'playbill-verdict', 'dtli',
    'show-score', 'show-score-playwright', 'nyc-theatre-roundup'
  ]);

  let filesScanned = 0;
  let dupeGroups = 0;
  const urlMap = new Map(); // normalizedUrl -> [{showId, file, isAggregator}]

  const showDirs = fs.readdirSync(reviewTextsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'));

  // Detect non-canonical directories (slug-named dirs that should have been merged into ID dirs)
  const slugOnlyDirs = showDirs.filter(d => {
    return shows.some(s => s.slug === d.name && s.id !== d.name);
  });
  if (slugOnlyDirs.length > 0) {
    warn(`${slugOnlyDirs.length} non-canonical (slug-named) review-text directories found: ${slugOnlyDirs.slice(0, 5).map(d => d.name).join(', ')}. Run: node scripts/merge-slug-directories.js`);
  }

  for (const dir of showDirs) {
    const showDir = path.join(reviewTextsDir, dir.name);
    let files;
    try {
      files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
    } catch { continue; }

    // Per-show: group by normalized outlet+critic from filename
    const keyGroups = new Map();
    for (const file of files) {
      filesScanned++;
      const match = file.match(/^(.+?)--(.+)\.json$/);
      if (!match) continue;
      const [, outletId, criticSlug] = match;
      // Normalize the outlet ID through canonical to catch variant IDs
      // (e.g., ny-daily-news vs nydailynews, bloomberg vs bloomberg-news)
      const canonicalOutlet = normalizeOutlet ? normalizeOutlet(outletId) : outletId;
      const key = `${canonicalOutlet}|${criticSlug}`;
      if (!keyGroups.has(key)) keyGroups.set(key, []);
      keyGroups.get(key).push(file);
    }

    for (const [, group] of keyGroups) {
      if (group.length > 1) {
        dupeGroups++;
      }
    }

    // Cross-show URL check: read each file, extract URL, check global map
    for (const file of files) {
      const filePath = path.join(showDir, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        // Skip flagged files — these are intentional duplicates or known-bad entries
        // multiShowSplit*: per-show sections of one multi-show article share
        // its URL by design (multi-show-review-fanout.js, BRO-4431).
        if (data.wrongProduction || data.wrongShow || data.isRoundupArticle ||
            data.isCombinedReview || data.duplicateOf || data.fabricatedEntry
            || data.multiShowSplitChild === true || data.multiShowSplitParent === true) continue;
        if (!data.url) continue;
        // URL normalization: strip protocol, www, trailing slash, query/fragment, lowercase
        const normUrl = require('./lib/combined-review-utils').normalizeArticleUrl(data.url);
        if (!normUrl) continue;
        // Check if all sources are aggregator-based
        const allSources = new Set();
        if (data.source) allSources.add(data.source);
        if (data.sources) data.sources.forEach(s => allSources.add(s));
        const isAggregator = allSources.size > 0 && [...allSources].some(s => AGGREGATOR_SOURCES.has(s));

        if (!urlMap.has(normUrl)) urlMap.set(normUrl, []);
        urlMap.get(normUrl).push({ showId: dir.name, file, isAggregator });
      } catch { continue; }
    }
  }

  // Report cross-show URL dupes, separating aggregator-only from non-aggregator
  let crossShowDupesAgg = 0;
  let crossShowDupesNonAgg = 0;
  for (const [, entries] of urlMap) {
    const uniqueShows = new Set(entries.map(e => e.showId));
    if (uniqueShows.size <= 1) continue;
    const allAggregator = entries.every(e => e.isAggregator);
    if (allAggregator) crossShowDupesAgg++;
    else crossShowDupesNonAgg++;
  }

  // Thresholds — non-aggregator cross-show dupes are the real concern.
  // Baseline ~3 after BRO-810 audit (Aug 2026) — was ~144 after the Apr 2026 multi-critic
  // URL dedup fix (previously ~53, when aggressive URL dedup masked cross-show duplicates
  // by dropping multi-critic reviews). The 144 were reviewed and resolved: showId/directory
  // mismatches and misattributed announced-show reviews got wrongProduction/wrongShow flags;
  // the ~3 remaining are legitimate same-critic coverage of both runs of a transferring
  // production sharing one article URL (human-verified wrongProductionManualClear breadcrumbs).
  // Acceptance target per BRO-810: keep this under 60.
  if (crossShowDupesNonAgg > 60) {
    error(`${crossShowDupesNonAgg} non-aggregator cross-show URL duplicates (baseline ~3, BRO-810 target <60 — spike suggests data issue)`);
  } else if (crossShowDupesNonAgg > 20) {
    warn(`${crossShowDupesNonAgg} non-aggregator cross-show URL duplicate(s) found (baseline ~3)`);
  }
  // Baseline ~0 after consolidation (Feb 2026). New dupes come from collection scripts using non-canonical outlet IDs.
  if (dupeGroups > 50) {
    error(`${dupeGroups} per-show outlet+critic duplicate groups (baseline ~0, spike suggests normalizer bug)`);
  } else if (dupeGroups > 20) {
    warn(`${dupeGroups} per-show outlet+critic duplicate groups (baseline ~0)`);
  }

  ok(`Review-text duplicates: ${filesScanned} files, ${dupeGroups} intra-show dupe groups, ${crossShowDupesNonAgg} non-agg cross-show URL dupes (${crossShowDupesAgg} aggregator)`);
}

// ===========================================
// COMMERCIAL DATA VALIDATION
// ===========================================


/** BRO-5671: data/audit/claude-session-cost.jsonl rows must parse and carry every field the digest reads. */
function validateClaudeSessionCostLedger() {
  const costLedger = require('./lib/claude-session-cost.js');
  info('Checking Claude session cost ledger...');
  const { rows, errors: bad, missing } = costLedger.readLedger({ file: costLedger.ledgerPath(path.join(__dirname, '..')) });
  if (missing) { warn(`${costLedger.LEDGER_REL} does not exist yet (written by record-claude-session-cost.js)`); return; }
  // warn, not error: a telemetry file must never set the push-refusal sentinel for core data.
  for (const b of bad.slice(0, 10)) warn(`${costLedger.LEDGER_REL} line ${b.line}: ${b.problems.join('; ')}`);
  if (bad.length > 10) warn(`${costLedger.LEDGER_REL}: ${bad.length - 10} more invalid row(s)`);
  if (!bad.length) ok(`${costLedger.LEDGER_REL}: ${rows.length} valid row(s)`);
}

function validateCommercialJson() {
  info('Checking commercial.json...');

  if (!fs.existsSync(COMMERCIAL_FILE)) {
    warn('commercial.json does not exist (optional)');
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(COMMERCIAL_FILE, 'utf8'));
    ok('commercial.json is valid JSON');
  } catch (e) {
    error(`commercial.json parse error: ${e.message}`);
    return;
  }

  // Load shows.json for venue/nonprofitOrg cross-validation. Optional —
  // if shows.json is missing we skip the venue check rather than fail.
  let showsData = null;
  try {
    showsData = loadShows();
  } catch {
    // skip venue/org cross-check
  }

  // Validate _meta.designations exists
  if (!data._meta || !data._meta.designations || typeof data._meta.designations !== 'object') {
    error('commercial.json missing _meta.designations object');
  } else {
    ok('commercial.json has _meta.designations');
  }

  if (!data.shows || typeof data.shows !== 'object') {
    warn('commercial.json missing "shows" object');
    return;
  }

  // 'enhancement' = nonprofit-shell + commercial-co-producer deals (LCT, MTC,
  // Roundabout, Second Stage, Public). These productions look "Nonprofit" by
  // designation but have a commercial capital stack that DOES recoup. Ragtime
  // 2025 was the canonical case — caught 2026-05-24 misclassified as pure
  // Nonprofit even though Playbill explicitly reported recoupment.
  const showKeys = Object.keys(data.shows);
  let issues = 0;

  // Per-record rules live in scripts/lib/commercial-record-checks.js so the
  // approved-fix runner applies the same ones (BRO-4623).
  for (const msg of commercialFileErrors(data, showsData?.shows)) {
    error(msg);
    issues++;
  }
  for (const msg of commercialFileWarnings(data, showsData?.shows)) {
    warn(msg);
  }
  // Break-even is the weekly cost plus royalties and rent, so one below the
  // cost means the cost changed after the model ran (BRO-4985). Warning: the
  // write guard rescales it on the next save and Friday's model run rebuilds it.
  for (const { slug, modelBreakeven, weeklyRunningCost } of breakevenBelowCost(data.shows)) {
    warn(`commercial.json: "${slug}" modelBreakeven ${modelBreakeven} is below weeklyRunningCost ${weeklyRunningCost} (stale model; run scripts/merge-model-recoupment.js)`);
  }
  // Notes print on the show card, so a tax credit amount they give should agree
  // with the award the model counts (BRO-5517). Warning only: a new award must
  // not refuse every write to an older record.
  for (const [slug, rec] of Object.entries(data.shows || {})) {
    for (const { message } of taxCreditNoteConflicts(slug, rec && rec.notes)) {
      warn(`commercial.json: "${slug}" ${message}`);
    }
  }

  // Report-only (BRO-4985): neither blocks, both list rows for a person.
  if (showsData && Array.isArray(showsData.shows)) {
    const tbd = closedStillTbd(data.shows, showsData.shows);
    if (tbd.length) {
      warn(`commercial.json: ${tbd.length} show(s) closed 60+ days ago still designated TBD (scripts/classify-stale-closures.js settles researched ones): ${tbd.map(t => t.slug).join(', ')}`);
    }
  }
  const dateConflicts = recoupedDateNoteConflicts(data.shows);
  if (dateConflicts.length) {
    warn(`commercial.json: ${dateConflicts.length} show(s) whose notes date the recoupment differently from recoupedDate (fix one via a pending-fix plan): ${dateConflicts.map(d => `${d.slug} (${d.recoupedDate} vs "${d.note}")`).join('; ')}`);
  }
  const disagree = recoupedModelDisagreements(data.shows);
  if (disagree.length) {
    warn(`commercial.json: ${disagree.length} show(s) where the recouped flag and the model disagree (reported flag stays; review): ${disagree.map(d => `${d.slug} (recouped=${d.recouped}, model=${d.modelRecouped}, ${d.modelDataQuality || 'n/a'} quality)`).join('; ')}`);
  }

  if (issues === 0) {
    ok(`Commercial data valid for ${showKeys.length} shows`);
  }
}

// ===========================================
// BLOG REVIEW VALIDATION
// ===========================================

function validateBlogReviews() {
  info('Checking blog review markdown files...');
  const blogDir = path.join(__dirname, '..', 'content', 'reviews');

  if (!fs.existsSync(blogDir)) {
    info('No content/reviews/ directory found, skipping blog validation');
    return;
  }

  const files = fs.readdirSync(blogDir).filter(f => f.endsWith('.md') && !f.startsWith('_'));
  if (files.length === 0) {
    info('No blog reviews found');
    return;
  }

  let grayMatter;
  try {
    grayMatter = require('gray-matter');
  } catch (e) {
    info('gray-matter not installed, skipping blog validation');
    return;
  }

  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const slugs = new Set();
  let issues = 0;

  // Load shows.json for showSlug validation
  let showSlugs = new Set();
  try {
    const showsData = loadShows();
    const shows = showsData.shows || showsData;
    showSlugs = new Set(shows.map(s => s.slug || s.id));
  } catch (e) {
    // Can't validate showSlug without shows.json
  }

  for (const file of files) {
    const slug = file.replace(/\.md$/, '');

    // Check for duplicate slugs (filenames)
    if (slugs.has(slug)) {
      error(`Blog: duplicate slug "${slug}" (multiple files with same name)`);
      issues++;
    }
    slugs.add(slug);

    try {
      const raw = fs.readFileSync(path.join(blogDir, file), 'utf8');
      const { data } = grayMatter(raw);

      // Required fields
      if (!data.title || typeof data.title !== 'string') {
        error(`Blog ${file}: missing or invalid "title"`);
        issues++;
      }
      if (!data.show || typeof data.show !== 'string') {
        error(`Blog ${file}: missing or invalid "show"`);
        issues++;
      }
      if (!data.venue || typeof data.venue !== 'string') {
        error(`Blog ${file}: missing or invalid "venue"`);
        issues++;
      }
      if (data.score === undefined || data.score === null) {
        error(`Blog ${file}: missing "score"`);
        issues++;
      } else {
        const score = Number(data.score);
        if (isNaN(score) || score < 0 || score > 100) {
          error(`Blog ${file}: score must be 0-100, got ${data.score}`);
          issues++;
        }
      }
      if (!data.publishDate) {
        error(`Blog ${file}: missing "publishDate"`);
        issues++;
      } else if (!dateRegex.test(data.publishDate)) {
        error(`Blog ${file}: publishDate must be YYYY-MM-DD, got "${data.publishDate}"`);
        issues++;
      }
      if (data.dateAttended && !dateRegex.test(data.dateAttended)) {
        error(`Blog ${file}: dateAttended must be YYYY-MM-DD, got "${data.dateAttended}"`);
        issues++;
      }

      // Optional field validation
      if (data.showSlug && showSlugs.size > 0 && !showSlugs.has(data.showSlug)) {
        warn(`Blog ${file}: showSlug "${data.showSlug}" not found in shows.json`);
      }
      if (data.heroImage && typeof data.heroImage === 'string' && data.heroImage.length > 0) {
        const imgPath = path.join(__dirname, '..', 'public', data.heroImage);
        if (!fs.existsSync(imgPath)) {
          warn(`Blog ${file}: heroImage "${data.heroImage}" not found in public/`);
        }
      }
    } catch (e) {
      error(`Blog ${file}: failed to parse frontmatter: ${e.message}`);
      issues++;
    }
  }

  if (issues === 0) {
    ok(`Blog reviews valid: ${files.length} file(s)`);
  }
}

// ===========================================
// REVIEW TEXT QUALITY CHECKS (Pre-Launch Audit Prevention)
// Catches garbage reviews, LLM artifacts, encoding issues
// ===========================================

/**
 * Find review-text files that WOULD be included by rebuild-all-reviews.js
 * (pass every skip filter) but have no score from any priority path.
 *
 * Such files are silent data-integrity gaps: the review text is present,
 * nothing has flagged it as wrong production / duplicate / non-review / roundup,
 * but the scorer either never ran on it, or ran and failed without leaving a
 * trace. The rebuild silently skips these via stats.skippedNoScore and the
 * affected outlet disappears from the show's composite score with no warning.
 *
 * Discovered 2026-04-11 during a ship-check audit of death-of-a-salesman-2026
 * when I saw People magazine in the review-texts pool but missing from the
 * breakdown bar. That specific file turned out to be correctly rejected
 * (ensemble-scoreability-check flagged it as 'not_a_review', a preview
 * interview with Nathan Lane, not a review) — but running the same query
 * site-wide surfaced 82 truly-orphaned files across 66 shows with a median
 * age of 57 days. This validator prevents that class of gap from growing
 * silently in the future.
 *
 * As of 2026-07-21 (T1-retrieval S1-T3, commit d377c35faaf) this delegates
 * directly to the canonical isIncludableForRebuild/hasValidScore predicates
 * in scripts/lib/review-guards.js — the same functions rebuild-all-reviews.js
 * itself imports (see its require at the top of the file) — instead of a
 * hand-copied flag list. There is no separate mirror left to go stale: any
 * new skip flag added to isIncludableForRebuild is picked up here for free.
 * BRO-2451: the docstring above previously claimed a "mirror ... as of
 * 2026-04-11" that needed manual updates; that claim stopped being true once
 * the delegation above landed but the comment was never corrected. Keep this
 * function calling isIncludableForRebuild directly — do NOT reintroduce a
 * hand-copied skip-flag list here.
 */
function validateUnscoredReviewTexts() {
  info('Checking for unscored review-text files (silent gaps)...');
  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  if (!fs.existsSync(reviewTextsDir)) {
    info('No review-texts directory, skipping');
    return;
  }

  // Load shows.json once so isIncludableForRebuild can apply the
  // isLikelyStaleWrongShow override consistently with the rebuild gate
  // (Notion 34e637c5-416f-8121).
  const showsJsonPath = SHOWS_FILE;
  const showById = {};
  try {
    const showsData = JSON.parse(fs.readFileSync(showsJsonPath, 'utf8'));
    const showsArr = Array.isArray(showsData) ? showsData : (showsData.shows || []);
    for (const s of showsArr) if (s && s.id) showById[s.id] = s;
  } catch { /* fall back to no-override behavior */ }

  let filesScanned = 0;
  const gaps = [];

  const showDirs = fs.readdirSync(reviewTextsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name);

  for (const showDir of showDirs) {
    const dirPath = path.join(reviewTextsDir, showDir);
    let files;
    try {
      files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const file of files) {
      filesScanned++;
      let r;
      try {
        r = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));
      } catch {
        continue; // JSON parse errors caught elsewhere
      }

      // Skip filters + score-presence check live in scripts/lib/review-guards.js
      // (isIncludableForRebuild + hasValidScore) so this validator and
      // scripts/check-review-count-drift.js never drift apart. filePath is passed
      // so duplicateOf circular-recovery matches the drift checker exactly.
      // A silent gap = passes every skip filter BUT has no valid score.
      if (!isIncludableForRebuild(r, showById[showDir], path.join(dirPath, file)) || hasValidScore(r)) continue;

      // This file passes every skip filter and has no score — silent gap.
      const ageDays = r.textFetchedAt
        ? (Date.now() - new Date(r.textFetchedAt).getTime()) / 86400000
        : null;
      gaps.push({
        showDir,
        file,
        outlet: r.outlet || r.outletId || '?',
        critic: r.criticName || '-',
        tier: r.contentTier || '?',
        words: r.textWordCount || r.wordCount || null,
        pending: r.scoreExtractionPending === true,
        ageDays: ageDays != null && Number.isFinite(ageDays) ? Math.round(ageDays) : null,
      });
    }
  }

  if (gaps.length === 0) {
    ok(`No silent scoring gaps — all ${filesScanned} review-text files are scored or legitimately skipped`);
    return;
  }

  // Split by whether the file is actively waiting for scoring. Pending files
  // (scoreExtractionPending=true) are a warn — they'll likely get scored on
  // the next pipeline run. Orphaned files (no pending flag) are an error —
  // nothing is going to pick them up without human intervention.
  const pendingGaps = gaps.filter((g) => g.pending);
  const orphanedGaps = gaps.filter((g) => !g.pending);

  if (pendingGaps.length > 0) {
    // Split fresh vs stuck via scripts/lib/pending-gap-classification.js
    // (unit-tested — see tests/unit/pending-gap-classification.test.mjs).
    // Files pending more than STUCK_PENDING_DAYS are the louder signal that
    // the scorer should have picked them up by now. Schmigadoon 2026 Bug #11:
    // pending files sat for weeks because nothing audited staleness.
    const STUCK_PENDING_DAYS = DEFAULT_STUCK_PENDING_DAYS;
    const { stuck: stuckPendingGaps, fresh: freshPendingGaps } =
      classifyPendingGapsByAge(pendingGaps, STUCK_PENDING_DAYS);

    if (freshPendingGaps.length > 0) {
      console.log('');
      console.log(`  Pending scoring (scoreExtractionPending=true, age ≤ ${STUCK_PENDING_DAYS}d) — first 5:`);
      for (const g of freshPendingGaps.slice(0, 5)) {
        console.log(`    ${g.showDir}/${g.file} | ${g.outlet} / ${g.critic} | tier=${g.tier} age=${g.ageDays}d`);
      }
      if (freshPendingGaps.length > 5) console.log(`    ... and ${freshPendingGaps.length - 5} more`);
      console.log('');
      warn(
        `${freshPendingGaps.length} review-text file(s) marked scoreExtractionPending ` +
        `but not yet scored — pipeline should pick them up on next run`
      );
    }

    if (stuckPendingGaps.length > 0) {
      console.log('');
      console.log(`  STUCK pending scoring (scoreExtractionPending=true, age > ${STUCK_PENDING_DAYS}d) — first 5:`);
      for (const g of stuckPendingGaps.slice(0, 5)) {
        console.log(`    ${g.showDir}/${g.file} | ${g.outlet} / ${g.critic} | tier=${g.tier} age=${g.ageDays}d`);
      }
      if (stuckPendingGaps.length > 5) console.log(`    ... and ${stuckPendingGaps.length - 5} more`);
      console.log('');
      warn(
        `${stuckPendingGaps.length} review-text file(s) have been scoreExtractionPending ` +
        `for more than ${STUCK_PENDING_DAYS} days — the pipeline has NOT picked them up. ` +
        `Fix: run \`node scripts/retry-pending-scores.js --show=<show-id>\` or flag them ` +
        `with rejectionReason/wrongProduction if they should be excluded. ` +
        `Leaving stuck pending files accumulates silent scoring gaps.`
      );
    }
  }

  if (orphanedGaps.length > 0) {
    // Orphaned gaps are reported as a SINGLE warn() (not error) so CI doesn't
    // break on the existing backlog. The backlog is real but known — the point
    // of this validator is to stop it from GROWING silently. The full per-show
    // breakdown is printed inline (not via warn) so the final summary stays
    // readable, but CI logs still show the blast radius.
    //
    // To escalate: change the single warn() below to error() once the backlog
    // has been triaged. Or gate on an env flag like STRICT_UNSCORED_GUARD=1.
    const byShow = {};
    for (const g of orphanedGaps) {
      (byShow[g.showDir] = byShow[g.showDir] || []).push(g);
    }
    const shownShows = Object.keys(byShow).sort().slice(0, 15);
    console.log('');
    console.log('  Orphaned silent gaps by show (first 15):');
    for (const showDir of shownShows) {
      const list = byShow[showDir];
      console.log(`    ${showDir} (${list.length}):`);
      for (const g of list.slice(0, 3)) {
        console.log(`      ${g.file} | ${g.outlet} / ${g.critic} | tier=${g.tier} words=${g.words || '?'} age=${g.ageDays != null ? g.ageDays + 'd' : '?'}`);
      }
      if (list.length > 3) console.log(`      ... and ${list.length - 3} more in this show`);
    }
    const remaining = Object.keys(byShow).length - shownShows.length;
    if (remaining > 0) console.log(`    ... and ${remaining} more shows with orphaned gaps`);
    console.log('');
    warn(
      `${orphanedGaps.length} review-text file(s) would be included by rebuild but have no score ` +
      `(spanning ${Object.keys(byShow).length} shows, median age will grow over time). ` +
      `These reviews are silently missing from their show's composite score. ` +
      `Fix: run the ensemble scorer on each file, or flag rejections (rejectionReason, wrongProduction, etc.). ` +
      `Do NOT leave them in limbo — they accumulate.`
    );
  }
}

/**
 * Stranded SCORED reviews on recent shows: a review-text file that is
 * includable (passes every rebuild skip filter) AND has a valid score, but
 * whose outlet has no entry in reviews.json for that show — i.e. it was
 * collected, scored, recovered... and still isn't live. Sibling of
 * validateUnscoredReviewTexts (which covers the no-score half).
 *
 * Incident (2026-08-02): amomentwithfranca (score 88) and readaboutstuff
 * (score 79) sat scored+includable on Traitors Live Experience / Space Dogs
 * while the site showed neither — nothing audited "scored but not live".
 * Scoped to shows whose openingDate is within the last 60 days (or up to 7
 * days ahead) to keep the historical backlog out and the signal actionable.
 */
function validateStrandedScoredReviews(shows) {
  info('Checking for stranded scored reviews on recent shows (collected+scored but not live)...');
  const reviewTextsDir = REVIEW_TEXTS_ROOT;
  const reviewsPath = path.join(DATA_DIR, 'reviews.json');
  if (!fs.existsSync(reviewTextsDir) || !fs.existsSync(reviewsPath)) {
    info('review-texts or reviews.json missing, skipping');
    return;
  }

  const WINDOW_PAST_DAYS = 60;
  const WINDOW_FUTURE_DAYS = 7;
  const now = Date.now();
  const recentShows = shows.filter((s) => {
    if (!s.openingDate) return false;
    const t = new Date(s.openingDate).getTime();
    if (!Number.isFinite(t)) return false;
    const deltaDays = (now - t) / 86400000;
    return deltaDays >= -WINDOW_FUTURE_DAYS && deltaDays <= WINDOW_PAST_DAYS;
  });
  if (recentShows.length === 0) {
    ok('No shows in the recent-opening window');
    return;
  }

  let reviewsArr;
  try {
    const raw = JSON.parse(fs.readFileSync(reviewsPath, 'utf8'));
    reviewsArr = Array.isArray(raw) ? raw : (raw.reviews || []);
  } catch {
    info('reviews.json unreadable, skipping');
    return;
  }
  const liveOutletsByShow = {};
  for (const r of reviewsArr) {
    if (!r || !r.showId || !r.outletId) continue;
    (liveOutletsByShow[r.showId] = liveOutletsByShow[r.showId] || new Set()).add(String(r.outletId).toLowerCase());
  }

  const showById = {};
  for (const s of shows) if (s && s.id) showById[s.id] = s;

  const stranded = [];
  for (const show of recentShows) {
    const dirPath = path.join(reviewTextsDir, show.id);
    if (!fs.existsSync(dirPath)) continue;
    let files;
    try {
      files = fs.readdirSync(dirPath).filter((f) => isReviewTextFile(f));
    } catch { continue; }
    const live = liveOutletsByShow[show.id] || new Set();
    for (const file of files) {
      let r;
      try {
        r = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));
      } catch { continue; }
      if (!isIncludableForRebuild(r, showById[show.id], path.join(dirPath, file)) || !hasValidScore(r)) continue;
      // Duplicates fold into their canonical sibling's outlet slot — same
      // outletId live counts as covered.
      const outletKey = String(r.outletId || r.outlet || file.split('--')[0] || '').toLowerCase();
      if (!outletKey || live.has(outletKey)) continue;
      stranded.push({ showId: show.id, file, outlet: outletKey, score: (r.llmScore && r.llmScore.score) ?? r.assignedScore });
    }
  }

  if (stranded.length === 0) {
    ok(`No stranded scored reviews across ${recentShows.length} recent shows`);
    return;
  }
  console.log('');
  console.log('  Stranded scored reviews (first 15):');
  for (const s of stranded.slice(0, 15)) {
    console.log(`    ${s.showId}/${s.file} | outlet=${s.outlet} score=${s.score}`);
  }
  warn(
    `${stranded.length} review-text file(s) on recent shows are scored AND includable but their outlet is ` +
    `absent from reviews.json. Common causes: outlet missing from outlet-registry.json (register it in BOTH ` +
    `repos), rebuild hasn't run since the file changed, a rebuild-side guard is excluding it, or the file is a ` +
    `garbage stub that should be flagged/deleted. Each one is either a collected review invisible on the site ` +
    `or junk needing triage.`
  );
}

/**
 * Press-night gap heuristic: an open show whose openingDate equals its
 * previewsStartDate and has ZERO live reviews days after "opening" almost
 * certainly has a first-performance date recorded as the opening date —
 * the real press night is later, and until it's fixed the site (and the
 * review-count census) expects reviews that cannot exist yet.
 *
 * Incident (2026-08-02): Death Note Barbican showed "0 reviews (expected
 * ~11)" for 3 days because openingDate=previews start (Jul 30); the real
 * press night was Aug 11. Same class previously hit Off-Broadway shows
 * (memory/feedback_off_broadway_opening_date_gap).
 */
function validatePressNightGaps(shows) {
  info('Checking for probable press-night date gaps (openingDate == previews start, 0 reviews)...');
  const reviewsPath = path.join(DATA_DIR, 'reviews.json');
  let liveShowIds = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(reviewsPath, 'utf8'));
    const arr = Array.isArray(raw) ? raw : (raw.reviews || []);
    liveShowIds = new Set(arr.map((r) => r && r.showId).filter(Boolean));
  } catch {
    info('reviews.json unreadable, skipping');
    return;
  }

  const MIN_DAYS = 3;
  const MAX_DAYS = 45;
  const now = Date.now();
  const suspects = [];
  for (const s of shows) {
    if (s.status !== 'open') continue;
    if (!s.openingDate || !s.previewsStartDate || s.openingDate !== s.previewsStartDate) continue;
    const t = new Date(s.openingDate).getTime();
    if (!Number.isFinite(t)) continue;
    const daysSince = (now - t) / 86400000;
    if (daysSince < MIN_DAYS || daysSince > MAX_DAYS) continue;
    if (liveShowIds.has(s.id)) continue;
    suspects.push({ id: s.id, openingDate: s.openingDate, daysSince: Math.round(daysSince) });
  }

  if (suspects.length === 0) {
    ok('No probable press-night date gaps');
    return;
  }
  for (const s of suspects) {
    warn(
      `${s.id}: open ${s.daysSince}d with 0 reviews and openingDate == previewsStartDate (${s.openingDate}). ` +
      `The recorded opening date is probably the first PERFORMANCE, not press night — verify the real press ` +
      `night (Playbill/official site) and set openingDate to it (keep previewsStartDate as the first performance).`
    );
  }
}

function validateReviewTextQuality(shows) {
  info('Checking review text quality (garbage detection)...');
  const reviewTextsDir = REVIEW_TEXTS_ROOT;

  if (!fs.existsSync(reviewTextsDir)) {
    info('No review-texts directory found, skipping');
    return;
  }

  // Build set of known outlet names from registry (skip garbage checks for these)
  const knownOutletNames = new Set();
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  if (fs.existsSync(registryFile)) {
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    for (const [id, info] of Object.entries(reg.outlets)) {
      knownOutletNames.add(id.toLowerCase());
      if (info.name) knownOutletNames.add(info.name.toLowerCase());
      if (info.displayName) knownOutletNames.add(info.displayName.toLowerCase());
      if (info.aliases) info.aliases.forEach(a => knownOutletNames.add(a.toLowerCase()));
    }
  }

  // Build per-show maps of creative team and cast names.
  // Skip placeholder values ("Unknown", "TBA", etc.) — they collide with generic "Unknown"
  // critic bylines and would flag legitimate reviews as garbage.
  //
  // The set-building AND the comparison now live in scripts/lib/creative-as-critic.js
  // (CLAUDE.md §15) so that the save-time chokepoint — createOrMergeReviewFile in
  // review-file-writer.js — rejects on the SAME predicate this validator errors on.
  // Detection here alone could never hold: the roundup extractor re-created
  // how-to-dance-in-ohio-2023/…--sammi-cannold.json after each of two deletes,
  // reddening main every time, because nothing stopped the WRITE.
  const showNameSets = {};      // showId -> { creative: Set, cast: Set }, sentinels removed

  // Show lookup + date helpers for the prior-production-by-date backstop (CHECK 0).
  const showById = {};
  for (const show of shows) if (show && show.id) showById[show.id] = show;
  const { classifyDateGuardBackstop } = require('./lib/date-guard-hold');
  const { buildShowPersonNameSets, classifyCriticAgainstSets } = require('./lib/creative-as-critic');
  for (const show of shows) {
    showNameSets[show.id] = buildShowPersonNameSets(show);
  }

  let issues = 0;
  let filesChecked = 0;
  let htmlEntityFiles = 0;
  let garbageOutlets = 0;
  let headlineCritics = 0;
  let jsonLdPullQuotes = 0;
  let creativeAsCritic = 0;
  let heldDateGuard = 0;

  const showDirs = fs.readdirSync(reviewTextsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => d.name);

  for (const showDir of showDirs) {
    const dirPath = path.join(reviewTextsDir, showDir);
    const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.json'));

    for (const file of files) {
      filesChecked++;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join(dirPath, file), 'utf8'));
      } catch (e) {
        continue; // JSON parse errors caught elsewhere
      }

      // Skip already-excluded reviews via the canonical isIncludableForRebuild
      // predicate (already used elsewhere in this file at lines ~3257/3435) —
      // NOT a hand-rolled field list, which drifted from the exclusion rules
      // and let CHECK 1 below fire on already-excluded content (task
      // discovered 2026-08-14: allegra-west-end-2026/westend--peter-quilter.json
      // had wrongProduction auto-cleared by a 'registry region' rebuild step,
      // but was separately re-rejected by ensemble-scoreability-check as
      // rejectionReason='not_a_review' — a hand-rolled OR-chain of flag names
      // doesn't know about rejectionReason or its isJsonLdStarNotAReview /
      // hasIndependentExcerptScore carve-outs; isIncludableForRebuild does).
      if (!isIncludableForRebuild(data, showById[showDir], path.join(dirPath, file))) continue;

      // CHECK 0: prior/other-production contamination by date. A review whose
      // publishDate predates the show's earliest date by >180 days, is not within
      // a declared priorRuns window, and has no genuine operator humanReviewScore,
      // is almost always a review of a DIFFERENT production of the same title that
      // leaked onto this entry. This is the backstop for the 2026-06-21
      // audit-aggregator-gap / operator-trust contamination (Notion 386637c5):
      // operator-trust override fields (allowEarlyDate/allowCrossMarket) used to
      // hide these from every guard, so this check deliberately ignores them.
      // Escape hatch: declare a priorRun, or it's a genuine operator entry.
      //
      // BRO-5030: a file the date-guard flagger HELD for human review (current-
      // run corroboration contradicts the date) carries a dateGuardHeld marker.
      // classifyDateGuardBackstop re-checks the hold on the file as it is now
      // and downgrades it to a warning, so one held review no longer refuses
      // every validate-gated core-data push. Unheld files still error.
      const wfShow = showById[showDir];
      if (wfShow) {
        const { kind, verdict } = classifyDateGuardBackstop({ review: data, show: wfShow });
        if (kind === 'held') {
          heldDateGuard++;
          // Exhausted by scripts/resolve-date-guard-holds.js (BRO-5032): counted, no per-file daily warning.
          if (!data.dateGuardResolveExhausted) warn(`[date-guard-held] ${showDir}/${file}: review dated ${data.publishDate} is ${verdict.daysBefore}d before the show's earliest date ${verdict.earliestDate}, HELD by flag-wrong-production-by-date (${(data.dateGuardHeld.signals || []).join(', ')}) — resolve-date-guard-holds.js re-checks it nightly (refetch: correct publishDate or set wrongProduction; excluded until then)`);
          // No continue: CHECK 1+ still run on a held file.
        }
        if (kind === 'error') {
          reviewFileError(`[wrong-production-by-date] ${showDir}/${file}: review dated ${data.publishDate} is ${verdict.daysBefore}d before the show's earliest date ${verdict.earliestDate} and not within any declared priorRun; likely a different production leaked onto this entry (set wrongProduction:true, or declare a priorRun)`, `${showDir}/${file}`, data);
          issues++;
          continue;
        }
        // kind 'opted-out-run' (BRO-8714): inside an inheritReviews:false run the
        // rebuild excludes, so no CHECK 0 error; CHECK 1+ still run.
      }

      const critic = (data.criticName || '').trim();
      const outlet = (data.outlet || '').trim();

      // CHECK 1: Critic name matches a creative team member or cast member OF THE SAME SHOW
      // (Global matching causes false positives — e.g., critic "Scott Brown" ≠ actor "Scott Brown")
      // Sentinels lose on BOTH sides inside the predicate: la-ternura-off-broadway-2025's
      // creativeTeam is literally [{name: "unknown"}], and unbylined reviews are saved as
      // criticName "Unknown" — filtering only one side would condemn ordinary unbylined
      // reviews. An unresolvable showDir yields reason 'no-show-record', not a bare false.
      const creditVerdict = classifyCriticAgainstSets(showNameSets[showDir], critic);
      if (creditVerdict.kind === 'creative') {
        reviewFileError(`[garbage-review] ${showDir}/${file}: critic "${critic}" is a creative team member of this show; likely not a real review`, `${showDir}/${file}`, data);
        creativeAsCritic++;
        issues++;
      } else if (creditVerdict.kind === 'cast') {
        warn(`[garbage-review] ${showDir}/${file}: critic "${critic}" is a cast member of this show — likely not a real review`);
        creativeAsCritic++;
        issues++;
      }

      // CHECK 2: Outlet name is a sentence fragment (too long, contains verbs/articles)
      // Skip for known outlets in the registry (e.g., "A Younger Theatre" starts with "A " but is legitimate)
      const isKnownOutlet = knownOutletNames.has(outlet.toLowerCase());
      if (!isKnownOutlet && outlet.length > 60) {
        reviewFileError(`[garbage-outlet] ${showDir}/${file}: outlet "${outlet.substring(0, 60)}..." is too long (${outlet.length} chars); likely a headline or sentence fragment`, `${showDir}/${file}`, data);
        garbageOutlets++;
        issues++;
      } else if (!isKnownOutlet && /^(is |has |the show (is|was|has|features|stars|boasts) |a |an |in her |in his |but |with )/i.test(outlet)) {
        reviewFileError(`[garbage-outlet] ${showDir}/${file}: outlet "${outlet}" starts with a sentence fragment`, `${showDir}/${file}`, data);
        garbageOutlets++;
        issues++;
      }

      // CHECK 2b (BRO-8951, advisory first per rule 19): outletId is a quote fragment or CTA text
      // (isJunkOutlet). Ingestion refuses these now; this surfaces ones already on disk.
      if (!isKnownOutlet && data.outletId && require('./lib/review-normalization').isJunkOutlet(data.outletId)) {
        warn(`[garbage-outlet] ${showDir}/${file}: outletId "${data.outletId}" is a sentence fragment or junk id (isJunkOutlet); delete the file`);
        garbageOutlets++;
      }

      // CHECK 3: Critic name is too long (likely a headline)
      if (critic.length > 60) {
        reviewFileError(`[headline-critic] ${showDir}/${file}: critic name "${critic.substring(0, 60)}..." is too long (${critic.length} chars); likely a headline`, `${showDir}/${file}`, data);
        headlineCritics++;
        issues++;
      } else if (looksLikeUrlCriticName(critic)) {
        // CHECK 3b: Critic name is URL-shaped (scraper grabbed the byline LINK
        // href, not the text — e.g. "https://observer.com/author/rex-reed").
        // Length-independent: the old >60 check missed the many sub-60 URL
        // bylines. The save-time mirror lives in review-file-writer.js via
        // sanitizeCriticName; both share looksLikeUrlCriticName (CLAUDE.md §15).
        reviewFileError(`[url-critic] ${showDir}/${file}: critic name "${critic.substring(0, 60)}" is URL-shaped; scraper captured the byline link, not the name (run scripts/gc-url-critic-names.js --fix)`, `${showDir}/${file}`, data);
        headlineCritics++;
        issues++;
      }

      // CHECK 4: pullQuote or excerpt contains JSON-LD / structured data.
      // Shares hasJsonLdArtifact with the save-time guard in review-file-writer.js
      // (CLAUDE.md §15) — the writer nulls such fields so they never persist.
      const textFields = [data.pullQuote, data.excerpt].filter(Boolean);
      for (const text of textFields) {
        if (hasJsonLdArtifact(text)) {
          reviewFileError(`[jsonld-artifact] ${showDir}/${file}: pullQuote/excerpt contains JSON-LD structured data (run scripts/gc-display-field-artifacts.js --fix)`, `${showDir}/${file}`, data);
          jsonLdPullQuotes++;
          issues++;
          break;
        }
      }

      // CHECK 5: HTML entities in display fields (pullQuote, excerpt, criticName, outlet).
      // Shares hasUndecodedHtmlEntities with the save-time guard, which decodes
      // these fields at write so they never persist (CLAUDE.md §15).
      const displayFields = { pullQuote: data.pullQuote, excerpt: data.excerpt, criticName: data.criticName, outlet: data.outlet };
      for (const [fieldName, value] of Object.entries(displayFields)) {
        if (hasUndecodedHtmlEntities(value)) {
          warn(`[html-entity] ${showDir}/${file}: ${fieldName} contains undecoded HTML entities (run scripts/gc-display-field-artifacts.js --fix)`);
          htmlEntityFiles++;
          issues++;
          break; // Only report once per file
        }
      }
    }
  }

  if (heldDateGuard > 0) {
    info(`Review text quality: ${heldDateGuard} date-guard-held file(s) await human review (warnings above, not blocking)`);
  }
  if (issues === 0) {
    ok(`Review text quality: ${filesChecked} files checked, no issues`);
  } else {
    info(`Review text quality: ${creativeAsCritic} creative-as-critic, ${garbageOutlets} garbage outlets, ${headlineCritics} headline critics, ${jsonLdPullQuotes} JSON-LD artifacts, ${htmlEntityFiles} HTML entity files`);
  }
}

// ===========================================
// CONSENSUS QUALITY CHECKS
// Catches LLM reasoning leaks in critic consensus
// ===========================================

function validateConsensusQuality() {
  info('Checking critic consensus quality...');
  const consensusFile = path.join(DATA_DIR, 'critic-consensus.json');

  if (!fs.existsSync(consensusFile)) {
    info('critic-consensus.json not found, skipping');
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(consensusFile, 'utf8'));
  } catch (e) {
    error(`critic-consensus.json parse error: ${e.message}`);
    return;
  }

  const shows = data.shows || data;
  let issues = 0;

  // LLM reasoning patterns that should never appear in consensus text
  const LLM_LEAK_PATTERNS = [
    /\bWAIT\b.*I need to/i,
    /\bLet me (?:think|reconsider|analyze|re-read|check)\b/i,
    /\bActually,?\s+(?:looking|reading|upon reflection)\b/i,
    /\bI (?:need to|should|must) (?:clarify|reconsider|think)\b/i,
    /\bHmm,?\s/,
    /\bOn second thought\b/i,
    /\bI'll (?:start|begin) (?:by|with)\b/i,
    /^(?:OK|Okay)[,.]?\s/i,
    /\bStep \d+:/i,
    /\bFirst,?\s+(?:I'll|let me|I need)\b/i,
    /\bHere'?s? (?:my|the) (?:analysis|assessment|evaluation)\b/i,
    /\bAs an AI\b/i,
    /\bI (?:don't|cannot|can't) (?:have|provide|access)\b/i,
  ];

  for (const [showId, entry] of Object.entries(shows)) {
    const text = typeof entry === 'string' ? entry : entry?.text || entry?.consensus || '';
    if (!text) continue;

    for (const pattern of LLM_LEAK_PATTERNS) {
      if (pattern.test(text)) {
        error(`[llm-leak] Consensus for "${showId}" contains LLM reasoning: "${text.substring(0, 80)}..."`);
        issues++;
        break;
      }
    }

    // Check for very short consensus (likely incomplete)
    if (text.length < 20) {
      warn(`[consensus-quality] "${showId}" consensus is very short (${text.length} chars)`);
      issues++;
    }
  }

  if (issues === 0) {
    ok(`Critic consensus: ${Object.keys(shows).length} entries, no LLM leaks detected`);
  }
}

// ===========================================
// RUNTIME FORMAT VALIDATION
// Catches raw minutes instead of "Xh Ym" format
// ===========================================

function validateRuntimeFormats(shows) {
  info('Checking runtime formats...');
  let issues = 0;

  for (const show of shows) {
    if (!show.runtime) continue;

    const runtime = String(show.runtime);

    // Valid formats: "2h 15m", "1h 30m", "90m", "2h", etc.
    if (/^\d+$/.test(runtime)) {
      error(`[runtime-format] "${show.title}" (${show.id}) has raw numeric runtime "${runtime}" — should be formatted like "2h 15m"`);
      issues++;
    } else if (!/^\d+h(\s+\d+m)?$|^\d+m$/.test(runtime)) {
      warn(`[runtime-format] "${show.title}" (${show.id}) has unusual runtime format: "${runtime}"`);
      issues++;
    }
  }

  if (issues === 0) {
    ok('All runtime values are properly formatted');
  }
}

// BRO-8455 item 8: an open city-hub run with no closing date and no closingDateSource stays in "Now playing"
// forever. Advisory (warn-level, rule 19); the writers stamp 'estimated' since BRO-8455, so this should stay 0.
function validateHubOpenRuns(shows) {
  info('Checking city-hub open runs for a closing date...');
  const { openRunsWithoutClosing } = require('./lib/hub-open-run-guard');
  const bad = openRunsWithoutClosing(shows, new Date().toISOString().slice(0, 10));
  if (bad.length === 0) ok('Every open city-hub run has a closing date or closingDateSource');
  else warn(`[hub-open-run-no-closing] ${bad.length} open city-hub run(s) have no closing date or closingDateSource (stuck in Now playing): ${bad.slice(0, 10).map((s) => s.id).join(', ')}${bad.length > 10 ? ', ...' : ''}`);
}
// BRO-9258 (owner rule 2026-12-12, corrected 2026-12-15): a runtime over 3.5h is checked by models, never a person.
// BRO-9258 (owner rule 2026-12-12): a runtime over 3.5h needs a person's check.
// shows-write-guard holds new ones (runtimeHeld); this lists held values and
// long runtimes published without runtimeVerified. Advisory (rule 19).
function validateLongRuntimes(shows) {
  info('Checking runtimes over 3.5 hours...');
  const { runtimesToCheck } = require('./lib/runtime-check-guard');
  const rows = runtimesToCheck(shows);
  if (rows.length === 0) { ok('No runtime over 3.5h is waiting for a check'); return; }
  const list = rows.map((r) => `${r.id} (${r.runtime}${r.kind === 'held' ? ', held' : ''})`).join(', ');
  warn(`[runtime-over-3.5h] ${rows.length} show runtime(s) over 3.5h await the daily model check (settle-long-runtimes.js; nothing waits for a person): ${list}`);
}

// BRO-9303: an Off-Broadway venue a research model put under 100 seats but with no confirmed
// count gets no Off-Off-Broadway label (reader report #1228). Advisory (rule 19): fix by adding
// the venue to data/venue-rooms.json from the venue's own page.
function validateOobCapacityGaps(shows) {
  info('Checking small Off-Broadway venues for a confirmed seat count...');
  const fs = require('fs');
  const path = require('path');
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', f), 'utf8')); } catch { return null; } };
  const venues = read('venue-info.json')?.venues;
  if (!venues) { info('[oob-capacity-gap] venue-info.json not found, skipped'); return; }
  const { oobCapacityGaps } = require('./lib/oob-capacity-gaps');
  const gaps = oobCapacityGaps(shows, venues, read('venue-rooms.json')?.rooms || {}, read('audit/venue-info-disagreements.json')?.disputes || {});
  if (gaps.length === 0) { ok('Every small Off-Broadway venue has a confirmed seat count'); return; }
  warn(`[oob-capacity-gap] ${gaps.length} Off-Broadway venue(s) a model put under 100 seats have no confirmed count, so no Off-Off-Broadway label (add to data/venue-rooms.json from the venue's own page): ${gaps.map((g) => `${g.venue} (${g.suggested.join('/')}, ${g.shows} show${g.shows === 1 ? '' : 's'})`).join(', ')}`);
}

// BRO-7917: the iOS reminder and Stats use each show's runtime. Advisory
// (warn-level, rule 19) count of live shows that have none.
function validateLiveRuntimeCoverage(shows) {
  info('Checking live shows for missing runtimes...');
  const { core, regional } = liveShowsMissingRuntime(shows);
  if (core.length === 0) {
    ok('Every open/previews NYC/London show has a runtime');
  } else {
    const sample = core.slice(0, 10).map((s) => s.id).join(', ');
    warn(`[live-runtime-missing] ${core.length} open/previews NYC/London show(s) have no runtime (iOS reminder/Stats fall back to a default): ${sample}${core.length > 10 ? ', ...' : ''}`);
  }
  if (regional.length > 0) info(`[live-runtime-missing] ${regional.length} open/previews regional show(s) have no runtime`);
}

// ===========================================
// CREATIVE TEAM DUPLICATE NAME DETECTION
// Catches same person listed multiple times with different roles
// (should be merged into one entry with combined role)
// ===========================================

function validateCreativeTeamDuplicateNames(shows) {
  info('Checking for duplicate creative team names (same person, different roles)...');
  let issues = 0;

  for (const show of shows) {
    if (!show.creativeTeam || !Array.isArray(show.creativeTeam)) continue;

    const nameCount = {};
    for (const member of show.creativeTeam) {
      if (!member.name) continue;
      const key = member.name.toLowerCase().trim();
      if (!nameCount[key]) nameCount[key] = [];
      nameCount[key].push(member.role || 'Unknown');
    }

    for (const [name, roles] of Object.entries(nameCount)) {
      if (roles.length > 1) {
        // Check if someone is listed as both writer and director AND another person
        // is also listed as director — this indicates an LLM hallucination
        const hasDirector = roles.some(r => /^director$/i.test(r));
        const hasWriter = roles.some(r => /playwright|book|writer|author/i.test(r));
        if (hasDirector && hasWriter) {
          // Check if there's ANOTHER director in the creative team
          const otherDirectors = show.creativeTeam.filter(m =>
            m.name.toLowerCase().trim() !== name &&
            /^director$/i.test(m.role)
          );
          if (otherDirectors.length > 0) {
            // Downgrade to warning: legitimate co-writer/co-director combos exist (SIX, 1984, Baby It's You)
            warn(`[creative-dup-name] "${show.title}" (${show.id}): "${name}" listed as both writer AND co-director with "${otherDirectors[0].name}" — verify this is intentional`);
          }
        }
        warn(`[creative-dup-name] "${show.title}" (${show.id}): "${name}" appears ${roles.length} times with roles: ${roles.join(', ')} — consider merging`);
        issues++;
      }
    }
  }

  if (issues === 0) {
    ok('No duplicate creative team names found');
  }
}

// ===========================================
// MAIN
// ===========================================

// ===========================================
// Cross-file key validation
// Prevents orphan entries and key type mismatches
// ===========================================

function validateCrossFileKeys(shows) {
  info('Checking cross-file key consistency...');

  const slugSet = new Set(shows.map(s => s.slug));
  const idSet = new Set(shows.map(s => s.id));
  // Map from ID to slug for mismatch detection
  const idToSlug = new Map(shows.map(s => [s.id, s.slug]));
  let issues = 0;

  // 1. Commercial keys must be show SLUGS (data-commercial.ts looks up by slug)
  const commercialFile = path.join(__dirname, '..', 'data', 'commercial.json');
  if (fs.existsSync(commercialFile)) {
    try {
      const commercial = JSON.parse(fs.readFileSync(commercialFile, 'utf8'));
      const commercialKeys = Object.keys(commercial.shows || {});

      for (const key of commercialKeys) {
        if (!slugSet.has(key)) {
          // Check if it's a show ID instead of a slug
          if (idSet.has(key)) {
            const correctSlug = idToSlug.get(key);
            warn(`commercial.json key "${key}" is a show ID, not a slug. Should be "${correctSlug}". Entry is invisible on /biz page.`);
            issues++;
          } else {
            warn(`commercial.json key "${key}" not found in shows.json (orphan entry)`);
            issues++;
          }
        }
      }
    } catch (e) {
      // Already validated in validateCommercialJson
    }
  }

  // 2. Awards keys must be show IDs
  const awardsFile = path.join(__dirname, '..', 'data', 'awards.json');
  if (fs.existsSync(awardsFile)) {
    try {
      const awards = JSON.parse(fs.readFileSync(awardsFile, 'utf8'));
      const awardsKeys = Object.keys(awards.shows || {});

      for (const key of awardsKeys) {
        if (!idSet.has(key)) {
          if (slugSet.has(key)) {
            warn(`awards.json key "${key}" appears to be a slug, not a show ID`);
          } else {
            warn(`awards.json key "${key}" not found in shows.json (orphan entry)`);
          }
          issues++;
        }
      }

      // 2a. tony.season must be plausible given the show's openingDate.
      // Catches the "fossilized misattribution" bug class where a show ID
      // got data from a different production via title-only matching. See
      // scripts/audit-tony-attribution.js for the full audit.
      const showsById = new Map();
      for (const sh of shows) showsById.set(sh.id, sh);
      const parseSeasonStart = (s) => {
        const m = /^(\d{4})-(\d{2})$/.exec(s || '');
        return m ? parseInt(m[1], 10) : null;
      };
      const expectedSeasonStarts = (openingDate) => {
        if (!openingDate) return [];
        const d = new Date(openingDate);
        const y = d.getFullYear();
        if (Number.isNaN(y)) return [];
        const mo = d.getMonth() + 1;
        // Tony eligibility window straddles late April; accept both bracketing seasons.
        return mo <= 5 ? [y - 1, y] : [y, y - 1];
      };
      // Only Broadway productions are Tony-eligible. West End and Off-Broadway
      // shows must not have tony blocks. Gate on category (the canonical
      // eligibility field), not market — OB shows have market='broadway'.
      let nonBroadwayTonyCount = 0, mismatchCount = 0, malformedDateCount = 0;
      for (const [showId, awardsEntry] of Object.entries(awards.shows || {})) {
        if (!awardsEntry.tony || !awardsEntry.tony.season) continue;
        const show = showsById.get(showId);
        if (!show) continue;
        if (show.category && show.category !== 'broadway') {
          error(`awards.json: ${show.category} show "${showId}" has tony block (Tonys are Broadway-only). Delete it.`);
          nonBroadwayTonyCount++;
          issues++;
          continue;
        }
        if (!show.openingDate) continue;
        const tonyStart = parseSeasonStart(awardsEntry.tony.season);
        if (!tonyStart) continue;
        const expected = expectedSeasonStarts(show.openingDate);
        if (expected.length === 0) {
          // Malformed openingDate — surface it instead of silently passing.
          error(`awards.json: "${showId}" openingDate="${show.openingDate}" is unparseable; cannot verify tony.season=${awardsEntry.tony.season}.`);
          malformedDateCount++;
          issues++;
          continue;
        }
        const gap = Math.min(...expected.map(e => Math.abs(e - tonyStart)));
        if (gap > 1) {
          error(`awards.json: "${showId}" tony.season=${awardsEntry.tony.season} but openingDate=${show.openingDate} (expected ${expected[0]}-${(expected[0]+1).toString().slice(-2)}). Gap ${gap}y — misattribution.`);
          mismatchCount++;
          issues++;
        }
      }
      if (nonBroadwayTonyCount === 0 && mismatchCount === 0 && malformedDateCount === 0) {
        ok(`awards.json: Tony attribution clean (${Object.keys(awards.shows || {}).length} shows checked)`);
      }

      // 2b. Tony season+category must have at most 1 winner (real ties are rare
      // and must be explicitly annotated in data/awards-confirmed-ties.json).
      const TIES_FILE = path.join(__dirname, '..', 'data', 'awards-confirmed-ties.json');
      let confirmedTies = new Set();
      if (fs.existsSync(TIES_FILE)) {
        try {
          const tiesData = JSON.parse(fs.readFileSync(TIES_FILE, 'utf8'));
          for (const t of tiesData.ties || []) confirmedTies.add(`${t.season}|${t.category}`);
        } catch {}
      }
      const winnerMap = {};
      for (const [showId, awardsEntry] of Object.entries(awards.shows || {})) {
        if (!awardsEntry.tony || !awardsEntry.tony.season) continue;
        for (const cat of awardsEntry.tony.wins || []) {
          const k = `${awardsEntry.tony.season}|${cat}`;
          (winnerMap[k] = winnerMap[k] || []).push(showId);
        }
      }
      let dupTieCount = 0;
      for (const [k, ids] of Object.entries(winnerMap)) {
        if (ids.length > 1 && !confirmedTies.has(k)) {
          error(`awards.json: Tony ${k} has ${ids.length} winners (${ids.join(', ')}). If a real tie, add to data/awards-confirmed-ties.json; otherwise fix the misattribution.`);
          dupTieCount++;
          issues++;
        }
      }
      if (dupTieCount === 0) {
        ok(`awards.json: Tony winner uniqueness clean (${confirmedTies.size} confirmed ties registered)`);
      }
    } catch (e) {
      // Parse errors handled elsewhere
    }
  }

  // 3. Audience buzz keys must be show IDs
  const audienceFile = path.join(__dirname, '..', 'data', 'audience-buzz.json');
  if (fs.existsSync(audienceFile)) {
    try {
      const audience = JSON.parse(fs.readFileSync(audienceFile, 'utf8'));
      const audienceKeys = Object.keys(audience.shows || {});

      for (const key of audienceKeys) {
        if (!idSet.has(key)) {
          if (slugSet.has(key)) {
            warn(`audience-buzz.json key "${key}" appears to be a slug, not a show ID`);
          } else {
            warn(`audience-buzz.json key "${key}" not found in shows.json (orphan entry)`);
          }
          issues++;
        }
      }
      // BRO-8960: Show Score is a 0-100 percent; a 5-star value (4.3) shows as "4.3%" (anything <= 5 is refused).
      // Armed 2026-12-08: the 24 raw star values were re-scraped and the file is clean (0 of 812 implausible).
      // gate-arm-ok: node scripts/validate-data.js on the live tree exits 0 with 0 of 812 Show Score entries implausible (2026-12-08, after the BRO-8960 re-scrape); injecting 4.3 exits 1
      for (const [key, rec] of Object.entries(audience.shows || {})) {
        const ss = rec && rec.sources && rec.sources.showScore;
        if (ss && typeof ss.score === 'number' && ss.reviewCount > 0 && !isPlausibleShowScorePercent(ss.score)) {
          error(`audience-buzz.json "${key}" Show Score ${ss.score} is not a 0-100 percent (5-star value stored raw? BRO-8960)`);
          issues++;
        }
      }
    } catch (e) {
      // Parse errors handled elsewhere
    }
  }

  // 4. Grosses keys must be show slugs
  const grossesKeyFile = path.join(__dirname, '..', 'data', 'grosses.json');
  if (fs.existsSync(grossesKeyFile)) {
    try {
      const grosses = JSON.parse(fs.readFileSync(grossesKeyFile, 'utf8'));
      const grossesKeys = Object.keys(grosses.shows || {});

      for (const key of grossesKeys) {
        if (!slugSet.has(key)) {
          if (idSet.has(key)) {
            error(`grosses.json key "${key}" is a show ID, not a slug. Should be "${idToSlug.get(key)}"`);
          } else {
            error(`grosses.json key "${key}" not found in shows.json (orphan entry — remove it)`);
          }
          issues++;
        }
      }
    } catch (e) {
      // Parse errors handled in validateGrossesJson
    }
  }

  // 5. Grosses-history keys must be show slugs
  const grossesHistFile = path.join(__dirname, '..', 'data', 'grosses-history.json');
  if (fs.existsSync(grossesHistFile)) {
    try {
      const history = JSON.parse(fs.readFileSync(grossesHistFile, 'utf8'));
      // A Broadway week ends on Sunday. Every history writer repairs keys on
      // save (scripts/lib/grosses-history-repair.js, BRO-4985).
      const offSunday = nonSundayWeekKeys(history);
      if (offSunday.length) {
        warn(`grosses-history.json has week keys that are not Sundays: ${offSunday.join(', ')} (the next scrape-grosses.ts run moves them)`);
        issues++;
      }
      // Every row inside its production's run (BRO-5016): Cabaret 2024's weeks
      // sat on cabaret-2014 and the live card summed 24 years of Cabaret.
      // Writers move such rows on save (grosses-history-repair.js rekeyRowsToRuns).
      const outsideRun = Object.keys(history.weeks || {}).flatMap((w) => checkGrossOutsideRun(history, shows, w));
      if (outsideRun.length) {
        const slugs = [...new Set(outsideRun.map((f) => f.slug))];
        warn(`grosses-history.json has ${outsideRun.length} rows outside their show's run, on ${slugs.length} shows (${slugs.slice(0, 8).join(', ')}${slugs.length > 8 ? ', ...' : ''}). The next scrape-grosses.ts run moves them; details: node scripts/check-grosses-integrity.js --all --rule=gross-outside-run`);
        issues++;
      }
      const historyKeys = Object.keys(history).filter(k => !k.startsWith('_') && k !== 'weeks');

      for (const key of historyKeys) {
        if (!slugSet.has(key)) {
          if (idSet.has(key)) {
            warn(`grosses-history.json key "${key}" is a show ID, not a slug`);
          } else {
            warn(`grosses-history.json key "${key}" not found in shows.json (orphan entry)`);
          }
          issues++;
        }
      }
    } catch (e) {
      // Parse errors handled elsewhere
    }
  }

  if (issues === 0) {
    ok('All cross-file keys are consistent (commercial=slug, awards=ID, audience=ID, grosses=slug)');
  } else {
    warn(`${issues} cross-file key issue(s) found — run audit scripts for details`);
  }
}

// ===========================================
// CAST DATA VALIDATION
// ===========================================

function validateCastFiles(shows) {
  info('Checking cast data files...');

  const castDir = path.join(DATA_DIR, 'cast');
  if (!fs.existsSync(castDir)) {
    info('No data/cast/ directory — skipping cast validation');
    return;
  }

  const castFiles = fs.readdirSync(castDir).filter(f => f.endsWith('.json'));
  if (castFiles.length === 0) {
    info('No cast files found');
    return;
  }

  const showIdSet = new Set(shows.map(s => s.id));
  let issues = 0;
  let totalMembers = 0;
  let emptyFiles = 0;

  for (const file of castFiles) {
    const filePath = path.join(castDir, file);
    const expectedId = file.replace('.json', '');

    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

      // showId must match filename
      if (data.showId !== expectedId) {
        warn(`cast/${file}: showId "${data.showId}" doesn't match filename "${expectedId}"`);
        issues++;
      }

      // showId must exist in shows.json
      if (!showIdSet.has(data.showId)) {
        warn(`cast/${file}: showId "${data.showId}" not found in shows.json (orphan)`);
        issues++;
      }

      // openingNightCast must be an array
      if (!Array.isArray(data.openingNightCast)) {
        error(`cast/${file}: openingNightCast is not an array`);
        issues++;
        continue;
      }

      if (data.openingNightCast.length === 0) {
        emptyFiles++;
      }

      // Validate each cast member
      for (let i = 0; i < data.openingNightCast.length; i++) {
        const member = data.openingNightCast[i];
        if (!member.name || typeof member.name !== 'string' || member.name.trim() === '') {
          warn(`cast/${file}: OBC member [${i}] has empty/missing name`);
          issues++;
        }
        if (!member.role || typeof member.role !== 'string') {
          warn(`cast/${file}: OBC member [${i}] (${member.name || 'unnamed'}) has missing role`);
          issues++;
        }
      }

      totalMembers += data.openingNightCast.length;

      // Warn on unusually large casts
      if (data.openingNightCast.length > 60) {
        warn(`cast/${file}: ${data.openingNightCast.length} OBC members — unusually large, possible parsing error`);
      }

    } catch (e) {
      error(`cast/${file}: invalid JSON — ${e.message}`);
      issues++;
    }
  }

  if (issues === 0) {
    ok(`Cast data: ${castFiles.length} files, ${totalMembers} total cast members` +
      (emptyFiles > 0 ? ` (${emptyFiles} empty/tombstone)` : ''));
  } else {
    warn(`Cast data: ${issues} issue(s) across ${castFiles.length} files`);
  }
}

// ===========================================
// TONY NOMINATIONS VALIDATION
// ===========================================

function validateTonyData(shows) {
  info('Checking Tony nominations data...');

  const TONY_FILE = path.join(DATA_DIR, 'tony-nominations.json');
  const AWARDS_FILE = path.join(DATA_DIR, 'awards.json');

  // 1. tony-nominations.json exists and parses
  if (!fs.existsSync(TONY_FILE)) {
    warn('tony-nominations.json not found — skipping Tony validation');
    return;
  }
  if (!fs.existsSync(AWARDS_FILE)) {
    warn('awards.json not found — skipping Tony validation');
    return;
  }

  let tonyData, awardsData;
  try {
    tonyData = JSON.parse(fs.readFileSync(TONY_FILE, 'utf8'));
  } catch (e) {
    error(`tony-nominations.json: invalid JSON — ${e.message}`);
    return;
  }
  try {
    awardsData = JSON.parse(fs.readFileSync(AWARDS_FILE, 'utf8'));
  } catch (e) {
    error(`awards.json: invalid JSON — ${e.message}`);
    return;
  }

  const noms = tonyData.nominations || [];
  ok(`tony-nominations.json: ${noms.length} nominations parsed`);

  // 2. Coverage threshold
  const expectedShows = Object.keys(awardsData.shows).filter(id => {
    const show = awardsData.shows[id];
    return show.tony && show.tony.nominations > 0;
  });
  const actualShows = new Set(noms.filter(n => n.name !== '(show-level)').map(n => n.showId));
  const coverageRatio = actualShows.size / expectedShows.length;

  if (coverageRatio < 0.90) {
    error(`Tony coverage: ${actualShows.size}/${expectedShows.length} shows (${(coverageRatio * 100).toFixed(1)}%) — below 90% threshold`);
  } else {
    ok(`Tony coverage: ${actualShows.size}/${expectedShows.length} shows (${(coverageRatio * 100).toFixed(1)}%)`);
  }

  // 3. Zero-data gap check for shows with expected >= 3 noms
  const nomsByShow = new Map();
  for (const n of noms) {
    if (n.name === '(show-level)') continue;
    nomsByShow.set(n.showId, (nomsByShow.get(n.showId) || 0) + 1);
  }

  const bigGaps = [];
  for (const id of expectedShows) {
    const expected = awardsData.shows[id].tony.nominations;
    const actual = nomsByShow.get(id) || 0;
    if (expected >= 3 && actual === 0) {
      bigGaps.push({ id, expected });
    }
  }

  if (bigGaps.length > 10) {
    error(`Tony: ${bigGaps.length} shows with expected >= 3 noms but 0 person-level data: ${bigGaps.slice(0, 5).map(g => g.id).join(', ')}...`);
  } else if (bigGaps.length > 0) {
    warn(`Tony: ${bigGaps.length} shows with expected >= 3 noms but 0 person-level data: ${bigGaps.map(g => g.id).join(', ')}`);
  } else {
    ok('Tony: no large gaps (all shows with 3+ expected noms have person-level data)');
  }

  // 4. Duplicate detection
  const seen = new Set();
  let dupeCount = 0;
  for (const n of noms) {
    const key = `${n.showId}|${n.category}|${n.ibdbPersonId}`;
    if (seen.has(key)) dupeCount++;
    seen.add(key);
  }

  if (dupeCount > 0) {
    error(`Tony: ${dupeCount} duplicate entries (same showId|category|ibdbPersonId)`);
  } else {
    ok('Tony: no duplicate entries');
  }

  // 5. Category whitelist
  const KNOWN_CATEGORIES = new Set([
    'Best Musical', 'Best Play', 'Best Revival of a Musical', 'Best Revival of a Play',
    'Best Book of a Musical', 'Best Original Score',
    'Best Actor in a Musical', 'Best Actress in a Musical',
    'Best Actor in a Play', 'Best Actress in a Play',
    'Best Featured Actor in a Musical', 'Best Featured Actress in a Musical',
    'Best Featured Actor in a Play', 'Best Featured Actress in a Play',
    'Best Direction of a Musical', 'Best Direction of a Play',
    'Best Choreography', 'Best Orchestrations',
    'Best Scenic Design of a Musical', 'Best Scenic Design of a Play', 'Best Scenic Design',
    'Best Costume Design of a Musical', 'Best Costume Design of a Play', 'Best Costume Design',
    'Best Lighting Design of a Musical', 'Best Lighting Design of a Play', 'Best Lighting Design',
    'Best Sound Design of a Musical', 'Best Sound Design of a Play', 'Best Sound Design',
  ]);

  const unknownCats = new Set();
  for (const n of noms) {
    if (!KNOWN_CATEGORIES.has(n.category)) unknownCats.add(n.category);
  }
  if (unknownCats.size > 0) {
    warn(`Tony: ${unknownCats.size} unknown categories: ${[...unknownCats].join(', ')}`);
  } else {
    ok('Tony: all categories match whitelist');
  }

  // 6. Regression detection against baseline
  if (baseline && baseline.tonyNominations) {
    const minNoms = Math.floor(baseline.tonyNominations * 0.90);
    if (noms.length < minNoms) {
      error(`Tony regression: ${noms.length} nominations (baseline: ${baseline.tonyNominations}, min allowed: ${minNoms} = -10%)`);
    } else {
      ok(`Tony regression check: ${noms.length} nominations (baseline: ${baseline.tonyNominations}, min: ${minNoms})`);
    }
  } else {
    info('No Tony baseline yet — will set on next successful validation');
  }

  // 7. Season-year sanity check
  const showsById = new Map(shows.map(s => [s.id, s]));
  let yearMismatches = 0;
  for (const n of noms) {
    if (!n.season || n.name === '(show-level)') continue;
    const show = showsById.get(n.showId);
    if (!show || !show.openingDate) continue;
    const openingYear = parseInt(show.openingDate.substring(0, 4));
    const seasonYear = parseInt(n.season.substring(0, 4));
    if (Math.abs(seasonYear - openingYear) > 2) {
      yearMismatches++;
    }
  }
  if (yearMismatches > 0) {
    warn(`Tony: ${yearMismatches} nominations where season year differs from opening year by >2 years`);
  } else {
    ok('Tony: season-year sanity check passed');
  }

  // Write coverage gaps audit file
  try {
    const gapsFile = path.join(DATA_DIR, 'audit', 'tony-coverage-gaps.json');
    const allGaps = [];
    for (const id of expectedShows) {
      const expected = awardsData.shows[id].tony.nominations;
      const actual = nomsByShow.get(id) || 0;
      if (actual < expected) {
        allGaps.push({ showId: id, expected, actual, reason: actual === 0 ? 'no-data' : 'partial' });
      }
    }
    if (writeAuditArtifact(gapsFile, JSON.stringify(allGaps, null, 2) + '\n', 'Tony coverage gaps audit')) {
      ok(`Tony coverage gaps audit: ${allGaps.length} gaps written to audit file`);
    }
  } catch (e) {
    warn(`Failed to write Tony coverage gaps: ${e.message}`);
  }

  return { totalNominations: noms.length, totalWins: noms.filter(n => n.won).length };
}

// ===========================================
// AGGREGATOR ARCHIVES VALIDATION
// ===========================================

function validateAggregatorArchives(shows) {
  info('Checking aggregator archives...');

  // The full archive lives at data/review-texts/aggregator-archive/ (private repo checkout).
  // data/aggregator-archive/ is a small working/staging directory — not the real archive.
  const reviewTextsArchive = path.join(REVIEW_TEXTS_ROOT, 'aggregator-archive');
  const archiveDir = fs.existsSync(reviewTextsArchive) ? reviewTextsArchive : path.join(DATA_DIR, 'aggregator-archive');
  if (!fs.existsSync(archiveDir)) {
    // Not an error — many workflows don't check out aggregator-archive (it's in the private repo)
    info('data/aggregator-archive/ not present (skipping archive validation)');
    return;
  }
  if (archiveDir !== reviewTextsArchive) {
    // Only the staging dir is present — skip count validation (it's always small)
    info('Only data/aggregator-archive/ staging dir present (skipping count validation — full archive is in review-texts repo)');
    return;
  }

  const dirs = listShowDirs(archiveDir);

  if (dirs.length === 0) {
    error('data/aggregator-archive/ has zero subdirectories');
    return;
  }

  let total = 0;
  let lowDirs = 0;
  for (const dir of dirs) {
    const files = fs.readdirSync(path.join(archiveDir, dir));
    const count = files.length;
    total += count;
    if (count < 5) {
      warn(`aggregator-archive/${dir}: only ${count} files (expected 5+)`);
      lowDirs++;
    }
  }

  if (total < 2500) {
    error(`Only ${total} total aggregator archive files (expected 2500+). Archives may have been accidentally deleted.`);
  } else {
    ok(`${total} aggregator archive files across ${dirs.length} directories`);
  }

  if (lowDirs > 2) {
    error(`${lowDirs} aggregator directories below minimum file count`);
  }

  // Check recent shows have at least some aggregator coverage
  if (shows) {
    const recentShows = shows.filter(s =>
      (s.status === 'open' || s.status === 'closed') &&
      s.openingDate && new Date(s.openingDate).getFullYear() >= 2023
    );
    let noArchive = 0;
    for (const show of recentShows) {
      const hasArchive = dirs.some(dir => {
        const files = fs.readdirSync(path.join(archiveDir, dir));
        return files.some(f => f.includes(show.id) || f.includes(show.slug));
      });
      if (!hasArchive) noArchive++;
    }
    if (noArchive > 0) {
      warn(`${noArchive} of ${recentShows.length} recent shows (2023+) have no aggregator archive files`);
    }
  }
}

// ===========================================
// ACTOR IMAGES VALIDATION
// ===========================================

function validateActorImages() {
  info('Checking actor-images.json...');

  const imagesFile = path.join(DATA_DIR, 'actor-images.json');
  if (!fs.existsSync(imagesFile)) {
    info('No actor-images.json found — skipping');
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(imagesFile, 'utf8'));
    ok(`actor-images.json: ${Object.keys(data).length} entries`);
  } catch (e) {
    error(`actor-images.json parse error: ${e.message}`);
    return;
  }

  let issues = 0;
  const validSources = ['wikipedia', 'broadwayworld'];
  const svgUrls = [];

  for (const [id, entry] of Object.entries(data)) {
    if (!entry.imageUrl || typeof entry.imageUrl !== 'string') {
      error(`actor-images.json: entry "${id}" missing imageUrl`);
      issues++;
      continue;
    }

    if (!entry.source || !validSources.includes(entry.source)) {
      warn(`actor-images.json: entry "${id}" has invalid source "${entry.source}"`);
      issues++;
    }

    // Catch SVG logos (e.g., American Idol logo) — not valid headshots
    if (/\.svg/i.test(entry.imageUrl)) {
      svgUrls.push({ id, name: entry.name, url: entry.imageUrl });
      issues++;
    }

    // Catch non-HTTPS URLs
    if (!entry.imageUrl.startsWith('https://')) {
      warn(`actor-images.json: entry "${id}" has non-HTTPS URL: ${entry.imageUrl.substring(0, 80)}`);
      issues++;
    }
  }

  if (svgUrls.length > 0) {
    for (const s of svgUrls) {
      error(`actor-images.json: "${s.name}" (${s.id}) has SVG image (likely a logo, not a headshot): ${s.url.substring(0, 80)}`);
    }
  }

  if (issues === 0) {
    ok('All actor image entries are valid');
  }
}

// BRO-5858 (advisory, CLAUDE.md s19): 2+ live files in one show holding the
// same article url. One url is one critic's review, so one file is surplus and,
// when the bylines differ, names the wrong critic. One summary warning, not one
// per group; list them with scripts/audit-same-url-live-groups.js.
function validateSameUrlLiveGroups() {
  info('Checking for live review files that share one article url...');
  if (!fs.existsSync(REVIEW_TEXTS_ROOT)) return;
  const { findSameUrlLiveGroups } = require('./lib/same-url-live-groups');
  const { groups, allowlisted } = findSameUrlLiveGroups(REVIEW_TEXTS_ROOT);
  if (groups.length === 0) { ok(`Same-url live groups: none (${allowlisted.length} allowlisted)`); return; }
  const sample = groups.slice(0, 5).map((g) => `${g.showId}: ${g.members.map((m) => m.file).join(' + ')}`).join('; ');
  warn(`${groups.length} same-url live group(s) outside the allowlist (BRO-5858), e.g. ${sample}. Run node scripts/audit-same-url-live-groups.js; check the page byline (--probe-bylines) before marking the wrong-critic file duplicateOf the right one, or allowlist a real co-review.`);
}

/**
 * BRO-4954 invariant: on a returning production, each outlet counts once and its
 * review of THIS run wins. The rebuild enforces it (supersededPriorRunReviews); this
 * re-checks the built reviews.json so a later pass that re-adds an earlier-run row
 * (or a rebuild that skipped the pass) is seen. Advisory (warn) while it beds in.
 */
function validatePriorRunOnePerOutlet() {
  info('Checking returning shows count each outlet once (newest review wins)...');
  const reviewsFile = path.join(DATA_DIR, 'reviews.json');
  if (!fs.existsSync(reviewsFile)) return;
  let reviews, shows;
  try {
    reviews = JSON.parse(fs.readFileSync(reviewsFile, 'utf8')).reviews || [];
    const sd = JSON.parse(fs.readFileSync(SHOWS_FILE, 'utf8'));
    shows = sd.shows || sd;
  } catch { return; }
  const { supersededPriorRunReviews } = require('./lib/prior-run-sibling');
  const stale = supersededPriorRunReviews(reviews, shows);
  if (stale.size === 0) { ok('Returning shows: no outlet counted for both runs'); return; }
  const byShow = {};
  for (const r of stale) (byShow[r.showId] = byShow[r.showId] || []).push(r.outlet || r.outletId);
  for (const [showId, outlets] of Object.entries(byShow)) {
    warn(`Returning show "${showId}" still counts an earlier-run review from ${outlets.length} outlet(s) that reviewed this run: ${outlets.join(', ')}. Rebuild should supersede them (BRO-4954).`);
  }
}

function validateCrossMarketContamination() {
  info('Checking for cross-market contamination...');
  const reviewsFile = path.join(DATA_DIR, 'reviews.json');
  if (!fs.existsSync(reviewsFile)) return;

  let data;
  try {
    data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
  } catch { return; }

  const reviews = data.reviews || [];
  const showsFile = SHOWS_FILE;
  let shows;
  try {
    const sd = JSON.parse(fs.readFileSync(showsFile, 'utf8'));
    shows = sd.shows || sd;
  } catch { return; }

  const showCategoryMap = {};
  for (const s of shows) {
    showCategoryMap[s.id] = s.category || 'broadway';
  }

  // Load outlet registry for region info. Region / dual-market / tier lookups are
  // built by the shared scripts/lib/outlet-region-map.js helper (single source of
  // truth with audit-review-contamination.js) — including the alias-lowercasing
  // nuance a ship-check had to fix once (ship-check 2026-06-15).
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  let reg;
  try {
    reg = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  } catch { /* no registry = skip check */ return; }
  const { outletRegionMap, dualMarket, tier12Outlets, outletTierMap, canonicalOutletId } = buildOutletMaps(reg);

  // Forward direction: US outlets on West End / off-West End shows.
  // Classification lives in scripts/lib/cross-market-guard.js (pure, tested):
  //   error   — explicitly US-region outlet AND pre-window publish date (>60d
  //             before the show's earliest date, outside every declared priorRun).
  //             Both signals present = Broadway-run reviews leaking onto a WE
  //             revival (Glengarry WE 2026, card 386637c5). Blocks the build.
  //   warning — any other non-London outlet (unknown region, or in-window date —
  //             NYT/Variety-style legitimate WE coverage stays non-blocking, and
  //             Tier 1/2 + dual-market outlets are skipped entirely).
  const showByIdFull = new Map(shows.map(s => [s.id, s]));
  let issues = 0;
  let usOnWeErrors = 0;
  const weReviews = reviews.filter(r => isLondonMarket(showCategoryMap[r.showId]));
  for (const r of weReviews) {
    const oid = (r.outletId || r.outlet || '').toLowerCase();
    const region = outletRegionMap[oid];
    // Pre-window signal: same predicate the rebuild inclusion pass uses
    // (scripts/lib/date-guard.js), including the priorRuns exemption.
    let isPreWindowDate = false;
    const show = showByIdFull.get(r.showId);
    const earliest = show ? earliestShowDate(show) : null;
    if (earliest && r.publishDate) {
      const pw = evaluatePreWindowInclusion({
        pubDate: new Date(require('./lib/date-utils').toDateMs(r.publishDate)),
        showEarliest: new Date(earliest),
        isFlexCategory: true,
        priorRuns: show.priorRuns,
        tourLegs: show.tourLegs,
      });
      isPreWindowDate = pw.exclude;
    }
    const { level, reason } = classifyUsOnWeCrossMarket({
      region,
      isDualMarket: dualMarket.has(oid),
      isTier12: tier12Outlets.has(oid),
      isPreWindowDate,
      allowCrossMarket: r.allowCrossMarket === true,
    });
    if (level === 'error') {
      usOnWeErrors++;
      reviewRowError(`Cross-market: WE show "${r.showId}" has review from US outlet "${r.outlet || oid}" dated ${r.publishDate} (${reason})`, r);
    } else if (level === 'warning') {
      issues++;
      if (issues <= 5) {
        warn(`Cross-market: WE show "${r.showId}" has review from non-London outlet "${r.outlet || oid}"`);
      }
    }
  }

  if (usOnWeErrors > 5) {
    info(`${usOnWeErrors} US-on-WE pre-window cross-market reviews checked individually`);
  }
  if (issues > 5) {
    warn(`... and ${issues - 5} more US→WE cross-market reviews`);
  }

  // Reverse direction: London outlets on Broadway/off-Broadway shows.
  // Classification lives in scripts/lib/cross-market-guard.js (pure, tested):
  //   error    — Tier 1/2 London prestige paper on a Broadway show (genuine
  //              contamination; they never legitimately cover Broadway).
  //   advisory — Tier 3/untiered London outlet on a Broadway show. The plays-to-see /
  //              The Arts Desk class: niche London aggregators that legitimately cover
  //              Broadway transfers and slowly accumulate NYC reviews. Surfaced as an
  //              isDualMarket candidate but NOT build-blocking. Before 2026-06-15 these
  //              hit the hard error and turned CI red, forcing a reactive isDualMarket
  //              fix after the build was already broken (memory/feedback_plays_to_see_dual_market.md).
  //   warning  — London outlet on off-Broadway/other NYC show (opera cinema
  //              transmissions, London-to-NYC transfers, festival co-productions).
  //   skip     — isDualMarket outlet, or non-London outlet.
  // isBroadwayCategory treats null category as Broadway (historical-import convention,
  // venue-classification.js:48) and routes any new NYC category correctly.
  let reverseIssues = 0;
  let reverseWarnings = 0;
  let reverseAdvisories = 0;
  // Per-outlet accumulation, written to an audit file so a London-only outlet
  // creeping toward dual-market is visible BEFORE it would block a build.
  // Keyed by CANONICAL outlet id (not the alias fragment the review happened to carry)
  // so one outlet appearing under two aliases doesn't split into two audit entries.
  const accumulation = new Map(); // canonId -> { outletId, displayName, tier, broadway:Set, offBroadway:Set }
  const recordAccum = (oid, r, category, bucket) => {
    const canon = canonicalOutletId[oid] || oid;
    let entry = accumulation.get(canon);
    if (!entry) {
      entry = { outletId: canon, displayName: r.outlet || canon, tier: outletTierMap[canon] ?? outletTierMap[oid] ?? null, broadway: new Set(), offBroadway: new Set() };
      accumulation.set(canon, entry);
    }
    entry[bucket].add(r.showId);
    if (r.outlet && entry.displayName === canon) entry.displayName = r.outlet;
  };
  const nonWeReviews = reviews.filter(r => !isLondonMarket(showCategoryMap[r.showId]));
  for (const r of nonWeReviews) {
    const oid = (r.outletId || r.outlet || '').toLowerCase();
    const region = outletRegionMap[oid];
    const category = showCategoryMap[r.showId];
    const isBroadway = isBroadwayCategory({ category });
    const { level, reason } = classifyReverseCrossMarket({
      region,
      isDualMarket: dualMarket.has(oid),
      isTier12: tier12Outlets.has(oid),
      isBroadway,
      allowCrossMarket: r.allowCrossMarket === true,
    });
    if (level === 'skip') continue;
    if (level === 'error') {
      recordAccum(oid, r, category, 'broadway');
      reverseIssues++;
      reviewRowError(`Cross-market: Broadway show "${r.showId}" has review from London Tier 1/2 outlet "${r.outlet || oid}" (${reason})`, r);
    } else if (level === 'advisory') {
      recordAccum(oid, r, category, 'broadway');
      reverseAdvisories++;
    } else { // warning
      recordAccum(oid, r, category, 'offBroadway');
      reverseWarnings++;
      if (reverseWarnings <= 5) {
        warn(`Cross-market: ${category || 'unknown'} show "${r.showId}" has review from London outlet "${r.outlet || oid}" (allowed — opera cinema transmissions, transfers)`);
      }
    }
  }
  if (reverseIssues > 5) {
    info(`${reverseIssues} London Tier 1/2 to Broadway cross-market reviews checked individually`);
  }
  if (reverseWarnings > 5) {
    warn(`... and ${reverseWarnings - 5} more London→off-Broadway/other cross-market reviews`);
  }

  // Advisory: Tier 3/untiered London outlets accumulating Broadway reviews.
  // One grouped line per outlet with the exact remediation, NOT build-blocking.
  const advisoryOutlets = [...accumulation.values()].filter(e => e.broadway.size > 0 && !tier12Outlets.has(e.outletId));
  for (const e of advisoryOutlets) {
    warn(`Cross-market ADVISORY: London-only outlet "${e.displayName}" (tier ${e.tier ?? '?'}) has ${e.broadway.size} Broadway review(s): ${[...e.broadway].join(', ')}. If this is genuine dual-market coverage, set isDualMarket:true in outlet-registry.json (both repos); if misattribution, set wrongProduction:true on the review(s). Advisory only — not blocking CI.`);
  }

  // Persist accumulation so growth is trackable across runs (the plays-to-see class
  // is currently rare — only The Arts Desk — so this is the cheap moment to watch it).
  try {
    const accumFile = path.join(DATA_DIR, 'audit', 'london-only-nyc-accumulation.json');
    // (writeAuditArtifact creates data/audit/ itself — and skips it under
    // --dry-run / fixture mode — so no mkdir here.)
    const payload = {
      generatedBy: 'scripts/validate-data.js reverse cross-market guard',
      description: 'London-region, non-isDualMarket outlets carrying NYC reviews. Tier 3/untiered Broadway hits are advisory isDualMarket candidates; Tier 1/2 Broadway hits are CI errors; off-Broadway hits are tolerated warnings.',
      outlets: [...accumulation.values()]
        .map(e => ({
          outletId: e.outletId,
          displayName: e.displayName,
          tier: e.tier,
          broadwayCount: e.broadway.size,
          offBroadwayCount: e.offBroadway.size,
          broadwayShows: [...e.broadway].sort(),
          offBroadwayShows: [...e.offBroadway].sort(),
          disposition: tier12Outlets.has(e.outletId) && e.broadway.size > 0
            ? 'error'
            : e.broadway.size > 0
              ? 'advisory-isDualMarket-candidate'
              : 'tolerated-off-broadway',
        }))
        .sort((a, b) => (b.broadwayCount - a.broadwayCount) || (b.offBroadwayCount - a.offBroadwayCount) || a.outletId.localeCompare(b.outletId)),
    };
    writeAuditArtifact(accumFile, JSON.stringify(payload, null, 2) + '\n', 'London-only NYC accumulation audit');
  } catch (e) {
    warn(`Failed to write London-only NYC accumulation audit: ${e.message}`);
  }

  const totalIssues = issues + reverseIssues;
  if (totalIssues === 0) {
    ok(`No cross-market contamination detected in reviews.json${reverseAdvisories ? ` (${reverseAdvisories} Tier 3 London→Broadway advisory review(s) across ${advisoryOutlets.length} outlet(s) — see warnings)` : ''}`);
  } else {
    warn(`${totalIssues} cross-market reviews found (${issues} US→WE, ${reverseIssues} London Tier 1/2 → Broadway) — check outlet isDualMarket flags`);
  }
}

// Warn about shows that look like non-theater content (game shows, concerts, readings, etc.)
function validateNonTheaterContent(shows) {
  console.log('--- Non-Theater Content Check ---');
  const NON_THEATER_VENUES = ['kogame', 'appel room', 'rose theater'];
  const SUSPICIOUS_KEYWORDS = ['game show', 'punishment game', 'jazz at lincoln center'];
  let flagged = 0;

  for (const show of shows) {
    const reasons = [];
    const venue = (show.venue || '').toLowerCase();
    if (NON_THEATER_VENUES.some(v => venue.includes(v))) {
      reasons.push(`suspicious venue "${show.venue}"`);
    }
    // One-night shows from 2025+ (TodayTix era)
    if (show.openingDate && show.closingDate && show.openingDate === show.closingDate) {
      const year = parseInt(show.openingDate.substring(0, 4));
      if (year >= 2025) reasons.push('one-night event');
    }
    const desc = (show.description || '').toLowerCase();
    if (SUSPICIOUS_KEYWORDS.some(kw => desc.includes(kw))) {
      reasons.push('non-theater synopsis keywords');
    }
    if (reasons.length > 0) {
      warn(`Possible non-theater content: "${show.title}" (${show.id}) — ${reasons.join(', ')}`);
      flagged++;
    }
  }
  if (flagged === 0) ok('No suspicious non-theater content detected');
  else console.log(`  ⚠️  ${flagged} show(s) flagged for review`);

  // Non-theatre VENUE rows (2026 data audit, BRO-4204 S4-T8). Owner rule D3:
  // a row at a stadium / arena / concert hall / cabaret room stays only if it
  // has a review, is opera, or sits in a SOLT/Broadway house; everything else
  // is a concert, a sports fixture or a cabaret night that reached shows.json
  // before discovery learned to refuse it (isNonTheaterContent gate 3). WARN,
  // not error: the decision (scripts/lib/venue-classification.js
  // isUnreviewedNonTheatreRow) is deliberately conservative, and the reviewed
  // and opera rows it exempts are kept on purpose. The rule itself is written
  // up in docs/show-inclusion-policy.md.
  console.log('--- Non-Theatre Venue Check ---');
  const reviewedShowIds = new Set();
  try {
    const reviewsData = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'reviews.json'), 'utf8'));
    for (const r of (reviewsData.reviews || reviewsData)) if (r.showId) reviewedShowIds.add(r.showId);
  } catch (e) {
    info(`reviews.json unreadable (${e.message}) — non-theatre venue check treats every row as unreviewed`);
  }
  let venueFlagged = 0;
  for (const show of shows) {
    if (!isUnreviewedNonTheatreRow(show, reviewedShowIds.has(show.id))) continue;
    warn(`Non-theatre venue with no reviews: "${show.title}" (${show.id}) at "${show.venue}" [${show.category || 'no category'}${show.type ? `, ${show.type}` : ''}] — not opera and not a SOLT/Broadway house; remove the row or leave it if a review is expected (docs/show-inclusion-policy.md)`);
    venueFlagged++;
  }
  if (venueFlagged === 0) ok('No unreviewed rows at non-theatre venues');
  else console.log(`  ⚠️  ${venueFlagged} unreviewed row(s) at stadium/arena/concert-hall/cabaret venues`);
}

// Lint guard: detect hardcoded outlet ID lists in scripts that should use outlet-registry.json
function validateNoHardcodedOutletLists() {
  console.log('--- Hardcoded Outlet List Check ---');
  const SCRIPTS_DIR = path.join(__dirname);
  const LIB_DIR = path.join(SCRIPTS_DIR, 'lib');
  // Sentinel outlet IDs — if a Set/Array literal contains 3+ of these, it's likely a hardcoded outlet list
  const SENTINEL_IDS = ['nytimes', 'variety', 'vulture', 'guardian', 'timeout', 'newyorker', 'washpost', 'wsj', 'hollywood-reporter', 'theatermania'];
  // Files that are allowed to have outlet IDs (the registry itself, this validator, normalization lib, score extractors)
  const ALLOWLIST = ['validate-data.js', 'review-normalization.js', 'outlet-tiers.js', 'outlet-id-mapper.ts', 'score-extractors.js', 'url-discovery.js'];

  let flagged = 0;
  // Scan both scripts/ and scripts/lib/
  const filesToScan = [];
  try {
    for (const f of fs.readdirSync(SCRIPTS_DIR)) {
      if (f.endsWith('.js') && !ALLOWLIST.includes(f)) filesToScan.push({ name: f, path: path.join(SCRIPTS_DIR, f) });
    }
    if (fs.existsSync(LIB_DIR)) {
      for (const f of fs.readdirSync(LIB_DIR)) {
        if (f.endsWith('.js') && !ALLOWLIST.includes(f)) filesToScan.push({ name: `lib/${f}`, path: path.join(LIB_DIR, f) });
      }
    }
  } catch { ok('Skipped hardcoded outlet list check (scripts dir unreadable)'); return; }

  for (const file of filesToScan) {
    try {
      const content = fs.readFileSync(file.path, 'utf8');
      // Find Set/Array literals that span multiple lines with outlet-like IDs
      const blocks = content.match(/new Set\(\[[\s\S]{10,500}?\]\)/g) || [];
      const arrayBlocks = content.match(/const \w+(?:_OUTLETS|_OUTLET_IDS|OUTLETS_\w+)\s*=\s*\[[\s\S]{10,500}?\]/g) || [];
      for (const block of [...blocks, ...arrayBlocks]) {
        const hits = SENTINEL_IDS.filter(id => block.includes(`'${id}'`) || block.includes(`"${id}"`));
        if (hits.length >= 3) {
          // Check surrounding context (block + 200 chars before it) for registry-derived comments
          const blockIdx = content.indexOf(block);
          const context = content.substring(Math.max(0, blockIdx - 200), blockIdx) + block;
          if (/outlet-registry|registry.*source of truth|derived from.*registry/i.test(context)) continue;
          warn(`Hardcoded outlet list in ${file.name} (contains ${hits.length} sentinel IDs: ${hits.slice(0, 4).join(', ')}...) — consider deriving from outlet-registry.json`);
          flagged++;
        }
      }
    } catch { /* skip unreadable files */ }
  }
  if (flagged === 0) ok('No hardcoded outlet lists detected in scripts');
  else console.log(`  ⚠️  ${flagged} hardcoded outlet list(s) found — consider migrating to outlet-registry.json`);
}

// BRO-5867: buildOriginFindings drops shows with no origin record, so an
// unlabeled opening vanishes from /path-to-broadway. The weekly workflow
// (weekly-show-origins.yml) labels new openings; this catches it failing.
// warn(), not error(): an error here would reach exitWithError and wedge the
// core-data push of the very workflows that add shows (the classifier reads
// the pushed shows.json), so the gap could never close.
function validateShowOrigins(shows) {
  const file = path.join(DATA_DIR, 'show-origins.json');
  if (!fs.existsSync(file)) { warn('data/show-origins.json missing, skipping origin coverage check'); return; }
  const origins = JSON.parse(fs.readFileSync(file, 'utf8')).shows || {};
  const missing = showsMissingOrigin(shows, origins, new Date().toISOString().slice(0, 10));
  for (const s of missing) {
    warn(`Show "${s.title}" (${s.id}, ${s.status}, opened ${s.openingDate}) has no record in data/show-origins.json — run node scripts/classify-show-origins.js (weekly-show-origins.yml does this; ${ORIGIN_GRACE_DAYS}-day grace).`);
  }
  if (!missing.length) ok('Every opened Broadway show has a show-origins record');
}

// BRO-7234: validate the same aliases prebuild emits. A saved log-slug array
// can extend the check without generating speculative aliases for every critic.
function validateCriticOutletRedirects(shows) {
  const registryFile = path.join(DATA_DIR, 'outlet-registry.json');
  // Partial checkouts omit the registry, just as the redirect builder permits.
  // Existing but invalid registries must still fail validation below.
  if (!fs.existsSync(registryFile)) {
    info('outlet-registry.json does not exist, skipping critic outlet redirect validation');
    return;
  }
  const { buildLiveCriticAliases, findMissingCriticOutletAliases, retiredSlugs } = require('./lib/critic-outlet-redirects');
  const { loadCriticSlugAliases, criticSlugsFromReviews } = require('./lib/critic-slug-aliases');
  try {
    const reviews = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'reviews.json'), 'utf8')).reviews;
    const outlets = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    const { aliases } = buildLiveCriticAliases({ aliases: loadCriticSlugAliases(), reviews, shows, outlets });
    const logArg = process.argv.find(arg => arg.startsWith('--critic-log-slugs='));
    const observed = logArg ? JSON.parse(fs.readFileSync(logArg.slice('--critic-log-slugs='.length), 'utf8')) : [];
    if (!Array.isArray(observed)) throw new Error('--critic-log-slugs must contain a JSON array of route slugs');
    const missing = findMissingCriticOutletAliases([...retiredSlugs, ...observed], criticSlugsFromReviews(reviews, shows), outlets, aliases);
    for (const { slug, canonical } of missing) {
      error(`Missing retired critic outlet redirect: ${slug} -> ${canonical}; register the observed slug in scripts/lib/retired-critic-outlet-slugs.json`);
    }
    if (!missing.length) ok('Every observed retired critic outlet twin resolves to its live canonical page');
  } catch (e) {
    error(`Critic outlet redirect validation failed: ${e.message}`);
  }
}

function runValidation() {
  console.log('='.repeat(60));
  console.log('BROADWAY SCORECARD DATA VALIDATION');
  console.log('='.repeat(60));
  console.log(`Mode: ${strictMode ? 'STRICT' : 'STANDARD'}${DRY_RUN ? ' (DRY RUN — no writes)' : ''}`);
  console.log('');

  // Check shows.json exists and is valid JSON
  if (!fs.existsSync(SHOWS_FILE)) {
    error('shows.json does not exist');
    exitWithError('shows.json does not exist');
  }

  let shows;
  try {
    const data = loadShows();
    shows = data.shows || data;
    ok(`Loaded ${shows.length} shows from shows.json`);
  } catch (e) {
    error(`shows.json parse error: ${e.message}`);
    exitWithError(`shows.json parse error: ${e.message}`);
  }

  console.log('');

  // Run all validations
  validateCriticOutletRedirects(shows);
  validateNoDuplicates(shows);
  validateRetiredIds(shows);
  console.log('');
  validateRequiredFields(shows);
  validateShowTitles(shows);
  validateOfficialUrls(shows);
  console.log('');
  validateStatus(shows);
  validateShowTypes(shows);
  validateDates(shows);
  validateIdYearDrift(shows);
  validateCastRolePlaceholders(shows);
  validateTourLegs(shows);
  validateOperaPriorRunFlags(shows);
  validateCrossCountryPriorRunFlags(shows);
  validateReviewEmbargoAt(shows);
  validateSlugs(shows);
  validateImageUrls(shows);
  validateImageFiles(shows);
  validateCrossShowImages(shows);
  validateSharedImageSources(shows);
  validateDuplicateImageFiles(shows);
  validatePlaceholderImageHashes(shows);
  validateVenueCategory(shows);
  info('Checking Broadway venue names against theater metadata...');
  // BRO-4289: switch to error once private core data has no near-miss venues.
  if (reportVenueNameTypos(shows, warn) === 0) {
    ok('No near-miss Broadway venue names');
  }
  const lowerVenues = lowercaseVenues(shows);
  for (const s of lowerVenues) warn(`Venue "${s.venue}" (${s.id}) is all lowercase and prints that way on the show page; use its proper capitalisation (BRO-9347)`);
  if (!lowerVenues.length) ok('No all-lowercase venue names');
  validateTheaterAddress(shows);
  validateOrphanSubVenueSlugs(shows);
  console.log('');
  validateSynopsisQuality(shows);
  validateCreativeTeamQuality(shows);
  validateCreativeTeamCompleteness(shows);
  console.log('');
  validateMinimumCounts(shows);
  console.log('');
  checkForCatastrophicChanges();
  console.log('');
  validateGrossesJson();
  console.log('');
  validateSchedulesJson(shows);
  console.log('');
  validateCommercialJson();
  validateClaudeSessionCostLedger();
  console.log('');
  validateReviewData(shows);
  console.log('');
  let reviewCount = validateReviewsJson() || 0;
  console.log('');
  validateOutletFragmentation();
  console.log('');
  validateOutletRegistryDuplicates();
  console.log('');
  validateOutletRegistryDomainCollisions();
  validateOutletRegistrySlugDisplayNames();
  console.log('');
  validateOutletRegistryFields();
  console.log('');
  validateCrossMarketContamination();
  validatePriorRunOnePerOutlet();
  validateSameUrlLiveGroups();
  console.log('');
  validateBlogReviews();
  console.log('');
  validateCrossFileKeys(shows);
  console.log('');
  validateReviewTextQuality(shows);
  console.log('');
  validateConsensusQuality();
  console.log('');
  validateRuntimeFormats(shows);
  validateLiveRuntimeCoverage(shows);
  validateLongRuntimes(shows);
  validateOobCapacityGaps(shows);
  validateHubOpenRuns(shows);
  console.log('');
  validateCreativeTeamDuplicateNames(shows);
  console.log('');
  validateCastFiles(shows);
  console.log('');
  const tonyResult = validateTonyData(shows);
  console.log('');
  validateActorImages();
  console.log('');
  validateAggregatorArchives(shows);
  console.log('');
  validateNonTheaterContent(shows);
  console.log('');
  validateOutletAliasIntegrity();
  console.log('');
  validateOutletAliasNearDuplicates();
  console.log('');
  validateOutletMapperSync();
  console.log('');
  validateReviewOutletTiers();
  console.log('');
  validateP0ScoreCoverage();
  console.log('');
  validateReviewTextDuplicates(shows);
  console.log('');
  validateUnscoredReviewTexts();
  console.log('');
  validateStrandedScoredReviews(shows);
  console.log('');
  validatePressNightGaps(shows);
  console.log('');
  validateNoHardcodedOutletLists();
  console.log('');
  validateShowMatchingAliases(shows);
  console.log('');
  validateLotteryRushData(shows);
  console.log('');
  validateTourReviewContamination(shows);
  console.log('');
  validateTourSweepPending(shows);
  validateTourClosureInvariants(shows);
  console.log('');
  validateCrossMarketSourceFiles();
  console.log('');
  validateAggregatorScoreContamination();
  console.log('');
  validateLastUpdatedFormats();
  console.log('');
  validateTodayTixShowtimes(shows);
  validateTodayTixIdTitles(shows);
  console.log('');
  validateShowOrigins(shows);

  // Summary
  console.log('');
  console.log('='.repeat(60));
  console.log('VALIDATION RESULT');
  console.log('='.repeat(60));

  if (errors.length > 0) {
    console.log(`\n❌ FAILED: ${errors.length} error(s) found\n`);
    errors.forEach((e, i) => console.log(`   ${i + 1}. ${e}`));
    // Notion 362637c5-416f-8174 — leave breadcrumb for push-core-data composite
    // action so it refuses to push corrupt data even when its `if: always()` step
    // fires. Composite reads ${RUNNER_TEMP}/.skip-push-core-data and gates push.
    exitWithError(`${errors.length} validation error(s); first: ${errors[0]}`);
  }

  // Exclude untouched invalid sources from the derived payload. Never write
  // to review-texts. Existing core-data sync and three-way review merging
  // preserve these deletions relative to the checkout snapshot.
  if (reviewValidationScope.quarantined.size > 0) {
    const reviewsFile = path.join(DATA_DIR, 'reviews.json');
    if (fs.existsSync(reviewsFile)) {
      const data = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
      const filtered = reviewValidationScope.excludeQuarantinedReviews(data);
      const removed = data.reviews.length - filtered.reviews.length;
      info(`Review quarantine: ${reviewValidationScope.quarantined.size} unchanged review record(s), ${removed} derived review row(s) excluded`);
      if (removed > 0) {
        if (baseline?.totalReviews && filtered.reviews.length < Math.floor(baseline.totalReviews * (1 - MAX_REVIEW_DECLINE_PCT))) {
          exitWithError(`Review quarantine would breach corpus-wide review count threshold: ${filtered.reviews.length} remaining (baseline: ${baseline.totalReviews})`);
        }
        writeAuditArtifact(reviewsFile, JSON.stringify(filtered, null, 2) + '\n', 'quarantined reviews.json');
        reviewCount -= removed;
      }
    }
  }

  // Write baseline file on successful validation
  const openShows = shows.filter(s => s.status === 'open');
  // Build per-show review counts for regression detection
  const perShowReviews = {};
  let perShowReviewKeys = {};
  if (reviewCount > 0) {
    try {
      const reviewsData = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'reviews.json'), 'utf8'));
      for (const r of (reviewsData.reviews || reviewsData)) {
        const sid = r.showId || 'unknown';
        perShowReviews[sid] = (perShowReviews[sid] || 0) + 1;
      }
      perShowReviewKeys = reviewKeysByShow(reviewsData.reviews || reviewsData);
    } catch (e) { /* skip per-show baseline if reviews.json unreadable */ }
  }
  const newBaseline = {
    totalShows: shows.length,
    openShows: openShows.length,
    // BRO-6837: which shows were open, so health-check's baseline-drift check
    // can tell a scheduled closing from a show that vanished.
    openShowIds: openShows.map(s => s.id).filter(Boolean).sort(),
    totalReviews: reviewCount,
    tonyNominations: tonyResult?.totalNominations || null,
    tonyWins: tonyResult?.totalWins || null,
    perShowReviews,
    perShowReviewKeys, // BRO-9829: tells a refiled review from a lost one
    updatedAt: new Date().toISOString(),
  };
  try {
    if (writeAuditArtifact(BASELINE_FILE, JSON.stringify(newBaseline, null, 2) + '\n', 'validation baseline')) {
      ok(`Baseline written: ${newBaseline.totalShows} shows, ${newBaseline.openShows} open, ${newBaseline.totalReviews} reviews`);
    }
  } catch (e) {
    warn(`Failed to write baseline file: ${e.message}`);
  }

  if (warnings.length > 0) {
    console.log(`\n⚠️  PASSED WITH ${warnings.length} WARNING(S)\n`);
    warnings.forEach((w, i) => console.log(`   ${i + 1}. ${w}`));
  } else {
    console.log('\n✅ ALL VALIDATIONS PASSED\n');
  }

  // Clear any stale sentinel from a prior failed run on this runner so
  // push-core-data isn't blocked on data that's now valid.
  clearPushRefusalSentinel();

  printDryRunSummary();
  process.exit(0);
}

/**
 * Validate show-matching.js aliases point to valid slugs in shows.json.
 * Prevents scraper mismatches from broken alias → slug mappings.
 */
function validateShowMatchingAliases(shows) {
  info('Checking show-matching.js alias targets...');
  const aliasFile = path.join(__dirname, 'lib', 'show-matching.js');
  if (!fs.existsSync(aliasFile)) {
    warn('show-matching.js not found, skipping alias validation');
    return;
  }

  const slugSet = new Set(shows.map(s => s.slug));
  const content = fs.readFileSync(aliasFile, 'utf8');

  // Extract KNOWN_ALIASES entries: 'key': 'slug-value'
  const aliasPattern = /['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g;
  let match;
  let checked = 0;
  let issues = 0;
  while ((match = aliasPattern.exec(content)) !== null) {
    const alias = match[1];
    const target = match[2];
    // Skip non-slug values (URLs, etc)
    if (target.includes('/') || target.includes('.')) continue;
    checked++;
    if (!slugSet.has(target)) {
      warn(`show-matching.js alias "${alias}" → "${target}" — target slug not found in shows.json`);
      issues++;
    }
  }

  if (issues === 0 && checked > 0) {
    ok(`All ${checked} show-matching aliases point to valid slugs`);
  }
}

/**
 * Validate lottery-rush.json for duplicate entries and orphaned show IDs.
 * Catches: digitalRush duplicating lottery (same platform), entries for shows not in shows.json.
 */
function validateLotteryRushData(shows) {
  info('Checking lottery-rush.json...');
  const lotteryFile = path.join(DATA_DIR, 'lottery-rush.json');
  if (!fs.existsSync(lotteryFile)) {
    warn('lottery-rush.json not found, skipping');
    return;
  }

  let lotteryData;
  try {
    lotteryData = JSON.parse(fs.readFileSync(lotteryFile, 'utf8'));
  } catch (e) {
    error(`lottery-rush.json parse error: ${e.message}`);
    return;
  }

  const idSet = new Set(shows.map(s => s.id));
  const entries = lotteryData.shows || lotteryData;
  let issues = 0;

  for (const [showId, data] of Object.entries(entries)) {
    if (showId.startsWith('_')) continue;

    // Check for digitalRush duplicating lottery (same platform AND same price = true duplicate)
    if (data.digitalRush && data.lottery) {
      const rushPlatform = (data.digitalRush.platform || '').toLowerCase();
      const lotteryPlatform = (data.lottery.platform || '').toLowerCase();
      if (rushPlatform && lotteryPlatform && rushPlatform === lotteryPlatform) {
        if (data.digitalRush.price === data.lottery.price) {
          warn(`lottery-rush.json "${showId}": digitalRush and lottery both use "${data.lottery.platform}" at $${data.lottery.price} — duplicate entry`);
        } else {
          // Different prices = likely different programs (e.g., day-of rush vs day-before lottery)
        }
        issues++;
      }
    }
  }

  // Check for digital lotteries/rush with platform but no URL.
  // Known platforms (TodayTix, Broadway Direct, etc.) always have a standard URL — error.
  // Show-specific platforms ("show website", "Hamilton App", etc.) may not have a single URL — warn.
  const KNOWN_PLATFORM_URLS = {
    'telecharge': 'https://rush.telecharge.com',
    'luckyseat': 'https://www.luckyseat.com',
    'todaytix': 'https://www.todaytix.com',
    'broadway direct': 'https://lottery.broadwaydirect.com',
  };
  // Platforms that are show-specific or app-based — no standard URL to require.
  // 'inyougo' is the InYouGo London lottery (app-based draw entry, no reliable
  // per-show web URL — the scraper records the platform from "enter via InYouGo"
  // instructions). Treat like other app-based platforms: warn, don't error.
  const CUSTOM_PLATFORM_PATTERNS = ['show website', 'app', 'website', 'inyougo'];
  let missingUrlErrors = 0;
  let missingUrlWarnings = 0;

  for (const [showId, data] of Object.entries(entries)) {
    if (showId.startsWith('_')) continue;
    const types = [
      { name: 'lottery', entry: data.lottery },
      { name: 'digitalRush', entry: data.digitalRush },
    ];
    for (const { name, entry } of types) {
      if (entry && entry.platform && !entry.url) {
        const platformLower = (entry.platform || '').toLowerCase();
        const knownUrl = KNOWN_PLATFORM_URLS[platformLower];
        const isCustom = !knownUrl && CUSTOM_PLATFORM_PATTERNS.some(p => platformLower.includes(p));
        if (knownUrl || !isCustom) {
          // Known platform or unrecognized platform — error (we should have a URL)
          error(`lottery-rush.json "${showId}": ${name} has platform "${entry.platform}" but no url${knownUrl ? ` (expected: ${knownUrl})` : ''}`);
          missingUrlErrors++;
        } else {
          // Show-specific or app-based platform — warn (URL may not be discoverable)
          warn(`lottery-rush.json "${showId}": ${name} has platform "${entry.platform}" but no url — add when URL is known`);
          missingUrlWarnings++;
        }
      }
    }
  }

  if (missingUrlErrors > 0) {
    error(`${missingUrlErrors} lottery/rush entries have platform but no URL — users can't click through`);
  }
  if (missingUrlWarnings > 0) {
    warn(`${missingUrlWarnings} lottery/rush entries have show-specific platform but no URL — add URLs when available`);
  }

  if (issues === 0 && missingUrlErrors === 0) {
    ok('No duplicate lottery/rush entries or missing URLs detected');
  }
}

// BRO-9538: one TodayTix id = one production, so shows sharing an id must share a title.
function validateTodayTixIdTitles(shows) {
  console.log('--- TodayTix id title match ---');
  const p = path.join(__dirname, '..', 'data', 'todaytix-ids.json');
  if (!fs.existsSync(p)) return;
  const map = JSON.parse(fs.readFileSync(p, 'utf8')).shows || {};
  const conflicts = require('./lib/todaytix-id-guard').findTitleConflicts(map, shows);
  for (const c of conflicts) {
    warn(`todaytix-ids.json: id ${c.todaytixId} maps different titles: ${c.groups.map((g) => `"${g.title}" (${g.showIds.join(', ')})`).join(' vs ')}`);
  }
  if (!conflicts.length) console.log('  OK: no TodayTix id shared by different titles');
}

function validateTodayTixShowtimes(shows) {
  console.log('--- TodayTix Showtimes ---');
  const ttPath = path.join(__dirname, '..', 'data', 'todaytix-showtimes.json');
  if (!fs.existsSync(ttPath)) {
    warn('todaytix-showtimes.json does not exist (deep links disabled)');
    return;
  }

  let ttData;
  try {
    ttData = JSON.parse(fs.readFileSync(ttPath, 'utf8'));
  } catch (e) {
    error('todaytix-showtimes.json is not valid JSON');
    return;
  }

  if (!ttData.shows || typeof ttData.shows !== 'object') {
    error('todaytix-showtimes.json missing "shows" object');
    return;
  }

  const showCount = Object.keys(ttData.shows).length;
  const openWithTTId = shows.filter(s => (s.status === 'open' || s.status === 'previews') && s.todaytixId).length;

  // Staleness check
  if (ttData.lastUpdated) {
    const age = (Date.now() - new Date(ttData.lastUpdated).getTime()) / (1000 * 60 * 60);
    if (age > 48) {
      warn(`todaytix-showtimes.json is ${Math.round(age)}h old (last updated: ${ttData.lastUpdated})`);
    }
  }

  // Coverage check
  if (showCount === 0) {
    warn('todaytix-showtimes.json has 0 shows');
  } else if (showCount < openWithTTId * 0.5) {
    warn(`todaytix-showtimes.json has ${showCount} shows but ${openWithTTId} open shows have todaytixId (< 50% coverage)`);
  }

  // Structural check: all showtime IDs must be positive integers
  let badIds = 0;
  for (const [showId, entry] of Object.entries(ttData.shows)) {
    if (!entry.todaytixId || typeof entry.todaytixId !== 'number') {
      error(`todaytix-showtimes.json "${showId}": missing or invalid todaytixId`);
      badIds++;
    }
    for (const [date, slots] of Object.entries(entry.showtimes || {})) {
      for (const [slot, id] of Object.entries(slots)) {
        if (typeof id !== 'number' || id <= 0) {
          error(`todaytix-showtimes.json "${showId}" ${date}.${slot}: invalid showtime ID ${id}`);
          badIds++;
        }
      }
    }
  }

  if (badIds === 0) {
    ok(`${showCount} shows with valid showtime IDs (${openWithTTId} eligible)`);
  }
}

runValidation();
