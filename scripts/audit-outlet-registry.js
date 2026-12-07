#!/usr/bin/env node
/**
 * Audit Outlet Registry Script
 *
 * Compares outlet-registry.json against actual review data in data/review-texts/
 * to find:
 * - Outlets in reviews but NOT in registry (missing from registry)
 * - Outlets in registry but NOT in reviews (unused - informational only)
 * - Reviews where outlet display name doesn't match registry displayName
 * - Reviews with outletId that should be normalized to different canonical ID
 *
 * Usage:
 *   node scripts/audit-outlet-registry.js               # Console summary output, always exits 0 (advisory)
 *   node scripts/audit-outlet-registry.js --json        # Full JSON output to stdout
 *   node scripts/audit-outlet-registry.js --fix         # Audit and fix display name/normalization issues
 *   node scripts/audit-outlet-registry.js --dry-run     # Show what --fix would do
 *   node scripts/audit-outlet-registry.js --update      # Add missing outlets to registry (with confirmation)
 *   node scripts/audit-outlet-registry.js --strict          # Exit 1 on NEW (non-baselined) missing outlets
 *   node scripts/audit-outlet-registry.js --check-corpus-freshness  # Fetch data/review-texts first; warn if a local result can't be trusted (BRO-3034)
 *   node scripts/audit-outlet-registry.js --update-baseline # Regenerate the baseline from current scan
 *   node scripts/audit-outlet-registry.js --report-only     # Report without writing the gaps file
 *
 * BRO-2747: data/audit/outlet-registry-gaps.json (git-tracked) is written only
 * in report mode, never under --strict/--report-only, and its file paths are
 * repo-relative. It used to be rewritten on every --strict run with absolute
 * paths, so the CI gate run from a worktree re-pathed ~3,000 lines.
 *
 * Baseline-diff (task #1666), mirrors audit-broadway-category-predicate.js
 * (task #1665): the pre-existing missing-outlet backlog is frozen in
 * data/audit/outlet-registry-baseline.json and never fails CI — only a NEW
 * outletId not in that baseline fails under --strict. Identity is just
 * outletId (a plain Set, not a multiset) — see scripts/lib/outlet-registry-
 * baseline.js for why that's safe here despite the predicate script needing
 * occurrence-count matching.
 *
 * Default mode (no flags) always exits 0 — report only, matching the sibling
 * gate's advisory-first convention now that test.yml calls --strict directly.
 * (Prior to task #1666 default mode exited 1 on any missing outlet; nothing
 * depended on that — the only caller was CI, already run with --report-only.)
 *
 * Wired into .github/workflows/test.yml with --strict, no continue-on-error.
 */

const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { listShowDirs } = require('./lib/list-show-dirs');
const { baselineKeySet, computeNewViolators, partitionAwaitingRebuild, BASELINE_MAINTENANCE_GRACE_MS } = require('./lib/outlet-registry-baseline');
const REVIEWS_JSON_PATH = path.join(__dirname, '../data/reviews.json');

// When did the rebuild that produced data/reviews.json START scanning
// review-texts? Prefer _meta.reviewTextsScannedAt (stamped before the scan,
// BRO-4401); fall back to _meta.lastUpdated (stamped at the end, so a file
// that landed mid-run reads as older than a rebuild that never saw it — one
// cycle of false "new", tolerated only for reviews.json files predating the
// new field). Read only the leading bytes: the file is ~13 MB and _meta sits
// at the top.
function lastRebuildMs() {
  try {
    const fd = fs.openSync(REVIEWS_JSON_PATH, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf8', 0, n);
    const m = head.match(/"reviewTextsScannedAt"\s*:\s*"([^"]+)"/) || head.match(/"lastUpdated"\s*:\s*"([^"]+)"/);
    return m ? Date.parse(m[1]) : NaN;
  } catch {
    return NaN;
  }
}
// BRO-4370 / BRO-4401: ids the rebuild deliberately REFUSED to auto-register
// (no resolvable domain, critic name, domain collision) are parked in
// data/audit/outlet-registry-staging.json. They are known gaps awaiting a
// human, not NEW ones, so --strict reports them separately instead of
// failing on them — otherwise refusing a domainless row here would just
// move the red from the null-domain ceiling to this gate.
const { loadStagedOutletIds, STAGING_RELATIVE_PATH: OUTLET_STAGING_PATH } = require('./lib/outlet-auto-register');
const { assertCorpusScanned, CorpusNotScannedError } = require('./lib/corpus-scan-guard');
const { outletRegistryAuditExclusionBranch, isQuarantinedDuplicateOfCanonical } = require('./lib/outlet-registry-audit-exclusions');
const { relativizeRepoPaths, shouldSaveAuditResults } = require('./lib/outlet-registry-gaps-output');
const { isIncludableForRebuild } = require('./lib/review-guards');
// Advisory only (BRO-4401 what-else): branch 6 excludes unscored files (by
// the rebuild's own getBestScore predicate), which is correct (the rebuild
// never includes them) but could hide a real registry gap indefinitely if a
// file never scores. Count how many have been waiting past this many days so the
// backlog is visible in every run, without failing --strict on it.
const PENDING_UNSCORED_STALE_DAYS = 14;
const { CV_STYLES, findInvalidCvStyles, countArmedCvStyles } = require('./lib/outlet-canonicalize');
const { outletFieldShapeErrors } = require('./lib/outlet-registry-field-shape');

// Whole-registry sweep over the SAME per-entry decision validate-data.js uses.
// Deliberately not a second copy of the rule: outlet-registry-field-shape.js
// owns the contract and the message text, and this only walks the entries.
function collectFieldShapeErrors(registry) {
  const outlets = (registry && registry.outlets) || registry || {};
  const errors = [];
  for (const [id, entry] of Object.entries(outlets)) {
    if (id === '_aliasIndex' || id === '_meta') continue;
    errors.push(...outletFieldShapeErrors(id, entry));
  }
  return errors;
}

// Paths
const REGISTRY_PATH = path.join(__dirname, '../data/outlet-registry.json');
const REVIEW_TEXTS_DIR = path.join(__dirname, '../data/review-texts');
const AUDIT_OUTPUT_PATH = path.join(__dirname, '../data/audit/outlet-registry-gaps.json');
const NORMALIZATION_PATH = path.join(__dirname, './lib/review-normalization.js');
const BASELINE_PATH = path.join(__dirname, '../data/audit/outlet-registry-baseline.json');
// Separate baseline for pre-existing exact-sentinel registry entries (task
// #1783). Same reasoning as BASELINE_PATH: a handful of these (e.g.
// "lets-note", "lets-go-to-the-theater") carry a manually-curated
// defaultCritic field, so they may be legitimate outlets that happen to
// share a literal reserved word, not scraper garbage like "unknown" was —
// blind deletion risks destroying real curation. Baselined so --strict
// only fails on a NEWLY introduced sentinel id, not this pre-existing
// backlog (which needs individual investigation, tracked separately).
const JUNK_BASELINE_PATH = path.join(__dirname, '../data/audit/outlet-registry-junk-baseline.json');

function loadJunkBaseline() {
  try {
    return JSON.parse(fs.readFileSync(JUNK_BASELINE_PATH, 'utf-8'));
  } catch {
    return { outletIds: [] };
  }
}

// Parse command line args
const args = process.argv.slice(2);
const FIX_MODE = args.includes('--fix');
const DRY_RUN = args.includes('--dry-run');
const JSON_OUTPUT = args.includes('--json');
const UPDATE_MODE = args.includes('--update');
const AUTO_MODE = args.includes('--auto'); // Skip confirmation prompts (for CI)
const STRICT = args.includes('--strict'); // Exit 1 on NEW (non-baselined) missing outlets
const REPORT_ONLY = args.includes('--report-only');
const REPO_ROOT = path.join(__dirname, '..');
const UPDATE_BASELINE = args.includes('--update-baseline');

function loadBaseline() {
  try {
    return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf-8'));
  } catch {
    return { outletIds: [] };
  }
}

// Load the outlet registry
function loadRegistry() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    console.error(`ERROR: Outlet registry not found at ${REGISTRY_PATH}`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf-8'));
}

// Load normalization module if it exists
function loadNormalization() {
  try {
    return require(NORMALIZATION_PATH);
  } catch (e) {
    if (!JSON_OUTPUT) {
      console.warn('Warning: Could not load review-normalization.js, some checks will be limited');
    }
    return null;
  }
}

// Build alias-to-canonical mapping from registry
function buildAliasMap(registry) {
  const aliasMap = {};
  for (const [canonicalId, data] of Object.entries(registry.outlets)) {
    if (data.aliases) {
      for (const alias of data.aliases) {
        aliasMap[alias.toLowerCase()] = canonicalId;
      }
    }
    // Also add the canonical ID itself
    aliasMap[canonicalId.toLowerCase()] = canonicalId;
  }
  return aliasMap;
}

// Build alias-to-canonical mapping from normalization module
function buildNormalizationAliasMap(normalization) {
  if (!normalization || !normalization.OUTLET_ALIASES) return {};
  const aliasMap = {};
  for (const [canonicalId, aliases] of Object.entries(normalization.OUTLET_ALIASES)) {
    for (const alias of aliases) {
      aliasMap[alias.toLowerCase()] = canonicalId;
    }
    aliasMap[canonicalId.toLowerCase()] = canonicalId;
  }
  return aliasMap;
}

// Get all review files
function getAllReviewFiles() {
  const reviewFiles = [];

  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    console.error(`ERROR: Review texts directory not found at ${REVIEW_TEXTS_DIR}`);
    process.exit(1);
  }

  const showDirs = listShowDirs(REVIEW_TEXTS_DIR);

  for (const showDir of showDirs) {
    const showPath = path.join(REVIEW_TEXTS_DIR, showDir);
    const files = fs.readdirSync(showPath).filter(f =>
      isReviewTextFile(f)
    );

    for (const file of files) {
      reviewFiles.push({
        showId: showDir,
        filename: file,
        fullPath: path.join(showPath, file)
      });
    }
  }

  return reviewFiles;
}

// shows.json by id, loaded once on first use (BRO-2726 sibling include check).
let _showsById = null;
function showsById() {
  if (!_showsById) {
    _showsById = {};
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf-8'));
      for (const s of (Array.isArray(raw) ? raw : raw.shows || [])) _showsById[s.id] = s;
    } catch { /* no shows.json: isIncludableForRebuild runs without show context */ }
  }
  return _showsById;
}

// Parsed sibling review in the same show directory, or null (BRO-2726).
function readSiblingReview(fullPath, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(fullPath), name), 'utf-8'));
  } catch {
    return null;
  }
}

// Extract outlet ID from filename (format: outletId--criticName.json)
function extractOutletIdFromFilename(filename) {
  const match = filename.match(/^(.+?)--/);
  return match ? match[1] : null;
}

// Generate a suggested display name from an outletId
function suggestDisplayName(outletId, existingDisplayNames = []) {
  // BRO-4468: the capitalized slug is wrong for compound ids (newjerseystage),
  // and "most common review.outlet" can be a critic name. Shared helper accepts
  // a review-supplied name only when it spells the same id.
  const { deriveOutletDisplayName } = require('./lib/outlet-auto-register');
  return deriveOutletDisplayName({ outletId, reviewOutletNames: existingDisplayNames }).displayName;
}

// Generate a suggested registry entry for a missing outlet
function suggestRegistryEntry(outletId, displayNames = [], count = 0, urls = []) {
  const displayName = suggestDisplayName(outletId, displayNames);

  // Generate aliases: include the outletId and any variations
  const aliases = [outletId];

  // Add lowercase display name as alias if different
  const lowerDisplay = displayName.toLowerCase();
  if (lowerDisplay !== outletId && !aliases.includes(lowerDisplay)) {
    aliases.push(lowerDisplay);
  }

  // Add any original display names as aliases (lowercased)
  for (const name of displayNames) {
    const lower = name.toLowerCase();
    if (!aliases.includes(lower)) {
      aliases.push(lower);
    }
  }

  // Domain hint, majority-voted from this outlet's own review URLs and
  // filtered through the same blocked-host list as the SERP guard — task
  // #766. Falls back to null (still surfaced in the printed report so it's
  // never silently wrong) only when no URL yields a usable host.
  const { inferOutletDomainHint } = require('./lib/outlet-domain-hint');
  const domain = inferOutletDomainHint(urls);

  return {
    outletId,
    displayName,
    tier: 3, // Default to tier 3 for unknown outlets
    aliases,
    domain
  };
}

// Main audit function
function auditOutletRegistry() {
  const registry = loadRegistry();
  const normalization = loadNormalization();

  const registryAliasMap = buildAliasMap(registry);

  const reviewFiles = getAllReviewFiles();

  // Track findings
  const findings = {
    missingFromRegistry: [],      // Outlets in reviews but not in registry
    unusedInRegistry: [],         // Outlets in registry but not in reviews
    displayNameMismatches: [],    // Reviews where outlet name doesn't match registry
    needsNormalization: [],       // Reviews with non-canonical outletId
    registryNormalizationConflicts: [], // Cases where registry and normalization module disagree
    junkEntriesInRegistry: [],    // Junk/sentinel ids or aliases already IN the registry (task #1783)
    skippedJunkOutlets: [],        // outletIds seen in reviews but never suggested — isJunkOutlet (task #1783)
    pendingUnscoredExcluded: { total: 0, stale: [] }, // branch-6 exclusions, with the ones waiting > PENDING_UNSCORED_STALE_DAYS (advisory)
    quarantinedDuplicatesSkipped: 0, // duplicateOf copies of an existing canonical sibling (BRO-2726)
  };

  // A reserved-sentinel id (e.g. "unknown" — literally what
  // normalizeOutlet()/normalizeCritic() themselves return as a fallback)
  // must never exist as a registry canonical id OR alias — either one
  // poisons normalizeOutlet's alias map and hijacks every input that shares
  // its prefix (task #1783: a poisoned "unknown" entry broke
  // normalizeOutlet('Unknown Publication 123') and
  // getOutletDisplayName('unknown-outlet') for months undetected because no
  // gate ever checked the registry's OWN keys/aliases, only what reviews
  // were missing from it).
  //
  // Deliberately uses isSentinelOutletId (exact reserved-word match), NOT
  // the broader isJunkOutlet (which also fires on structural fuzz — long
  // slugs, many hyphens, sentence-fragment regexes). A pre-existing,
  // separate backlog of sentence-fragment junk ids already lives in the
  // registry (e.g. "keep-things-speeding-along") — using isJunkOutlet here
  // would fail --strict on all of them the instant this check landed. Exact
  // sentinel words are categorically different: there is no legitimate
  // reading of a registry outlet literally named "unknown".
  if (normalization && normalization.isSentinelOutletId) {
    for (const [outletId, data] of Object.entries(registry.outlets || {})) {
      if (outletId === '_aliasIndex' || outletId === '_meta') continue;
      if (normalization.isSentinelOutletId(outletId)) {
        findings.junkEntriesInRegistry.push({ outletId, matchedOn: 'id' });
        continue;
      }
      for (const alias of (data.aliases || [])) {
        if (normalization.isSentinelOutletId(alias)) {
          findings.junkEntriesInRegistry.push({ outletId, matchedOn: 'alias', alias });
        }
      }
    }
  }

  // Track all outlets found in reviews
  const outletsInReviews = new Map(); // outletId -> { count, displayNames: Set, files: [], shows: Set }

  // Process each review file
  for (const reviewFile of reviewFiles) {
    try {
      const review = JSON.parse(fs.readFileSync(reviewFile.fullPath, 'utf-8'));
      const filenameOutletId = extractOutletIdFromFilename(reviewFile.filename);
      const reviewOutletId = review.outletId || filenameOutletId;
      const reviewOutlet = review.outlet; // Display name

      if (!reviewOutletId) continue;

      // 5 exclusion branches for "this file never needs a registry entry"
      // (non-review junk, ensemble-rejected junk, blocked domain, cleared
      // wrong-production, and BRO-3804's wrong-URL-content signal) — extracted
      // to scripts/lib/outlet-registry-audit-exclusions.js so it's unit
      // tested (scripts/outlet-registry.test.mjs) instead of re-derived here.
      // See that file's comments for the incident history behind each branch.
      if (isQuarantinedDuplicateOfCanonical(review, name => readSiblingReview(reviewFile.fullPath, name),
        // filePath matters: explainExclusion's syndication-pair branch only runs
        // with it, and without it a rebuild-excluded sibling read as included,
        // hiding the copy the rebuild publishes instead (BRO-5261 retro of BRO-2726).
        sibling => isIncludableForRebuild(sibling, showsById()[reviewFile.showId],
          path.join(path.dirname(reviewFile.fullPath), review.duplicateOf)))) {
        findings.quarantinedDuplicatesSkipped++;
        continue;
      }

      const exclusionBranch = outletRegistryAuditExclusionBranch(review);
      if (exclusionBranch !== 0) {
        // Count only files that branch 6 ALONE excludes: a blocked-domain or
        // rejected file (branches 1-5) is not "waiting to score".
        if (exclusionBranch === 6) {
          findings.pendingUnscoredExcluded.total++;
          // Only an UNREGISTERED outlet is hidden by this exclusion — a
          // pending nytimes file hides nothing, the registry has nytimes.
          const since = Date.parse(review.textFetchedAt || review.firstSeenAt || '');
          // Same "is this a real gap" filters the missing-outlet scan applies:
          // junk/sentinel ids and ids normalizeOutlet() resolves to a registered
          // outlet are not gaps, so they must not inflate this advisory either.
          const normCanon = normalization && normalization.normalizeOutlet ? normalization.normalizeOutlet(reviewOutletId) : reviewOutletId;
          const unregistered = !registryAliasMap[reviewOutletId.toLowerCase()]
            && !(normalization && normalization.isJunkOutlet && normalization.isJunkOutlet(reviewOutletId))
            && !(normCanon !== reviewOutletId && registry.outlets[normCanon]);
          if (unregistered && !Number.isNaN(since) && Date.now() - since > PENDING_UNSCORED_STALE_DAYS * 86400000) {
            findings.pendingUnscoredExcluded.stale.push({ outletId: reviewOutletId, file: reviewFile.fullPath });
          }
        }
        continue;
      }

      // Track this outlet
      if (!outletsInReviews.has(reviewOutletId)) {
        outletsInReviews.set(reviewOutletId, {
          count: 0,
          displayNames: [],
          files: [],
          urls: [],
          shows: new Set(),
          hasUndatedFile: false, // any file without firstSeenAt => fail closed (BRO-8881)
          earliestSeenAt: null, // oldest firstSeenAt/textFetchedAt across this outlet's files (BRO-4401 awaiting-rebuild rule)
        });
      }
      const outletData = outletsInReviews.get(reviewOutletId);
      outletData.count++;
      {
        // firstSeenAt ONLY (stamped once at file creation, review-file-writer.js).
        // textFetchedAt is bumped on every re-fetch, so using it here would let
        // a file the rebuild never registers be deferred on every cycle forever
        // (review finding). A file with no firstSeenAt is simply never deferred.
        const seenAt = review.firstSeenAt || null;
        if (!seenAt) outletData.hasUndatedFile = true;
        else if (!outletData.earliestSeenAt || Date.parse(seenAt) < Date.parse(outletData.earliestSeenAt)) outletData.earliestSeenAt = seenAt;
      }
      if (reviewOutlet) outletData.displayNames.push(reviewOutlet);
      outletData.files.push(reviewFile.fullPath);
      if (review.url) outletData.urls.push(review.url);
      outletData.shows.add(reviewFile.showId);

      // Check 1: Is this outlet in the registry?
      const registryCanonical = registryAliasMap[reviewOutletId.toLowerCase()];

      // Check 2: Does display name match registry?
      if (registryCanonical && reviewOutlet) {
        const registryDisplayName = registry.outlets[registryCanonical]?.displayName;
        if (registryDisplayName && reviewOutlet !== registryDisplayName) {
          findings.displayNameMismatches.push({
            file: reviewFile.fullPath,
            showId: reviewFile.showId,
            outletId: reviewOutletId,
            currentDisplayName: reviewOutlet,
            expectedDisplayName: registryDisplayName,
            canonicalId: registryCanonical
          });
        }
      }

      // Check 3: Should outletId be normalized to different canonical form?
      if (registryCanonical && reviewOutletId !== registryCanonical) {
        findings.needsNormalization.push({
          file: reviewFile.fullPath,
          showId: reviewFile.showId,
          currentOutletId: reviewOutletId,
          canonicalId: registryCanonical,
          displayName: reviewOutlet
        });
      }

      // Check 4: Does normalization module agree with registry?
      if (normalization) {
        const normCanonical = normalization.normalizeOutlet(reviewOutletId);
        if (registryCanonical && normCanonical !== registryCanonical) {
          findings.registryNormalizationConflicts.push({
            outletId: reviewOutletId,
            registryCanonical,
            normalizationCanonical: normCanonical,
            file: reviewFile.fullPath
          });
        }
      }

    } catch (e) {
      if (!JSON_OUTPUT) {
        console.error(`Error processing ${reviewFile.fullPath}: ${e.message}`);
      }
    }
  }

  // Find outlets missing from registry (deduped)
  // Also check normalization module — if normalizeOutlet() resolves to a known
  // canonical outlet, it's not truly missing (just a denormalized variant)
  const missingOutlets = new Map();
  for (const [outletId, data] of outletsInReviews) {
    const registryCanonical = registryAliasMap[outletId.toLowerCase()];
    if (!registryCanonical) {
      // Never suggest a scraping-artifact/sentinel outletId (e.g. "unknown")
      // for registration — task #1783: an "unknown" registry entry hijacked
      // every Unknown-prefixed fallback outlet via normalizeOutlet's
      // concatenated outlet-critic prefix match.
      if (normalization && normalization.isJunkOutlet && normalization.isJunkOutlet(outletId)) {
        // Logged (not silent) — isJunkOutlet's structural heuristics (long
        // slug, many hyphens, sentence-fragment patterns) are heuristic, not
        // exact, so a genuinely-missing legit outlet that happens to match
        // must leave a trace an operator can investigate, matching
        // updateRegistry()'s skippedJunk logging below.
        findings.skippedJunkOutlets.push({ outletId, count: data.count });
        continue;
      }
      // Check if the normalization module can resolve this to a known outlet
      let resolvedByNorm = false;
      if (normalization) {
        const normCanonical = normalization.normalizeOutlet(outletId);
        if (normCanonical !== outletId && registry.outlets[normCanonical]) {
          resolvedByNorm = true;
        }
      }
      if (!resolvedByNorm && !missingOutlets.has(outletId)) {
        missingOutlets.set(outletId, {
          outletId,
          count: data.count,
          shows: Array.from(data.shows),
          exampleFile: data.files[0],
          displayNames: [...new Set(data.displayNames)], // Unique display names
          urls: data.urls,
          earliestSeenAt: data.hasUndatedFile ? null : (data.earliestSeenAt || null), // undated file => never deferred
        });
      }
    }
  }
  findings.missingFromRegistry = Array.from(missingOutlets.values())
    .sort((a, b) => b.count - a.count);

  // Find unused outlets in registry (in registry but not in reviews)
  const registryOutletIds = Object.keys(registry.outlets);
  const reviewOutletIdsLower = new Set(
    Array.from(outletsInReviews.keys()).map(id => id.toLowerCase())
  );

  for (const registryId of registryOutletIds) {
    // Check if any alias is used in reviews
    const aliases = registry.outlets[registryId].aliases || [registryId];
    const isUsed = aliases.some(alias => reviewOutletIdsLower.has(alias.toLowerCase()));

    if (!isUsed) {
      findings.unusedInRegistry.push({
        outletId: registryId,
        displayName: registry.outlets[registryId].displayName,
        tier: registry.outlets[registryId].tier
      });
    }
  }

  // Dedupe display name mismatches (report unique combinations)
  const uniqueDisplayMismatches = new Map();
  for (const mismatch of findings.displayNameMismatches) {
    const key = `${mismatch.outletId}|${mismatch.currentDisplayName}|${mismatch.expectedDisplayName}`;
    if (!uniqueDisplayMismatches.has(key)) {
      uniqueDisplayMismatches.set(key, { ...mismatch, files: [] });
    }
    uniqueDisplayMismatches.get(key).files.push(mismatch.file);
    delete uniqueDisplayMismatches.get(key).file;
  }
  findings.displayNameMismatches = Array.from(uniqueDisplayMismatches.values());

  // Dedupe normalization needs
  const uniqueNormalization = new Map();
  for (const norm of findings.needsNormalization) {
    const key = `${norm.currentOutletId}|${norm.canonicalId}`;
    if (!uniqueNormalization.has(key)) {
      uniqueNormalization.set(key, { ...norm, files: [], count: 0 });
    }
    uniqueNormalization.get(key).files.push(norm.file);
    uniqueNormalization.get(key).count++;
    delete uniqueNormalization.get(key).file;
  }
  findings.needsNormalization = Array.from(uniqueNormalization.values())
    .sort((a, b) => b.count - a.count);

  // Dedupe registry/normalization conflicts
  const uniqueConflicts = new Map();
  for (const conflict of findings.registryNormalizationConflicts) {
    const key = `${conflict.outletId}|${conflict.registryCanonical}|${conflict.normalizationCanonical}`;
    if (!uniqueConflicts.has(key)) {
      uniqueConflicts.set(key, { ...conflict, files: [], count: 0 });
    }
    uniqueConflicts.get(key).files.push(conflict.file);
    uniqueConflicts.get(key).count++;
    delete uniqueConflicts.get(key).file;
  }
  findings.registryNormalizationConflicts = Array.from(uniqueConflicts.values());

  // Generate suggested additions for missing outlets
  const suggestedAdditions = findings.missingFromRegistry.map(missing =>
    suggestRegistryEntry(missing.outletId, missing.displayNames, missing.count, missing.urls)
  );

  // Calculate summary stats
  const totalOutletsInReviews = outletsInReviews.size;
  const inRegistry = totalOutletsInReviews - findings.missingFromRegistry.length;

  return {
    findings,
    suggestedAdditions,
    totalReviewFiles: reviewFiles.length,
    totalOutletsInReviews,
    inRegistry,
    registrySize: registryOutletIds.length
  };
}

// Print console summary report
function printReport(auditResult) {
  const { findings, suggestedAdditions, totalReviewFiles, totalOutletsInReviews, inRegistry, registrySize } = auditResult;

  console.log('Outlet Registry Audit');
  console.log('=====================\n');

  console.log('Scanning review-texts...');
  console.log(`  Found ${totalOutletsInReviews} unique outlets across ${totalReviewFiles} files\n`);

  console.log('Registry Coverage:');
  console.log(`  In registry: ${inRegistry} outlets`);
  console.log(`  Missing: ${findings.missingFromRegistry.length} outlets`);
  // BRO-3034 #7: a local result is only as fresh as the local corpus. CI
  // checks the corpus out at origin, so this only speaks up off CI.
  if (!process.env.GITHUB_ACTIONS) {
    const { reviewTextsFreshness } = require('./lib/data-freshness.js');
    // Network-free by default, so only a KNOWN lag warns; --check-corpus-freshness
    // fetches first and then also warns when currency cannot be confirmed.
    const checkFresh = process.argv.includes('--check-corpus-freshness');
    const fresh = reviewTextsFreshness({ dir: REVIEW_TEXTS_DIR, fetch: checkFresh });
    if (fresh.behindCount > 0 || (checkFresh && !fresh.trustworthy)) {
      console.log(`  ⚠️  LOCAL RESULT, CORPUS NOT CONFIRMED CURRENT: ${fresh.message}${fresh.remedy ? ` Fix: ${fresh.remedy}` : ''}`);
    }
  }
  console.log(`  Unused in registry: ${findings.unusedInRegistry.length} outlets`);
  if (findings.skippedJunkOutlets.length > 0) {
    console.log(`  Skipped as junk (never suggested): ${findings.skippedJunkOutlets.length} outlets`);
  }
  if (findings.quarantinedDuplicatesSkipped > 0) {
    console.log(`  Skipped as write-guard duplicates of an existing canonical file: ${findings.quarantinedDuplicatesSkipped} files`);
  }
  if (findings.pendingUnscoredExcluded && findings.pendingUnscoredExcluded.total > 0) {
    const { total, stale } = findings.pendingUnscoredExcluded;
    console.log(`  Unscored files (never included by the rebuild — excluded, branch 6): ${total} — ${stale.length} on UNREGISTERED outlets waiting > ${PENDING_UNSCORED_STALE_DAYS} days${stale.length ? ' (advisory: those outlets stay unaudited until the file scores or is rejected)' : ''}`);
    for (const s of stale.slice(0, 10)) console.log(`    · ${s.outletId} — ${s.file}`);
    if (stale.length > 10) console.log(`    … and ${stale.length - 10} more`);
  }
  console.log('');

  // Missing from registry
  if (findings.missingFromRegistry.length > 0) {
    console.log('Missing Outlets:');
    for (const missing of findings.missingFromRegistry.slice(0, 20)) {
      console.log(`  ${missing.outletId} (${missing.count} reviews in ${missing.shows.length} shows)`);
    }
    if (findings.missingFromRegistry.length > 20) {
      console.log(`  ... and ${findings.missingFromRegistry.length - 20} more`);
    }
    console.log('');
  }

  // Skipped as junk — never suggested (task #1783 logging-asymmetry fix):
  // isJunkOutlet's heuristics can false-positive on a genuinely-missing
  // outlet, so this must leave a visible trace, same as updateRegistry()'s
  // skippedJunk log.
  if (findings.skippedJunkOutlets.length > 0) {
    console.log('Skipped as junk (never suggested for registration):');
    for (const skipped of findings.skippedJunkOutlets.slice(0, 20)) {
      console.log(`  ${skipped.outletId} (${skipped.count} reviews) — matches isJunkOutlet()`);
    }
    if (findings.skippedJunkOutlets.length > 20) {
      console.log(`  ... and ${findings.skippedJunkOutlets.length - 20} more`);
    }
    console.log('');
  }

  // Display name mismatches (brief)
  if (findings.displayNameMismatches.length > 0) {
    console.log(`Display name mismatches: ${findings.displayNameMismatches.length} unique`);
  }

  // Normalization needs (brief)
  if (findings.needsNormalization.length > 0) {
    console.log(`Needs normalization: ${findings.needsNormalization.length} unique outletIds`);
  }

  // Conflicts (brief)
  if (findings.registryNormalizationConflicts.length > 0) {
    console.log(`Registry/normalization conflicts: ${findings.registryNormalizationConflicts.length}`);
  }

  console.log('\nRun with --json for full details');
  console.log('Run with --update to add missing outlets to registry');
  console.log('Run with --fix to fix display name and normalization issues');

  return findings.missingFromRegistry.length > 0;
}

// Generate full JSON output
function generateJsonOutput(auditResult) {
  const { findings, suggestedAdditions, totalReviewFiles, totalOutletsInReviews, inRegistry } = auditResult;

  // BRO-2776: --strict can exit 1 on cvStyle, so the machine-readable payload
  // and the committed data/audit/outlet-registry-gaps.json must carry the
  // reason. Without this a red build ships a JSON document with zero findings
  // (code-review 2026-09-05).
  let cvStyleReport = { invalid: [], armedCount: 0 };
  // Same reasoning for starScale/multiAuthor: --strict can now exit 1 on these,
  // so a red build must not ship a findings-free JSON document.
  let registryFieldsReport = [];
  try {
    const reg = loadRegistry();
    cvStyleReport = { invalid: findInvalidCvStyles(reg), armedCount: countArmedCvStyles(reg) };
    registryFieldsReport = collectFieldShapeErrors(reg);
  } catch { /* registry unreadable is already fatal in loadRegistry() */ }

  // Transform missingFromRegistry to match spec format
  const missingOutlets = findings.missingFromRegistry.map(m => ({
    outletId: m.outletId,
    count: m.count,
    shows: m.shows,
    exampleFile: m.exampleFile
  }));

  // Transform unusedInRegistry to match spec format
  const unusedInRegistry = findings.unusedInRegistry.map(u => ({
    outletId: u.outletId,
    displayName: u.displayName
  }));

  return {
    cvStyle: cvStyleReport,
    invalidRegistryFields: registryFieldsReport,
    generatedAt: new Date().toISOString(),
    summary: {
      totalOutletsInReviews,
      inRegistry,
      missing: findings.missingFromRegistry.length,
      unused: findings.unusedInRegistry.length
    },
    missingOutlets,
    unusedInRegistry,
    suggestedAdditions,
    // Include additional detail sections
    displayNameMismatches: findings.displayNameMismatches,
    needsNormalization: findings.needsNormalization,
    registryNormalizationConflicts: findings.registryNormalizationConflicts,
    junkEntriesInRegistry: findings.junkEntriesInRegistry,
    skippedJunkOutlets: findings.skippedJunkOutlets
  };
}

// Apply fixes to review files
function applyFixes(auditResult, dryRun = false) {
  const { findings } = auditResult;

  if (!JSON_OUTPUT) {
    console.log(`\n=== ${dryRun ? 'DRY RUN - ' : ''}APPLYING FIXES ===\n`);
  }

  const registry = loadRegistry();
  let fixedCount = 0;
  let errorCount = 0;

  // Fix display name mismatches
  if (!JSON_OUTPUT) console.log('Fixing display name mismatches...');
  for (const mismatch of findings.displayNameMismatches) {
    const files = mismatch.files || [mismatch.file];
    for (const filePath of files) {
      try {
        if (dryRun) {
          if (!JSON_OUTPUT) {
            console.log(`  Would fix: ${path.basename(filePath)}`);
            console.log(`    outlet: "${mismatch.currentDisplayName}" -> "${mismatch.expectedDisplayName}"`);
          }
        } else {
          const review = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          review.outlet = mismatch.expectedDisplayName;
          fs.writeFileSync(filePath, JSON.stringify(review, null, 2));
          if (!JSON_OUTPUT) console.log(`  Fixed: ${path.basename(filePath)}`);
        }
        fixedCount++;
      } catch (e) {
        if (!JSON_OUTPUT) console.error(`  Error fixing ${filePath}: ${e.message}`);
        errorCount++;
      }
    }
  }

  // Fix normalization (update outletId to canonical form)
  if (!JSON_OUTPUT) console.log('\nFixing outletId normalization...');
  for (const norm of findings.needsNormalization) {
    const files = norm.files || [norm.file];
    for (const filePath of files) {
      try {
        if (dryRun) {
          if (!JSON_OUTPUT) {
            console.log(`  Would fix: ${path.basename(filePath)}`);
            console.log(`    outletId: "${norm.currentOutletId}" -> "${norm.canonicalId}"`);
          }
        } else {
          const review = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          review.outletId = norm.canonicalId;
          // Also fix display name if registry has it
          if (registry.outlets[norm.canonicalId]) {
            review.outlet = registry.outlets[norm.canonicalId].displayName;
          }
          fs.writeFileSync(filePath, JSON.stringify(review, null, 2));
          if (!JSON_OUTPUT) console.log(`  Fixed: ${path.basename(filePath)}`);
        }
        fixedCount++;
      } catch (e) {
        if (!JSON_OUTPUT) console.error(`  Error fixing ${filePath}: ${e.message}`);
        errorCount++;
      }
    }
  }

  if (!JSON_OUTPUT) {
    console.log(`\n${dryRun ? 'Would fix' : 'Fixed'}: ${fixedCount} files`);
    if (errorCount > 0) {
      console.log(`Errors: ${errorCount}`);
    }
  }

  return fixedCount;
}

// Prompt for confirmation
function askConfirmation(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
}

// Check if an outlet ID is a slugified variant of an existing canonical outlet.
// This prevents adding bogus entries like "new-york-times" when "nytimes" already exists.
function wouldShadowCanonical(outletId, registry) {
  const normalization = loadNormalization();
  if (!normalization || !normalization.OUTLET_ALIASES) return null;

  const lower = outletId.toLowerCase();
  const withoutThe = lower.replace(/^the-/, '');

  // Check if this ID appears as an alias of any canonical outlet
  for (const [canonical, aliases] of Object.entries(normalization.OUTLET_ALIASES)) {
    // Skip if this IS the canonical outlet (shouldn't happen, but be safe)
    if (lower === canonical) continue;
    for (const alias of aliases) {
      const aliasSlug = alias.replace(/\s+/g, '-').toLowerCase();
      if (lower === alias || lower === aliasSlug || withoutThe === alias || withoutThe === aliasSlug) {
        return canonical;
      }
    }
  }

  // Also check if this ID is a prefix match for a known canonical outlet
  // e.g., "chicago-sun-times-catey-sullivan" starts with "chicago-sun-times"
  for (const [canonical, aliases] of Object.entries(normalization.OUTLET_ALIASES)) {
    for (const alias of aliases) {
      const aliasSlug = alias.replace(/\s+/g, '-').toLowerCase();
      if (aliasSlug.length > 5 && lower.startsWith(aliasSlug + '-') && lower.length > aliasSlug.length + 3) {
        return canonical;
      }
    }
  }

  // Check against existing registry entries' display names (slugified)
  for (const [existingId, data] of Object.entries(registry.outlets)) {
    if (lower === existingId) continue;
    const displaySlug = (data.displayName || '').replace(/\s+/g, '-').toLowerCase();
    if (displaySlug && (lower === displaySlug || withoutThe === displaySlug)) {
      return existingId;
    }
  }

  return null;
}

// Add missing outlets to registry
async function updateRegistry(auditResult, dryRun = false) {
  const { suggestedAdditions, findings } = auditResult;

  if (findings.missingFromRegistry.length === 0) {
    console.log('\nNo missing outlets to add to registry.');
    return;
  }

  // Filter out entries that would shadow existing canonical outlets
  const registry = loadRegistry();
  const normalization = loadNormalization();
  const { wouldCauseDomainCollision } = require('./lib/outlet-registry-domain-collisions');
  // Same register-or-stage rule as the rebuild's auto-register pass
  // (BRO-4370 / BRO-4401): never write a domain:null row from here either.
  const { decideOutletAutoRegistration, criticNameSlugs, deriveOutletDisplayName, resolveMastheadName } = require('./lib/outlet-auto-register');
  const criticSlugs = criticNameSlugs(
    normalization && typeof normalization.loadCriticRegistry === 'function' ? normalization.loadCriticRegistry() : null,
  );
  const safeAdditions = [];
  const skippedShadows = [];
  const skippedJunk = [];
  const skippedStaged = [];

  for (const entry of suggestedAdditions) {
    // Defense-in-depth (task #1783): the missingFromRegistry scan already
    // excludes junk/sentinel outletIds like "unknown", but never write one
    // here either — a poisoned "unknown" entry hijacks every Unknown-prefixed
    // outlet via normalizeOutlet's concatenated outlet-critic prefix match.
    if (normalization && normalization.isJunkOutlet && normalization.isJunkOutlet(entry.outletId)) {
      skippedJunk.push(entry.outletId);
      continue;
    }
    const shadowsCanonical = wouldShadowCanonical(entry.outletId, registry);
    if (shadowsCanonical) {
      skippedShadows.push({ outletId: entry.outletId, canonical: shadowsCanonical });
      continue;
    }
    // A domain hint majority-voted from this outlet's own URLs can still
    // collide with an already-registered outlet — e.g. a venue-disambiguated
    // "the-times-barbican" shares thetimes.co.uk with "times-uk" (task
    // #1776, rebuild-all-reviews.js's AUTO-REGISTER block hit the same bug).
    // Such an entry — like a hint-less one or a critic-name id — is REFUSED
    // rather than written with domain:null (BRO-4370); check against the
    // registry AS IT WILL BE after earlier entries in this same batch are
    // added, so two colliding new outlets in one run don't both claim it.
    // BRO-5336 / BRO-5732: a run-together id has no word breaks to recover
    // ("hackneycitizen" -> "Hackneycitizen"); take the outlet's own
    // og:site_name / <title> when it spells the id or domain, and fail
    // closed (refuse the row) when none does, instead of storing the slug.
    const slugFallback = deriveOutletDisplayName({ outletId: entry.outletId });
    let displayName = entry.displayName;
    let nameUnresolved = slugFallback.inferred && entry.displayName === slugFallback.displayName;
    if (nameUnresolved && entry.domain) {
      const { fetchPage } = require('./lib/scraper');
      const masthead = await resolveMastheadName({ outletId: entry.outletId, domain: entry.domain, fetchPage });
      if (masthead.displayName) { displayName = masthead.displayName; nameUnresolved = false; }
    }
    const decision = decideOutletAutoRegistration({
      outletId: entry.outletId,
      domainHint: entry.domain || null,
      domainCollides: !!entry.domain && wouldCauseDomainCollision(registry.outlets, entry.outletId, entry.domain),
      criticSlugs,
      displayNameInferred: nameUnresolved,
    });
    if (decision.action === 'stage') {
      skippedStaged.push({ outletId: entry.outletId, reason: decision.reason });
      continue;
    }
    const safeEntry = { ...entry, displayName, domain: decision.domain };
    registry.outlets[entry.outletId] = safeEntry;
    safeAdditions.push(safeEntry);
  }

  if (skippedJunk.length > 0) {
    console.log('\n=== SKIPPED (junk/sentinel outletId, never registered) ===\n');
    for (const outletId of skippedJunk) {
      console.log(`  ✗ "${outletId}" → refused, matches isJunkOutlet()`);
    }
  }

  if (skippedShadows.length > 0) {
    console.log('\n=== SKIPPED (shadow existing canonical outlets) ===\n');
    for (const { outletId, canonical } of skippedShadows) {
      console.log(`  ✗ "${outletId}" → already covered by canonical "${canonical}"`);
    }
  }

  if (skippedStaged.length > 0) {
    console.log('\n=== REFUSED (no resolvable domain / critic name / domain collision — BRO-4370) ===\n');
    for (const { outletId, reason } of skippedStaged) {
      console.log(`  ✗ "${outletId}" → not registered (${reason}); add it by hand with a real domain, or merge it`);
    }
  }

  if (safeAdditions.length === 0) {
    console.log('\nNo new outlets to add (all were variants of existing canonical outlets).');
    return;
  }

  console.log('\n=== SUGGESTED REGISTRY ADDITIONS ===\n');
  for (const entry of safeAdditions) {
    console.log(`  ${entry.outletId}:`);
    console.log(`    displayName: "${entry.displayName}"`);
    console.log(`    tier: ${entry.tier}`);
    console.log(`    aliases: ${JSON.stringify(entry.aliases)}`);
    console.log(`    domain: ${entry.domain ? `"${entry.domain}"` : 'null (no usable host in this outlet\'s review URLs — SERP discovery will skip it, task #766)'}`);
    console.log('');
  }

  if (dryRun) {
    console.log(`\nWould add ${safeAdditions.length} outlet(s) to registry (--dry-run, no write).`);
    return;
  }

  if (!AUTO_MODE) {
    const confirmed = await askConfirmation(
      `Add ${safeAdditions.length} outlets to registry? (y/n): `
    );
    if (!confirmed) {
      console.log('Aborted.');
      return;
    }
  } else {
    console.log(`\nAuto-adding ${safeAdditions.length} outlets (--auto mode)...`);
  }

  for (const entry of safeAdditions) {
    registry.outlets[entry.outletId] = {
      displayName: entry.displayName,
      tier: entry.tier,
      aliases: entry.aliases,
      // Inferred from this outlet's own review URLs (task #766) — only null
      // when no review URL yielded a usable, non-blocked host.
      domain: entry.domain || null
    };
  }

  // Update lastUpdated in _meta
  if (registry._meta) {
    registry._meta.lastUpdated = new Date().toISOString();
  }

  // Write back
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2));
  console.log(`\nAdded ${safeAdditions.length} outlets to ${REGISTRY_PATH}`);
}

// Save audit results to file
function saveAuditResults(jsonOutput) {
  // Ensure audit directory exists
  const auditDir = path.dirname(AUDIT_OUTPUT_PATH);
  if (!fs.existsSync(auditDir)) {
    fs.mkdirSync(auditDir, { recursive: true });
  }

  fs.writeFileSync(AUDIT_OUTPUT_PATH, JSON.stringify(jsonOutput, null, 2));
  if (!JSON_OUTPUT) {
    console.log(`\nAudit results saved to: ${AUDIT_OUTPUT_PATH}`);
  }
}

// Main
async function main() {
  try {
    // Field shapes FIRST, before the corpus guard below can exit.
    //
    // This check needs only data/outlet-registry.json — not data/review-texts.
    // The corpus guard exits 1 whenever the private review-texts checkout is
    // missing or empty, which is precisely the "an earlier step failed" case
    // the `if: always()` on this step in test.yml exists to survive. Leaving
    // the field-shape sweep below that guard meant a missing corpus silently
    // took the registry diagnosis with it — the same shape of bug as the
    // skipped step it was added to fix, one level down (code-review
    // 2026-09-06).
    //
    // It reports and lets execution continue, so the corpus guard and the
    // missing-outlet diagnostics still run and an operator sees every reason
    // in one pass; the exit code is decided once, in the --strict block below.
    const earlyFieldErrors = collectFieldShapeErrors(loadRegistry());
    if (earlyFieldErrors.length > 0 && !JSON_OUTPUT) {
      console.log(`\n⚠️  Invalid starScale/multiAuthor field(s) in data/outlet-registry.json:`);
      for (const e of earlyFieldErrors) console.log(`  ${e}`);
    }

    const auditResult = auditOutletRegistry();

    // FAIL LOUD on an empty corpus (task #1666, same pattern as
    // audit-review-contamination.js's GATE check) — a missing/empty
    // data/review-texts checkout scans 0 files, leaving missingFromRegistry
    // empty and both --strict and --update-baseline would otherwise report a
    // vacuous "0 missing outlets" instead of failing closed.
    try {
      assertCorpusScanned(auditResult.totalReviewFiles, { gate: STRICT || UPDATE_BASELINE });
    } catch (e) {
      if (!(e instanceof CorpusNotScannedError)) throw e;
      console.error(`\n❌ ${e.message}`);
      process.exit(1);
    }

    // --update-baseline: regenerate the baseline from the current scan and exit,
    // bypassing --fix/--update/report output (mirrors audit-broadway-category-predicate.js).
    if (UPDATE_BASELINE) {
      const baseline = {
        generatedAt: new Date().toISOString().slice(0, 10),
        outletIds: auditResult.findings.missingFromRegistry.map(m => m.outletId).sort(),
      };
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
      console.log(`✅ Baseline updated: ${baseline.outletIds.length} known missing outlet(s) (${BASELINE_PATH})`);

      const junkBaseline = {
        generatedAt: new Date().toISOString().slice(0, 10),
        outletIds: auditResult.findings.junkEntriesInRegistry.map(j => j.outletId).sort(),
      };
      fs.writeFileSync(JUNK_BASELINE_PATH, JSON.stringify(junkBaseline, null, 2) + '\n');
      console.log(`✅ Junk baseline updated: ${junkBaseline.outletIds.length} known sentinel outletId(s) (${JUNK_BASELINE_PATH})`);
      process.exit(0);
    }

    const jsonOutput = relativizeRepoPaths(generateJsonOutput(auditResult), REPO_ROOT);

    if (JSON_OUTPUT) {
      // Output JSON to stdout
      console.log(JSON.stringify(jsonOutput, null, 2));
    } else {
      // Print console summary
      printReport(auditResult);
    }

    // Report mode only: --strict is CI's read-only gate (BRO-2747).
    if (shouldSaveAuditResults({ strict: STRICT, reportOnly: REPORT_ONLY })) saveAuditResults(jsonOutput);

    // Handle --fix or --dry-run
    if (FIX_MODE || DRY_RUN) {
      applyFixes(auditResult, DRY_RUN);
    }

    // Handle --update
    if (UPDATE_MODE) {
      await updateRegistry(auditResult, DRY_RUN);
    }

    const baselineSet = baselineKeySet(loadBaseline().outletIds);
    const stagedSet = loadStagedOutletIds(path.join(__dirname, '..'));
    const stagedViolators = computeNewViolators(auditResult.findings.missingFromRegistry, baselineSet)
      .filter((m) => stagedSet.has(m.outletId));
    const { awaitingRebuild, actionable: newViolators } = partitionAwaitingRebuild(
      computeNewViolators(auditResult.findings.missingFromRegistry, baselineSet).filter((m) => !stagedSet.has(m.outletId)),
      lastRebuildMs(),
      { nowMs: Date.now(), graceMs: BASELINE_MAINTENANCE_GRACE_MS },
    );

    if (auditResult.findings.missingFromRegistry.length > 0 && !JSON_OUTPUT && !UPDATE_MODE) {
      console.log('\n!!! Outlets missing from registry - add them to data/outlet-registry.json !!!');
      console.log(`    (${auditResult.findings.missingFromRegistry.length - newViolators.length - stagedViolators.length - awaitingRebuild.length} baselined, ${stagedViolators.length} staged by the rebuild, ${awaitingRebuild.length} awaiting first rebuild / daily baseline run, ${newViolators.length} new)`);
      if (stagedViolators.length > 0) {
        console.log(`\n⏸  Staged by the rebuild (refused a domainless / critic-name / colliding registration — resolve in ${OUTLET_STAGING_PATH}):`);
        for (const v of stagedViolators) console.log(`  ${v.outletId} (${v.count} reviews)`);
      }
      if (awaitingRebuild.length > 0) {
        console.log('\n⏳ First seen after the last rebuild (data/reviews.json _meta.lastUpdated) — the next rebuild registers or stages them; not counted as new:');
        for (const v of awaitingRebuild) console.log(`  ${v.outletId} (${v.count} reviews, first seen ${v.earliestSeenAt})`);
      }
    }

    const junkBaselineSet = baselineKeySet(loadJunkBaseline().outletIds);
    const newJunkViolators = computeNewViolators(auditResult.findings.junkEntriesInRegistry, junkBaselineSet);

    if (auditResult.findings.junkEntriesInRegistry.length > 0 && !JSON_OUTPUT) {
      console.log(`\n⚠️  Sentinel/reserved-word entries already IN the registry:`);
      for (const j of auditResult.findings.junkEntriesInRegistry) {
        const tag = junkBaselineSet.has(j.outletId) ? '(baselined)' : '(NEW)';
        console.log(j.matchedOn === 'id'
          ? `  "${j.outletId}" ${tag} — the id itself matches a reserved word`
          : `  "${j.outletId}" ${tag} — alias "${j.alias}" matches a reserved word`);
      }
      console.log(`  A NEW entry must be deleted from data/outlet-registry.json — do not rename or merge.`);
    }

    // BRO-2776: validate cvStyle at WRITE time, in BOTH directions.
    //
    // Direction 1 (invalid value): getCvStyle() falls back to 'standard' for
    // anything outside the canonical vocabulary, so a typo leaves
    // shouldDeferCvWrongShow() disarmed while looking configured.
    //
    // Direction 2 (vanished keys) is the one that actually bit. cvStyle was
    // populated once (cbf7e97c5c) and a CLEAN 3-way merge (4014d52077) dropped
    // every key, making the S3 defer-gate a silent no-op on production main —
    // see cloud-memory/feedback_silent_merge_loss_on_reformat.md. A validity
    // check can never catch that: vanished keys read as "absent", and absent is
    // never invalid. Only a positive count does.
    //
    // The positive check WAS advisory while 0 outlets were armed. The 6 keys
    // were restored on 2026-09-05 (nytimes, vulture, newyorker, washpost, nysr,
    // new-york-sun) and it is now a HARD --strict failure, as promised. A drop
    // back to zero silently kills the defer-gate at 8 call sites in
    // rebuild-all-reviews.js, which is exactly what merge 4014d52077 did on
    // 2026-05-16 with nobody noticing.
    const cvRegistry = loadRegistry();
    const badCvStyles = findInvalidCvStyles(cvRegistry);
    const armedCvStyles = countArmedCvStyles(cvRegistry);
    const badRegistryFields = collectFieldShapeErrors(cvRegistry);
    if (!JSON_OUTPUT) {
      if (badCvStyles.length > 0) {
        console.log(`\n⚠️  Invalid cvStyle value(s) in data/outlet-registry.json:`);
        for (const b of badCvStyles) {
          console.log(`  "${b.outletId}" has cvStyle ${JSON.stringify(b.cvStyle)}`);
        }
        console.log(
          `  Valid values: ${CV_STYLES.join(', ')}. An invalid value leaves ` +
            `shouldDeferCvWrongShow() disarmed for that outlet (BRO-2776).`
        );
      }
      if (armedCvStyles === 0) {
        console.log(
          `\n⚠️  cvStyle DISARMED: 0 outlets carry 'long-biographical', so ` +
            `shouldDeferCvWrongShow() cannot fire for any review (BRO-2776). ` +
            `This is how the 2026-05-16 silent merge loss presented.`
        );
      }
      if (badRegistryFields.length > 0) {
        // The list itself is printed early in main(), above the corpus guard,
        // so a missing review-texts checkout cannot swallow it. Only the
        // explanatory footer belongs here, next to the other --strict reasons —
        // but it needs its own header and a back-reference, or it reads as a
        // stray indented paragraph about "these" with no antecedent, hundreds
        // of lines after the actual list (code-review 2026-09-06).
        console.log(`\n⚠️  ${badRegistryFields.length} invalid starScale/multiAuthor field(s) — listed at the TOP of this report:`);
        console.log(
          `  validate-data.js fails on these too, at an EARLIER step of the same ` +
            `Data Validation job. Until 2026-09-06 registering an outlet with an ` +
            `invalid field passed HERE and broke the build THERE — and this step, ` +
            `then lacking an if:, was skipped by that earlier failure, so the run ` +
            `reported nothing about the registry (arbuturian/starScale:null).`
        );
      }
    }

    if (STRICT) {
      // Collect every reason first, then exit ONCE — exiting on cvStyle before
      // printing the missing-outlet/junk diagnostics would hide problems the
      // operator could have fixed in the same pass (code-review 2026-09-05).
      // armedCvStyles === 0 is now a HARD failure, as the comment above always
      // said it should become "in the same change that restores them". The keys
      // are restored (BRO-2776: nytimes, vulture, newyorker, washpost, nysr,
      // new-york-sun, recovered verbatim from cbf7e97c5c), so the advisory has
      // nothing left to be lenient about.
      //
      // This is the only check that can catch the failure that actually
      // happened. cvStyle was populated once and a CLEAN 3-way merge dropped
      // every key; vanished keys read as "absent", and absent is never
      // "invalid", so findInvalidCvStyles() stays silent through the exact
      // regression it looks like it guards. Only a positive count sees it.
      const strictFail = badCvStyles.length > 0
        || armedCvStyles === 0
        || badRegistryFields.length > 0
        || newViolators.length > 0
        || newJunkViolators.length > 0;
      if (newViolators.length > 0 || newJunkViolators.length > 0) {
        if (!JSON_OUTPUT) {
          if (newViolators.length > 0) {
            console.log(`\n⚠️  NEW outlet(s) missing from registry, not in the baseline (${BASELINE_PATH}):`);
            for (const v of newViolators) console.log(`  ${v.outletId} (${v.count} reviews)`);
            console.log(`\nAdd them to data/outlet-registry.json, or if this is deliberate progress, refresh the baseline:`);
            console.log(`  node scripts/audit-outlet-registry.js --update-baseline`);
          }
          if (newJunkViolators.length > 0) {
            console.log(`\n⚠️  NEW sentinel/reserved-word outletId(s) in the registry, not in the junk baseline (${JUNK_BASELINE_PATH}):`);
            for (const v of newJunkViolators) console.log(`  "${v.outletId}"`);
            console.log(`  Delete these from data/outlet-registry.json (task #1783 class of bug) — do not rename or merge.`);
          }
        }
      }
      process.exit(strictFail ? 1 : 0);
    }

    process.exit(0); // advisory-first: default mode never fails the build

  } catch (e) {
    if (JSON_OUTPUT) {
      console.error(JSON.stringify({ error: e.message }));
    } else {
      console.error(`Fatal error: ${e.message}`);
      console.error(e.stack);
    }
    process.exit(1);
  }
}

main();
