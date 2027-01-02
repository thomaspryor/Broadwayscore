#!/usr/bin/env node
// venue-write-guard-ok: reads show.venue only to pass it to the reprint matcher, never writes a venue (BRO-5489)
/**
 * audit-show-review-gap.js
 *
 * Show-centric review gap audit. For each open show in the opening-night
 * window, find its Playbill Verdict + BWW Review Roundup aggregator
 * articles, extract the outlet review URLs those articles list, and diff
 * against what we have in data/review-texts/{showId}/ + reviews.json.
 *
 * Why this exists:
 *   The opening-night poller/gather already finds reviews via SERP +
 *   outlet RSS + dedicated aggregator scrapers, but its discovery is
 *   per-outlet and per-URL-pattern. Aggregator articles are the canonical
 *   "here are the reviews for THIS show" lists curated by Playbill/BWW
 *   editors — using them as a gap reference catches the long tail of
 *   reviews from blogs/niche outlets that aren't in our outlet-registry.
 *
 *   Surfaced concrete gaps 2026-05-27 (Notion 36d637c5-416f-81d4):
 *     - Animal Wisdom: 9 reviews on Playbill Verdict, 3 in reviews.json
 *     - The Maids: 6 listed, 5 ours (NYT URL discovered but mis-routed)
 *     - Heated Rivalry: 4 listed, 3 ours
 *
 * Modes:
 *   --show=ID[,ID...]     one show, or a comma-separated list (audited in the order given)
 *   --window=14           every open show opened within N days (default 21)
 *   --fail-on-gap         exit 1 when any in-window show has missing URLs
 *   --dispatch-gather     gh workflow run gather-reviews.yml for each show
 *                         that has a gap > 0 (rate-limited at 1 dispatch/show)
 *   --ingest-missing      run scripts/ingest-review-from-url.js directly for
 *                         each missing aggregator URL whose outlet is in the
 *                         registry. Targets the specific URL rather than re-
 *                         running gather's SERP+RSS discovery (which already
 *                         failed). Cap of 5 URLs/show via --ingest-cap=N.
 *   --ingest-cap=N        per-show ingest cap (default 5)
 *   --dry-run             don't write audit file
 *   --verbose             log per-show details to stdout
 *
 * Output: data/audit/show-review-gap.json
 *
 * Usage:
 *   node scripts/audit-show-review-gap.js --show=the-maids-off-broadway-2026
 *   node scripts/audit-show-review-gap.js --window=21 --dispatch-gather
 *   node scripts/audit-show-review-gap.js --window=21 --fail-on-gap   # CI
 */

'use strict';

// Labels every ingest-review-from-url.js run this script starts (BRO-6588).
process.env.INGEST_CALLER = process.env.INGEST_CALLER || 'audit-show-review-gap';
const fs = require('fs');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const path = require('path');
const { readCrossShowUrlRows } = require('./lib/cross-show-url-ledger'); // BRO-6910
const { trackedPendingFiles } = require('./lib/pending-coverage'); // BRO-7163 F11
const { withSpendShow } = require('./lib/provider-telemetry'); // BRO-8325: per-show spend attribution
const { isOpaqueArticleUrl, headlineAsUrl } = require('./lib/opaque-article-url'); // BRO-7163 F02
const { weUrlIsPriorRun } = require('./lib/we-prior-run'); // BRO-7163 F09
const { isAggregatorBlind, majorOutletCountFor } = require('./lib/aggregator-blind'); // BRO-6910
const cheerio = require('cheerio');
const { execSync, execFileSync } = require('child_process');

const { fetchPage, cleanup: scraperCleanup } = require('./lib/scraper');
const { serpQuery, calculateDateWindow, getShowInfo, isGenericShowTitle, hasDisambiguator, canDisambiguateGenericTitle } = require('./lib/url-discovery');
const { buildCensusPlan, isCensusPassComplete, shouldRunSerpCensus, censusCooldownHoursFor } = require('./lib/serp-review-census');
const { discoverHiddenReviews, hiddenQueryStatus } = require('./lib/census-hidden-discovery');
const { searchOutletSite, SITE_SEARCH_ENDPOINTS } = require('./lib/site-search-discovery');
const { resolveOutletFromUrl } = require('./lib/review-normalization');
const { showRecencyKey, NO_DATE_SENTINEL } = require('./lib/collection-priority');
const { parseShowFilter, selectShowsById } = require('./lib/gap-audit-show-filter');
const {
  provisionalOutletIdFromHost,
  sameOutletUrlVariant,
  platformOriginMirrorOf,
  _buildDomainMap,
  resolveUrlEditionOutletId,
} = require('./lib/outlet-canonicalize');
const { describeUnresolvedProvisionalOutlet } = require('./lib/aggregator-domains');
const { isIncludableForRebuild, explainExclusion, isRoundupUrl, canonicalizeUrlForDedup } = require('./lib/review-guards');
// BRO-4971: human vs automated exclusion split + re-verify marking for flaggedMisses.
const { classifyFlaggedMiss, shouldReverify, countAutomatedExcludedListed, makeHeldFileResolver, isCopyOfLiveReview, liveKeysFromReviews, isLiveItself } = require('./lib/flagged-miss-basis');
const { getSyndicationPrimaries } = require('./lib/syndication-pairs');
const { safeWriteReview, invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');
const { ingestFailureReason } = require('./lib/ingest-failure-reason');
const { clipRedacted } = require('./lib/pii-scan');
const { partitionUnextractable, updateZeroCharCounts } = require('./lib/gap-unextractable'); // BRO-4765
const { hasHelpFlag } = require('./lib/cli-help.js');

// Same incident class as scripts/autonomous-run.js / autonomous-probe.js /
// autonomous-merge.js (tasks #260/#264): this script spawns real `gh`
// subprocesses (workflow dispatch at dispatchGatherFor, repo-variable
// read/write in the self-proving auto-enable block) with no --help guard.
// USAGE / hasHelpFlag(argv) is checked as the FIRST line of main(), before
// loadShows() or anything else runs, so `--help` combined with a real action
// flag (--dispatch-gather, --ingest-missing) can never fall through.
const USAGE = `audit-show-review-gap.js — show-centric review gap audit vs Playbill Verdict / BWW Review Roundup.

Usage:
  node scripts/audit-show-review-gap.js --show=ID
  node scripts/audit-show-review-gap.js --window=21 --dispatch-gather
  node scripts/audit-show-review-gap.js --window=21 --fail-on-gap   # CI

Modes:
  --show=ID[,ID...]     one show, or a comma-separated list (audited in the order given)
  --window=14            every open show opened within N days (default 21)
  --fail-on-gap          exit 1 when any in-window show has missing URLs
  --dispatch-gather      gh workflow run gather-reviews.yml for each show
                         that has a gap > 0 (rate-limited at 1 dispatch/show)
  --ingest-missing       run scripts/ingest-review-from-url.js directly for
                         each missing aggregator URL whose outlet is in the
                         registry
  --ingest-cap=N         per-show ingest cap (default 5)
  --census-window=N      widen ONLY the SERP census eligibility window (task
                         #903 S5 one-off catch-up backfill; default is
                         inOpeningWindow's own 21 days regardless of --window)
  --checkpoint           process least-recently-audited shows first, skip
                         shows audited within a freshness window
  --include-closed       also audit closed shows (back-catalogue backfill)
  --time-budget-min=N    soft time budget for --checkpoint runs (default 20)
  --freshness-hours=N    checkpoint freshness window (default 12)
  --dry-run              don't write audit file
  --verbose              log per-show details to stdout
  --help, -h             print this usage and exit

Output: data/audit/show-review-gap.json`;
const {
  FLAGGED_RECOVERY_CAP,
  isEmptyBodyFile,
  isRecoverableFlaggedFile,
  hostFallbackVouchers,
  isRecoverableUncitedStub,
  STAR_SOURCE_BY_REFERENCE,
  starFallbackPatch,
  decideEmptyBodyRecovery,
  nextRecoveryCount,
  filledDateOutsideWindow,
  filledDateOutsideWindowNote,
  filledTextIsOtherArticle,
  discardWrongPageFill,
} = require('./lib/flagged-recovery');
// Same set the rebuild's aggregatorStars-fallback scores from (P5.7) — the
// star fallback below must not write stars the rebuild would then ignore.
const { KNOWN_STAR_OUTLETS } = require('./lib/score-extractors');

const ROOT = path.join(__dirname, '..');
const SHOWS_PATH = path.join(ROOT, 'data', 'shows.json');
const { plausibleLiveShowIds } = require('./lib/live-show-ids');
const REVIEWS_PATH = path.join(ROOT, 'data', 'reviews.json');
const OUTLET_REGISTRY_PATH = path.join(ROOT, 'data', 'outlet-registry.json');
// REVIEW_TEXTS_DIR can be overridden via env so local runs can point at the
// user's master ~/broadway-review-texts checkout (which is fresher than a
// worktree's stale copy). CI's checkout-core-data action populates
// data/review-texts directly so the default works there.
const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR
  || path.join(ROOT, 'data', 'review-texts');
const AUDIT_PATH = path.join(ROOT, 'data', 'audit', 'show-review-gap.json');
const UNKNOWN_OUTLETS_PATH = path.join(ROOT, 'data', 'audit', 'unknown-aggregator-outlets.json');

const { gapAuditArgError } = require('./lib/audit-gap-args');
const args = process.argv.slice(2);
const showFilter = args.find(a => a.startsWith('--show='))?.split('=')[1]; // one id or a,b,c
const windowDays = parseInt(args.find(a => a.startsWith('--window='))?.split('=')[1] || '21', 10);
// One-off catch-up lever (task #903 S5, 60-day verdict backfill): the SERP
// census itself is normally scoped to inOpeningWindow's own 21-day default
// regardless of --window, by design (S1 bounds ongoing SERP spend to
// freshly-opened shows). --census-window=N widens ONLY the census
// eligibility check for a bounded backfill run. Omitted (the cron's normal
// invocation), behavior is byte-identical to before this flag existed.
const censusWindowRaw = parseInt(args.find(a => a.startsWith('--census-window='))?.split('=')[1] || '', 10);
const censusWindowDays = Number.isFinite(censusWindowRaw) ? censusWindowRaw : undefined;
const failOnGap = args.includes('--fail-on-gap');
const dispatchGather = args.includes('--dispatch-gather');
const ingestMissing = args.includes('--ingest-missing');
const dryRun = args.includes('--dry-run');
const verbose = args.includes('--verbose');
// Cap how many URLs we ingest per show to avoid runaway loops on a noisy
// aggregator article. Each missing URL hits fetchPage which costs Bright Data
// credits — 5 per show per cron run is a sane budget.
const INGEST_PER_SHOW_CAP = parseInt(args.find(a => a.startsWith('--ingest-cap='))?.split('=')[1] || '5', 10);

// Checkpointing (added 2026-06-06): the CI job has timeout-minutes:25 and every
// hourly run was being CANCELLED at the cap — so a single run never finished a
// full sweep and later shows were never audited. With --checkpoint the run
// processes the LEAST-recently-audited shows first, skips shows audited within a
// freshness window, and stops cleanly under a soft time budget — so successive
// hourly runs grind through the whole eligible set (and, with --include-closed,
// the back catalogue) instead of re-auditing the same first shows forever.
const useCheckpoint = args.includes('--checkpoint');
const includeClosed = args.includes('--include-closed');
// BRO-6687: budget slice held back for the due lane on targeted runs (min(5 min, a quarter of the budget)).
const DUE_LANE_RESERVE_MS_DEFAULT = 5 * 60 * 1000;
const { createRunBudget } = require('./lib/run-budget');
const TIME_BUDGET_MS = parseInt(args.find(a => a.startsWith('--time-budget-min='))?.split('=')[1] || '20', 10) * 60 * 1000;
// BRO-6804: page-fetch vetting stops at the same wall-clock budget as the show loop.
let runBudget = createRunBudget(TIME_BUDGET_MS / 60000); // restarted with runStart in main()
const DUE_LANE_RESERVE_MS = Math.min(DUE_LANE_RESERVE_MS_DEFAULT, Math.floor(TIME_BUDGET_MS / 4));
const FRESHNESS_HOURS = parseInt(args.find(a => a.startsWith('--freshness-hours='))?.split('=')[1] || '12', 10);
const CHECKPOINT_PATH = path.join(ROOT, 'data', 'audit', 'gap-audit-checkpoint.json');
// WE completeness gate (2026-07-10): reference rows from WE roundup aggregators.
const { getWeReferenceRows, isWeShow, inOpeningWindow, missingSetHash, isServerErrorPageHtml } = require('./lib/gap-reference-sources');
// How long after opening a London show is still checked against the WE round-ups (BRO-4956).
const WE_REFERENCE_WINDOW_DAYS = 45;
// The one predicate for "citation from an earlier production of this title".
// Every count a human reads goes through it — see that module's docstring for
// why five scattered `!m.priorRun` filters were not enough.
const { collectCarriedFiles, collectHousedSiblingFiles, collectSameTitleProductionFiles, urlNamesPriorRunVenue, urlDatedInPriorRun } = require('./lib/prior-run-sibling');
const {
  isPriorProductionCitation,
  currentRunOnly,
  currentRunCount,
  splitGapCounts,
} = require('./lib/prior-production-citations');
const { serpCensusPreflight } = require('./lib/serp-census-preflight');
const { recordGateObservation, evaluateProving, emptyTracker, aggregatorAccuracy, lowTrustSources } = require('./lib/we-gate-proving');
const WE_PROVING_PATH = path.join(ROOT, 'data', 'audit', 'we-gate-proving.json');
function loadWeProving() {
  try { return JSON.parse(fs.readFileSync(WE_PROVING_PATH, 'utf8')) || emptyTracker(); } catch { return emptyTracker(); }
}
function saveWeProving(t) {
  // --dry-run writes nothing (its documented contract); a local dry run
  // rewrote this tracked tracker (BRO-5261 S10).
  if (dryRun) return;
  try { fs.writeFileSync(WE_PROVING_PATH, JSON.stringify(t, null, 2) + '\n'); } catch { /* non-fatal */ }
}
const { normalizeOutlet: normalizeOutletId } = require('./lib/review-normalization');
// Production-identity + ingest-eligibility policy (2026-07-11): Broadway-path
// aggregator articles are date-gated against the show's opening window, and
// prior-run URLs are ingest-blocked on EVERY path (see lib/gap-ingest-policy.js).
const { tagUrlYearPriorRuns, articleRunIdentity, ingestBlockReason, isUrlYearOutOfWindow, isUrlMonthBeforeRun, pendingPriorRunUrls, pendingUrlDateIndex, storedPublishDateIndex, isFarBeforeRun, quarantinedPriorRunDate, oldProductionRefusalDate, flaggedFilePriorRunDate, isRoundupSelfCitation, orderIngestCandidates } = require('./lib/gap-ingest-policy');
const { otherProductionSignal } = require('./lib/other-production-signal');
const { priorRunUrlSignal, phillyFringeUrlSignal } = require('./lib/prior-run-url-signal');
const { isLikelyTourReview } = require('./lib/review-guards');
const { createCensusProductionGuard } = require('./lib/census-other-place');
const { ingestRefusalReason } = require('./lib/non-review-url-patterns');
const { classifyIngestSkip, describeSkip } = require('./lib/ingest-skip-classify');
// WE reference schema version — bump to invalidate WE checkpoint entries (59 shows
// recorded gaps:0 from vacuous Broadway-only-reference runs and closed-clean shows
// get a 365d skip; without invalidation the WE reference would never run on them).
const WE_REF_VERSION = 2;
// Write-then-rename. A plain writeFileSync of a 150KB JSON is not atomic: a
// concurrent reader (newsletter-preflight, another audit run) can observe a
// truncated file, and on the audit file specifically a torn read turns into
// "previous file unparseable", which is the #893 wipe all over again.
// rename(2) within the same directory is atomic on macOS and Linux.
function writeJsonAtomic(filePath, obj) {
  // mkdir here, not at the first audit write: on a fresh checkout with no
  // data/audit/ a write was silently swallowed by its own catch and the run
  // lost all its state.
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, filePath);
  } catch (e) {
    // Don't leave a predictable half-written .tmp-<pid> behind for the next
    // run (or a glob) to trip over.
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}
// Freshness + ordering policy (extracted 2026-07-14 — opening-week shows must
// re-audit every hourly run and sort ahead of the back-catalogue grind; The
// Whoopi Monologues' missing NYT review sat 3 days behind the backlog).
const { freshnessMsFor, compareAuditPriority, auditTier, checkpointTs, gapRowTimestamps, gapRowShowIds, schedulingCheckpoint, reserveStalestSlots, oldestGapRow, pickDueLane, STALE_RESERVE_EVERY, catalogueEveryFor } = require('./lib/gap-audit-freshness');
// Per-show merge for the audit file (#893) + the S0 blast-radius guard.
const { mergeGapAudit, countsFor, priorCensusUrls, seedPriorCensusUrls, riskStateMap, isRiskyGapChange, confirmQuarantinedStates, partitionAuditedResults, withFileLock, BLAST_RADIUS_ALERT_KEY, blastRadiusClearedKeys, formatBlastStateDiff } = require('./lib/gap-audit-merge');
const { corpusDirProblem } = require('./lib/list-show-dirs');
// Merge-aware checkpoint read-modify-write (#923 — the #893 race class, one
// file over). saveCheckpoint(wholeObject) used to write the ENTIRE in-memory
// checkpoint from inside the per-show loop, unlocked on two of its three call
// sites; saveCheckpointEntries only ever writes the ids THIS call touched, so
// an overlapping run's stamps for other shows survive.
const {
  loadCheckpoint: loadCheckpointFile,
  saveCheckpointEntries,
  rollbackCheckpointEntries,
} = require('./lib/gap-audit-checkpoint');
const loadCheckpoint = () => loadCheckpointFile(CHECKPOINT_PATH);
const { blastRadiusCheck } = require('./lib/coverage-gate');
const { auditExitDecision } = require('./lib/aggregator-gap-audit-exit');

// Non-review host/path patterns — canonical copy lives in
// scripts/lib/non-review-url-patterns.js (task #907 ship-check finding:
// this file and the S5 adversarial probe each hand-maintained their own
// list, which drifts). namedNonReviewReason() covers the newer
// ticketing/venue/listing class (newyorkcitytheatre.com,
// nationaltheatre.org.uk/productions/, etc.) that also needs filtering here
// so it never becomes a "gap" candidate for ANY isReviewUrl consumer, not
// just the probe's own post-lookup fallback.
// Host normalization + URL classification live in lib/non-review-url-patterns.js
// (task #1073): registrableHost/hostOf moved there VERBATIM so the canonical
// classifyReviewUrl and this audit share one implementation.
const { classifyReviewUrl, classifyGapCandidateUrl, registrableHost, hostOf, publicationHostOf } = require('./lib/non-review-url-patterns');
const { hasReviewEvidence } = require('./lib/serp-review-evidence');
const { loadBlocklist, findBlockedEntry } = require('./lib/poller-blocklist');
const { syndicatedReprintOf, sisterSiteCopyOf } = require('./lib/syndicated-reprint-match'); // BRO-5489
const { isSyndicationHost, isSisterSiteHost } = require('./lib/syndication-canonical');
const { parseHistoricalDate } = require('./lib/date-utils');

// provisionalOutletIdFromHost lives in scripts/lib/outlet-canonicalize.js so the
// gap audit and its unit test share one implementation (CLAUDE.md §15).

// Normalize an aggregator review URL for dedupe/storage: drop tracking query +
// fragment. EXCEPTION: Lighting & Sound America's per-review identity lives
// entirely in story.asp?ID=… (the path carries no title). Blanket-stripping the
// query collapses every LSA link to the bare /news/story.asp, which then looks
// like the SAME uncaptured URL in every show AND feeds --ingest-missing an
// un-ingestable bare URL — so genuine LSA reviews were never recovered across
// the whole catalogue (2026-06-21). Preserve the ID so a real LSA review keeps a
// distinct, ingestable URL. Discovery-layer cousin of the LSA extractor fix.
//
// The same holds for every query-ID host, not only LSA (BRO-4956): London
// Theatre Reviews is post.cfm?p=N, Talkin' Broadway d.php?id=N. Stripped, the
// audit fed --ingest-missing a bare post.cfm (0-char extraction, so every LTR
// gap failed to ingest) and let ANY LTR file vouch for any LTR listing. Article
// id keys are the shared review-url-clusters.js set; tracking params still go.
const { ARTICLE_ID_QUERY_KEY } = require('./lib/review-url-clusters');
function normalizeReviewUrl(href) {
  const noHash = String(href).split('#')[0];
  const qi = noHash.indexOf('?');
  if (qi === -1) return noHash;
  const kept = noHash.slice(qi + 1).split('&').filter((kv) => kv && ARTICLE_ID_QUERY_KEY.test(kv.split('=')[0]));
  return noHash.slice(0, qi) + (kept.length ? `?${kept.join('&')}` : '');
}

// Scheme / www / trailing-slash / host-case variants are the same URL
// (ship-check: without this, a flagged file whose URL differed only by a
// trailing slash stopped vouching once hostFallbackVouchers dropped
// flagged files, and the listed URL was re-ingested every run).
// WordPress comment pagination serves the same article too (BRO-2869, the
// same strip as review-normalization's normalizeUrl). BRO-5169: Monstagigz's
// Standard Of Living review sat under .../comment-page-1/, so only an empty
// flagged sibling at the bare url matched and the held review read as a gap.
function gapUrlIdentity(u) {
  return normalizeReviewUrl(u)
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/^([^/]+)/, (h) => h.toLowerCase())
    .replace(/\/comment-page-\d+\/*(?=\?|$)/i, '')
    // BRO-6716: a trailing /amp segment is the AMP copy of the same article
    // (WordPress, Metro, Express). Verdict/BWW cite either form, so the AMP
    // LouReviews Oh, Mary! link read as a gap while the canonical URL was live,
    // and 14 live reviews stored at /amp/ looked uncaptured when cited bare.
    .replace(/\/amp\/*(?=\?|$)/i, '')
    .replace(/\/+(?=\?|$)/, '')
    // BRO-8524: an Evening Standard article is its trailing -b<id>.html; the same review is cited
    // under it-s-a-wonderful-life-at-jermyn-st-... and held under its-a-wonderful-life-jermyn-street-...
    // (slug rewrites), so the live file read as a missing citation and FAILed the grade.
    .replace(/^(standard\.co\.uk)\/.*-(b\d+)\.html?$/i, '$1/article-$2');
}

// Candidate-URL gate: delegates to the CANONICAL classifier in
// lib/non-review-url-patterns.js (task #1073) so this audit, the write path
// (review-guards roundup policy), and the S5 probe can never drift apart
// again — the exact split-brain that let BWW /reviews/ hub pages and cast
// pages count as review candidates on Disruption / The Vessel (2026-08-05).
// Rejections are tallied so censusVerdict can report filtering happened
// instead of silently shrinking the candidate set.
const candidateRejections = { count: 0, byReason: {} };

// Fill result.candidatesRejected with this show's slice of the global tally
// (delta since auditShow() started). Called at every auditShow return point.
function tallyRejections(result, startCount, startByReason) {
  result.candidatesRejected.count = candidateRejections.count - startCount;
  for (const [reason, n] of Object.entries(candidateRejections.byReason)) {
    const delta = n - (startByReason[reason] || 0);
    if (delta > 0) result.candidatesRejected.byReason[reason] = delta;
  }
}
// BRO-4190: the candidate gate also drops listing-page shapes and anything the
// ingest path refuses (isBlockedReviewUrl), so a URL that can never be
// collected never counts as a missing review.
function isReviewUrl(href) {
  const verdict = classifyGapCandidateUrl(href);
  if (!verdict.ok) {
    candidateRejections.count++;
    candidateRejections.byReason[verdict.reason] =
      (candidateRejections.byReason[verdict.reason] || 0) + 1;
  }
  return verdict.ok;
}

function loadShows() {
  // BRO-9123: SHOWS_JSON_PATH-aware (shows-json-path.js) so title-gate tests run on a fixture.
  const data = JSON.parse(fs.readFileSync(require('./lib/shows-json-path').showsJsonPath(), 'utf8'));
  return Array.isArray(data) ? data : (data.shows || []);
}

// Domain → outletId map from outlet-registry.json. Used to detect aggregator-
// listed URLs whose outlet isn't in our registry (the gay-city-news /
// theknockturnal class — gather rejects them with "Could not resolve outlet"
// and the review never lands). Surfacing these in data/audit/unknown-
// aggregator-outlets.json closes the loop between gap detection and outlet
// onboarding.
let _knownDomainMap = null;
function getKnownDomainMap() {
  if (_knownDomainMap) return _knownDomainMap;
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(OUTLET_REGISTRY_PATH, 'utf8'));
    const outlets = raw.outlets || raw;
    for (const [id, o] of Object.entries(outlets || {})) {
      if (!o || typeof o !== 'object') continue;
      const domains = [];
      if (typeof o.domain === 'string') domains.push(o.domain);
      // domainAliases is the canonical alternate-domain field in outlet-registry.json
      // (50 outlets, e.g. huffpost→huffingtonpost.com, guardian→guardian.co.uk).
      // The legacy domains/alternateDomains keys survive on 1 outlet each; keep
      // reading them so no entry silently drops out.
      if (Array.isArray(o.domainAliases)) domains.push(...o.domainAliases);
      if (Array.isArray(o.domains)) domains.push(...o.domains);
      if (Array.isArray(o.alternateDomains)) domains.push(...o.alternateDomains);
      for (const d of domains) {
        if (typeof d === 'string' && d) map.set(registrableHost(d), id);
      }
    }
  } catch (e) {
    if (verbose) console.error(`  outlet-registry load failed: ${e.message}`);
  }
  _knownDomainMap = map;
  return map;
}

// BRO-7129: the registry entry (region, tier, standing coverage) for a URL's host.
let _registryOutlets = null;
function registryEntryForUrl(u) {
  const map = getKnownDomainMap();
  const id = map.get(registrableHost(hostOf(u))) || map.get(publicationHostOf(u));
  if (!id) return null;
  if (!_registryOutlets) {
    try { const raw = JSON.parse(fs.readFileSync(OUTLET_REGISTRY_PATH, 'utf8')); _registryOutlets = raw.outlets || raw; } catch { _registryOutlets = {}; }
  }
  const entry = _registryOutlets[id];
  if (!entry) return null;
  return { ...entry, nyReviewCount: nyReviewCountByOutlet().get(id) || 0 };
}
// Live reviews per outlet on New York shows: a regional outlet that already covers
// New York keeps its census rows (censusOtherPlaceSignal NY_COVERAGE_MIN).
let _nyReviewCounts = null;
function nyReviewCountByOutlet() {
  if (_nyReviewCounts) return _nyReviewCounts;
  _nyReviewCounts = new Map();
  try {
    const { isBroadwayCategory, isOffBroadwayCategory } = require('./lib/venue-classification');
    const ny = new Set(loadShows().filter((s) => isBroadwayCategory(s) || isOffBroadwayCategory(s)).map((s) => s.id));
    const reviews = cachedReviews();
    // A sample or truncated reviews.json would read every regional outlet as 0 and drop
    // its rows: fail open below a plausible corpus size.
    if (reviews.length < 1000) throw new Error(`reviews.json holds only ${reviews.length} rows`);
    for (const r of reviews) {
      if (r && ny.has(r.showId) && r.outletId) _nyReviewCounts.set(r.outletId, (_nyReviewCounts.get(r.outletId) || 0) + 1);
    }
  } catch (e) {
    // Fail open: without the counts no regional outlet is dropped.
    if (verbose) console.error(`  ny review counts unavailable: ${e.message}`);
    _nyReviewCounts = { get: () => Infinity };
  }
  return _nyReviewCounts;
}
// URLs already live as reviews of each show: the census never rejects its own live review
// (BRO-7129 review: the NYT's Donmar Henry IV at St. Ann's names only the London house).
let _censusProductionGuard = null;
function censusProductionSignal(u, title, show) {
  if (!_censusProductionGuard) {
    let reviews = [];
    try { reviews = cachedReviews(); } catch { /* no reviews.json: rely on held files */ }
    _censusProductionGuard = createCensusProductionGuard({ reviews, normalizeUrl: gapUrlIdentity, loadShowFiles: loadDirFiles });
  }
  return _censusProductionGuard(u, title, show, () => registryEntryForUrl(u));
}

// Curated show → Show Score page URL map (data/show-score-urls.json), loaded once.
// Used by the Show Score reconciliation source; missing entries fall back to
// slug construction in showScoreUrlForShow.
let _showScoreUrlMap = null;
function getShowScoreUrlMap() {
  if (_showScoreUrlMap) return _showScoreUrlMap;
  _showScoreUrlMap = require('./lib/show-score-discover').loadShowScoreUrlMap(ROOT);
  return _showScoreUrlMap;
}

// Every shows.json record, for showScoreUrlForShow's un-curated same-title
// collision check (BRO-3556), when the caller did not pass opts.allShows. No
// catch: an empty list would silently turn the check off for the whole run.
let _allShowsForShowScore = null;
function getAllShowsForShowScore() {
  if (!_allShowsForShowScore) _allShowsForShowScore = loadShows();
  return _allShowsForShowScore;
}
// id -> show map for the Show Score miscitation check (BRO-8524).
let _ssShowsById = null;
function ssShowsById() {
  if (!_ssShowsById) _ssShowsById = new Map(getAllShowsForShowScore().map((x) => [x.id, x]));
  return _ssShowsById;
}

// BRO-6910: tier-1/2 outlets known for an off-Broadway show (live reviews +
// cross-show guard drops), only computed when it can change the BLIND verdict;
// reviews.json is parsed once per run, not once per show.
let _reviewsForBlind = null;
function blindOutletCount(show, row) {
  if (!show || show.category !== 'off-broadway') return 0;
  if (Array.isArray(row.aggregatorArticles) && row.aggregatorArticles.length) return 0;
  return majorOutletCountFor(show.id, { reviews: cachedReviews(), ledgerRows: readCrossShowUrlRows({ showId: show.id }), show });
}

function cachedReviews() {
  if (!_reviewsForBlind) _reviewsForBlind = loadReviews();
  return _reviewsForBlind;
}

function loadReviews() {
  const data = JSON.parse(fs.readFileSync(REVIEWS_PATH, 'utf8'));
  return Array.isArray(data) ? data : (data.reviews || []);
}

function loadDirFiles(showId) {
  const dir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    try { return Object.assign({ _file: f }, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); }
    catch { return null; }
  }).filter(Boolean);
}

let _bwwRoundupUrlMap = null;
function getBwwRoundupUrlMap() {
  if (_bwwRoundupUrlMap) return _bwwRoundupUrlMap;
  try { _bwwRoundupUrlMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'bww-roundup-urls.json'), 'utf8')) || {}; }
  catch { _bwwRoundupUrlMap = {}; }
  return _bwwRoundupUrlMap;
}

// Playbill's Verdict category page lists only recent articles; a show that opened
// more than 30 days ago (or hasn't opened) won't be on it.
function isInVerdictWindow(show, now = Date.now()) {
  const opened = show && show.openingDate ? Date.parse(show.openingDate) : NaN;
  return Number.isFinite(opened) && opened <= now + 86400000 && now - opened <= 30 * 86400000;
}

const _verdictPageCache = new Map();
async function fetchVerdictCategoryOnce(url) {
  if (!_verdictPageCache.has(url)) {
    const res = await fetchPage(url, { skipVerify: true }).catch(() => null);
    _verdictPageCache.set(url, (res && res.content) || '');
  }
  return _verdictPageCache.get(url);
}

async function findAggregatorArticles(show) {
  const title = show.title;
  const id = show.id;
  const queries = [
    `site:playbill.com/article "${title}" reviews`,
    `site:broadwayworld.com "Review Roundup" "${title}"`,
  ];
  const urls = new Set();
  for (const q of queries) {
    _serpStats.attempts++;
    try {
      const results = await serpQuery(q, { num: 5 });
      for (const r of (results || [])) {
        const u = r.link || r.url;
        if (!u) continue;
        // The SERP routinely returns OTHER shows' verdict/roundup articles for a
        // show's query (cold-start ranking). Require the show's title tokens in the
        // article slug so we don't fetch + extract a wrong-show roundup (e.g. the
        // "weather-girl" Playbill verdict for a "Girl, Interrupted" query —
        // girl-interrupted 2026-06-06). Verdict slugs embed the title, so a real
        // match passes; "weather-girl" matches only "girl" and is rejected.
        const clean = u.split('?')[0].split('#')[0];
        if (!urlMatchesShowTitle(clean, show, { context: 'article' })) continue;
        // Playbill Verdict article patterns
        if (/playbill\.com\/article\/(read|what|reviews|critics)/i.test(u) && /\.html?$|article\//.test(u)) {
          urls.add(clean);
        }
        // BWW Review Roundup article patterns
        if (/broadwayworld\.com\/article\/Review-Roundup-/i.test(u)) {
          urls.add(clean);
        }
      }
    } catch (e) {
      _serpStats.errors++;
      if (verbose) console.error(`  SERP error for ${id}: ${e.message}`);
    }
  }
  // Known-good sources first (BRO-4272, School Girls 2026-09-28). The SERP query above
  // returned only the 2017 off-Broadway Playbill article and no BWW roundup, so this
  // audit diffed the Broadway opening against the wrong production while the poller,
  // using these same two sources, had the right roundups all along:
  //   1. the BWW roundup URL the poller already verified and persisted;
  //   2. Playbill's Verdict category page (recent articles only, so opening-window
  //      shows only; the page is fetched once per run, not once per show).
  const persistedBww = show.bwwRoundupUrl || getBwwRoundupUrlMap()[id];
  if (typeof persistedBww === 'string' && persistedBww) urls.add(persistedBww.split('?')[0].split('#')[0]);
  // US shows only: a WE show sharing a title with a Broadway production would otherwise
  // pick up the Broadway Verdict (a medium-confidence title match).
  if (['broadway', 'off-broadway'].includes(show.category) && isInVerdictWindow(show)) {
    try {
      const { searchPlaybillVerdict } = require('./lib/playbill-verdict-discover');
      const hit = await searchPlaybillVerdict(show, { fetchHtml: fetchVerdictCategoryOnce });
      const clean = hit && hit.articleUrl ? hit.articleUrl.split('?')[0].split('#')[0] : null;
      // Same slug gate the SERP results above pass through.
      if (clean && urlMatchesShowTitle(clean, show, { context: 'article' })) urls.add(clean);
    } catch (e) {
      if (verbose) console.error(`  Playbill Verdict lookup error for ${id}: ${e.message}`);
    }
  }
  // Deterministic BWW Review Roundup discovery via the market section page
  // (/off-broadway/ etc.) — does NOT depend on Google SERP, which ranks fresh
  // opening-night roundups poorly and missed the BWW RR for A Woman Among Women
  // (2026-06). Cheap ScrapingBee scan; falls back internally to reviews.php.
  try {
    const { discoverBwwRoundupUrl } = require('./lib/bww-rr-discover');
    // For closed shows skip the PAID Browserbase reviews.php fallback — it only
    // lists recent roundups, so it can't help an old show and would burn ~$0.10/show
    // across the back-catalogue grind. The cheap section scan and the cheap
    // fetchPage reviews.php scan both still run.
    //
    // This is OR'd with the lib's shouldSkipReviewsPhp(show) default (2026-07-31):
    // previously `show.status === 'closed'` evaluated to an explicit `false` for
    // every OPEN show, which counted as "caller supplied a value" and disabled the
    // category default entirely — so this hourly audit was the one caller that
    // bypassed T4 completely.
    const bww = await discoverBwwRoundupUrl(show, { skipReviewsPhp: show.status === 'closed' });
    if (bww && bww.url) urls.add(bww.url.split('?')[0].split('#')[0]);
  } catch (e) {
    if (verbose) console.error(`  BWW section discovery error for ${id}: ${e.message}`);
  }
  // BRO-8524: an article from the other market (Playbill Verdict on a London show) is not this show's.
  for (const u of [...urls]) {
    const why = aggregatorArticleConflict(show, u);
    if (why) { urls.delete(u); console.error(`  aggregator article ${why}, skipped for ${id}: ${u}`); }
  }
  const kept = dropRoundupsOwnedByOtherShows([...urls], id, roundupOwnerMap());
  // Always logged (one line per drop, rare): a stale owner map must stay visible in the run log.
  if (kept.length < urls.size) {
    for (const u of urls) if (!kept.includes(u)) console.error(`  roundup owned by another show, skipped for ${id}: ${u}`);
  }
  return kept;
}

// BRO-6742: a roundup already recorded as another show's (shows.json bwwRoundupUrl or
// data/bww-roundup-urls.json) is that show's, never this one's. The SERP query
// "From The Heart" (West End) returned the BWW roundup for "THE HEART"
// (off-Broadway, Laura Pels): one title token "heart" matched its slug, and six
// NYC reviews were cited as missing for the London show.
let _roundupOwners = null;
/** Owner-map key: no scheme, www., query, hash or trailing slash; lowercased. */
function roundupKey(u) {
  return String(u).split('?')[0].split('#')[0].replace(/\/+$/, '').replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();
}
function roundupOwnerMap(shows = null, persistedRoundups = null) {
  const cacheable = !shows && !persistedRoundups;
  if (_roundupOwners && cacheable) return _roundupOwners;
  const map = new Map();
  const add = (u, owner) => {
    if (typeof u !== 'string' || !u || !owner) return;
    const k = roundupKey(u);
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(owner);
  };
  for (const s of shows || getAllShowsForShowScore()) add(s && s.bwwRoundupUrl, s && s.id);
  for (const [owner, u] of Object.entries(persistedRoundups || getBwwRoundupUrlMap())) if (!owner.startsWith('_')) add(u, owner);
  narrowSharedRoundupOwners(map, shows || getAllShowsForShowScore());
  if (cacheable) _roundupOwners = map;
  return map;
}

/**
 * A roundup recorded under several shows belongs to the one whose title the
 * slug names in full, longest first: girls-off-west-end-2026 ("Girls") had
 * the Cherry Lane "TWO-GIRLS" roundup copied onto it, so "two-girls" wins and
 * the London show stops inheriting NYC reviews. Owners stay as recorded when
 * no title, or more than one equally long title, matches.
 */
function narrowSharedRoundupOwners(map, shows) {
  const titleById = new Map((shows || []).map((s) => [s && s.id, s && s.title]));
  const slugOf = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  for (const [k, owners] of map) {
    if (owners.size < 2) continue;
    const hay = `-${k.replace(/[^a-z0-9]+/g, '-')}-`;
    const scored = [...owners].map((id) => {
      const t = slugOf(titleById.get(id));
      return { id, len: t && hay.includes(`-${t}-`) ? t.length : 0 };
    });
    const best = Math.max(...scored.map((x) => x.len));
    const winners = scored.filter((x) => x.len === best);
    if (best > 0 && winners.length < owners.size) map.set(k, new Set(winners.map((x) => x.id)));
  }
  return map;
}

/** Pure: urls minus those owned only by other shows. */
function dropRoundupsOwnedByOtherShows(urls, showId, owners) {
  return urls.filter((u) => {
    const set = owners.get(roundupKey(u));
    return !set || set.has(showId);
  });
}

const { namesShorterShowTitle } = require('./lib/names-shorter-show-title');
const { siblingRunArticleOwner } = require('./lib/sibling-run-article-owner');
const { titleTokens, titleVariantInfo, venueTokens, labelledSiblings, proofInSegments } = require('./lib/show-title-tokens');
const { foldDiacritics } = require('./lib/title-match');
const { titleExtendedInUrl, titleOnlyAsOtherVenue, crossShowDropsOwedHere, vetTimeoutListingCandidates, vetTourCandidatesByPageDate } = require('./lib/gap-census-noise');

function urlMatchesShow(href, tokens) {
  if (tokens.length === 0) return true; // no tokens → accept everything
  try {
    const p = new URL(href).pathname.toLowerCase();
    // Token must match a full path SEGMENT (split on / - _ . space), not a
    // substring. P1 fix 2026-05-27 (ship-check): substring matching let
    // `maids` slip into `/the-handmaids-tale-revival` because "maids"
    // appears inside "handmaids". Segment match catches the actual show
    // slug while rejecting accidental substring overlap.
    const segments = new Set(p.split(/[\/\-_.\s]+/).filter(Boolean));
    const matched = tokens.filter(t => segments.has(t)).length;
    // Require enough DISTINCTIVE overlap so a different show that merely shares a
    // common word isn't accepted — "Weather Girl" matched "Girl, Interrupted" on
    // "girl" alone (girl-interrupted 2026-06-06), the same title-token class as the
    // original wrong-show leak. Short titles (1-2 tokens) must match ALL tokens;
    // longer titles tolerate one missing token (slug truncation / subtitle drop).
    if (tokens.length <= 2) return matched === tokens.length;
    return matched >= tokens.length - 1;
  } catch { return false; }
}

// BRO-6640: a short title matches any slug that contains its words, so
// "Other" (Greenwich House 2025) took in Playbill's Verdict for "The Other
// Americans" and every review it linked, and "Babe" or "Archduke" are just as
// exposed. Reject a URL whose path spells out the whole title of ANOTHER show
// in shows.json that is longer and contains this show's tokens.
let _showTitleTokens = null;
function namesLongerShowTitle(href, show, shows = null, tokensOverride = null) {
  const tokens = tokensOverride || titleTokens(show && show.title);
  if (!tokens.length) return false;
  if (shows || !_showTitleTokens) {
    const list = (shows || (() => { try { return loadShows(); } catch { return []; } })())
      .map(s => ({ id: s.id, tokens: titleTokens(s.title) }));
    if (shows) return _namesLonger(href, show, tokens, list);
    _showTitleTokens = list;
  }
  return _namesLonger(href, show, tokens, _showTitleTokens);
}
// BRO-9123: mirror of namesLongerShowTitle (scripts/lib/names-shorter-show-title.js).
function namesShorterShowTitleHref(href, show, tokens, shows = null) {
  if (!show || !tokens || tokens.length < 3) return null;
  let slugTokens;
  try { slugTokens = titleTokens(decodeURIComponent(new URL(href).pathname)); } catch { return null; }
  if (!shows && !_showTitleTokens) namesLongerShowTitle('https://x.invalid/', show, null, tokens); // warm the shared list
  const list = shows ? shows.map(s => ({ id: s.id, tokens: titleTokens(s.title) })) : (_showTitleTokens || []);
  const row = shows ? show : fullShowRow(show);
  const rowsById = shows ? new Map(shows.map(s => [s.id, s])) : _showRowsById;
  // Same category only: Encores! La Cage (City Center) vs the concurrent San Francisco La Cage is
  // one work in two markets; the market checks keep those apart, and their own reviews name no venue.
  const nearby = (id) => {
    const other = rowsById && rowsById.get(id);
    if (!other || other.category !== row.category) return false;
    if (!shows) return sameTitleRunNearby(row, [id]);
    const me = runWindow(row); const o = runWindow(other);
    if (me.start == null || o.start == null) return true;
    const hi = (me.end != null ? me.end : Date.now()) + 365 * DAY_MS;
    return o.start <= hi && (o.end != null ? o.end : Date.now()) >= me.start - 365 * DAY_MS;
  };
  return namesShorterShowTitle(slugTokens, tokens, list, show && show.id, nearby);
}
// BRO-6909: accept a URL that names this show under ANY title it is billed by
// (show-title-tokens.titleVariants: akaTitles, an author credit dropped, a
// performer prefix dropped, a venue label dropped). The full-title-only gate threw
// out Playbill's Verdict for "Clifford Odets’ Waiting for Lefty" (slug
// .../waiting-for-lefty-at-classic-stage-company, 2 of 4 tokens) plus two of the
// review URLs it listed, and the audit reported 0 gaps with 4 of 7 reviews missing.
// Each variant still gets the longer-title guard with its own tokens.
let _showRowsById = null;
function fullShowRow(show) {
  // Callers often pass {id, title} only; the credit and venue rules need the row.
  // Always merged: run dates decide whether a same-title production is nearby.
  if (!show || !show.id) return show;
  if (!_showRowsById) {
    _showRowsById = new Map();
    try { for (const s of loadShows()) _showRowsById.set(s.id, s); } catch { /* title-only variants */ }
  }
  return Object.assign({}, _showRowsById.get(show.id) || {}, show);
}
// A derived variant is shorter and more generic than the billed title ("Long
// Story Short", "The Best Man"), so it must appear in the URL as the exact
// phrase; the n-1 token tolerance applies only to the billed title (an akaTitle
// such as "The Fever (Greenwich House Theater)" matched every Greenwich House review).
// Measured over 42k stored review URLs: token-matching derived variants let 226
// other shows' URLs through, the phrase rule keeps the same-show recall.
const slugPhrase = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[’']/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
function urlHasPhrase(href, phrase) {
  let path;
  try { const p = new URL(href); path = decodeURIComponent(p.pathname); } catch { path = String(href || ''); }
  const slug = slugPhrase(phrase);
  return !!slug && `-${slugPhrase(path)}-`.includes(`-${slug}-`);
}
// A variant that is ANOTHER production's exact title ("Waiting for Lefty" is also
// the 2024 regional; "A Midsummer Night's Dream" has 9 other rows) can name that
// production, and a same-year one gets past every year guard (review of this
// commit: the Unicorn's AMND accepted the Globe 2026 reviews). Such a variant
// counts only with evidence it is THIS production:
//   - a distinctive venue word in the URL (".../waiting-for-lefty-at-classic-stage-company"), or
//   - context 'article-link': the link sits inside a round-up already accepted for
//     this show (the Verdict's own list is the evidence), or
//   - context 'article', a credit-made variant (not a venue label), and no
//     same-title production ran within a year of this one; the article is then
//     dated against this run by articleRunIdentity.
// context 'census' (un-scoped SERP results, the default) gets only the first.
const DAY_MS = 86400000;
function runWindow(row) {
  const t = (d) => { const x = Date.parse(d); return Number.isFinite(x) ? x : null; };
  const start = t(row && (row.previewsStartDate || row.openingDate));
  const end = t(row && row.closingDate);
  return { start, end };
}
function sameTitleRunNearby(row, clashIds) {
  const me = runWindow(row);
  if (me.start == null) return true; // undated: can't rule the other run out
  const lo = me.start - 365 * DAY_MS;
  const hi = (me.end != null ? me.end : Date.now()) + 365 * DAY_MS;
  fullShowRow({ id: '__warm__' });
  return clashIds.some(id => {
    const o = runWindow(_showRowsById && _showRowsById.get(id));
    if (o.start == null) return true;
    const oEnd = o.end != null ? o.end : Date.now();
    return o.start <= hi && oEnd >= lo;
  });
}
function urlPathSegments(href) {
  let path;
  try { path = decodeURIComponent(new URL(href).pathname); } catch { path = String(href || ''); }
  return new Set(slugPhrase(path).split('-').filter(Boolean));
}
/**
 * Token lists of every billed title of `show` that `href` names (empty = none).
 * @param {{context?: 'census'|'article'|'article-link'}} [opts]
 */
function matchingTitleVariants(href, show, { context = 'census' } = {}) {
  const row = fullShowRow(show);
  const out = [];
  const variants = titleVariantInfo(row);
  const head = variants.find(o => o.labelHead);
  for (const v of variants) {
    const tokens = titleTokens(v.title);
    if (!urlMatchesShow(href, tokens) || namesLongerShowTitle(href, show, null, tokens)) continue;
    if (v.kind !== 'billed' && !urlHasPhrase(href, v.title)) continue;
    const segs = urlPathSegments(href);
    // BRO-9123: the n-1 match dropped exactly the word that sets this title apart and kept
    // another show's whole title ("andy-karl-in-a-christmas-carol" for Drunk Christmas Carol).
    // This show's venue in the slug still vouches for it. Article discovery only: a link inside a
    // roundup already accepted for this show ('article-link') and a census hit (whose SERP headline
    // is checked later) keep their own evidence paths.
    if (context === 'article' && namesShorterShowTitleHref(href, show, tokens) && !venueTokens(row).some(w => segs.has(w))) continue;
    // The Met's "Tosca" vs "Tosca - English National Opera": a URL naming the
    // labelled production's venue or initials, and not this show's venue, is its.
    if (v.kind === 'billed' && context !== 'article-link') {
      const own = venueTokens(row).some(w => segs.has(w));
      if (!own && labelledSiblings(row).some(x => proofInSegments(x.proof, segs))) continue;
      // "Tosca - English National Opera" passes the n-1 token gate on
      // "tosca-welsh-national-opera": three of four words. When a labelled
      // title matches with a word missing, it needs this show's venue or label
      // as well. A URL with every word ("school-of-rock-review" for "School of
      // Rock – The Musical") is the full name and needs nothing more.
      if (head && !tokens.every(w => segs.has(w))
          && !proofInSegments([...venueTokens(row), ...(head.proofTokens || [])], segs)) continue;
    }
    if (v.clashIds.length) {
      const venueHit = proofInSegments([...venueTokens(row), ...(v.proofTokens || [])], segs);
      const ok = venueHit || context === 'article-link'
        // A one-word head ("Stories", "Tosca") is too common to pass on dates alone.
        || (context === 'article' && !v.fromVenue && !(v.labelHead && tokens.length < 2)
          && !sameTitleRunNearby(row, v.clashIds));
      if (!ok) continue;
    }
    out.push(tokens);
  }
  return out;
}
function urlMatchesShowTitle(href, show, opts) {
  return matchingTitleVariants(href, show, opts).length > 0;
}
function _namesLonger(href, show, tokens, list) {
  // the slug's significant words, filtered the way titles are, so stopwords
  // between title words ("the-other-americans") do not break a run
  let segs;
  try { segs = titleTokens(decodeURIComponent(new URL(href).pathname)); } catch { return false; }
  const mine = new Set(tokens);
  // adjacent and in title order: "review-and-juliet-romeo" (& Juliet) is not
  // "Romeo and Juliet", and a "_story.html" suffix or a playwright named later
  // in the slug cannot complete "2:22 A Ghost Story" or "Hamlet by William
  // Shakespeare" (review-panelist, 69 own-show reviews rejected before).
  const inOrder = (want) => {
    for (let i = 0; i + want.length <= segs.length; i++) {
      if (want.every((w, k) => segs[i + k] === w)) return true;
    }
    return false;
  };
  // A 2+ word title that the longer one merely extends is the same work under
  // its subtitle ("I'm Every Woman" / "I'm Every Woman, The Chaka Khan
  // Musical", "Just for One Day" / "... The Live Aid Musical"), not a leak. The
  // leaks were all one-word titles ("Other", "Girls", "& Juliet").
  const extendsMine = (o) => tokens.length >= 2 && tokens.every((t, k) => o.tokens[k] === t);
  return list.some(o => o.id !== show.id
    && o.tokens.length > tokens.length
    && !extendsMine(o)
    && tokens.every(t => o.tokens.includes(t))
    && o.tokens.some(t => !mine.has(t))
    && inOrder(o.tokens));
}

const BOOK_HOST_RE = /(^|\.)(amazon\.[a-z.]+|goodreads\.com|bookbrowse\.com|hardcover\.app|bestthrillerbooks\.com|barnesandnoble\.com|kirkusreviews\.com|publishersweekly\.com|bookshop\.org|storygraph\.com)$/i;
function isBookPageUrl(href) {
  try {
    const x = new URL(href);
    // "a-collection-of-stories-by-richard-burgin" (Broad Street Review) is a book
    // review that shares A Thousand Natural Shocks' title (BRO-4540). Not "stories-by":
    // that is John Lithgow: Stories by Heart, 35 real reviews.
    return BOOK_HOST_RE.test(x.hostname) || /(^|[\/\-_])(book-?review|books?|novel|a-collection-of-(?:short-)?(?:stories|poems|essays))([\/\-_]|$)/i.test(x.pathname);
  } catch { return false; }
}

// BRO-4190: does a candidate URL (with its SERP title, when there is one) say
// it reviews another production of the same title? Reuses the two URL-level
// signals of lib/other-production-signal.js: a Time Out edition of the other
// market, and a London house named in the slug or title of a New York show's
// candidate (Invention of Love 2026 was "missing" Hampstead Theatre's 2024
// reviews). The outlet-market signal is left out: dual-market outlets review
// both cities. The National Theatre and the RSC are also COMPANIES whose
// productions transfer to New York (War Horse, Matilda, the 2026 BAM Hamlet),
// so a URL naming them alone proves nothing. A New York review of any London
// transfer names the house it came from ("the Royal Court hit arrives on
// Broadway"), so the house signal only counts on a UK-domain outlet, and never
// for a show that declares prior runs. Returns the signal or null.
const TRANSFERRING_COMPANIES = new Set(['national theatre', 'royal shakespeare company']);
function otherProductionUrlSignal(u, show, serpTitle, { census = false } = {}) {
  let slug = '';
  let host = '';
  try {
    const parsed = new URL(u);
    host = parsed.hostname.toLowerCase();
    slug = decodeURIComponent(parsed.pathname).replace(/[-_/.+]+/g, ' ');
  } catch { return null; }
  // A BroadwayWorld city edition (/toronto/article/Review-COSI-FAN-TUTTE-at-Four-Seasons-
  // Centre-..., /new-orleans/article/Review-THE-SECRET-CIRCUS-...) reviews that city's
  // staging. Same verdict as the write path: isLikelyTourReview is the single copy of
  // the BWW edition rule (review-guards.js), so the audit never counts a URL the
  // writer would flag. Only its BWW branch is used here.
  if (/(^|\.)broadwayworld\.com$/.test(host) && isLikelyTourReview(u, show.id)) {
    return { signal: 'bww-city-edition', detail: 'BroadwayWorld city edition (isLikelyTourReview)' };
  }
  const venueTextApplies = /\.uk$/.test(host) && !(Array.isArray(show.priorRuns) && show.priorRuns.length > 0);
  const sig = otherProductionSignal(
    { url: u, fullText: `${slug} ${serpTitle || ''}` },
    show,
    { only: venueTextApplies ? ['url-edition-market', 'venue-text'] : ['url-edition-market'], useText: true },
  );
  if (sig && sig.signal === 'venue-text' && [...TRANSFERRING_COMPANIES].some((c) => sig.detail.includes(`"${c}"`))) return null;
  // BRO-5512: a same-year earlier run (declared priorRuns) the year-only checks cannot see.
  return sig || priorRunUrlSignal(u, show, { useVenue: census });
}

// BRO-5132: a New York show that transferred from the Edinburgh Fringe drags its
// August Fringe reviews into the census ("<title> review" returns them first).
// Elf Lyons at SoHo Playhouse alerted on bingefringe.com/.../edfringe-2026-...
// A slug naming the Fringe is the Fringe run's review: a New York review of the
// transfer names the venue it is playing, not "edfringe-2026". Slug only, never
// the SERP title ("the Edinburgh Fringe hit arrives in New York" is a NYC
// review), and never for a show that declares prior runs. Census only: Show
// Score's page for a NYC production links that production's reviews, so a
// Fringe-named slug there is a NYC review and must not be tagged prior-run.
const EDINBURGH_FRINGE_SLUG_RE = /(^|[\/\-_])(edfringe(?:\d{2}|\d{4})?|edinburgh[\/\-_](?:festival[\/\-_])?fringe|fringe[\/\-_]edinburgh)([\/\-_]|$)|^\/edinburgh\//i;
function edinburghFringeUrlSignal(u, show) {
  if (!show || !['broadway', 'off-broadway'].includes(show.category)) return null;
  if (Array.isArray(show.priorRuns) && show.priorRuns.length > 0) return null;
  if (/edinburgh|fringe/i.test(`${show.title || ''} ${show.venue || ''}`)) return null;
  let pathname = '';
  try { pathname = decodeURIComponent(new URL(u).pathname); } catch { return null; }
  if (!EDINBURGH_FRINGE_SLUG_RE.test(pathname)) return null;
  // A NYC review of the transfer can name the Fringe in its slug too
  // ("edinburgh-fringe-hit-at-soho-playhouse"): naming New York or this
  // show's venue in the same slug keeps it.
  const flat = pathname.toLowerCase().replace(/[^a-z0-9]/g, '');
  const venue = String(show.venue || '').toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');
  if (/newyork|nyc|offbroadway|broadway/.test(flat) || (venue.length >= 6 && flat.includes(venue))) return null;
  return { signal: 'edinburgh-fringe-url', detail: 'url names the Edinburgh Fringe; show is a New York run' };
}

// BRO-5132: the show's own venue website (sohoplayhouse.com/shows/<slug>) is a
// promo page, not a review, and the census keeps finding it under new paths
// (/see-a-show/, /shows/). Match the registrable host label against the venue
// name with spaces/punctuation and a leading "the" stripped.
function isOwnVenueUrl(u, show) {
  const norm = (s) => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');
  const venue = norm(show && show.venue);
  if (venue.length < 6) return false;
  const host = registrableHost(hostOf(u));
  if (!host) return false;
  const label = norm(host.split('.')[0]);
  return label === venue || label === `the${venue}`;
}

// Pure per-result acceptance decision for the SERP review census (#371 —
// Soundsphere/JonathanBaz class). Given one raw SERP hit, decides whether it
// counts as a discovered review URL for this show, applying the SAME
// review/show-match filters as the aggregator-article path above plus the
// generic-title disambiguation guard url-discovery.js uses for outlet-scoped
// discovery (a bare "<title> review" query has no site: restriction, so it's
// more exposed to wrong-show contamination on ambiguous titles). Extracted as
// a standalone function (CLAUDE.md §15) so the acceptance logic is unit-
// testable with fabricated SERP results, independent of live BD/SB/SERP
// availability (which, unlike this decision, is not something a test controls).
// @param {{url?: string, link?: string, title?: string, snippet?: string}} sr raw SERP result
// @param {{show: object, showInfo: object}} ctx show ({id,title}) + url-discovery's getShowInfo(show.id) shape
// @returns {string|null} normalized review URL if accepted, else null
// BRO-8982: this show's stored review-file publishDate for a URL (own dir + _pending), or null.
function storedPublishDateOf(show, u) {
  if (!show || !show.id || !u) return null;
  try { return storedPublishDateIndex(REVIEW_TEXTS_DIR, show.id, gapUrlIdentity).get(gapUrlIdentity(u)) || null; }
  catch { return null; }
}

function acceptSerpCensusResult(sr, { show, showInfo, priorVetted = false }) {
  const u = sr && (sr.url || sr.link);
  if (!u || !isReviewUrl(u)) return null;
  let passing = matchingTitleVariants(u, show, { context: 'census' });
  // BRO-7163 F02: an opaque URL (story.asp?ID=48291) has no title tokens to match. The SERP headline
  // stands in, but only on an outlet we know, so a random host's opaque page is not accepted on a headline alone.
  if (!passing.length && isOpaqueArticleUrl(u) && sr.title
      && (getKnownDomainMap().has(registrableHost(hostOf(u))) || getKnownDomainMap().has(publicationHostOf(u)))) {
    const hu = headlineAsUrl(sr.title);
    if (hu) passing = matchingTitleVariants(hu, show, { context: 'census' });
  }
  if (!passing.length) return null;
  // BRO-5732: fail closed. An unregistered host must show review-shaped evidence
  // (url/title/snippet), not merely avoid every known-bad pattern. `priorVetted`:
  // a URL seeded from the prior census already passed this once and its SERP
  // title/snippet are gone (BRO-5516), so it is not re-judged on a bare URL.
  if (!priorVetted && !(getKnownDomainMap().has(registrableHost(hostOf(u))) || getKnownDomainMap().has(publicationHostOf(u))) && !hasReviewEvidence(sr)) {
    candidateRejections.count++;
    candidateRejections.byReason['no-review-evidence'] = (candidateRejections.byReason['no-review-evidence'] || 0) + 1;
    return null;
  }
  // Different-work guard (BRO-4540). urlMatchesShow tolerates ONE missing token
  // on 3+ token titles (slug truncation), which on an un-scoped SERP query lets
  // a different work through: "A Thousand Natural Shocks" -> ['thousand',
  // 'natural','shocks'] accepted Lauren Gunderson's "Natural Shocks" URLs. For
  // the census, require EVERY title token in the URL path or in the SERP
  // title/snippet, and drop book-review/bookstore pages (the same title also
  // names novels).
  // BRO-6909: checked per billed title (titleVariants), so "Clifford Odets’
  // Waiting for Lefty" accepts a URL that carries every token of "Waiting for
  // Lefty". A 1-2 token variant already had to match all its tokens in the path.
  const tokens = titleTokens(show && show.title);
  {
    const segs = new Set(new URL(u).pathname.toLowerCase().split(/[\/\-_.\s]+/).filter(Boolean));
    const hay = new Set(titleTokens(`${sr.title || ''} ${sr.snippet || ''}`));
    // Same variant must pass both checks (review: billed-title n-1 tolerance
    // plus a different variant's bare token match reopened BRO-4540).
    const ok = passing.some(ts => ts.length < 3 || ts.every(t => segs.has(t) || hay.has(t)));
    if (!ok) return null;
  }
  if (isBookPageUrl(u)) return null;
  if (isOwnVenueUrl(u, show)) return null;
  // Stale-production guard (#872). The naive census arm runs WITHOUT the
  // after:/before: window on purpose (undated blog posts are exactly what it
  // exists to catch), which lets long-running titles drag their own history
  // in: a bare "The Car Man review" returns 2015 Sadler's Wells and 2022
  // Royal Albert Hall write-ups alongside the 2026 run. A URL that carries a
  // year in its path is cheap, reliable evidence — if that year predates this
  // production's window (and no priorRuns claim it), it is a different
  // production and does not belong in this show's gap list.
  // isUrlYearOutOfWindow (lib/gap-ingest-policy.js) is the single copy of this
  // check — a second, drifted copy is how a dash-form URL trips one guard
  // while staying invisible to the priorRuns escape hatch in the other.
  if (isUrlYearOutOfWindow(u, show)) return null;
  // BRO-6804: same year, earlier month (Fringe August run, UK tour leg).
  // BRO-8982: a stored review file's publishDate decides; the URL month is the fallback.
  if (isUrlMonthBeforeRun(u, show, storedPublishDateOf(show, u))) return null;
  // BRO-6804: a slug reading as a longer title (The Girls / School Girls vs Girls).
  if (titleExtendedInUrl(u, show, titleTokens)) return null;
  // BRO-6968: the title appears only as another house's name ("into-the-woods-review-bridge-theatre").
  if (titleOnlyAsOtherVenue(`${new URL(u).pathname} ${sr.title || ''} ${sr.snippet || ''}`, show, titleTokens)) return null;
  // Same-title production elsewhere (BRO-4190): the URL or SERP title names
  // another market's edition or a London house on a New York show.
  if (otherProductionUrlSignal(u, show, sr.title, { census: true }) || edinburghFringeUrlSignal(u, show) || phillyFringeUrlSignal(u, show)) return null;
  // BRO-7129: same title staged in another city or house (King Lear OB counted
  // Manchester, London, Chicago and New Orleans stagings as "known" reviews).
  const productionSignal = censusProductionSignal(u, sr.title, show);
  if (productionSignal) {
    candidateRejections.count++;
    const reason = productionSignal.signal === 'date-before-production' ? 'stored-date-before-production' : 'other-place';
    candidateRejections.byReason[reason] = (candidateRejections.byReason[reason] || 0) + 1;
    return null;
  }
  // BRO-8524: a review already live under a different-title show is that show's
  // (the Encores! La Cage reviews surfaced in the SF La Cage census).
  if (miscitationOwner(show, findCrossShowOwners(u, show.id, REVIEW_TEXTS_DIR), ssShowsById())) {
    candidateRejections.count++;
    candidateRejections.byReason['live-under-other-show'] = (candidateRejections.byReason['live-under-other-show'] || 0) + 1;
    return null;
  }
  // Weak-specificity gate (ship-check 2026-07-24): isGenericShowTitle's raw
  // word-count test misses titles that are 2+ words on paper but reduce to a
  // SINGLE significant token once titleTokens() strips stopwords/short words
  // — e.g. "Oh, Mary!" -> ['mary'], "Life of Pi" -> ['life'], even
  // "Trainspotting the Musical" -> ['trainspotting']. urlMatchesShow (just
  // above) actually matches on THAT token set, so the real acceptance bar for
  // those titles is a single generic word — an un-scoped SERP query (no
  // site: restriction, unlike the aggregator-article queries above) is more
  // exposed to wrong-show contamination on exactly these titles. Gate on
  // tokens.length, not just isGenericShowTitle's word count, so the
  // disambiguation check actually fires when it needs to.
  if ((isGenericShowTitle(show.title) || tokens.length <= 1) && canDisambiguateGenericTitle(showInfo)) {
    const hay = `${(sr.title || '')} ${u} ${(sr.snippet || '')}`.toLowerCase();
    if (!hasDisambiguator(hay, showInfo)) return null;
  }
  return normalizeReviewUrl(u);
}

// Within-run cache of fetched aggregator articles. Playbill Verdict often
// covers multiple shows in one article (e.g. a "Best of Off-Broadway" recap
// linked from 3-5 different shows' Verdict permalinks). Without this cache,
// the hourly cron fetches the same URL N times. P1 fix 2026-05-27
// (ship-check): cap BD credit burn at ~1 fetch per unique article per run.
const _articleCache = new Map();

// Run-level fetch health. A single un-scrapeable article is tolerated (logged
// + skipped) so the hourly audit doesn't crash on one bad URL — e.g. a BWW
// `/westend/` redirect that all providers fail. But if EVERY attempted article
// fetch throws, the scraper stack itself is down (dead Bright Data zone /
// exhausted ScrapingBee / no Playwright) — the run must still redden CI so the
// outage is visible. See plan-review 2026-05-31. `errors` counts hard throws
// (all providers failed); `empty` counts 200-but-no-content (can be a legit
// page with no matching links, so it does NOT count toward the outage floor).
const _fetchStats = { attempts: 0, errors: 0, empty: 0 };

// Discovery (SERP) health — companion to _fetchStats for the OTHER outage class.
// findAggregatorArticles swallows SERP errors (returns [] on failure,
// indistinguishable from "no coverage"). Without this counter, a total SERP/key
// outage makes every show report 0 articles → extractAggregatorReviewUrls is
// never called → _fetchStats.attempts stays 0 → the article-fetch floor can't
// fire, and the audit silently reports "no gaps" during a real blackout
// (ship-check 2026-06-01, both reviewers). Count SERP calls + errors so the
// floor below catches discovery outage too.
const _serpStats = { attempts: 0, errors: 0 };

async function extractAggregatorReviewUrls(articleUrl, show) {
  let html;
  if (_articleCache.has(articleUrl)) {
    html = _articleCache.get(articleUrl);
  } else {
    _fetchStats.attempts++;
    let r;
    try {
      r = await fetchPage(articleUrl);
    } catch (e) {
      // Per-URL scrape failure. Mirror audit-url-validation.js:392 — record the
      // throw, warn, continue. The run-level floor below still reddens CI if
      // the WHOLE collector is down (every attempted fetch threw).
      _fetchStats.errors++;
      console.log(`::warning::aggregator fetch failed (${hostOf(articleUrl) || articleUrl}): ${e.message.split('\n')[0].slice(0, 120)}`);
      // Do NOT cache null on a THROW: a transient failure shouldn't poison the
      // URL for other shows that share this article, and re-attempting on each
      // show keeps _fetchStats accurate so the outage floor fires on a real
      // blackout (ship-check 2026-06-01). Only legit empty-content is cached.
      return null;
    }
    if (!r?.content) {
      _fetchStats.empty++;
      _articleCache.set(articleUrl, null);
      return null;
    }
    html = r.content;
    // BRO-6716: an error page served as 200 has links, not reviews. Not cached:
    // the next run may get the real round-up.
    if (isServerErrorPageHtml(html)) {
      _fetchStats.errors++;
      console.log(`::warning::aggregator served a server error page (${hostOf(articleUrl) || articleUrl}); links skipped`);
      return null;
    }
    _articleCache.set(articleUrl, html);
  }
  if (html == null) return null;
  const $ = cheerio.load(html);
  const urls = new Set();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (!isReviewUrl(href)) return;
    if (!urlMatchesShowTitle(href, show, { context: 'article-link' })) {
      // BRO-7163 F02: an opaque href (story.asp?ID=48291) is judged on its link text / list item instead.
      if (!isOpaqueArticleUrl(href)) return;
      // Same bar as the SERP path: only a registered outlet host may be accepted on headline evidence.
      let hrefAbs = href;
      try { hrefAbs = new URL(href, 'https://base.invalid').href; } catch { /* keep raw */ }
      if (!(getKnownDomainMap().has(registrableHost(hostOf(hrefAbs))) || getKnownDomainMap().has(publicationHostOf(hrefAbs)))) return;
      const blockText = ($(el).closest('li,p,tr,dd,dt').first().text() || '').replace(/\s+/g, ' ').slice(0, 400);
      const hu = headlineAsUrl(`${$(el).text()} ${blockText}`);
      if (!hu || !urlMatchesShowTitle(hu, show, { context: 'article-link' })) return;
    }
    urls.add(normalizeReviewUrl(href));
  });
  // Production identity (2026-07-11): urlMatchesShow filters wrong SHOWS, not
  // wrong PRODUCTIONS — a same-title prior production's roundup passes it (the
  // 2018 TKAM Broadway RR → 77 "missing" 2018 URLs class). Date the ARTICLE
  // against this show's opening window; the caller marks out-of-window
  // articles' URLs priorRun (report-only, never auto-ingested). Computed per
  // (article, show) pair — a multi-show recap can be current for one show and
  // prior for another — so it lives outside the shared HTML cache.
  const identity = articleRunIdentity(html, show, articleUrl);
  // BRO-7116: the article's own headline (page content, never its URL) for the same-title New York check.
  const articleTitle = ($('meta[property="og:title"]').attr('content') || $('h1').first().text() || $('title').first().text() || '').trim();
  return { urls: [...urls], priorRun: identity.priorRun, publishDate: identity.publishDate, title: articleTitle };
}

// Coarse label for reporting WHY a file is excluded (shown in flaggedMisses detail).
function classifyShowFile(d) {
  if (d.wrongProduction) return 'wrongProduction';
  if (d.wrongShow) return 'wrongShow';
  if (d.isNonReview) return 'nonReview';
  if (d.duplicateOf) return 'duplicate';
  if (d.isRoundupArticle) return 'roundup';
  if (!(d.fullText && d.fullText.length >= 400) && !d.aggregatorStars && d.assignedScore == null) {
    return 'emptyBody';
  }
  return 'clean';
}

// Canonical coverage test: a dir file "covers" an aggregator-listed review only if
// the rebuild would actually INCLUDE it. classifyShowFile()==='clean' previously
// counted empty-body / url_content_mismatch / stub files as covered (they carry no
// wrong* flag) even though rebuild drops them for low content-tier — that blind spot
// let Glengarry WE's empty Times review read as "covered" while it was excluded from
// reviews.json. Delegating to isIncludableForRebuild keeps the gap audit's notion of
// "covered" identical to the rebuild's notion of "included" by definition.
function isCoveredFile(d, show) {
  // A file carried from the earlier-run entry (BRO-4759) is judged — and read from disk —
  // in the context of the entry whose folder holds it.
  const ctx = d._ctxShow || show;
  try {
    const filePath = d._file ? path.join(REVIEW_TEXTS_DIR, ctx.id, d._file) : null;
    return isIncludableForRebuild(d, ctx, filePath) === true;
  } catch (_) {
    return classifyShowFile(d) === 'clean';
  }
}

/** True when the show (or an earlier run carried onto it) holds a counted review at this link now (BRO-10565). */
function showCoversUrl(show, url, allShows, { loadFiles = loadDirFiles } = {}) {
  if (!show || !url) return false;
  const want = gapUrlIdentity(url);
  const files = loadFiles(show.id).concat(collectCarriedFiles(show, allShows, { loadFiles, isCovered: isCoveredFile }));
  return files.some(d => d.url && gapUrlIdentity(d.url) === want && isCoveredFile(d, show));
}

// Which guard excludes a file (explainExclusion reason), same context rules as
// isCoveredFile. Feeds the flaggedMisses `basis` (BRO-4971); reporting only.
function explainFileExclusion(d, show) {
  const ctx = d._ctxShow || show;
  const filePath = d._file ? path.join(REVIEW_TEXTS_DIR, ctx.id, d._file) : null;
  return explainExclusion(d, ctx, filePath);
}

// FLAGGED_RECOVERY_CAP + isRecoverableFlaggedFile moved to scripts/lib/flagged-recovery.js
// (CLAUDE.md §15) so the self-healing write-loop below and its unit test share one
// implementation. A flagged-out file is auto-recoverable ONLY in the merge-safe
// empty-body case (no usable fullText/stars/score, no wrong-production/wrong-show
// flag, not human-protected, under the cap). Re-fetching the aggregator's
// current-production URL then just FILLS the missing text (createOrMergeReviewFile
// merges, never clobbers). Stale-slug wrongProduction recovery is deliberately NOT
// automated — see the deferral note on the recovery loop in main().

const { lastNewReviewAt, hasRecentReviewActivity } = require('./lib/collection-phase');

// A closed show stays auditable through the window plus a week of grace (BRO-7163 F05).
const CLOSED_GRACE_DAYS = 7;
function closedShowStillInWindow(diffDays, windowDays) {
  return diffDays >= -3 && diffDays <= windowDays + CLOSED_GRACE_DAYS;
}

function isShowEligible(show) {
  // Recency falls back openingDate → previewsStartDate. This used to be a bare
  // `if (!show.openingDate) return false`, which made this audit — the one whose
  // entire job is catching "Playbill Verdict lists 9 reviews, we have 3" —
  // structurally blind to every show still in previews. On 2026-08-12 The
  // Winter's Tale and An American Daughter both had a live BWW roundup and a
  // Playbill Verdict article, 11 and 9 discovered review URLs, zero collected
  // text, and this audit never looked at either of them.
  const recencyDate = showRecencyKey(show);
  if (recencyDate === NO_DATE_SENTINEL) return false;
  // --include-closed: also audit closed shows (one-time back-catalogue backfill).
  // Without it, only currently open/previews shows are checked (the default cron).
  const opened = new Date(recencyDate);
  const today = new Date();
  const diffDays = (today - opened) / 86400000;
  // BRO-7163 F05: a short-run show that closed inside (or just after) the opening window is still
  // owed its late reviews. Without this a 12-day Off-West End run left the audit the day it closed.
  if (!includeClosed && !['open', 'previews'].includes(show.status)) {
    return show.status === 'closed' && closedShowStillInWindow(diffDays, windowDays);
  }
  // Eligible if opened within window OR in pre-opening (<=3 days from now)
  if (diffDays >= -3 && diffDays <= windowDays) return true;
  // BRO-4770: a show past the window stays in scope while it is still collecting
  // reviews (a review first seen in the last 10 days), so a late review re-enters it.
  if (['open', 'previews'].includes(show.status)) {
    return hasRecentReviewActivity(lastNewReviewAt(path.join(REVIEW_TEXTS_DIR, show.id)));
  }
  return false;
}

async function auditShow(show, opts = {}) {
  const result = {
    showId: show.id,
    title: show.title,
    openingDate: show.openingDate,
    status: show.status,
    category: show.category,
    // BRO-6804: the census adapter re-derives run-window noise from the stored row.
    ...(show.previewsStartDate ? { previewsStartDate: show.previewsStartDate } : {}),
    ...(show.category === 'tour' && show.venue ? { venue: show.venue, market: show.market } : {}),
    ...(Array.isArray(show.priorRuns) && show.priorRuns.length ? { priorRuns: show.priorRuns } : {}),
    aggregatorArticles: [],
    aggregatorListedUrls: [],
    dirFiles: 0,
    dirClean: 0,
    inReviewsJson: 0,
    missing: [],         // urls listed by aggregator but not in dir
    dirOnly: [],         // urls in dir but not on aggregator (FYI, not necessarily bad)
    flaggedMisses: [],   // urls listed by aggregator that ARE in dir but flagged out
    citedNoUrl: [],      // WE reference rows with no URL (WET tables) whose outlet has no covered file — alert-only, never auto-ingestable
    weReference: null,   // WE reference source health ({sources, rowCount, allSourcesFailed})
    serpCensus: null,    // SERP review census health ({ran, query, resultCount, urlsFound} or {ran:false, reason})
    // Per-show tally of candidate URLs the canonical classifier rejected (task
    // #1073, W3.E defense-in-depth): makes filtering VISIBLE in the audit +
    // digest instead of silently shrinking the candidate set. A junk-harvest
    // regression shows up here as a spike, not as phantom "missing reviews".
    candidatesRejected: { count: 0, byReason: {} },
    // Candidates suppressed because the SAME outlet's review is already held
    // for this show under another registered host (The Pass / one-minute-critic
    // Substack move, 2026-08-03). Recorded, never silently dropped — same rule
    // as candidatesRejected above.
    dedupedVariants: [],
  };
  const rejStartCount = candidateRejections.count;
  const rejStartByReason = { ...candidateRejections.byReason };

  const articles = await findAggregatorArticles(show);
  result.aggregatorArticles = articles;

  const aggUrls = new Set();
  const urlSources = new Map();
  const addSourceUrl = (url, source, sourceUrl = null) => {
    aggUrls.add(url);
    if (!urlSources.has(url)) urlSources.set(url, []);
    const sources = urlSources.get(url);
    if (!sources.some(s => s.source === source && s.sourceUrl === sourceUrl)) sources.push({ source, sourceUrl });
  };
  // Broadway-path production identity: URLs cited ONLY by out-of-window
  // (prior-production) articles are priorRun → ingest-blocked. A URL also cited
  // by a current-run article stays ingestable (the current citation vouches).
  const bwCurrentUrls = new Set();
  const bwPriorCandidateUrls = new Set();
  // BRO-5627: URLs from a current-run article with NO readable date
  // (articleRunIdentity fails open). Cited only by such articles, a URL has no
  // production identity at all, so its ingest must resolve a date of its own.
  const bwDatelessCandidateUrls = new Set();
  for (const art of articles) {
    const extracted = await extractAggregatorReviewUrls(art, show);
    if (!extracted) continue;
    // BRO-8524: a roundup whose reviews another (different-title) show already holds live is
    // that show's article, not a list of this show's missing reviews.
    const otherOwner = articleMiscitationOwner(show, extracted.urls,
      (u) => findCrossShowOwners(u, show.id, REVIEW_TEXTS_DIR),
      (u) => showDirHoldsUrl(path.join(REVIEW_TEXTS_DIR, show.id), u), ssShowsById());
    if (otherOwner) {
      // The article stays in aggregatorArticles: dropping it made a show whose only roundup was
      // another show's read as aggregator-blind. Only its URLs are skipped.
      (result.otherShowArticles = result.otherShowArticles || []).push({ url: art, ownerShowId: otherOwner.ownerId, owned: otherOwner.owned, total: otherOwner.total });
      console.log(`  ↪  aggregator article belongs to ${otherOwner.ownerId} (${otherOwner.owned}/${otherOwner.total} of its URLs live there): ${art} — skipped for ${show.id}`);
      continue;
    }
    // BRO-7116: a New York roundup for a same-titled Broadway/Off-Broadway show is not a regional or tour staging's.
    const siblingOwner = siblingRunArticleOwner(show, extracted.title, extracted.publishDate, opts.allShows || getAllShowsForShowScore());
    if (siblingOwner) {
      (result.otherShowArticles = result.otherShowArticles || []).push({ url: art, ownerShowId: siblingOwner, owned: 0, total: extracted.urls.length, reason: 'same-title-new-york-run' });
      console.log(`  ↪  New York roundup for the same-titled ${siblingOwner}: ${art} — skipped for ${show.id}`);
      continue;
    }
    for (const u of extracted.urls) {
      addSourceUrl(u, 'aggregator-article', art);
      if (extracted.priorRun) bwPriorCandidateUrls.add(u);
      else if (!extracted.publishDate) bwDatelessCandidateUrls.add(u);
      else bwCurrentUrls.add(u);
    }
    if (extracted.priorRun) {
      result.priorRunArticles = result.priorRunArticles || [];
      result.priorRunArticles.push({ url: art, publishDate: extracted.publishDate });
      console.log(`  ⏮  prior-production article (published ${extracted.publishDate || '?'}, opening ${show.openingDate}): ${art} — its ${extracted.urls.length} URL(s) are report-only`);
    } else if (!extracted.publishDate && extracted.urls.length > 0) {
      // Fail-open observability (codex review 2026-07-11): Playbill/BWW roundup
      // articles reliably carry OpenGraph/JSON-LD dates, so a dateless one means
      // metadata drift — and the production-identity gate is silently OFF for it.
      console.log(`::warning::no publish date extracted from aggregator article ${art} (${show.id}) — production-identity gate fails open for its ${extracted.urls.length} URL(s)`);
    }
  }
  // A dateless current article still vouches against a prior-run one (the
  // pre-BRO-5627 behavior); only a dated current article clears datelessness.
  const bwPriorRunUrls = new Set([...bwPriorCandidateUrls].filter(u => !bwCurrentUrls.has(u) && !bwDatelessCandidateUrls.has(u)));
  const bwDatelessOnlyUrls = new Set([...bwDatelessCandidateUrls].filter(u => !bwCurrentUrls.has(u)));

  // Show Score per-show page → direct outlet review URLs. Show Score covers
  // off-Broadway (unlike DTLI, which is Broadway-only) — it lands later and lists
  // fewer reviews than Playbill/BWW, but the hourly audit eventually reconciles a
  // review that surfaced only there. We PAGINATE (Show Score renders only the
  // first 8; the rest come from /paginate_critic_reviews — The Receptionist has
  // 13). The "Read more" links are show-page-vouched, so we do NOT title-match
  // them — that lets opaque outlet URLs through (Lighting & Sound America uses
  // story.asp?ID=… with no title in the path, which title-matching rejected, so
  // L&SA was systematically missed across shows, 2026-06-06). isReviewUrl still
  // strips ticketing/maps/form links.
  //
  // Production identity (BRO-1412): Show Score keeps ONE page per title (the
  // current or most recent production), with no roundup article to date via
  // articleRunIdentity — it links straight to each outlet's own review. A
  // revival's page can still surface a prior production's review (e.g. an
  // outlet's own old notice still linked from the show's page). Fall back to
  // the URL-embedded-year signal (same one the SERP census applies) so a
  // stale-year Show Score URL is tagged priorRun and permanently ingest-
  // blocked rather than silently treated as current-run.
  const ssPriorRunUrls = new Map(); // url -> priorRunSource
  const weListingDates = new Map(); // url -> { date, source } from a current-run WE round-up post (BRO-6801)
  const ssTileDates = new Map();    // url -> Show Score tile review date (BRO-6801 fallback publish date)
  try {
    const { showScoreUrlForShow, fetchAllShowScoreCriticTiles } = require('./lib/show-score-discover');
    const { isShowScoreTileDateOutOfRun } = require('./lib/gap-ingest-policy');
    const { showScoreSiblingPriorRunSources } = require('./lib/show-score-gap-identity');
    const ssUrl = showScoreUrlForShow(show, getShowScoreUrlMap(), opts.allShows || getAllShowsForShowScore());
    if (ssUrl) {
      const fetchHtml = async (u) => {
        const r = await fetchPage(u, { timeout: 45000 });
        return (typeof r === 'string') ? r : ((r && (r.content || r.html || r.body)) || '');
      };
      const tiles = await fetchAllShowScoreCriticTiles(ssUrl, fetchHtml);
      const siblingSources = showScoreSiblingPriorRunSources(tiles, show, opts.allShows || getAllShowsForShowScore());
      for (const tile of tiles) {
        const u = tile.url;
        if (!isReviewUrl(u)) continue;
        const norm = normalizeReviewUrl(u);
        addSourceUrl(norm, 'show-score', ssUrl);
        if (tile.date) ssTileDates.set(norm, tile.date);
        if (isUrlYearOutOfWindow(norm, show)) ssPriorRunUrls.set(norm, 'show-score-url-year');
        // BRO-6629: the tile's own review date. Show Score keeps one page per
        // title, and a prior run's year-less URLs passed the URL-year check.
        else if (isShowScoreTileDateOutOfRun(tile.date, show)) ssPriorRunUrls.set(norm, 'show-score-tile-date');
        else if (siblingSources.has(u)) ssPriorRunUrls.set(norm, siblingSources.get(u));
        else {
          const sig = otherProductionUrlSignal(norm, show);
          if (sig) ssPriorRunUrls.set(norm, `show-score-${sig.signal}`);
          else {
            // BRO-8524: a tile whose URL a different-title show already holds live is a Show Score miscitation.
            const owner = miscitationOwner(show, findCrossShowOwners(norm, show.id, REVIEW_TEXTS_DIR), ssShowsById());
            if (owner) ssPriorRunUrls.set(norm, `show-score-cited-for-other-show:${owner}`);
          }
        }
      }
    }
  } catch (e) {
    if (verbose) console.error(`  Show Score discovery error for ${show.id}: ${e.message}`);
  }

  // ---- SERP review census (completeness reference, 2026-07-23) ----
  // Playbill/BWW/WET/TR/LBO/Show Score above are all EDITOR-CURATED references —
  // they only see outlets those editors chose to cite. Trainspotting WE
  // (2026-07-23): a manual "<title> review" Google sweep surfaced 2 published
  // reviews (soundspheremag.com, jonathanbaz.com) NO aggregator cited —
  // invisible to every reference above by construction. This runs the SAME
  // search a human does, through the existing BD/SB/Scrapingdog chain, scoped
  // to the opening window and cooldown-gated (checkpoint) to bound SERP spend
  // (SB has hit its monthly cap before — #224). Kill switch: SERP_GAP_CENSUS_DISABLED=1.
  const serpCensusUrls = new Set();
  if (process.env.SERP_GAP_CENSUS_DISABLED !== '1') {
    const inWindowNow = censusWindowDays !== undefined
      ? inOpeningWindow(show, Date.now(), censusWindowDays)
      : inOpeningWindow(show);
    const cooldownRaw = parseInt(process.env.SERP_CENSUS_COOLDOWN_HOURS || '', 10);
    const cooldownHours = Number.isFinite(cooldownRaw) ? cooldownRaw : censusCooldownHoursFor(show);
    if (shouldRunSerpCensus({ inWindow: inWindowNow, lastRunAt: opts.lastCensusAt || null, cooldownHours })) {
      const showInfo = getShowInfo(show.id);
      // Every show gets whatever scoped follow-up queries its metadata
      // supports (venue token, creative surname) — no title-ambiguity
      // trigger — PLUS the naive "<title> <venue> review" arm read three
      // pages deep, which is literally what the owner types. Rationale +
      // rejected alternatives documented on buildCensusQueries /
      // buildCensusPlan (serp-review-census.js).
      const naivePagesRaw = parseInt(process.env.SERP_CENSUS_NAIVE_PAGES || '', 10);
      const plan = buildCensusPlan(show, {
        creativeNames: showInfo.creativeNames || [],
        ...(Number.isFinite(naivePagesRaw) ? { naivePages: naivePagesRaw } : {}),
      });
      if (plan.length) {
        const dateRange = calculateDateWindow(show);
        const queryStatus = [];
        const hiddenRows = [];
        for (const step of plan) {
          const hidden = [];
          try {
            // preferSpeed:false (BD-first) — this is a background completeness
            // sweep, not a user-waiting flow, and BD is the cheaper provider
            // (matches brand-mention-serp.js's SB-conservation posture).
            // Collect hidden rows without enabling the throttled opaque-token resolver.
            const serpResults = await serpQuery(step.query, {
              dateRange: step.useDateRange ? dateRange : null,
              preferSpeed: false,
              page: step.page,
              geo: step.geo,
              hiddenRows: hidden,
            });
            hiddenRows.push(...hidden);
            // BRO-7162 F14: serpQuery returns null when every provider is unavailable. That is a failed
            // query, not an empty answer; recording it ok:true let a dead provider stamp the cooldown.
            if (serpResults === null && hidden.length === 0) {
              queryStatus.push({
                arm: step.arm, query: step.query, page: step.page, geo: step.geo,
                ok: false, results: 0, accepted: 0, error: 'serp-provider-unavailable',
              });
              continue;
            }
            let accepted = 0;
            for (const sr of serpResults || []) {
              const url = acceptSerpCensusResult(sr, { show, showInfo });
              if (url && !serpCensusUrls.has(url)) accepted++;
              if (url) serpCensusUrls.add(url);
            }
            queryStatus.push(hiddenQueryStatus({
              arm: step.arm, query: step.query, page: step.page, geo: step.geo,
              ok: true, results: (serpResults || []).length, accepted, error: null,
            }, hidden));
          } catch (e) {
            const err = clipRedacted(e.message || '', 120); // BRO-9050: persisted to the public audit file
            queryStatus.push({
              arm: step.arm, query: step.query, page: step.page, geo: step.geo,
              ok: false, results: 0, accepted: 0, error: err,
            });
            console.error(`::error::SERP census query failed for ${show.id} (${step.arm}: ${step.query} p${step.page}): ${err}`);
          }
        }
        const recovered = await discoverHiddenReviews(hiddenRows, [...loadDirFiles(show.id).map(r => r.url), ...serpCensusUrls], {
          show, resolveOutlet: resolveOutletFromUrl, endpoints: SITE_SEARCH_ENDPOINTS, search: searchOutletSite,
          accept: sr => acceptSerpCensusResult(sr, { show, showInfo }),
        });
        for (const url of recovered.urls) serpCensusUrls.add(url);
        const okCount = queryStatus.filter(q => q.ok).length;
        // Which failures may burn the cooldown? The scoped arms are the census's
        // floor — if any of those failed, the pass was not a census. The naive
        // arm is deeper and more pages, so it is the likeliest to flake; before
        // #872 there were 1-3 arms and "all must succeed" was cheap, but with 6
        // arms an "all" rule means one chronically-failing deep page pins
        // complete:false forever, the cooldown never stamps, and the census
        // re-fires every cycle on every in-window show (~4,000 calls/day for a
        // single bad show — ship-check 2026-08-02). So: all scoped arms must
        // succeed AND the naive arm must have produced at least one good page.
        const censusComplete = isCensusPassComplete(queryStatus);
        // Hidden links make coverage incomplete, but do not refire the whole
        // paid census hourly when the provider persistently hides its links.
        const cooldownEligible = isCensusPassComplete(queryStatus.map(({ hidden, ...status }) => status));
        // `cooldownEligible` gates the checkpoint in main(): a partial or
        // total provider outage must NOT burn the cooldown, or a dead/flaky
        // provider silently sleeps the census through the whole opening
        // window (ship-check 2026-07-25 — the first cut stamped off "any
        // query ran", which let one surviving low-value query mask a failed
        // primary for 6h). `ran` stays "did any census work happen" for
        // reporting; `queriesOk`/`queryStatus` keep per-arm truth so a
        // partially-degraded pass is still visible even when it stamps.
        result.serpCensus = {
          ran: okCount > 0,
          complete: censusComplete,
          cooldownEligible,
          query: plan[0].query,
          queryStatus,
          queriesOk: okCount,
          queriesTotal: plan.length,
          resultCount: serpCensusUrls.size,
          error: okCount === plan.length ? null : (queryStatus.filter(q => !q.ok).map(q => q.error)[0] || null),
        };
      }
    } else {
      result.serpCensus = { ran: false, reason: inWindowNow ? 'cooldown' : 'out-of-window' };
    }
    // BRO-5516: ALWAYS keep the prior census's URLs in play (see priorCensusUrls), whether
    // this run's census was skipped (window exit / cooldown) or ran. A SERP pass is not
    // deterministic: re-running it (targeted runs force cooldown 0) returns a different
    // result set, so a candidate the last pass found can vanish and trip the blast-radius
    // candidateCount guard (the-bodyguard-tour-2026 2:9 -> 2:8, 2026-10-24).
    // Re-vet each with the CURRENT show-relevance rules so a tightened rule retires
    // stale URLs; seeded URLs stay census-tagged = report-only unless SERP_CENSUS_INGEST.
    // showInfo omitted on purpose: the generic-title disambiguation gate needs the SERP
    // title/snippet we no longer have, and would reject every URL of a one-word title.
    seedPriorCensusUrls(serpCensusUrls, opts.priorCensusUrls, (u) => acceptSerpCensusResult({ url: u }, { show, showInfo: {}, priorVetted: true }));
  }
  // BRO-5252: census provenance is census-ONLY. A URL an aggregator also cites is
  // an aggregator-cited gap; tagging it serpCensus would report-only it and (via
  // currentRunUncollected) hide it from the opening-window alert.
  // BRO-6910: every URL gather-reviews' cross-show URL guard dropped for this
  // show is a citation the site does not carry. Feeding it in as a source makes
  // a dropped review MISSING (slow-market-grade FAILs) unless it went live some
  // other way, instead of the drop vanishing from every audit.
  // A row whose URL is live under another show was a correct drop (real
  // contamination, owned elsewhere), so it is not a gap here. Any other show, not
  // only the one the guard named: BRO-6968's guard named Into the Woods 2022
  // (Broadway) for London reviews live under the Bridge Theatre production.
  const crossShowDrops = readCrossShowUrlRows({ showId: show.id });
  if (crossShowDrops.length) {
    const canon = (u) => canonicalizeUrlForDedup(u) || u;
    for (const row of crossShowDropsOwedHere(crossShowDrops, loadReviews(), show.id, canon, { show, tokensOf: titleTokens, dateOf: (u) => storedPublishDateOf(show, u) })) {
      if (!isReviewUrl(row.url)) continue;
      addSourceUrl(normalizeReviewUrl(row.url), 'cross-show-url-drop', row.sourceUrl || null);
    }
  }
  const serpCensusOnlyUrls = new Set([...serpCensusUrls].filter(u => !aggUrls.has(u)));
  for (const u of serpCensusUrls) addSourceUrl(u, 'serp-census');

  // ---- West End reference (completeness gate, 2026-07-10) ----
  // Playbill/BWW above are Broadway aggregators; for WE shows they find ~nothing,
  // which made "no gaps" vacuous (TKAM 2026: 6 live, 15 recoverable, zero alarms).
  // Reference = union of outlets cited by WET / theatre.reviews / LBO roundups,
  // via the same discovery libs the opening-night poller uses. Scoped to the
  // opening window so the 1095d back-catalogue grind doesn't fetch 4 aggregators
  // for all 362 WE shows every cycle. Kill switch: WE_GAP_REFERENCE_DISABLED=1.
  const weRefUrls = new Set();
  const weRefPriorRunUrls = new Set();
  const weRefUrlSources = new Map();  // normalized URL → Set of citing sources
  // normalized URL → {stars, source} from the first current-run citing row that
  // carries a star rating. Feeds the paywall star-fallback in recovery (The
  // Stage class): when the text can't be fetched, the citing roundup's stars
  // still make the review scoreable.
  const weRefUrlStars = new Map();
  const weRefNoUrlRows = [];
  let weRefData = null;
  // Per-source corroboration counts ({src: {cited, corroborated}}) — feeds the
  // proving tracker's aggregatorAccuracy (each source's citations vs reality).
  const weRefPerSource = {};
  const bumpPerSource = (src, corroborated) => {
    const e = weRefPerSource[src] = weRefPerSource[src] || { cited: 0, corroborated: 0 };
    e.cited++;
    if (corroborated) e.corroborated++;
  };
  // 45 days, not the 21-day opening window (BRO-4956): small-house London reviews
  // and the round-ups that list them keep arriving for weeks. On 2026-10-10, 18
  // shows that opened 3-8 weeks earlier still lacked 53 reviews a round-up linked.
  if (process.env.WE_GAP_REFERENCE_DISABLED !== '1' && isWeShow(show) && inOpeningWindow(show, Date.now(), WE_REFERENCE_WINDOW_DAYS)) {
    try {
      const weRef = await getWeReferenceRows(show, { dryRun, log: (m) => { if (verbose) console.log(m); } });
      weRefData = weRef;
      result.weReference = { rowCount: weRef.rows.length, sources: weRef.sources, allSourcesFailed: weRef.allSourcesFailed };
      // Health floors (plan-review 2026-07-09): a broken detector must ALARM,
      // never read as "no gaps" — that vacuous green is the failure this gate exists to kill.
      if (weRef.allSourcesFailed) {
        console.error(`::error::WE reference blackout for ${show.id} — all WE aggregator discoveries errored; "no gaps" for this show is NOT meaningful this run.`);
      }
      for (const [src, st] of Object.entries(weRef.sources)) {
        if (!st.emptyParse) continue;
        // Passive (archive-only) sources are bonus coverage: a 0-row archive is
        // a stale paywall-stub artifact or parser drift — visible, but not a
        // detector failure of the live reference (QA review 2026-07-11).
        if (st.passive) console.log(`::warning::WE reference ${src} archive for ${show.id} parsed 0 rows (paywall-stub archive or parser drift) — source skipped this run.`);
        else console.error(`::error::WE reference empty-parse for ${show.id} — ${src} roundup was found but parsed 0 rows (parser drift?). Detector failure, not zero citations.`);
      }
      for (const row of weRef.rows) {
        if (row.url) {
          if (!isReviewUrl(row.url)) continue;
          const u = normalizeReviewUrl(row.url);
          addSourceUrl(u, row.source, row.sourceArticleUrl);
          weRefUrls.add(u);
          if (row.listingDate && !weListingDates.has(u)) weListingDates.set(u, { date: row.listingDate, source: row.source });
          // Source attribution is CURRENT-RUN only (QA review 2026-07-11): a
          // source's prior-run citation must not earn corroboration credit for
          // (or vouch trust on) a URL its current roundup never cited.
          if (!row.priorRun) {
            if (!weRefUrlSources.has(u)) weRefUrlSources.set(u, new Set());
            weRefUrlSources.get(u).add(row.source);
            if (typeof row.stars === 'number' && row.stars > 0 && !weRefUrlStars.has(u)) {
              weRefUrlStars.set(u, { stars: row.stars, source: row.source });
            }
          }
          if (row.priorRun) weRefPriorRunUrls.add(u);
        } else {
          weRefNoUrlRows.push(row);
        }
      }
      // Current-run rows first (stable): the outlet-dedup loop below is
      // first-row-wins, and a prior-run citation must never shadow a current-run
      // citation of the same outlet (QA review 2026-07-11 — a shadowed current
      // gap would be mislabeled priorRun and lose its 24h alert re-ping).
      weRefNoUrlRows.sort((a, b) => (a.priorRun ? 1 : 0) - (b.priorRun ? 1 : 0));
    } catch (e) {
      console.error(`::error::WE reference failed for ${show.id}: ${(e.message || '').slice(0, 120)}`);
    }
  }

  // BRO-5133: honor the show's _blocklist.json, the list ingest-review-from-url.js
  // and gather-reviews.js already refuse. Without it an operator-blocked URL (a
  // wrong-production review, a news item) stayed "missing" and re-alerted forever.
  // Dropped before aggregatorListedUrls so the census can't count it as covered.
  {
    const blocklist = loadBlocklist(path.join(REVIEW_TEXTS_DIR, show.id));
    for (const u of [...aggUrls]) {
      if (!findBlockedEntry(blocklist, u)) continue;
      aggUrls.delete(u);
      candidateRejections.count++;
      candidateRejections.byReason['show-blocklist'] = (candidateRejections.byReason['show-blocklist'] || 0) + 1;
    }
  }
  result.aggregatorListedUrls = [...aggUrls];
  if (aggUrls.size === 0 && weRefNoUrlRows.length === 0) {
    tallyRejections(result, rejStartCount, rejStartByReason);
    return result;
  }

  // BRO-4759: the rebuild carries a declared earlier run's reviews onto this entry, so a URL
  // held in that entry's folder is covered here. Without this, a returning show's audit lists
  // the earlier run's reviews as missing, re-ingests them every hour (they land nowhere: the
  // URL already lives in the sibling folder) and its Coverage Verdict never leaves "incomplete".
  const dirData = loadDirFiles(show.id).concat(
    collectCarriedFiles(show, opts.allShows, { loadFiles: loadDirFiles, isCovered: isCoveredFile }),
  );
  result.dirFiles = dirData.length;

  // Map dir files by hostname (multiple files per host possible)
  const dirByHost = new Map();
  for (const d of dirData) {
    const h = hostOf(d.url || '');
    if (!h) continue;
    if (!dirByHost.has(h)) dirByHost.set(h, []);
    dirByHost.get(h).push(d);
    if (isCoveredFile(d, show)) result.dirClean++;
  }

  const reviewsJson = loadReviews();
  const showReviews = reviewsJson.filter(r => r.showId === show.id);
  result.inReviewsJson = showReviews.length;
  const showLiveKeys = liveKeysFromReviews(showReviews);
  const liveUrlNorm = u => canonicalizeUrlForDedup(u) || u;
  const showLiveUrls = new Set(showReviews.filter(r => r && r.url).map(r => liveUrlNorm(r.url)));

  // URLs of files we already hold AND count as covered for this show. Used by
  // the alias-variant check below; deliberately covered-only, so a flagged or
  // excluded file can never vouch for a candidate.
  // Carried files (BRO-4759) vouch for their own URL only, never as a same-outlet variant.
  const coveredUrls = dirData.filter(d => d.url && !d._exactMatchOnly && isCoveredFile(d, show)).map(d => d.url);
  // Registry host -> outletId, plus the set of hosts 2+ outlets claim. The
  // ambiguous set is why this uses outlet-canonicalize's map and not the
  // audit's own getKnownDomainMap(), which resolves a contested host to one
  // arbitrary outlet (last writer wins) — good enough for labelling a gap,
  // not good enough for HIDING one.
  const { domainToOutlet: aliasOutletMap, ambiguous: ambiguousHosts } = _buildDomainMap();

  // For each aggregator-listed URL: is it covered locally?
  const knownDomains = getKnownDomainMap();
  for (const aggUrl of aggUrls) {
    const aggHost = hostOf(aggUrl);
    if (!aggHost) continue;
    // BRO-6640: timeout.com is shared by two editions and the domain map keeps the
    // last one (timeout-london); the URL path decides, as every writer does.
    // BRO-6716: Blogger country mirrors and open.substack.com/pub/<name> links
    // resolve to the host the registry lists (publicationHostOf).
    const _hostOutlet = knownDomains.get(aggHost) || knownDomains.get(publicationHostOf(aggUrl)) || null;
    const knownOutletId = _hostOutlet ? resolveUrlEditionOutletId({ outletId: _hostOutlet, url: aggUrl }).outletId : null;
    // W3.D (task #1073): coverage is exact-URL first. Host-level fallback only
    // counts dir files whose OWN url is itself a plausible review URL (or has
    // no url — manual entries) — a BWW /shows/…/cast stub must not "cover"
    // the BWW hub URL and hide a genuine gap (The Vessel, 2026-08-05).
    // A stored copy on the registered host (slleiter.blogspot.com) covers the
    // same review cited on a mirror (slleiter.blogspot.co.uk), BRO-6716.
    const _pubHost = publicationHostOf(aggUrl);
    const dirFilesAll = [...(dirByHost.get(aggHost) || []),
      ...(_pubHost && _pubHost !== aggHost ? (dirByHost.get(_pubHost) || []) : [])];
    const aggNorm = gapUrlIdentity(aggUrl);
    const exactMatches = dirFilesAll.filter(d => d.url && gapUrlIdentity(d.url) === aggNorm);
    const dirFiles = exactMatches.length > 0
      ? exactMatches
      : hostFallbackVouchers(
        // A carried file (BRO-4759) must not vouch for a DIFFERENT URL on its host: the
        // February NYT review would hide a new nytimes.com review of the return.
        dirFilesAll.filter(d => !d._exactMatchOnly && (!d.url || classifyReviewUrl(d.url).ok)),
        d => isCoveredFile(d, show),
        aggUrl, // BRO-7163 F10: a sibling review on the same host must not vouch for this one
      );
    if (dirFiles.length === 0) {
      // Before calling it missing: is this the SAME outlet's review we already
      // hold, published on another host that outlet has registered? The Pass
      // (2026-08-03) was reported as missing a one-minute-critic review we held
      // the whole time — the census found the Substack mirror
      // (1minutecritic.substack.com/p/…) while the file carried the .com URL,
      // and the two paths don't match so no URL-level dedupe could see it. That
      // phantom gap helped get the show deleted from the newsletter.
      const variant = sameOutletUrlVariant({
        candidateUrl: aggUrl,
        heldUrls: coveredUrls,
        domainToOutlet: aliasOutletMap,
        ambiguous: ambiguousHosts,
        hostOf,
      });
      if (variant.dup) {
        // Recorded, never silently dropped — same rule as candidatesRejected:
        // a filter that shrinks the candidate set invisibly is how a real gap
        // would eventually hide behind this one.
        result.dedupedVariants.push({
          url: aggUrl, host: aggHost, matchedUrl: variant.matchedUrl,
          outletId: variant.outletId, reason: variant.reason,
        });
        continue;
      }
      // BRO-7147: a Squarespace origin-host copy of a review held at its custom domain.
      const mirror = platformOriginMirrorOf({ candidateUrl: aggUrl, heldUrls: coveredUrls });
      if (mirror.dup) {
        result.dedupedVariants.push({ url: aggUrl, host: aggHost, matchedUrl: mirror.matchedUrl, outletId: null, reason: mirror.reason });
        continue;
      }
      // BRO-5489: an aol/yahoo/msn reprint of a review we already hold (the
      // portal is never the outlet; the Antigone Exits AOL copy of the
      // Guardian review re-alerted hourly). Recorded like the variant above.
      const reprint = syndicatedReprintOf({
        candidateUrl: aggUrl,
        heldFiles: dirData.filter(d => !d._exactMatchOnly && isCoveredFile(d, show)),
        showTitle: show.title,
        venue: show.venue,
      });
      if (reprint.dup) {
        result.dedupedVariants.push({ url: aggUrl, host: aggHost, matchedUrl: reprint.matchedUrl, outletId: null, reason: reprint.reason });
        continue;
      }
      // BRO-8982: carry the stored publishDate so the merge-time and grade-time noise gates (which see
      // only this row, no ctx.dateOf) decide on it instead of the URL month.
      const storedDate = storedPublishDateOf(show, aggUrl);
      result.missing.push(storedDate ? { url: aggUrl, host: aggHost, knownOutletId, publishDate: storedDate } : { url: aggUrl, host: aggHost, knownOutletId });
    } else {
      const clean = dirFiles.filter(d => isCoveredFile(d, show));
      if (clean.length === 0) {
        // recoverable = at least one excluded file for this host is empty-body or
        // explicitly marked needsRefetch (Guardian stale-slug guard). Those can be
        // healed by re-fetching the aggregator's CURRENT-production URL. Genuine
        // wrong-show / manually-protected exclusions are NOT recoverable.
        const recoverableFile = dirFiles.find(d => isRecoverableFlaggedFile(d));
        // BRO-4971: humanExcluded vs automatedExcluded + which detector (basis).
        // BRO-5514/6687: a pointer is held when it resolves (bare names against the file's
        // owning show) to another counted file of that SAME owning show.
        const isHeldFile = makeHeldFileResolver(dirData, show.id, x => isCoveredFile(x, show));
        const { exclusion, basis, confirmedNonReview, confirmedBasis } = classifyFlaggedMiss(
          dirFiles, d => explainFileExclusion(d, show), isHeldFile, isRoundupUrl);
        // BRO-6716 class H: a copy (duplicateOf / syndicated reprint) of a review
        // that is live is not a gap. Originals: the duplicateOf target, the
        // syndication pointer (bare or '<show>/<file>'), the known-pair primary.
        const copyOfLiveReview = isCopyOfLiveReview(dirFiles, basis, showLiveKeys, d => {
          const out = [];
          for (const ptr of [d.duplicateOf, d.syndicatedPrimaryFile]) {
            if (typeof ptr !== 'string' || !ptr) continue;
            const f = path.basename(ptr);
            const hit = dirData.find(x => x._file === f && x !== d);
            if (hit) out.push(hit);
          }
          const outlet = normalizeOutletId(d.outletId || d.outlet || '');
          for (const p of getSyndicationPrimaries(d.criticName, outlet, { show })) out.push({ outletId: p, criticName: d.criticName });
          return out;
        });
        result.flaggedMisses.push({
          url: aggUrl,
          host: aggHost,
          knownOutletId,
          recoverable: !!recoverableFile,
          recoverableFile: recoverableFile ? recoverableFile._file : null,
          // Carry the EXISTING file's outletId + criticName so the recovery
          // re-ingest writes back into the SAME slug (createOrMergeReviewFile
          // resolves by outletId+criticName) instead of spawning a sibling file.
          // Fall back to the aggregator-derived knownOutletId if the stored file
          // has no outletId.
          recoverableOutletId: recoverableFile ? (recoverableFile.outletId || knownOutletId) : null,
          recoverableCritic: recoverableFile ? (recoverableFile.criticName || null) : null,
          recoverableCount: recoverableFile ? (recoverableFile.aggUrlRecoveryCount || 0) : 0,
          dirFlags: dirFiles.map(d => ({ file: d._file, flag: classifyShowFile(d), urlInDir: d.url })),
          exclusion,
          basis,
          ...(confirmedNonReview ? { confirmedNonReview: true, confirmedBasis } : {}),
          ...(copyOfLiveReview ? { copyOfLiveReview: true } : {}),
          ...(isLiveItself(dirFiles, showLiveUrls, liveUrlNorm) ? { liveInReviews: true } : {}),
          // Stored flagged files dated before this run: permanent prior-run (see policy).
          ...(() => { const d = recoverableFile ? null : flaggedFilePriorRunDate(dirFiles, show, dirData); return d ? { priorRun: true, priorRunSource: `flagged-file-date:${d}` } : {}; })(),
        });
      }
    }
  }

  // dirOnly: hosts in dir clean but not on aggregator
  const aggHosts = new Set([...aggUrls].map(hostOf));
  for (const [h, files] of dirByHost) {
    if (aggHosts.has(h)) continue;
    const clean = files.filter(d => isCoveredFile(d, show));
    if (clean.length > 0) {
      result.dirOnly.push({ host: h, count: clean.length });
    }
  }

  // BRO-6804: a Time Out page at the listing URL shape that is a pre-opening
  // listing blurb (no critic, dated before the opening) is not a review. The URL
  // alone cannot tell (407 real reviews share the shape); the page can. Recorded
  // in result.nonReviewCandidates, never silently dropped; a failed or
  // inconclusive fetch keeps the URL in `missing`.
  try {
    const vetted = await vetTimeoutListingCandidates(result.missing, show, {
      fetchPage: opts.fetchPageForVetting || ((u) => fetchPage(u, { skipVerify: true })),
    }, runBudget);
    const fp = opts.fetchPageForVetting || ((u) => fetchPage(u, { skipVerify: true }));
    // BRO-5489: the page-date vet only reads rows tagged serpCensus, and that tag
    // used to be set further down, so the vet never fired in a real run. Tag here
    // with the same rule as the tagging loop below (census-only, not WE-cited).
    for (const m of vetted.missing) if (m && serpCensusOnlyUrls.has(m.url) && !weRefUrls.has(m.url)) m.serpCensus = true;
    const tourVetted = await vetTourCandidatesByPageDate(vetted.missing, show, { fetchPage: fp }, runBudget);
    const nonReview = [...vetted.nonReview, ...tourVetted.nonReview];
    if (nonReview.length) {
      result.missing = tourVetted.missing;
      result.nonReviewCandidates = nonReview;
    }
  } catch { /* vetting is best-effort: missing stays as computed */ }

  // BRO-4190: a missing URL whose review the pipeline already fetched, dated and
  // parked in _pending/ (write guard: date-implausible) is a prior production
  // when that stored date predates this run. Report-only, like every prior-run row.
  try {
    const pendingDir = path.join(REVIEW_TEXTS_DIR, '_pending', show.id);
    if (fs.existsSync(pendingDir) && (result.missing.length || result.flaggedMisses.length)) {
      const pending = [];
      for (const f of fs.readdirSync(pendingDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const d = JSON.parse(fs.readFileSync(path.join(pendingDir, f), 'utf8'));
          if (d && d.url && d.publishDate && d.pendingReason === 'date_implausible') pending.push({ url: normalizeReviewUrl(d.url), publishDate: d.publishDate });
        } catch { /* unreadable pending file: no evidence */ }
      }
      // Keyed by gapUrlIdentity so a www / trailing-slash / host-case variant of
      // the stored url still matches the listed one (BRO-5261 retro of BRO-4680).
      // pendingPriorRunUrls itself needs the full urls (host counting, url year).
      const priorByUrl = new Map([...pendingPriorRunUrls(pending, show)].map(([u, d]) => [gapUrlIdentity(u), d]));
      for (const m of [...result.missing, ...result.flaggedMisses]) {
        const date = priorByUrl.get(gapUrlIdentity(m.url));
        if (m.priorRun || !date) continue;
        m.priorRun = true;
        m.priorRunSource = `pending-file-date:${date}`;
      }
    }
  } catch { /* pending scan is best-effort */ }

  // BRO-8440: same verdict when the dated pending file sits under another show's _pending dir.
  try {
    const open = [...result.missing, ...result.flaggedMisses].filter((m) => m && m.url && !isPriorProductionCitation(m));
    if (open.length) {
      const idx = pendingUrlDateIndex(REVIEW_TEXTS_DIR, gapUrlIdentity);
      for (const m of open) {
        const date = idx.get(gapUrlIdentity(m.url));
        if (!date || !isFarBeforeRun(date, show)) continue;
        m.priorRun = true;
        m.priorRunSource = `pending-file-date:${date}`;
      }
    }
  } catch { /* cross-show pending scan is best-effort */ }

  // BRO-5705: a URL an earlier-run sibling already holds (reviews it keeps rather than
  // carries here) is that run's review, not a gap in this one. Report-only, like every prior-run row.
  try {
    const housed = new Map();
    const housedDeps = { loadFiles: loadDirFiles, isCovered: isCoveredFile };
    for (const d of collectHousedSiblingFiles(show, opts.allShows, housedDeps)) {
      if (d.url) housed.set(gapUrlIdentity(d.url), d._housedOnShowId);
    }
    // BRO-5489: an unlinked, earlier-starting same-title production holding it, dated in its own run.
    // BRO-6716: or a later one that opened after this run closed (tagged later-run-held).
    for (const d of collectSameTitleProductionFiles(show, opts.allShows, housedDeps)) {
      const k = d.url && gapUrlIdentity(d.url);
      if (k && !housed.has(k)) housed.set(k, d._laterRun ? `later:${d._housedOnShowId}` : d._otherMarket ? `market:${d._housedOnShowId}` : d._housedOnShowId);
    }
    if (housed.size) {
      for (const m of [...result.missing, ...result.flaggedMisses]) {
        const sib = housed.get(gapUrlIdentity(m.url));
        if (!sib || m.priorRun) continue;
        m.priorRun = true;
        m.priorRunSource = sib.startsWith('later:') ? `later-run-held:${sib.slice(6)}`
          : sib.startsWith('market:') ? `other-market-held:${sib.slice(7)}` : `sibling-held:${sib}`;
      }
    }
    // Not held anywhere, but the slug names the earlier run's house and not this one.
    for (const m of [...result.missing, ...result.flaggedMisses]) {
      if (m.priorRun || !serpCensusOnlyUrls.has(m.url)) continue;
      const src = urlNamesPriorRunVenue(m.url, show) ? 'url-names-prior-run-venue' : urlDatedInPriorRun(m.url, show) ? 'url-dated-in-prior-run' : null;
      if (!src) continue;
      m.priorRun = true;
      m.priorRunSource = src;
    }
  } catch { /* sibling scan is best-effort */ }

  // Tag WE-reference-derived missing URLs. Ingest for these is gated by
  // WE_GAP_INGEST=1 (absent = report-only — the SAFE default; a dropped env line
  // must fail closed), and prior-run roundup URLs are PERMANENTLY report-only
  // (auto-ingesting a prior production's URLs is the WET mass-ingestion class).
  for (const m of [...result.missing, ...result.flaggedMisses]) m.sources = urlSources.get(m.url) || [];
  if (weRefUrls.size > 0 || bwPriorRunUrls.size > 0 || bwDatelessOnlyUrls.size > 0 || serpCensusUrls.size > 0 || ssPriorRunUrls.size > 0 || ssTileDates.size > 0 || weListingDates.size > 0) {
    for (const m of [...result.missing, ...result.flaggedMisses]) {
      // BRO-6801: an aggregator listing date inside this run's window is the fallback publish
      // date for a page that carries none (ingest uses it only under --require-publish-date).
      if (!ssTileDates.has(m.url) && weListingDates.has(m.url)) {
        const w = weListingDates.get(m.url);
        const ld = listingDateForRun(w.date, show, runWindowStartMs);
        if (ld) {
          m.listingDate = ld; m.listingSource = w.source;
          if (verbose) console.log(`  📅 listing date ${ld} (${w.source}) available as fallback publish date for ${m.url}`);
        }
      }
      if (ssTileDates.has(m.url)) {
        const ld = listingDateForRun(ssTileDates.get(m.url), show, runWindowStartMs);
        if (ld) {
          m.listingDate = ld; m.listingSource = 'show-score';
          if (verbose) console.log(`  📅 listing date ${ld} (show-score) available as fallback publish date for ${m.url}`);
        } else if (verbose) console.log(`  📅 show-score listing date ${ssTileDates.get(m.url)} outside this run's window — not used for ${m.url}`);
      }
      // BRO-5627: no dated aggregator article vouches for this URL's run.
      if (bwDatelessOnlyUrls.has(m.url)) m.datelessCitationOnly = true;
      if (weRefUrls.has(m.url)) {
        m.weRef = true;
        m.weRefSources = [...(weRefUrlSources.get(m.url) || [])];
        const starRow = weRefUrlStars.get(m.url);
        if (starRow) {
          m.weRefStars = starRow.stars;
          m.weRefStarsSource = starRow.source;
        }
      }
      if (weUrlIsPriorRun(m.url, weRefPriorRunUrls, weRefUrlSources)) m.priorRun = true; // BRO-7163 F09: current-run corroboration wins
      // Broadway-path production identity: cited only by a prior production's
      // dated aggregator article → permanently report-only (TKAM 2018 class).
      if (bwPriorRunUrls.has(m.url)) { m.priorRun = true; m.priorRunSource = 'aggregator-article-date'; }
      // Show Score production identity (BRO-1412): URL's own embedded year
      // predates this production's window → permanently report-only. Don't
      // clobber priorRunSource if the (stronger, HTML-dated) article check
      // above already attributed this URL — attribution is audit-trail only,
      // ingestBlockReason reads the boolean, but the article date is the
      // higher-confidence signal and should win when both apply.
      if (ssPriorRunUrls.has(m.url)) {
        m.priorRun = true;
        if (!m.priorRunSource) m.priorRunSource = ssPriorRunUrls.get(m.url);
      }
      // SERP census provenance (report/debug only — ingest eligibility for
      // these follows the same rules as any other missing URL: blocked on WE
      // shows until WE_GAP_INGEST=1, per gap-ingest-policy.js).
      if (serpCensusOnlyUrls.has(m.url) && !m.weRef) m.serpCensus = true;
    }
  }

  // BRO-7603: a URL whose own embedded publish year predates this production is another production's review
  // even when a current-run roundup also links it (Downstate: the 2026 Playbill roundup re-cites the 2022
  // Washington Post notice, so bwPriorRunUrls' "cited only by prior-run articles" test never tagged it and the audit
  // re-tried an ingest every hour). This deliberately overrides the "current-run corroboration wins" rule above
  // for a URL-year signal: the date is in the URL itself. isUrlYearOutOfWindow honors declared priorRuns and
  // year-titled shows. Its own loop (not inside the source-gated block above) so every show is covered.
  tagUrlYearPriorRuns([...result.missing, ...result.flaggedMisses], show);

  // BRO-4971: a CURRENT-run round-up listing contradicts an automated exclusion
  // (backtest: 5/16 London rows were false positives). Mark those for re-check;
  // runs after priorRun tagging so prior-production listings never qualify.
  for (const m of result.flaggedMisses) m.reverify = shouldReverify(m);
  result.automatedExcludedListed = countAutomatedExcludedListed(result.flaggedMisses);

  // Outlet-based coverage for URL-less WE citations (WET's dominant table format
  // cites outlet+stars with NO link — URL-only matching would silently drop the
  // biggest citation class; plan-review P0). Covered = any file for the outlet
  // that passes isIncludableForRebuild (this naturally covers paywalled star-stubs,
  // which ARE scoreable — memory: paywalled star outlets are not gaps), or a
  // _pending/ no-byline strand file (known, tracked elsewhere — not a NEW gap).
  let _weCoveredNoUrl = 0;
  if (weRefNoUrlRows.length > 0) {
    // Canonical outlet key: WET prints display variants that normalize to ids the
    // registry doesn't use ("Time Out London"→timeout-london vs registry timeout;
    // "Broadway World UK"→broadway-world-uk vs broadwayworld). Collapse hyphens and
    // strip a -london/-uk market suffix so a COVERED outlet is never reported
    // missing for 21 days over a naming variant (ship-check P1 2026-07-10).
    const outletKey = (oid) => String(oid || '').replace(/-(london|uk)$/,'').replace(/-/g, '');
    const dirByOutlet = new Map();
    for (const d of dirData) {
      const oid = outletKey(normalizeOutletId(d.outletId || (d._file || '').split('--')[0] || ''));
      if (!oid) continue;
      if (!dirByOutlet.has(oid)) dirByOutlet.set(oid, []);
      dirByOutlet.get(oid).push(d);
    }
    let pendingOutlets = new Set();
    try {
      const pendingDir = path.join(REVIEW_TEXTS_DIR, '_pending', show.id);
      if (fs.existsSync(pendingDir)) {
        // BRO-7163 F11: only a strand a recovery path works (no-byline) is "tracked elsewhere"; a
        // date_implausible / cross_market file can never go live and must not hide the citation.
        const pendingFiles = fs.readdirSync(pendingDir).filter(f => f.endsWith('.json')).map(f => {
          let rec = null; try { rec = JSON.parse(fs.readFileSync(path.join(pendingDir, f), 'utf8')); } catch { /* unreadable: not tracked */ }
          return { name: f, rec };
        });
        pendingOutlets = new Set(trackedPendingFiles(pendingFiles).map(f => outletKey(normalizeOutletId(f.name.split('--')[0]))));
      }
    } catch { /* pending scan is best-effort */ }
    const seenOutlets = new Set();
    for (const row of weRefNoUrlRows) {
      const rawOid = normalizeOutletId(row.outletId || row.outletName);
      const oid = outletKey(rawOid);
      if (!oid || seenOutlets.has(oid)) continue;
      seenOutlets.add(oid);
      const files = dirByOutlet.get(oid) || [];
      if (files.some(d => isCoveredFile(d, show))) {
        if (!row.priorRun) { _weCoveredNoUrl++; bumpPerSource(row.source, true); }
        continue;
      }
      if (pendingOutlets.has(oid)) continue;
      if (isRoundupSelfCitation(row)) continue; // WET's own in-roundup verdict: no page to collect
      // Accuracy counts only CHECKABLE citations (QA review 2026-07-11): an
      // outlet with NO files at all is merely un-gathered — unverifiable, not
      // contradicted — and must not count against the source's accuracy (a
      // fresh opening's first hours would otherwise flip sources low-trust).
      // Excluded-files-exist IS checkable: we hold independent data and it
      // doesn't corroborate the citation.
      if (!row.priorRun && files.length > 0) bumpPerSource(row.source, false);
      result.citedNoUrl.push({
        outletId: rawOid,
        outletName: row.outletName,
        stars: row.stars,
        source: row.source,
        sourceArticleUrl: row.sourceArticleUrl,
        priorRun: row.priorRun,
        hasExcludedFiles: files.length > 0,
      });
    }
  }

  // Corroboration stats for the self-proving gate (ship-check P0 2026-07-11):
  // proving must measure REFERENCE CORRECTNESS, not detector uptime. A citation is
  // corroborated when it names a review we independently have (covered file) —
  // CURRENT-RUN rows only; prior-run rows are permanently ingest-blocked and prove
  // nothing about ingest safety.
  if (result.weReference && weRefData) {
    const currentRunRows = currentRunOnly(weRefData.rows);
    const missingUrls = new Set(result.missing.map(m => m.url));
    const flaggedUrls = new Set(result.flaggedMisses.map(m => m.url));
    let coveredUrlRows = 0;
    const seenUrls = new Set();
    for (const row of currentRunRows) {
      if (!row.url || !isReviewUrl(row.url)) continue;
      const u = normalizeReviewUrl(row.url);
      if (seenUrls.has(u)) continue;
      seenUrls.add(u);
      const covered = !missingUrls.has(u) && !flaggedUrls.has(u);
      if (covered) coveredUrlRows++;
      // Accuracy counts only CHECKABLE citations (QA review 2026-07-11): a URL
      // still in `missing` (no file for its host at all) is merely un-gathered —
      // unverifiable, not contradicted. covered = corroborated; flagged = we
      // hold files for the host and none corroborate = checkable blame.
      if (missingUrls.has(u)) continue;
      // Every current-run source that cited this URL earns the credit/blame —
      // per-source accuracy is about EACH source's citations matching reality.
      for (const src of (weRefUrlSources.get(u) || [])) bumpPerSource(src, covered);
    }
    result.weReference.currentRunRows = currentRunRows.length;
    result.weReference.corroborated = coveredUrlRows + _weCoveredNoUrl;
    result.weReference.perSource = weRefPerSource;
  }

  tallyRejections(result, rejStartCount, rejStartByReason);
  return result;
}

// Use execFileSync (no shell) so attacker-controllable URLs from aggregator
// pages can't smuggle backticks/$()/$VAR/newlines into a shell. P0 fix
// 2026-05-27 (ship-check). The earlier execSync apostrophe-only escape was
// insufficient — aggregator pages are third-party HTML that can include
// arbitrary anchor href values.
//
// P1 fix 2026-05-27 (ship-check): skip dispatch if gather-reviews already ran
// for this show within the last 2 hours. Without this, the hourly cron would
// re-dispatch the same failing-to-find show indefinitely (gather can't find
// what gather couldn't find an hour ago). Two-hour cooldown matches the
// orchestrator's poll cadence so we don't fight it.
const GATHER_DISPATCH_COOLDOWN_MS = 2 * 60 * 60 * 1000;
function recentlyDispatched(showId) {
  try {
    const out = execFileSync('gh', [
      'run', 'list',
      '--workflow=gather-reviews.yml',
      '--limit=20',
      '--json=createdAt,displayTitle,event',
    ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).toString();
    const runs = JSON.parse(out);
    const now = Date.now();
    for (const run of runs) {
      const title = (run.displayTitle || '').toLowerCase();
      // gather-reviews dispatches with `shows=<id>` show up in displayTitle.
      // Fall through to any workflow_dispatch within window as a fail-safe.
      if (title.includes(showId.toLowerCase()) || run.event === 'workflow_dispatch') {
        const age = now - Date.parse(run.createdAt);
        if (age < GATHER_DISPATCH_COOLDOWN_MS && title.includes(showId.toLowerCase())) {
          return true;
        }
      }
    }
  } catch { /* fail-open: better to dispatch on uncertain history than block */ }
  return false;
}
// BRO-6532: once the gather cap defers a non-urgent show, later non-urgent
// shows in this run skip the 3-call count for a few minutes (a run can visit
// hundreds of gap shows; GITHUB_TOKEN allows 1000 API calls an hour).
let gatherCapFullUntil = 0;

async function dispatchGatherFor(showId) {
  if (recentlyDispatched(showId)) {
    console.log(`  ⏸  gather-reviews dispatched within last 2h for ${showId} — skipping`);
    return false;
  }
  // BRO-6532: through the bulk-workflow cap. A show outside its opening-night
  // window waits for a later run (hourly cron) rather than piling onto the queue.
  const { checkCap } = require('./lib/workflow-queue-cap');
  const { isUrgentShowId } = require('./lib/scoring-lane');
  const urgent = isUrgentShowId(showId);
  if (!urgent && Date.now() < gatherCapFullUntil) {
    console.log(`  ⏸  gather-reviews deferred for ${showId}: cap was full moments ago`);
    return false;
  }
  const cap = checkCap({ workflow: 'gather-reviews.yml', priority: urgent });
  if (!cap.ok) {
    gatherCapFullUntil = Date.now() + 5 * 60e3;
    console.log(`  ⏸  gather-reviews deferred for ${showId}: ${cap.reason}`);
    return false;
  }
  try {
    execFileSync('gh', ['workflow', 'run', 'gather-reviews.yml', '-f', `shows=${showId}`], { stdio: 'pipe' });
    return true;
  } catch (e) {
    console.error(`  dispatch failed for ${showId}: ${e.message}`);
    return false;
  }
}

// Direct ingest of a missing URL via scripts/ingest-review-from-url.js. Unlike
// dispatchGatherFor (which re-runs SERP discovery — the same pipeline that
// already failed to find this URL), this targets the specific aggregator-
// listed URL. Closes the systemic gap where Playbill Verdict / BWW RR lists a
// review URL but our outlet-registry or SERP cadence misses it.
//
// Returns { ok, reason } so the caller can log per-URL outcomes. Skips URLs
// whose host is unknown to the registry (those should be added to the registry
// first via the unknown-aggregator-outlets audit).
function ingestMissingUrl(showId, url, knownOutletId, { requirePublishDate = false, show = null, listing = null } = {}) {
  // BRO-5500: ingest-review-from-url.js refuses these with exit 1 (the submission workflow
  // depends on that), which read here as a FAILED ingest and re-alarmed roundup-gap:all
  // hourly. Same permanent refusal, so classify it as the expected skip without spawning.
  const refusal = ingestRefusalReason(url);
  if (refusal) {
    const skip = { reason: 'named-non-review-url', detail: refusal };
    return { ok: false, noop: true, expected: true, expectedReason: skip.reason, reason: describeSkip(showId, url, skip), provisional: !knownOutletId };
  }
  const args = ['scripts/ingest-review-from-url.js', `--show=${showId}`, `--url=${url}`];
  // BRO-5627: refuse before any write when the page has no readable publish date
  // (see gapIngestRequiresPublishDate) — an undated file bypasses the date guard.
  if (requirePublishDate) args.push('--require-publish-date');
  // BRO-6801: aggregator listing date (inside this run's window) as the date of last resort.
  if (requirePublishDate) args.push(...fallbackDateArgs(listing));
  let provisional = false;
  if (knownOutletId) {
    args.push(`--outlet=${knownOutletId}`);
  } else {
    // Auto-onboard: capture the review under a domain-derived provisional slug
    // rather than skipping (the pre-2026-06-05 behavior, which lost the ctvoice /
    // New York Notebook class). The host is still recorded in
    // unknown-aggregator-outlets.json so it can be promoted to a real registry
    // entry; --provisional skips fuzzy alias resolution so the slug is written as-is.
    const provHost = hostOf(url);
    const provId = provisionalOutletIdFromHost(provHost);
    // BRO-4155 — "show-score ingest logs unknown-outlet-no-host": see
    // describeUnresolvedProvisionalOutlet for why a single reason string
    // collapsed two very different failures into one misleading message.
    if (!provId) return { ok: false, reason: describeUnresolvedProvisionalOutlet(provHost), provisional: true };
    args.push(`--outlet=${provId}`, '--provisional');
    provisional = true;
  }
  let ingestOut = '';
  try {
    // Capture stdout: the child's `⚠️  Skipped: <reason>` line is the ONLY
    // signal that separates a benign no-op from a data conflict (both exit 0).
    // killSignal: on timeout, execFileSync's default SIGTERM can be caught
    // or ignored by the child (a stuck fetch/browser call) and leave it
    // running past the timeout window. SIGKILL guarantees the immediate
    // child dies. It does NOT reach any grandchild process the child itself
    // spawned (no detached/process-group kill here) — if grandchild orphaning
    // turns out to be the real problem, this needs `detached: true` on spawn
    // + `process.kill(-pid)` on timeout instead (ship-check finding, task #361).
    ingestOut = String(execFileSync('node', args, { stdio: 'pipe', timeout: 120000, killSignal: 'SIGKILL' }) || '');
  } catch (e) {
    // BRO-4765: ingestFailureReason (execErrorDetail, 600 chars) keeps a bounded prefix, and warnings can print before the line
    // that says extraction returned 0 chars. Look at the child's whole output for it.
    const zeroChar = /Article extraction returned 0 chars/i.test(`${e && e.stderr || ''}${e && e.stdout || ''}${e && e.message || ''}`);
    // BRO-5421: a date_implausible quarantine of a pre-run review is the prior production's, a permanent expected refusal.
    const priorDate = show && quarantinedPriorRunDate(`${e && e.stdout || ''}${e && e.stderr || ''}`, show);
    if (priorDate) {
      return { ok: false, noop: true, expected: true, expectedReason: 'prior-production-quarantined', reason: `${showId}: ${url} dated ${priorDate} predates this run; quarantined to _pending/ as the earlier production's review. Expected, no action needed.`, provisional };
    }
    // BRO-7587: the write guard's old-production refusal (a roundup still linking the last production's review).
    const oldDate = oldProductionRefusalDate(`${e && e.stdout || ''}${e && e.stderr || ''}`);
    if (oldDate) {
      return { ok: false, noop: true, expected: true, expectedReason: 'old-production-review', reason: `${showId}: ${url} dated ${oldDate}, over a year before this run; refused as the earlier production's review. Expected, no action needed.`, provisional };
    }
    // BRO-6588: the writer's pre-opening news refusal also exits 1; it is an expected skip, not a failed ingest.
    const guardSkip = classifyIngestSkip(String(e && e.stdout || ''));
    if (guardSkip.reason === 'pre-opening-non-review') {
      return { ok: false, noop: true, expected: true, expectedReason: guardSkip.reason, reason: describeSkip(showId, url, guardSkip), provisional };
    }
    return { ok: false, reason: ingestFailureReason(e), provisional, zeroChar };
  }
  // Exit 0 is NOT proof the review landed: ingest-review-from-url.js exits 0
  // on no-op skips ("already exists", cross-show dedup) too. The recovery path
  // learned this on ship-check 2026-06-22 and re-reads its file; this path
  // never did — a 2016 WSJ Cats URL reported ok:true against cats-west-end-2026
  // on every hourly run while its text lived under cats-1982/ (OWE opening
  // audit 2026-08-06). Re-scan the show dir for the URL: only a file HERE
  // counts, so a permanent no-op shows up as a residual gap instead of a
  // silent evergreen "success".
  const target = normalizeReviewUrl(url);
  try {
    const dir = path.join(REVIEW_TEXTS_DIR, showId);
    const landed = fs.readdirSync(dir).filter(f => f.endsWith('.json')).some(f => {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        // BRO-8204: ingest may store the page's canonical URL and keep the
        // requested one (a Substack share link) in alternateUrls.
        return [j.url, ...(Array.isArray(j.alternateUrls) ? j.alternateUrls : [])]
          .some((u) => u && normalizeReviewUrl(u) === target);
      } catch { return false; }
    });
    if (landed) return { ok: true, reason: null, provisional };
  } catch { /* dir unreadable → fall through to not-landed */ }
  // Not landed. Split the two very different things that look identical here
  // (both exit 0, both leave no file):
  //
  //   CONFLICT — another show owns this URL, or the outlet/domain disagree.
  //     Exactly one side is wrong; retrying can never fix it and ignoring it
  //     silently caps coverage forever. I'm Every Woman lost its Guardian,
  //     Times and Standard reviews this way: they were filed under The Car Man,
  //     so ownership vetoed every hourly attempt and the audit logged "no-op"
  //     each time (2026-08-09). These MUST surface.
  //   EXPECTED — the write was refused and that refusal is correct and
  //     permanent (cross-market leak, an onMerge hook that declined, nothing to
  //     write at all). Printed once so it is never invisible, but NOT residual:
  //     counting a permanently-correct refusal as an unresolved gap is exactly
  //     the chronic hourly alarm ship-check 2026-08-06 removed.
  //   BENIGN — the desired end state already holds (no-changes), or the URL
  //     legitimately isn't a review (junk-outlet). Quiet.
  //
  // Unknown reasons are contract drift with review-file-writer.js and DO count
  // as residual — see computeResidualCounts.
  const skip = classifyIngestSkip(ingestOut);
  if (skip.kind === 'conflict') {
    return {
      ok: false,
      noop: true,
      conflict: true,
      conflictReason: skip.reason,
      conflictDetail: skip.detail,
      reason: describeSkip(showId, url, skip),
      provisional,
    };
  }
  if (skip.kind === 'expected') {
    return {
      ok: false,
      noop: true,
      expected: true,
      expectedReason: skip.reason,
      reason: describeSkip(showId, url, skip),
      provisional,
    };
  }
  return {
    ok: false,
    noop: true,
    // An unrecognised skip reason is contract drift with review-file-writer.js,
    // not a benign no-op — surfaced separately (and counted as residual) so a
    // newly-added reason string announces itself instead of inheriting silence.
    unclassified: skip.kind === 'unclassified' && !!skip.reason,
    // Carry the raw string: "unclassified=1" without the reason forces whoever
    // reads the log to go re-run the ingest by hand to find out WHICH reason.
    unclassifiedReason: skip.kind === 'unclassified' ? skip.reason : null,
    reason: `ingest no-op — exit 0 but no file with this URL landed in this show dir${skip.reason ? ` (${skip.reason})` : ''}`,
    provisional,
  };
}

// Residual-gap counts for one audited show (extracted for unit tests, §15).
// Design invariants, each learned from a live chronic-alarm incident:
// - failedIngest excludes noop entries: ingest-review-from-url exits 0 for many
//   PERMANENT skip classes (cross-show-url-owned, junk-outlet, domain-mismatch,
//   no-changes) — counting those as failures re-alarms every hourly run forever
//   (ship-check 2026-08-06). They surface as `noopIngest` instead.
// - uningested/flaggedOut exclude priorRun entries: prior-production URLs are
//   permanently ingest-blocked by design (Cats 2026-08-06: 46 blocked URLs +
//   62 wrongProduction files printed "114 gap" forever).
// - recovered heals subtract from flaggedOut but uncited-stub recoveries don't
//   (ship-check 2026-07-23, Codex finding).
// - conflictIngest is a SUBSET of noopIngest that is never benign: another show
//   owns the URL, or outlet/domain disagree. Retrying cannot clear it, so
//   unlike the chronic-alarm classes the 2026-08-06 ship-check silenced, it
//   stays loud until someone resolves the underlying disagreement.
//   NB: this does NOT change `uncollected` — that is computed separately from
//   r.missing (see the checkpoint write below), and a conflicted URL is still
//   in r.missing, so the coverage COUNT was always right. What was missing is
//   WHY: every run read as "still waiting on a fetch" when the true state was
//   "two shows claim this URL". conflictIngest exists to make that visible in
//   `residual` and in the per-conflict ::error:: lines.
// - expectedIngest is the third bucket (ship-check 2026-08-09, finding C): a
//   refusal that is CORRECT and PERMANENT — a genuine cross-market leak, a
//   caller's onMerge hook declining, an entry with nothing to write. It is
//   printed once per run so it is never invisible, but deliberately does NOT
//   enter `residual`: re-inflating the tally with refusals no human can action
//   is the chronic hourly alarm the 2026-08-06 ship-check removed, and it
//   retrains the owner to ignore the warning that matters.
// - unclassifiedIngest counts skip reasons in NO list — contract drift with
//   review-file-writer.js. It IS residual (fixed 2026-08-09, finding B): the
//   first version computed the count but never added it to `residual` and only
//   printed it inside `if (residualShows.length > 0)`, so a run whose ONLY
//   problem was a brand-new skip reason stayed completely silent — the exact
//   bug this module exists to kill, reproduced inside its own reporting.
// Same "uncollected" definition pre-send-check.mjs already gates on (current-
// run missing + citedNoUrl; flaggedMisses excluded as collected-but-excluded,
// often permanently and correctly so) — MINUS whatever this same run's
// --ingest-missing pass just successfully filled. Without the subtraction, a
// show whose gap this run's own ingest just closed would still be reported as
// gapped by anything computed before the ingest step ran (ship-check finding,
// BRO-3928: the first draft of the opening-window digest below snapshotted
// this BEFORE ingestion).
// BRO-5133: the opening-window alert reads every row on file, including rows
// carried forward from runs that predate today's candidate gate. A starved show
// (not re-audited for days) kept re-alerting on URLs the gate now rejects (Show
// Score pages, podcasts) — 15 repeats on Lost in Del Valle / Midnight. Re-apply
// the current gate and the show's blocklist at read time so a stale row can
// never alert on a URL a fresh audit would drop.
function stillCollectable(m, blocklist, row) {
  if (!m || !m.url) return true;
  if (!classifyGapCandidateUrl(m.url).ok) return false;
  if (findBlockedEntry(blocklist, m.url)) return false;
  // BRO-5489: same reprint dedupe auditShow applies, re-run at read time so a
  // carried-forward row stops alerting on a portal copy of a held review.
  // BRO-6716: sister-site same-path copies (marinij.com of mercurynews.com) too.
  return !(row && (isSyndicationHost(m.url) || isSisterSiteHost(m.url)) && isHeldReprint(row, m.url));
}

// Read-time reprint check. Only clean files with text vouch (classifyShowFile,
// no show context needed); a missing review-texts dir vouches for nothing, so
// the URL stays a gap (fail-open to alerting).
let _venueById = null;
function isHeldReprint(row, url) {
  if (!_venueById) {
    _venueById = new Map();
    try { for (const s of loadShows()) _venueById.set(s.id, s.venue || ''); } catch { /* no shows.json: venue unknown */ }
  }
  const heldFiles = loadDirFiles(row.showId).filter(d => classifyShowFile(d) === 'clean');
  return syndicatedReprintOf({ candidateUrl: url, heldFiles, showTitle: row.title, venue: _venueById.get(row.showId) }).dup;
}

function openingWindowConditionKey(showId) {
  return `review-gap:opening-window:${showId}`;
}

// BRO-5133: opening-window condition keys whose show's latest row counts no
// uncollected cited reviews (the same test that skips routeAlert below). No
// window filter here: resolving needs 96h of quiet, so a gap that last fired
// after ~day 17 leaves the 21-day window before it could resolve and would
// stay open forever. Keys that were never opened are a no-op in the router.
// BRO-7116: census-only rows are quiet in or out of window (alertUncollected below).
// BRO-5252: a show past its window whose only uncollected rows are SERP-census
// hits is quiet too. The alert loop below skips it, so it can never fire again,
// and a row carried forward from before the census-gate fix (Alice in
// Wonderland: last audited 2026-09-30, 11 census hits, all other productions)
// has no weIngestBlocked record, so it otherwise stayed open forever. A past-
// window row with any non-census gap stays open, so its card can't close on a
// review that is still missing.
// BRO-5349: mergeGapAudit carries every row forward, so a show later retired as
// a duplicate (motherfucker-off-broadway-2026, merged into jena-friedman-…)
// kept its last pre-retirement row and alerted for two weeks on an id that no
// longer exists. Pass liveShowIds (the ids in shows.json) and a row for any
// other id counts as cleared.
// BRO-5489: judge the window and status from today's shows.json entry
// (`showById`), not the row. A row keeps the openingDate and status of its
// last audit, and the audit re-checks a closed show only every 14 days at the
// back of the queue (and an upcoming one never), so a frozen row alerted for
// weeks: Magic Mike Live New York was rescheduled to 2027-01-28 but its
// 2026-10-08 row kept firing; Measure for Measure, The Virtuous Burglar and
// Hound of the Baskervilles closed after 1-2 performances and re-alerted
// daily on SERP-census hits for other productions (Folger DC, RSC, Perth).
// A closed show is treated like one past its window: census-only gaps are
// report-only, a non-census gap still alerts.
function alertShowState(r, showById) {
  const s = showById && showById.get(r.showId);
  if (!s) return { openingDate: r.openingDate, status: r.status };
  return { openingDate: s.openingDate || r.openingDate, previewsStartDate: s.previewsStartDate, status: s.status };
}

// BRO-7116: the per-show owner alert (and its Linear card) counts only gaps an
// aggregator cited. A SERP-census hit is a discovery guess: with the ingest gate on
// the audit tries it and usually refuses it as another production's review, a
// collision or a failed fetch, and the same guess re-fired as "missing N cited
// review(s)" (45 cards in 30 days, 19 of the 20 alerting shows census-only on
// 2026-11-08). Census gaps stay in the audit row, the checkpoint count behind the
// newsletter gate and freshness tiers, and the SERP census report.
function alertUncollected(r) {
  return currentRunUncollected(r, { ignoreCensusTagged: true });
}

function openingWindowClearedKeys(results, now = Date.now(), { liveShowIds, holdsLiveUrl } = {}) {
  return (results || [])
    .filter(r => r && r.showId && ((liveShowIds && !liveShowIds.has(r.showId)) || alertUncollected(withoutCollected(r, holdsLiveUrl)) <= 0))
    .map(r => openingWindowConditionKey(r.showId));
}

const { currentRunUncollected: countUncollected, earlierDatedCitation, gapIngestRequiresPublishDate, runWindowStartMs } = require('./lib/audit-show-review-gap');
const { listingDateForRun, fallbackDateArgs } = require('./lib/fallback-publish-date'); // BRO-6801

function currentRunUncollected(r, { blocklist, ignoreCensusTagged = false } = {}) {
  const bl = blocklist !== undefined ? blocklist : loadBlocklist(path.join(REVIEW_TEXTS_DIR, r.showId || ''));
  return countUncollected(r, {
    ignoreCensusTagged,
    isCollectable: m => stillCollectable(m, bl, r),
  });
}

// End-of-night coverage alert (BRO-4272). The expected-vs-captured tally below only
// printed ::warning:: lines into the daily digest, so on School Girls 2026 three
// roundup-listed reviews sat uncaptured all night and were found by hand. For a
// Broadway / off-Broadway show in its first 3 days, a residual gap after auto-ingest
// now files an 'auto' card (roundup-gap:<showId>); a later run that audits the show
// with no residual resolves it. Slow markets (BRO-6687) join the same rollup below.
const { planRoundupGapAlerts, computeResidualCounts, listedGapSince, withoutCollected } = require('./lib/roundup-gap-plan');
const { aggregatorArticleConflict } = require('./lib/bww-roundup-owner-guard');
const { slowMarketListedGap, SLOW_MARKETS } = require('./lib/slow-market-gap');
const { miscitationOwner, articleMiscitationOwner, otherShowArticlesSummary } = require('./lib/show-score-miscitation');
const { findCrossShowOwners, showDirHoldsUrl } = require('./lib/url-ownership');

// BRO-5493: every show with a residual gap this run folds into ONE alert/card.
// The key is fixed so the next run hits the same ledger row + Linear tracker
// (findLinearDuplicate matches the key) instead of filing one card per show.
const { buildRollupAlert, syncRollup, snapshotRollupMembers } = require('./lib/rollup-alert');
const ROUNDUP_GAP_ROLLUP_KEY = 'roundup-gap:all';
function roundupGapLegacyKey(showId) { return `roundup-gap:${showId}`; }
// BRO-5132: since the fold-in nothing fires a per-show key, and the resolve below
// only reaches shows inside their 3-day window, so a per-show key still open when
// its show aged out (or whose tracker was cancelled, which the router's absence
// sweep never resolves) stayed open forever: 21 on 2026-10-19, Elf Lyons since
// 2026-09-29. Every open per-show key goes to the quiet resolve on each CI run.
function openLegacyRoundupGapKeys(conditions) {
  return Object.keys(conditions || {}).filter((k) => k.startsWith('roundup-gap:') && k !== ROUNDUP_GAP_ROLLUP_KEY
    && conditions[k] && conditions[k].status === 'open');
}
function roundupGapShowBlock(g) {
  const lines = g.missing.slice(0, 15).map((m) => `  - ${m.knownOutletId || m.host}: ${m.url}${m.why ? ` (${m.why})` : ''}`);
  return `- ${g.title || g.showId} (${g.showId}): ${g.counts.residual} not captured `
    + `(failed=${g.counts.failedIngest} capped=${g.counts.capped} flaggedOut=${g.counts.flaggedOut} conflict=${g.counts.conflictIngest} notTried=${g.counts.uningested})`
    + (lines.length ? `\n${lines.join('\n')}` : '');
}

// routeAlert only dedupes a re-fire onto the open card (ledger + Linear key
// match); it never edits the card. So a show that gains a gap after the card
// was filed would be invisible. Track the shows the card already names in the
// ledger row and comment the newly added ones on the tracker. BRO-5493.
async function syncRollupCard(plan, result, deps = {}) {
  return syncRollup({
    priorMembers: deps.priorMembers,
    key: ROUNDUP_GAP_ROLLUP_KEY,
    items: (plan && plan.alert) || [],
    itemId: (g) => g.showId,
    itemBlock: roundupGapShowBlock,
    header: (added) => `More shows with roundup-listed reviews not captured (${added.length} new):`,
  }, result, deps);
}

function buildRoundupGapAlert(plan) {
  return buildRollupAlert({
    key: ROUNDUP_GAP_ROLLUP_KEY,
    items: (plan && plan.alert) || [],
    itemBlock: roundupGapShowBlock,
    title: (shows) => `Roundup gaps: ${shows.reduce((n, g) => n + g.counts.residual, 0)} listed review(s) not captured across ${shows.length} show(s)`,
    intro: (shows) => `Aggregator roundups (BWW / Playbill; for off-Broadway and the West End, any citing source) list reviews the site doesn't have after this run's auto-ingest. Shows: ${shows.map((g) => g.title || g.showId).join(', ')}.`,
    footer: 'For each: grep the poller / this audit log for the URL; the EXCLUSION line names the guard that dropped it. Fix the guard, then ingest. "unregistered-host" = the audit never ingests an outlet missing from data/outlet-registry.json: add the outlet if it is a real critic, and the next audit collects the review.',
  });
}

// Persist aggUrlRecoveryCount onto the existing dir file. Called after a recovery
// attempt that did NOT actually fill the file (fetch failure OR a no-op/misrouted
// ingest), so a dead / permanently-paywalled / misrouted URL stops after
// FLAGGED_RECOVERY_CAP tries instead of being re-fetched every hour forever (the
// credit-burn failure mode the cap exists to prevent). Writes to REVIEW_TEXTS_DIR
// (where the audit detected the file).
//
// Concurrency bound (known, accepted): the counter is NOT a PROTECTED_FIELD, and
// push-review-texts resolves same-file conflicts whole-file by fullText length —
// so if another workflow modifies this empty file in the same window and pushes
// first, this bump can be dropped on rebase. That is bounded, not unbounded: the
// audit cron is single-instance (queued), so it simply re-bumps next hour; the
// worst case is a few extra retries on one file, never an infinite loop. Adding it
// to PROTECTED_FIELDS would not help — the restore step only re-adds MISSING fields,
// it does not reconcile a stale-lower value. Best-effort: a write failure must not
// crash the run.
function bumpRecoveryCount(showId, file, value) {
  try {
    const fp = path.join(REVIEW_TEXTS_DIR, showId, file);
    const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
    data.aggUrlRecoveryCount = value;
    data.aggUrlRecoveryAt = new Date().toISOString();
    // Route through safeWriteReview so this metadata bump preserves protected
    // fields / manual clears (CI lint enforces all review-texts writes go through it).
    safeWriteReview(fp, data);
    return true;
  } catch (e) {
    console.log(`::warning::failed to persist aggUrlRecoveryCount for ${showId}/${file}: ${e.message.split('\n')[0].slice(0, 100)}`);
    return false;
  }
}

// Self-healing recovery for ONE empty-body flaggedMiss. Re-ingests the
// aggregator's current-production URL under the existing file's outletId +
// criticName so createOrMergeReviewFile MERGES the fetched text into the empty
// file (a fill, not a sibling). The retry counter is bumped regardless of fetch
// outcome (see bumpRecoveryCount) so the cap actually halts retries. Returns the
// per-flaggedMiss outcome for logging + the audit JSON.
// One _blocklist.json read per show per run, not per flagged miss.
const _recoveryBlocklists = new Map();
function recoveryBlocklist(showId) {
  if (!_recoveryBlocklists.has(showId)) _recoveryBlocklists.set(showId, loadBlocklist(path.join(REVIEW_TEXTS_DIR, showId)));
  return _recoveryBlocklists.get(showId);
}

function isRecoveryUrlBlocklisted(showId, url) {
  return !!(url && findBlockedEntry(recoveryBlocklist(showId), url));
}

function recoverEmptyBodyFlaggedMiss(showId, m, openingDate = null, show = null, { requirePublishDate = false } = {}) {
  // Re-run the cap/url decision against the CURRENT on-disk file, not the
  // reconstructed flaggedMiss view. The audit JSON can be minutes stale, and a
  // parallel session/workflow may have FILLED the file since detection —
  // 2026-07-18 incident: heathers theatre-weekly was manually filled (3367
  // chars, scored 74) between audit detection and this recovery pass; the old
  // reconstructed view ({aggUrlRecoveryCount} with fullText absent) read as
  // empty-body, the recovery re-ingested an empty aggregator fetch, and the
  // workflow's stale checkout then pushed the husk over the real review.
  // decideEmptyBodyRecovery's isEmptyBodyFile check on the fresh read makes
  // this pass a no-op when the file is no longer empty. Fall back to the
  // reconstructed view only when the file is unreadable (deleted/renamed —
  // recovery would then recreate it, which is the intended fill behavior).
  let file;
  try {
    file = JSON.parse(fs.readFileSync(path.join(REVIEW_TEXTS_DIR, showId, m.recoverableFile), 'utf8'));
  } catch {
    file = { aggUrlRecoveryCount: m.recoverableCount || 0 };
  }
  const decision = decideEmptyBodyRecovery({
    file,
    outletId: m.recoverableOutletId || m.knownOutletId || null,
    critic: m.recoverableCritic || null,
    url: m.url,
    blocked: isRecoveryUrlBlocklisted(showId, m.url),
  });
  if (decision.action !== 'recover') {
    return { url: m.url, host: m.host, file: m.recoverableFile, recovered: false, skipped: true, reason: decision.reason };
  }
  // Re-ingest under the existing slug. For a registry-known outlet pass --outlet
  // directly (canonical resolution); only fall back to provisional onboarding when
  // the host isn't in the registry. Force the critic so the slug matches the
  // empty file (else a re-extracted byline could spawn a sibling).
  const iargs = ['scripts/ingest-review-from-url.js', `--show=${showId}`, `--url=${m.url}`];
  let provisional = false;
  if (decision.outletId) {
    iargs.push(`--outlet=${decision.outletId}`);
  } else {
    const provId = provisionalOutletIdFromHost(m.host);
    if (provId) { iargs.push(`--outlet=${provId}`, '--provisional'); provisional = true; }
  }
  if (decision.critic && decision.critic.toLowerCase() !== 'unknown') {
    iargs.push(`--critic=${decision.critic}`);
  }
  // BRO-5627: on a show with earlier-dated citations an UNDATED file may only
  // be filled from a page that yields a publish date (the post-fill window
  // check below can judge a date, never its absence).
  if (requirePublishDate && !file.publishDate) {
    iargs.push('--require-publish-date');
    iargs.push(...fallbackDateArgs(m.listingDate && m.listingSource === 'show-score' ? { date: m.listingDate, source: m.listingSource } : null)); // BRO-6801: recovery runs only under earlier-dated evidence, so only a real review date (Show Score tile) may stand in
  }
  let ingestExit = false; let reason = null;
  try {
    execFileSync('node', iargs, { stdio: 'pipe', timeout: 120000 });
    ingestExit = true;
  } catch (e) {
    reason = ingestFailureReason(e);
  }
  // "recovered" = the empty file is now ACTUALLY filled — NOT merely that the child
  // exited 0. ingest-review-from-url.js exits 0 on a no-op skip ("already exists",
  // "no-changes") too, and a URL-refined / cross-market merge can land the text in a
  // DIFFERENT file while THIS one stays empty (ship-check 2026-06-22, both reviewers).
  // Re-reading the file is the only honest signal: it keeps totalRecovered + the
  // residual-gap warning accurate and lets the counter keep climbing toward the cap
  // when the heal didn't actually land here.
  let recovered = false;
  try {
    const fp = path.join(REVIEW_TEXTS_DIR, showId, m.recoverableFile);
    const after = JSON.parse(fs.readFileSync(fp, 'utf8'));
    recovered = !isEmptyBodyFile(after);
    // Post-fill production-window check (Tender/Sessions 2026-07-24): a
    // DATELESS stub passes the pre-fetch prior-run guard open; only the filled
    // text carries the real publishDate. If it lands outside the production
    // window, the URL was a different production/show SERP-mismatched onto
    // this entry — flag it here instead of shipping it to validate-data.js
    // (which went red on main when the sweep filled a 2021 'Sessions' review
    // into Tender's Times slot).
    // `show` lets a date inside a declared priorRuns/tourLegs window pass.
    if (recovered && filledTextIsOtherArticle(after.publishDate, after.url, openingDate, show)) {
      // BRO-4430: right url, wrong article served. Discard the fill (kept
      // in wrongFullText for the audit trail) instead of flagging the url.
      const servedDate = after.publishDate;
      discardWrongPageFill(after);
      safeWriteReview(fp, after, { force: true });
      recovered = false;
      reason = `fetch served a different article (dated ${servedDate}); fill discarded, url kept`;
    } else if (recovered && filledDateOutsideWindow(after.publishDate, openingDate, show) && !laneBypasses(after, 'wrongProduction')) {
      after.wrongProduction = true;
      invalidateWrongProductionAutoClear(after);
      after.wrongProductionNote = filledDateOutsideWindowNote(after.publishDate, openingDate);
      safeWriteReview(fp, after, { force: true });
      recovered = false;
      reason = `filled text dated ${after.publishDate} — outside production window, flagged wrongProduction`;
    }
  } catch { /* file unreadable/missing → treat as not recovered */ }
  if (ingestExit && !recovered && !reason) reason = 'ingest no-op (text landed elsewhere or unchanged)';
  // Star fallback (The Stage class, 2026-07-23): the text fetch failed — usually
  // a paywall — but the citing WE roundup carries the outlet's star rating.
  // Writing aggregatorStars makes the review scoreable via the rebuild's
  // aggregator-star path, instead of retrying the paywall to the cap and going
  // silent. Only fires when the file (re-read post-ingest) is still empty-body.
  let starFallback = false;
  if (!recovered && typeof m.weRefStars === 'number' && m.weRefStars > 0
      && STAR_SOURCE_BY_REFERENCE[m.weRefStarsSource]) {
    try {
      const fp = path.join(REVIEW_TEXTS_DIR, showId, m.recoverableFile);
      const cur = JSON.parse(fs.readFileSync(fp, 'utf8'));
      // Rebuild's aggregatorStars fallback only scores KNOWN_STAR_OUTLETS
      // (rebuild-helpers.js P5.7) — an aggregator may have invented a rating
      // for an outlet that doesn't publish stars. Writing stars for an unknown
      // outlet would flip this audit green while the rebuild still excludes the
      // review (ship-check 2026-07-23, Codex finding). Gate on the same set.
      const outletForStars = cur.outletId || m.recoverableOutletId || m.knownOutletId;
      const patch = starFallbackPatch(cur, { stars: m.weRefStars, source: m.weRefStarsSource, outletId: outletForStars }, KNOWN_STAR_OUTLETS);
      if (patch) {
        Object.assign(cur, patch);
        safeWriteReview(fp, cur);
        const after = JSON.parse(fs.readFileSync(fp, 'utf8'));
        recovered = !isEmptyBodyFile(after);
        starFallback = recovered;
        if (recovered) reason = null;
      }
    } catch (e) {
      console.log(`::warning::star fallback failed for ${showId}/${m.recoverableFile}: ${e.message.split('\n')[0].slice(0, 100)}`);
    }
  }
  // Bump the counter EVERY time the heal didn't land here (failure OR no-op) so a
  // dead/misrouted URL halts at the cap. A genuinely-healed file is no longer
  // empty-body, so it won't be re-selected and doesn't need the bump.
  let nextCount = m.recoverableCount || 0;
  if (!recovered) {
    nextCount = nextRecoveryCount(file);
    bumpRecoveryCount(showId, m.recoverableFile, nextCount);
  }
  return { url: m.url, host: m.host, file: m.recoverableFile, recovered, skipped: false, provisional, starFallback, reason, recoveryCount: nextCount };
}

// CLI entry — guarded so the module can be require()'d by unit tests without
// running the audit (CLAUDE.md §15: test the real urlMatchesShow/titleTokens).
// Extracted to a named, argv-taking function (rather than the previous bare
// IIFE) so --help can be proven, in-process, to return before loadShows() or
// any gh subprocess runs (task #266 — same pattern as autonomous-merge.js).
// NOTE: the argv param only feeds hasHelpFlag() — every other flag below
// (showFilter, dispatchGather, useCheckpoint, etc.) still reads the
// module-level consts parsed from real process.argv at require time. That's
// fine for the real CLI (argv defaults to the same process.argv) and for
// --help (which always returns before any flag is consulted); a
// programmatic caller passing a DIFFERENT argv would still route real
// actions off the module-level parse, not the passed argv.
async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const argError = gapAuditArgError(argv);
  if (argError) { console.error(`${argError}\n\n${USAGE}`); process.exitCode = 2; return; }

  // Precondition, checked ONCE before any show is audited: can the SERP census
  // actually run? Without a key, url-discovery's serpSearch early-returns null
  // and every show gets written with a 0-live/0-candidate verdict plus a fresh
  // zero-gap checkpoint entry that newsletter-preflight reads as VERIFIED
  // COMPLETE — while page fetches keep succeeding, so nothing looks wrong.
  // Checked here rather than thrown at the call site because serpSearch's
  // callers catch and continue by design (one failed query must not kill a
  // 26-show run), so a throw there would be swallowed and rerouted.
  const preflight = serpCensusPreflight(process.env);
  if (!preflight.ok) {
    console.error(`::error::gap audit preflight failed — ${preflight.reason}`);
    process.exit(1);
  }

  // Same silent-zero class as the SERP key check above (BRO-5132): a worktree
  // has no data/review-texts, so every show reads dirFiles=0 and the audit
  // reports reviews that are already collected as "missing", then checkpoints
  // and routes alerts off that. Refuse instead of auditing an empty directory.
  // BRO-6687: a PARTIAL dir (sparse clone) is as bad as an empty one: every
  // show outside it reads 0 live. corpusDirProblem covers missing, empty and partial.
  const corpusProblem = process.env.GAP_AUDIT_ALLOW_EMPTY_DIR === '1' ? null : corpusDirProblem(REVIEW_TEXTS_DIR);
  if (corpusProblem) {
    console.error(`::error::gap audit preflight failed — ${corpusProblem}. Point REVIEW_TEXTS_DIR at a full checkout or run ./scripts/setup-local-data.sh. Override: GAP_AUDIT_ALLOW_EMPTY_DIR=1`);
    process.exit(1);
  }

  const allShows = loadShows();
  let targets;
  if (showFilter) {
    let ids;
    try { ids = parseShowFilter(showFilter); } catch (e) { console.error(e.message); process.exit(1); }
    const sel = selectShowsById(allShows, ids);
    if (sel.missing.length) console.error(`Show not found: ${sel.missing.join(', ')}`);
    // Every requested id must exist: a typo in a dispatched id list would
    // otherwise audit the rest and look like success.
    if (sel.targets.length === 0 || sel.missing.length) process.exit(1);
    targets = sel.targets;
  } else {
    targets = allShows.filter(isShowEligible);
  }

  // Checkpoint ordering: process least-recently-audited shows first and skip
  // those still within their freshness window, so each time-boxed run makes
  // forward progress instead of re-auditing the same first shows every hour.
  const checkpoint = useCheckpoint ? loadCheckpoint() : {};
  // Pre-run snapshot: if the blast-radius guard refuses this run's results, the
  // freshness stamps written during the run are equally untrustworthy and get
  // rolled back to this (see the guard branch near the end of main()).
  const checkpointAtStart = useCheckpoint ? JSON.parse(JSON.stringify(checkpoint)) : null;
  let gapRowTsAtStart = new Map();
  let staleReservedIds = [];
  let catalogueReservedIds = [];
  let neverAuditedDueAtStart = 0;
  let oldestDueAtStart = null;
  // Read-only peek at the gap file (BRO-5655 stale lane, BRO-6687 scheduling
  // view); absent/corrupt → no reservation and the raw checkpoint (the locked
  // read-modify-write at the end of main() reports corruption).
  let gapRowIdsAtStart = new Set();
  if (useCheckpoint) {
    try {
      if (fs.existsSync(AUDIT_PATH)) {
        const gapAtStart = JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf8'));
        gapRowTsAtStart = gapRowTimestamps(gapAtStart);
        gapRowIdsAtStart = gapRowShowIds(gapAtStart);
      }
    } catch (e) {
      console.log(`  (stale-slot reservation skipped: ${AUDIT_PATH} unreadable — ${(e.message || '').slice(0, 80)})`);
    }
  }
  // BRO-6687: scheduling reads a view without legacy rowless entries (they
  // schedule as never audited); stamps are still written to `checkpoint`.
  const schedCheckpoint = useCheckpoint ? schedulingCheckpoint(checkpoint, gapRowIdsAtStart) : checkpoint;
  if (useCheckpoint) {
    const dropped = Object.keys(checkpoint).length - Object.keys(schedCheckpoint).length;
    if (dropped > 0) console.log(`audit-show-review-gap: ${dropped} checkpoint entr${dropped === 1 ? 'y' : 'ies'} without a gap row scheduled as never audited`);
  }
  if (useCheckpoint && !showFilter) {
    const now = Date.now();
    const before = targets.length;
    targets = targets
      .filter((s) => {
        const e = schedCheckpoint[s.id];
        if (!e) return true; // never audited → always include
        // WE reference invalidation: entries written before the WE reference
        // existed recorded vacuous gaps:0 (59 shows) and closed-clean shows get a
        // 365d skip — force one re-audit under the new reference version.
        if (isWeShow(s) && e.refVersion !== WE_REF_VERSION) return true;
        // checkpointTs → 0 on malformed `at`, so a corrupt entry reads as
        // never-audited (always due) instead of NaN-skipped forever.
        return (now - checkpointTs(e)) >= freshnessMsFor(s, e, { freshnessHours: FRESHNESS_HOURS, now });
      })
      // Opening-window shows first (reviews landing NOW), then oldest-audited.
      .sort((a, b) => compareAuditPriority(a, b, schedCheckpoint, now));
    console.log(`audit-show-review-gap: ${targets.length}/${before} due for audit (checkpoint, freshness skip applied)`);
    // BRO-5655: every STALE_RESERVE_EVERY-th slot goes to the due show with
    // the oldest gap row, so opening-week shows can't starve row refreshes.
    // BRO-5489: rows the opening-window alert still reads (tier 1) refresh first.
    const alertingIds = new Set(targets.filter(s => auditTier(s, schedCheckpoint[s.id], now) === 1).map(s => s.id));
    // BRO-4061: tier-2 back catalogue gets its own lane, so never-audited
    // shows (no gap row, invisible to the stale lane) still get audited.
    const catalogueIds = new Set(targets.filter(s => auditTier(s, schedCheckpoint[s.id], now) === 2).map(s => s.id));
    neverAuditedDueAtStart = targets.filter(s => !schedCheckpoint[s.id]).length;
    const catalogueEvery = catalogueEveryFor(neverAuditedDueAtStart); // BRO-6761
    const reserved = reserveStalestSlots(targets, gapRowTsAtStart, { preferIds: alertingIds, catalogueIds, catalogueEvery });
    targets = reserved.targets;
    staleReservedIds = reserved.reservedIds;
    catalogueReservedIds = reserved.catalogueReservedIds;
    console.log(`audit-show-review-gap: ${neverAuditedDueAtStart} due show(s) never audited; 1 in ${catalogueEvery} slots reserved for the back catalogue (first: ${catalogueReservedIds.slice(0, 3).join(', ') || 'none'})`);
    const oldest = oldestDueAtStart = oldestGapRow(gapRowTsAtStart, targets.map(s => s.id), now);
    if (oldest) console.log(`audit-show-review-gap: oldest due gap row ${oldest.showId} (${oldest.ageHours}h, computedAt ${oldest.computedAt}); 1 in ${STALE_RESERVE_EVERY} slots reserved for stalest rows`);
  }

  // BRO-6687: a targeted --checkpoint run also audits the head of the normal due
  // queue (tiers 0-1.5) after its own list, with the last DUE_LANE_RESERVE_MS of
  // the budget held back for it, so dispatched batches can't starve opening-window
  // and in-window slow-market shows. Kill switch: GAP_AUDIT_DUE_LANE=0.
  const dueLaneIds = new Set();
  if (useCheckpoint && showFilter && process.env.GAP_AUDIT_DUE_LANE !== '0') {
    const lane = pickDueLane(allShows, schedCheckpoint, targets.map((s) => s.id), { now: Date.now(), freshnessHours: FRESHNESS_HOURS });
    for (const s of lane) dueLaneIds.add(s.id);
    targets = targets.concat(lane);
    console.log(`audit-show-review-gap: due lane appended ${lane.length} overdue show(s) after the requested list: ${lane.map((s) => s.id).join(', ') || 'none'}`);
  }

  console.log(`audit-show-review-gap: ${targets.length} target(s) (window=${windowDays}d${includeClosed ? ', incl. closed' : ''})`);

  const results = [];
  const dispatched = new Set();
  const runStart = Date.now();
  runBudget = createRunBudget(TIME_BUDGET_MS / 60000);
  let budgetHit = false;
  // Per-aggregator trust, measured from accumulated corroboration (start-of-run
  // snapshot — this run's observations inform the NEXT run's trust decisions).
  // A source whose citations have measurably failed corroboration loses
  // auto-ingest privileges; its rows stay report-only (fail-open on thin samples).
  const lowTrust = lowTrustSources(loadWeProving());
  if (lowTrust.size > 0) {
    console.log(`⚠️  low-trust WE reference source(s) — rows report-only: ${[...lowTrust].join(', ')}`);
  }
  const priorRowById = new Map();
  try {
    const pa = JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf8'));
    for (const row of (pa.results || [])) if (row && row.showId) priorRowById.set(row.showId, row);
  } catch { /* no/unreadable prior audit: nothing to carry; the write path reports unreadable files */ }
  for (const s of targets) {
    // Soft time budget: stop taking on new shows before the CI hard timeout so
    // the checkpoint + ingested review-texts commit cleanly (the 25-min cancel
    // race). Next run resumes from the next least-recently-audited show.
    // Requested shows stop DUE_LANE_RESERVE_MS early when a due lane follows them.
    const budgetFor = dueLaneIds.size && !dueLaneIds.has(s.id) ? TIME_BUDGET_MS - DUE_LANE_RESERVE_MS : TIME_BUDGET_MS;
    if (useCheckpoint && (Date.now() - runStart) > budgetFor) {
      if (budgetFor < TIME_BUDGET_MS) {
        // skip the rest of the requested list but still run the due lane
        if (!budgetHit) console.log(`⏱  requested-list budget reached — skipping to the ${dueLaneIds.size}-show due lane.`);
        budgetHit = true;
        continue;
      }
      budgetHit = true;
      console.log(`⏱  time budget (${Math.round(TIME_BUDGET_MS / 60000)}m) reached — stopping after ${results.length} shows; checkpoint will resume the rest next run.`);
      break;
    }
    if (verbose) console.log(`\n${s.id} "${s.title}" (${s.openingDate} ${s.status})`);
    const r = await withSpendShow(s.id, () => auditShow(s, { priorCensusUrls: priorCensusUrls(priorRowById.get(s.id)), lastCensusAt: checkpoint[s.id] && checkpoint[s.id].serpCensusAt, allShows }));
    // BRO-4765: URLs whose extraction returned 0 chars on several consecutive runs are terminal. They
    // leave missing[] (so no re-ingest and no hold on the Coverage Verdict) but stay in the report.
    const zeroCharStored = checkpoint[s.id] && checkpoint[s.id].zeroChar;
    const unx = partitionUnextractable(r.missing, zeroCharStored, Date.now());
    r.missing = unx.missing;
    r.unextractable = unx.unextractable;
    if (unx.unextractable.length) console.log(`  ⛔ ${unx.unextractable.length} URL(s) unextractable (0-char extraction on repeated runs) — not re-ingested, excluded from the verdict`);
    if (useCheckpoint) {
      // serpCensusAt: only stamped when the census actually ran this pass
      // (cooldown gate consults it); otherwise carry forward whatever was
      // already recorded so the cooldown isn't reset by an unrelated skip.
      const prevCensusAt = checkpoint[s.id] && checkpoint[s.id].serpCensusAt;
      checkpoint[s.id] = {
        at: new Date().toISOString(),
        // CURRENT-RUN gap total. This was the raw sum of all three lists, so
        // every revival carried a permanently non-zero `gaps` — and
        // gap-audit-freshness.js grants its 365-day re-audit skip ONLY to a
        // closed show with `gaps === 0`. A closed revival could therefore
        // never earn the skip: it stayed in the hourly rotation forever,
        // spending scraper credit re-confirming 2012 citations while shows
        // that genuinely owed reviews queued behind it in the same rotation.
        gaps: splitGapCounts(r).total,
        // Report-only companion, so the subtraction is visible in the file
        // rather than the gap looking like it silently vanished.
        priorProductionGaps: splitGapCounts(r).priorProduction.total,
        // uncollected: CURRENT-run reviews we literally do not have on disk
        // (aggregator lists a URL we never fetched, or cites an outlet with no
        // URL). Consumed by the newsletter pre-send gate (task #823), which
        // must NOT block on: flaggedMisses (collected-but-excluded files whose
        // exclusions are often permanent and correct — non-reviews, roundups),
        // or priorRun rows (prior-production URLs kept report-only in the
        // audit — the TKAM class, where a WE revival "missed" 77 URLs from the
        // 2018 Broadway run; same filter the WE completeness alert applies).
        uncollected: currentRunUncollected(r),
        // BRO-5513: the opening-window alert's own count (a closed show ignores census-only
        // hits), so gap-audit-freshness refreshes only rows that alert still reads.
        alertUncollected: alertUncollected(r),
        // BRO-6687: the slow-market rollup's own count (cited rows plus reverify
        // exclusions, which `uncollected` leaves out), so a show the rollup still
        // alerts on keeps the 12h alerting cadence instead of the clean 48h one.
        ...(SLOW_MARKETS.has(s.category) ? { slowMarketResidual: slowMarketListedGap(r).residual } : {}),
        // BRO-6910: no Verdict/BWW article found 2+ days past opening, for a show
        // that should have one, means the audit had nothing to compare against,
        // so its 0 gaps is not "clean" (freshness keeps it on the short cadence).
        ...(isAggregatorBlind(s, r.aggregatorArticles, Date.now(), { majorOutletCount: blindOutletCount(s, r) }) ? { aggregatorBlind: true } : {}),
        ...(isWeShow(s) ? { refVersion: WE_REF_VERSION } : {}),
        ...(checkpoint[s.id] && checkpoint[s.id].weAlert ? { weAlert: checkpoint[s.id].weAlert } : {}),
        ...(zeroCharStored && Object.keys(zeroCharStored).length ? { zeroChar: zeroCharStored } : {}),
        // Cooldown stamps ONLY on a fully-successful census (every query
        // executed). Partial provider outages keep the prior stamp so the
        // next hourly run retries — bounded: ≤3 BD queries/show/hour ≈
        // $0.005/hour worst case while a provider is down.
        ...((r.serpCensus && r.serpCensus.cooldownEligible) ? { serpCensusAt: new Date().toISOString() } : (prevCensusAt ? { serpCensusAt: prevCensusAt } : {})),
      };
      // Merge-aware (#923): write only s.id, not the whole in-memory
      // checkpoint — an overlapping run's stamps for other shows must survive.
      saveCheckpointEntries(CHECKPOINT_PATH, { [s.id]: checkpoint[s.id] });
    }
    results.push(r);

    // WE completeness alert: email the named missing outlets for opening-window
    // WE shows. Deduped on missing-SET change + 24h re-ping — the hourly cron
    // would otherwise re-alert ~240× per show over a 10-day window and the
    // channel gets muted (plan-review 2026-07-09; the ::warning:: digest failed
    // exactly this way). Delivered via email (discord-notify email:true) — the
    // log-only path is what kept months of gaps invisible.
    // Scope the alert STRICTLY to WE-reference-derived gaps (weRef missing +
    // citedNoUrl). The Broadway-path SERP finds same-title PRIOR-PRODUCTION
    // roundups for WE revivals (TKAM: the 2018 Broadway BWW RR → 77 'missing'
    // US URLs) — alerting on those is a noise blast that gets the channel muted
    // (verified in the 2026-07-10 e2e run). Those stay in the audit JSON and the
    // existing ::warning:: digest, as before.
    const weMissing = r.missing.filter(m => m.weRef);
    if (isWeShow(s) && r.weReference && (weMissing.length + r.citedNoUrl.length) > 0) {
      const missingIds = [
        ...weMissing.map(m => m.knownOutletId || m.host),
        ...r.citedNoUrl.map(c => c.outletId),
      ];
      const hash = missingSetHash(missingIds);
      const prevAlert = (checkpoint[s.id] && checkpoint[s.id].weAlert) || {};
      const rePingDue = !prevAlert.at || (Date.now() - new Date(prevAlert.at).getTime()) > 24 * 60 * 60 * 1000;
      // Prior-run-only sets are UNFIXABLE rows (report-only forever) — alert once
      // on set-change, never daily re-ping, or a returning production emails every
      // day of the 21-day window (ship-check P1 2026-07-10).
      const allPriorRun = [...weMissing, ...r.citedNoUrl].every(isPriorProductionCitation);
      // Manual runs (no --checkpoint) have no dedup state — the operator is
      // watching stdout; log instead of emailing on every invocation.
      if (useCheckpoint && (hash !== prevAlert.hash || (rePingDue && !allPriorRun))) {
        try {
          const { sendAlert } = require('./lib/discord-notify');
          const lines = [
            ...weMissing.map(m => `• ${m.knownOutletId || m.host} — ${m.url}${m.priorRun ? (String(m.priorRunSource || '').startsWith('pending-file-date') ? ' [prior-run: stored review date]' : /^(sibling-held|later-run-held|other-market-held|url-names-prior-run-venue|url-dated-in-prior-run)/.test(String(m.priorRunSource || '')) ? ` [prior-run: ${m.priorRunSource}]` : ' [prior-run roundup]') : ''}`),
            ...r.citedNoUrl.map(c => `• ${c.outletId} — cited by ${c.source}${c.stars ? ` (${c.stars}★)` : ''}, no URL${c.priorRun ? ' [prior-run roundup]' : ''}`),
          ];
          const delivered = await sendAlert({
            title: `WE review gap — ${s.title}: ${lines.length} outlet(s) missing`,
            description: `${r.inReviewsJson} review(s) in reviews.json; WE roundups cite ${weMissing.length + r.citedNoUrl.length} outlet(s) we don't have.${r.automatedExcludedListed ? ` Also ${r.automatedExcludedListed} round-up-listed review(s) we hold but an automated check excluded; re-verify those exclusions.` : ''} Ingest a URL: node scripts/ingest-review-from-url.js --show=${s.id} --url=<url>`,
            severity: 'warning',
            fields: [{ name: 'Missing outlets', value: lines.slice(0, 20).join('\n') || '(none)' }],
            url: `https://github.com/${process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore'}/actions`,
            email: true,
          });
          // Record the hash when the alert was HANDLED: delivered, or
          // suppressed by the actionable-only email policy (warning-severity
          // alerts no longer email, 2026-07-11 — without this, `delivered`
          // stays false forever and the hourly cron re-attempts the same
          // alert indefinitely). Retry-on-false is preserved only for the
          // case it was built for: policy WOULD email but delivery failed
          // (missing RESEND/OWNER_EMAIL or Resend error).
          const { shouldEmailAlert } = require('./lib/discord-notify');
          if (delivered || !shouldEmailAlert('warning')) {
            checkpoint[s.id] = { ...(checkpoint[s.id] || {}), weAlert: { hash, at: new Date().toISOString(), delivered } };
            saveCheckpointEntries(CHECKPOINT_PATH, { [s.id]: checkpoint[s.id] });
          }
        } catch (e) {
          console.error(`::error::WE gap alert failed for ${s.id}: ${(e.message || '').slice(0, 100)}`);
        }
      }
    }

    // Self-proving tracker: record this observation for WE in-window shows so the
    // gate can auto-enable ingest once it has proven itself (see lib/we-gate-proving.js).
    if (isWeShow(s) && inOpeningWindow(s) && process.env.WE_GAP_REFERENCE_DISABLED !== '1') {
      const proving = loadWeProving();
      recordGateObservation(proving, s, r.weReference);
      saveWeProving(proving);
    }

    // Prior-run entries are PERMANENTLY ingest-blocked by design (a different
    // production's reviews are not a gap in this one) — count them separately
    // so a common-title show doesn't read as a disaster. Cats (Regent's Park
    // 2026) printed "114 gap" when every one of those was a correctly-blocked
    // Jellicle Ball / 2019 movie / 2016 Broadway-revival URL (2026-08-06).
    const nPriorGap = splitGapCounts(r).priorProduction.total;
    const gapTotal = r.missing.length + r.flaggedMisses.length + r.citedNoUrl.length - nPriorGap;
    const gapSplit = splitGapCounts(r);
    const summary = `  ${r.inReviewsJson}/${r.aggregatorListedUrls.length || '?'} reviews | ${gapTotal} gap (missing=${gapSplit.missing} flagged=${gapSplit.flaggedMisses} citedNoUrl=${gapSplit.citedNoUrl}${nPriorGap ? ` | +${nPriorGap} prior-run blocked, not counted` : ''})${r.automatedExcludedListed ? ` | ${r.automatedExcludedListed} automated exclusion(s) listed by a current round-up, re-verify` : ''}`;
    if (verbose || gapTotal > 0) console.log(`${r.showId}${verbose ? '' : ': ' + r.title}\n${summary}`);
    if (verbose && r.missing.length > 0) {
      for (const m of r.missing) console.log(`    ❌ ${m.url}`);
    }
    if (verbose && r.flaggedMisses.length > 0) {
      for (const m of r.flaggedMisses) console.log(`    ⚠️ ${m.url} (flagged: ${m.dirFlags.map(f => f.flag).join(',')}; ${m.exclusion || '?'}${m.basis && m.basis.length ? `: ${m.basis.join(',')}` : ''}${m.reverify ? '; REVERIFY' : ''})`);
    }
    if (dispatchGather && gapTotal > 0 && !dispatched.has(r.showId)) {
      const ok = await dispatchGatherFor(r.showId);
      if (ok) {
        dispatched.add(r.showId);
        console.log(`  ⤳ dispatched gather-reviews for ${r.showId}`);
      }
    }
    // --ingest-missing: directly ingest each missing aggregator URL whose host
    // is in our outlet-registry. Targets the specific URL rather than re-
    // running gather's SERP+RSS discovery (which already failed). Unknown
    // outlets are skipped (see data/audit/unknown-aggregator-outlets.json for
    // registry-onboarding queue).
    // Per-show fetch budget shared across missing-URL ingest AND empty-body
    // recovery, so a fresh opening with both kinds of gap can't burn 2×
    // INGEST_PER_SHOW_CAP scraper credits in a single hourly run.
    let perShowFetches = 0;
    if (ingestMissing && r.missing.length > 0) {
      // BRO-6685: unregistered hosts are now blocked in ingestBlockReason ('unregistered-host');
      // the 2026-06-05 auto-onboard below only runs for a recoverable/registered row.
      // Auto-onboard 2026-06-05: ingest ALL missing URLs, not just registry-known
      // outlets. Unknown outlets are captured under a domain-derived provisional
      // slug (ingestMissingUrl) instead of being skipped — that skip lost the
      // ctvoice / New York Notebook class on the Girl, Interrupted opening. The
      // host is still recorded in unknown-aggregator-outlets.json for promotion
      // to a real registry entry.
      // WE ingest gate (default OFF — plan-review 2026-07-09): WE-reference URLs
      // ingest ONLY when WE_GAP_INGEST=1 is explicitly set (a dropped env line
      // fails closed to report-only), and prior-run roundup URLs NEVER ingest.
      const weGateOn = process.env.WE_GAP_INGEST === '1';
      // SERP census gate (#371, default OFF): an un-scoped SERP hit is weaker-
      // specificity than a site:-restricted aggregator query — start report-
      // only until proven, same posture as the WE gate before WE_GAP_INGEST.
      const serpCensusGateOn = process.env.SERP_CENSUS_INGEST === '1';
      // On WE shows, the gate covers ALL missing URLs — not just weRef rows. The
      // Broadway-path SERP/Show Score discovery finds same-title US/prior-production
      // roundups for WE shows and ingested their reviews (2026-07-10 first-run
      // incident: 2018 TKAM Broadway, 2013 Midsummer/Taymor, 2014 Last Ship, 2025
      // NYC JLP reviews all ingested onto WE entries → validate-data red).
      const showIsWe = isWeShow(s);
      // Canonical ingest-eligibility predicate (lib/gap-ingest-policy.js):
      // prior-run URLs block on EVERY market/path; WE gate blocks the rest on
      // WE shows + weRef rows until WE_GAP_INGEST=1; serpCensus rows wait for
      // SERP_CENSUS_INGEST=1 on every market.
      const blockedPred = (m) => ingestBlockReason(m, { showIsWe, weGateOn, lowTrustSources: lowTrust, serpCensusGateOn }) !== null;
      const weBlocked = r.missing.filter(blockedPred);
      // BRO-6687: round-robin past the cap (last run's skipped rows first, its tries last) so no review starves.
      const priorRow = priorRowById.get(s.id) || {};
      const eligibleMissing = orderIngestCandidates(r.missing.filter(m => !blockedPred(m)), priorRow.ingestResults, priorRow.ingestSkippedByCap);
      if (weBlocked.length > 0) {
        r.weIngestBlocked = weBlocked.map(m => ({ url: m.url, host: m.host, priorRun: !!m.priorRun, reason: ingestBlockReason(m, { showIsWe, weGateOn, lowTrustSources: lowTrust, serpCensusGateOn }), censusGateOn: serpCensusGateOn }));
        const nPrior = weBlocked.filter(isPriorProductionCitation).length;
        console.log(`  ⛔ ${weBlocked.length} URL(s) not ingested (${nPrior} prior-production — permanently report-only${nPrior < weBlocked.length ? `; ${weBlocked.length - nPrior} gated (WE_GAP_INGEST / SERP_CENSUS_INGEST unset, or unregistered host) — report-only mode` : ''})`);
      }
      const ingestable = eligibleMissing.slice(0, INGEST_PER_SHOW_CAP);
      // P1 fix 2026-05-27 (ship-check): record cap-skipped URLs so future runs
      // (and operators) can see they exist and weren't silently dropped.
      const cappedSkipped = eligibleMissing.slice(INGEST_PER_SHOW_CAP);
      r.ingestResults = [];
      r.ingestSkippedByCap = cappedSkipped.map(m => ({ url: m.url, host: m.host, outletId: m.knownOutletId || provisionalOutletIdFromHost(m.host) }));
      // BRO-5627: any earlier-dated citation means an undated page may be the
      // prior production's review, so every ingest for this show must resolve a date.
      const earlierEvidence = earlierDatedCitation(r, s, { heldDates: loadDirFiles(s.id).map(d => d.publishDate) });
      if (earlierEvidence) console.log(`  📅 earlier-dated citation (${earlierEvidence}) — gap ingests must resolve a publish date`);
      for (const m of ingestable) {
        // BRO-7756: two mastheads carrying one article can both be missing; file it once.
        const twin = sisterSiteCopyOf(m.url, r.ingestResults.filter(x => x.ok));
        const twinSkip = twin && { ok: false, noop: true, expected: true, expectedReason: 'sister-site-copy', reason: `same article as ${twin}, ingested this run` };
        const res = twinSkip || ingestMissingUrl(r.showId, m.url, m.knownOutletId, { requirePublishDate: gapIngestRequiresPublishDate(m, earlierEvidence), show: s, listing: (m.listingDate && !(earlierEvidence && m.listingSource !== 'show-score')) ? { date: m.listingDate, source: m.listingSource } : null });
        if (!twinSkip) perShowFetches++;
        const outletId = m.knownOutletId || provisionalOutletIdFromHost(m.host);
        // conflict/conflictReason MUST be carried through: computeResidualCounts
        // and the ::error:: summary read this array, not `res`. Omitting them
        // made the whole conflict signal dead code (ship-check 2026-08-09).
        r.ingestResults.push({
          url: m.url,
          host: m.host,
          outletId,
          provisional: !!res.provisional,
          ok: res.ok,
          noop: !!res.noop,
          conflict: !!res.conflict,
          conflictReason: res.conflictReason || null,
          expected: !!res.expected,
          expectedReason: res.expectedReason || null,
          unclassified: !!res.unclassified,
          zeroChar: !!res.zeroChar,
          reason: res.reason,
        });
        const tag = res.ok
          ? (res.provisional ? `✅ ingested (provisional outlet "${outletId}")` : '✅ ingested')
          : (res.conflict ? `⛔ CONFLICT (${res.conflictReason}) — ${res.reason}` : `✗ ingest failed (${res.reason || 'unknown'})`);
        console.log(`  ${tag}: ${m.url}`);
      }
      // BRO-4765: record this run's 0-char streaks; a URL that just hit the cap leaves missing[] now.
      if (useCheckpoint && r.ingestResults.length) {
        const nextZero = updateZeroCharCounts(zeroCharStored, r.ingestResults, Date.now());
        checkpoint[s.id] = { ...(checkpoint[s.id] || {}) };
        if (Object.keys(nextZero).length) checkpoint[s.id].zeroChar = nextZero; else delete checkpoint[s.id].zeroChar;
        saveCheckpointEntries(CHECKPOINT_PATH, { [s.id]: checkpoint[s.id] });
        const again = partitionUnextractable(r.missing, nextZero, Date.now());
        r.missing = again.missing;
        const newlyTerminal = again.unextractable.filter(u => !(r.unextractable || []).some(x => x.url === u.url));
        r.unextractable = [...(r.unextractable || []), ...newlyTerminal];
        // One visible line per URL at the moment it goes terminal: it drops out of every gap count after this.
        for (const u of newlyTerminal) console.log(`::warning::review gap — ${r.showId}: ${u.url} extracted 0 chars on ${u.zeroCharAttempts} runs over 24h+; no longer retried (may be a non-review page, a paywall or a missing extractor pattern). Retried once after 30 days.`);
      }
      // BRO-5133: the checkpoint `uncollected` was stamped before this ingest
      // pass; recount it the way the opening-window alert does (nets this
      // run's successful ingests, re-gates urls) so auditTier and the
      // newsletter gate don't keep a just-closed gap at > 0 for another cycle.
      if (useCheckpoint && r.ingestResults.length && checkpoint[s.id]) {
        const recount = currentRunUncollected(r);
        const alertRecount = alertUncollected(r);
        const slowRecount = SLOW_MARKETS.has(s.category) ? slowMarketListedGap(r).residual : undefined;
        if (recount !== checkpoint[s.id].uncollected || alertRecount !== checkpoint[s.id].alertUncollected || slowRecount !== checkpoint[s.id].slowMarketResidual) {
          checkpoint[s.id] = { ...checkpoint[s.id], uncollected: recount, alertUncollected: alertRecount, ...(slowRecount !== undefined ? { slowMarketResidual: slowRecount } : {}) };
          saveCheckpointEntries(CHECKPOINT_PATH, { [s.id]: checkpoint[s.id] });
        }
      }
      if (cappedSkipped.length > 0) {
        console.log(`  ⏸  skipped ${cappedSkipped.length} URL(s) over per-show cap (--ingest-cap=${INGEST_PER_SHOW_CAP}) — recorded in audit JSON for next run`);
      }
    }

    // --ingest-missing: ALSO self-heal recoverable flaggedMisses — reviews whose
    // file EXISTS but is empty-body (paywalled empty fetch, etc.). The block above
    // only handles URLs with NO file; this is the other half of the gap that made
    // new openings land "short" (Glengarry WE empty Times review). Re-ingest the
    // aggregator's current-production URL under the existing slug so the fetched
    // text MERGES into the empty file (a fill, never a clobber). isRecoverableFlaggedFile
    // already excluded wrong-production / wrong-show / human-protected / over-cap
    // files in auditShow, so only the merge-safe subset carries recoverable:true.
    //
    // STALE-SLUG wrongProduction recovery is deliberately NOT done here — no clean
    // unattended path exists yet (verified ship-check 2026-06-22):
    //   • --force-clear-stale-flag only bypasses detectIngestCollision's PRE-CHECK
    //     (manual-review-fields.js:210); it does NOT clear wrongProduction.
    //   • createOrMergeReviewFile merges only into FALSY fields (review-file-writer.js:503),
    //     so an existing wrongProduction:true (and any stale body) survives the merge —
    //     the re-ingested review stays excluded.
    //   • the generic ingest path has no Guardian-style date guard, so re-fetching a
    //     stale slug can re-store the prior-production body.
    // Net: an unattended force-clear would churn (re-flag every rebuild), not heal.
    // Those flaggedMisses stay visible for --dispatch-gather and manual
    // `ingest-review-from-url.js --force-clear-stale-flag` (operator clears the flag).
    if (ingestMissing) {
      // P0 (ship-check 2026-07-10): recovery must respect the WE ingest gate and
      // the prior-run block — an empty-body guardian file + a 2022 WET roundup
      // citing a Guardian URL would otherwise re-ingest PRIOR-PRODUCTION text
      // into the current show's file every hour (the WET mass-ingestion class).
      const weRecGateOn = process.env.WE_GAP_INGEST === '1';
      const serpCensusRecGateOn = process.env.SERP_CENSUS_INGEST === '1';
      // Same canonical predicate as the missing-URL ingest above — prior-run
      // (production-identity) blocks recovery on every market, not just weRef rows.
      const recBlockedPred = (m) => ingestBlockReason(m, { showIsWe: isWeShow(s), weGateOn: weRecGateOn, lowTrustSources: lowTrust, serpCensusGateOn: serpCensusRecGateOn }) !== null;
      const weRecBlocked = r.flaggedMisses.filter(m => m.recoverable && recBlockedPred(m));
      if (weRecBlocked.length > 0) {
        const nPrior = weRecBlocked.filter(isPriorProductionCitation).length;
        console.log(`  ⛔ ${weRecBlocked.length} recoverable(s) not recovered (${nPrior} prior-production — permanently report-only${nPrior < weRecBlocked.length ? `; ${weRecBlocked.length - nPrior} gated (WE_GAP_INGEST unset or unregistered host) — report-only mode` : ''})`);
      }
      // A blocklisted url is a terminal skip (BRO-3403); dropping it here, before
      // the budget slice, keeps it from holding a per-show fetch slot every run.
      const recoverables = r.flaggedMisses.filter(m => m.recoverable && !recBlockedPred(m) && !isRecoveryUrlBlocklisted(r.showId, m.url));
      const nRecBlocklisted = r.flaggedMisses.filter(m => m.recoverable && !recBlockedPred(m) && isRecoveryUrlBlocklisted(r.showId, m.url)).length;
      if (nRecBlocklisted > 0) console.log(`  ⏭  ${nRecBlocklisted} recoverable(s) blocklisted (_blocklist.json) — terminal skip, no fetch slot`);
      // Recovery draws from whatever the missing-URL ingest left of the shared
      // per-show fetch budget (INGEST_PER_SHOW_CAP). Anything beyond rolls to the
      // next hourly run via the audit JSON.
      const recBudget = Math.max(0, INGEST_PER_SHOW_CAP - perShowFetches);
      // BRO-5627: same evidence rule as the missing-URL ingest above.
      const recEarlierEvidence = earlierDatedCitation(r, s, { heldDates: loadDirFiles(s.id).map(d => d.publishDate) });
      if (recoverables.length > 0) {
        const budget = recoverables.slice(0, recBudget);
        const recCapped = recoverables.slice(recBudget);
        r.recoveryResults = [];
        for (const m of budget) {
          const res = recoverEmptyBodyFlaggedMiss(r.showId, m, s.openingDate, s, { requirePublishDate: gapIngestRequiresPublishDate(m, recEarlierEvidence) });
          if (!res.skipped) perShowFetches++;
          r.recoveryResults.push(res);
          if (res.skipped) {
            console.log(`  ⏭  recovery skip (${res.reason}): ${m.recoverableFile} ${m.url}`);
          } else if (res.recovered) {
            console.log(`  ♻️  recovered empty-body review → ${m.recoverableFile} from ${m.url}`);
          } else {
            console.log(`  ✗ recovery did not land (try ${res.recoveryCount}/${FLAGGED_RECOVERY_CAP}; ${res.reason || 'still empty body'}): ${m.recoverableFile} ${m.url}`);
          }
        }
        if (recCapped.length > 0) {
          r.recoverySkippedByCap = recCapped.map(m => ({ url: m.url, host: m.host, file: m.recoverableFile }));
          console.log(`  ⏸  ${recCapped.length} recoverable flaggedMiss(es) over shared per-show fetch budget (--ingest-cap=${INGEST_PER_SHOW_CAP}) — next run`);
        }
      }

      // UNCITED stub retry (The Upcoming class, 2026-07-23): empty-body files
      // whose outlets NO aggregator cites never enter flaggedMisses, so the
      // recovery above never touches them — a 0-byte stub of a real published
      // review sat inert until a human refetched it (the first retry succeeded
      // immediately). Retry each suspect file against its OWN url — that URL
      // was already accepted at collection time, so this is a refetch, not a
      // new aggregator-driven ingest (no weRef/prior-run gate applies). Same
      // per-show fetch budget and per-file retry cap as the cited path.
      try {
        const citedFiles = new Set(r.flaggedMisses.map(m => m.recoverableFile).filter(Boolean));
        const dirAll = loadDirFiles(r.showId);
        // Prior-run date guard (ship-check 2026-07-23, Codex finding): "accepted
        // at collection time" is not "safe forever" — unflagged prior-production
        // files exist in the corpus (task #275). A stub whose publishDate falls
        // before [opening - 30d] is a prior-run artifact; refetching it would
        // pull the earlier production's text. Dateless stubs pass here, but on a
        // show with earlier-dated citations their refetch must resolve a date
        // (BRO-5627, --require-publish-date via recEarlierEvidence).
        const openingMs = s.openingDate ? new Date(s.openingDate).getTime() : null;
        const notPriorRun = (d) => {
          if (!openingMs || !d.publishDate) return true;
          const parsed = parseHistoricalDate(d.publishDate);
          if (!parsed) return true;
          return parsed.getTime() >= openingMs - 30 * 86400000;
        };
        const uncited = dirAll.filter(d => d._file && !citedFiles.has(d._file) && isRecoverableUncitedStub(d) && notPriorRun(d)
          && !isRecoveryUrlBlocklisted(r.showId, d.url));
        const uncitedBudget = Math.max(0, INGEST_PER_SHOW_CAP - perShowFetches);
        if (uncited.length > uncitedBudget) {
          console.log(`  ⏸  ${uncited.length - uncitedBudget} uncited stub(s) over shared per-show fetch budget — next run`);
        }
        for (const d of uncited.slice(0, uncitedBudget)) {
          const m = {
            url: d.url,
            host: hostOf(d.url),
            knownOutletId: d.outletId || null,
            recoverable: true,
            recoverableFile: d._file,
            recoverableOutletId: d.outletId || null,
            recoverableCritic: d.criticName || null,
            recoverableCount: d.aggUrlRecoveryCount || 0,
          };
          const res = recoverEmptyBodyFlaggedMiss(r.showId, m, s.openingDate, s, { requirePublishDate: gapIngestRequiresPublishDate(m, recEarlierEvidence) });
          if (!res.skipped) perShowFetches++;
          r.recoveryResults = r.recoveryResults || [];
          r.recoveryResults.push({ ...res, uncited: true });
          if (res.skipped) {
            console.log(`  ⏭  uncited-stub skip (${res.reason}): ${d._file} ${d.url}`);
          } else if (res.recovered) {
            console.log(`  ♻️  recovered uncited stub → ${d._file} from ${d.url}`);
          } else {
            console.log(`  ✗ uncited-stub retry did not land (try ${res.recoveryCount}/${FLAGGED_RECOVERY_CAP}; ${res.reason || 'still empty body'}): ${d._file} ${d.url}`);
          }
        }
      } catch (e) {
        console.log(`::warning::uncited-stub sweep failed for ${r.showId}: ${(e.message || '').slice(0, 120)}`);
      }
    }
  }

  // ── Self-proving auto-enable (2026-07-11, hardened per ship-check) ─────────
  // "Enable ingest after the report proves itself" was a human-memory step;
  // nobody was going to remember it. When the proving criteria are met
  // (lib/we-gate-proving.js — corroboration-based, not uptime-based), the audit
  // enables ingest itself and emails the owner. Safety posture:
  //   - CI-only: a LOCAL --checkpoint run must never flip a prod variable via
  //     the operator's gh session (ship-check P1).
  //   - Create, never overwrite: if WE_GAP_INGEST already EXISTS as a repo
  //     variable (any value), an operator has expressed state — respect it.
  //     This also makes "owner emptied the variable" a durable off switch even
  //     if the tracker commit was lost (ship-check P1).
  //   - Crash-safe ordering: provenAt saved BEFORE the flip, enabledAt saved
  //     immediately AFTER; email-delivery failure sets notifyPending so later
  //     runs retry the notification until it lands (flip-but-owner-unaware is
  //     the "alert channel silently dead" incident — ship-check P1).
  //   - Attempt throttle: non-enabled outcomes retry at most every 24h.
  // Per-aggregator accuracy (measured corroboration, accumulated in the proving
  // tracker) — printed every run so the trust data is visible, not just consumed
  // by the low-trust ingest block above.
  {
    const acc = aggregatorAccuracy(loadWeProving());
    const { ACCURACY_DEFAULTS } = require('./lib/we-gate-proving');
    const srcs = Object.keys(acc).sort();
    if (srcs.length > 0) {
      console.log('\nWE reference source accuracy (citations corroborated against independently-held reviews):');
      for (const src of srcs) {
        const a = acc[src];
        const pct = a.accuracy === null ? `n/a (<${ACCURACY_DEFAULTS.minCited} cited)` : `${Math.round(a.accuracy * 100)}%`;
        console.log(`  ${src}: ${a.corroborated}/${a.cited} corroborated (${pct}) across ${a.shows} show(s)${lowTrust.has(src) ? '  ⛔ LOW TRUST — rows report-only' : ''}`);
      }
    }
  }

  if (useCheckpoint && process.env.GITHUB_ACTIONS === 'true'
      && process.env.WE_GAP_INGEST !== '1' && process.env.WE_GAP_REFERENCE_DISABLED !== '1') {
    const proving = loadWeProving();
    const { routeAlert } = require('./lib/owner-alert-router');
    // Routed through the owner-alert-router ledger (not just this file's own
    // lastEnableAttemptAt throttle) so repeat CI runs of the SAME unresolved
    // condition (e.g. workflow token still can't write the variable) collapse
    // to one email instead of one per run — email-noise Sprint 2 (2026-07-23):
    // two "PROVEN" emails landed ~1h apart because the local proving.json
    // state wasn't shared between overlapping hourly cron runs. The ledger is
    // a separately-committed file with its own conditionKey, so it survives
    // that race even when proving.json's own throttle doesn't.
    const DAY = 24 * 60 * 60 * 1000;
    const attemptDue = !proving.lastEnableAttemptAt || (Date.now() - new Date(proving.lastEnableAttemptAt).getTime()) > DAY;
    if (proving.enabledAt && proving.notifyPending) {
      // Flip already happened but the owner was never notified — retry until it lands.
      const result = await routeAlert({
        conditionKey: 'we-gate:enabled-delayed-notice',
        title: 'WE auto-ingest is ENABLED (delayed notice — earlier notification failed)',
        description: `Auto-ingest was enabled at ${proving.enabledAt} after the gate proved itself. Prior-run roundup URLs remain blocked; per-show caps apply. Kill switch: repo variable WE_GAP_REFERENCE_DISABLED=1.`,
        severity: 'error',
        disposition: 'human',
        cooldownHours: 24,
      });
      // action === 'digest' means routeAlert's page-worthy gate (card #611)
      // downgraded this from the requested 'human' — the owner WILL see it in
      // tomorrow's digest, so that counts as notified same as a delivered email.
      if ((result.action === 'human' && result.delivered) || result.action === 'digest') { proving.notifyPending = false; saveWeProving(proving); }
      else if (result.action === 'human') console.error('::error::WE auto-ingest is ON but the owner still could not be notified (email failing). Fix RESEND_API_KEY/OWNER_EMAIL.');
    } else if (!proving.enabledAt && attemptDue) {
      const verdict = evaluateProving(proving);
      if (verdict.enable) {
        proving.provenAt = proving.provenAt || new Date().toISOString();
        proving.lastEnableAttemptAt = new Date().toISOString();
        saveWeProving(proving); // persist proof BEFORE side effects (crash safety)
        // Respect operator state: only CREATE the variable if it does not exist.
        let varExists = true;
        try { execFileSync('gh', ['variable', 'get', 'WE_GAP_INGEST'], { stdio: 'pipe' }); }
        catch { varExists = false; }
        if (varExists) {
          console.log('WE gate proven, but WE_GAP_INGEST variable already exists (operator-set state) — not touching it.');
          const result = await routeAlert({
            conditionKey: 'we-gate:proven-variable-already-set',
            title: 'WE completeness gate PROVEN — variable already set, respecting your state',
            description: `Proving criteria met (${verdict.reason}) on: ${verdict.qualifying.join(', ')}. The WE_GAP_INGEST repo variable already exists, so nothing was changed. To enable: gh variable set WE_GAP_INGEST --body 1`,
            severity: 'error',
            disposition: 'human',
            cooldownHours: 24,
          });
          // notifyPending stays false when result.action === 'digest' too (the
          // page-worthy gate, card #611, downgraded this from 'human') — the
          // owner WILL see it in the next digest, so there's nothing pending.
          proving.notifyPending = result.action === 'human' && !result.delivered;
          proving.enabledAt = new Date().toISOString(); // terminal state: decision handed to operator, never re-fire
          saveWeProving(proving);
        } else {
          let flipped = false;
          try {
            execFileSync('gh', ['variable', 'set', 'WE_GAP_INGEST', '--body', '1'], { stdio: 'pipe' });
            flipped = true;
          } catch (e) {
            console.error(`::warning::WE gate PROVEN but variable write failed (${(e.message || '').slice(0, 80)}) — will email manual instructions.`);
          }
          if (flipped) { proving.enabledAt = new Date().toISOString(); saveWeProving(proving); }
          const result = await routeAlert({
            conditionKey: flipped ? 'we-gate:enabled' : 'we-gate:proven-flip-failed',
            title: flipped
              ? 'WE auto-ingest ENABLED — completeness gate proved itself'
              : 'WE completeness gate PROVEN — one command to enable auto-ingest',
            description: flipped
              ? `Proving criteria met (${verdict.reason}) on: ${verdict.qualifying.join(', ')}. Auto-ingest of WE-reference review URLs is now ON (prior-run roundup URLs remain permanently blocked; per-show ingest caps apply). Kill switch: repo variable WE_GAP_REFERENCE_DISABLED=1 (WE-only), or empty WE_GAP_INGEST.`
              : `Proving criteria met (${verdict.reason}) on: ${verdict.qualifying.join(', ')}, but the workflow token could not set the repo variable. Run: gh variable set WE_GAP_INGEST --body 1`,
            severity: 'error',
            disposition: 'human',
            cooldownHours: 24,
          });
          // Same as above: result.action === 'digest' (page-worthy gate, card
          // #611, downgraded 'human') is NOT a delivery failure — only a
          // genuinely undelivered 'human' result should retry hourly.
          if (flipped && result.action === 'human' && !result.delivered) {
            proving.notifyPending = true;
            saveWeProving(proving);
            console.error('::error::WE auto-ingest was ENABLED but the notification email failed — will retry notifying hourly. Fix RESEND_API_KEY/OWNER_EMAIL.');
          }
        }
      }
    }
  }

  // BRO-7756: after ingest and recovery, date each remaining listed gap so the rollup
  // alerts only on one a later audit still finds.
  const gapStampIso = new Date().toISOString();
  for (const r of results) if (r && r.showId) r.listedGapSince = listedGapSince(r, priorRowById.get(r.showId), r.computedAt || gapStampIso);

  // BRO-5655: row staleness, visible in the gap file. "afterRun" is the oldest
  // due row this run did not audit, i.e. what will still be stale next hour.
  // Attempted = audited this run; a blast-guard quarantine can still keep a row's old computedAt.
  const auditedThisRunIds = new Set(results.map(r => r && r.showId).filter(Boolean));
  const staleness = (useCheckpoint && !showFilter) ? {
    // Own stamp: a later --show run carries this block forward unchanged.
    at: new Date().toISOString(),
    reserveEvery: STALE_RESERVE_EVERY,
    reservedAttempted: staleReservedIds.filter(id => auditedThisRunIds.has(id)),
    catalogueReserveEvery: catalogueEveryFor(neverAuditedDueAtStart),
    catalogueAttempted: catalogueReservedIds.filter(id => auditedThisRunIds.has(id)),
    neverAuditedDueAtStart,
    oldestDueRowAtStart: oldestDueAtStart,
    oldestDueRowAfterRun: oldestGapRow(gapRowTsAtStart, targets.map(s => s.id).filter(id => !auditedThisRunIds.has(id))),
  } : null;
  if (staleness) console.log(`Staleness: ${staleness.reservedAttempted.length} stalest row(s) and ${staleness.catalogueAttempted.length} back-catalogue show(s) audited in reserved slots; oldest due row left: ${staleness.oldestDueRowAfterRun ? `${staleness.oldestDueRowAfterRun.showId} (${staleness.oldestDueRowAfterRun.ageHours}h)` : 'none'}`);

  const runAudit = {
    generatedAt: new Date().toISOString(),
    windowDays,
    targets: targets.length,
    results,
  };

  // #893: this file used to be overwritten wholesale from `results`, so a
  // `--show=X` run (what the send-day runbook and every "collect the missing
  // reviews" hint tell you to run) replaced every other show's audited state
  // with one entry — and newsletter-preflight then reported "unverified" for
  // the rest. Merge per show instead: this run wins for the shows it audited,
  // everything else is carried forward with its own computedAt stamp.
  //
  // A PRESENT-BUT-UNPARSEABLE file is NOT the same as an absent one. Swallowing
  // a parse error into `prevAudit = null` would silently recreate #893 exactly:
  // the next `--show=X` merges against an empty prior and writes one entry over
  // 25 shows' state. Absent → nothing to carry (first run, fine). Corrupt →
  // refuse to write, keep the bad file for inspection, and say so loudly.
  //
  // The read → merge → write is done under an exclusive lock, because the
  // GitHub concurrency group only serializes GitHub runs: the hourly cron and a
  // human running the same command locally can overlap, and last-writer-wins on
  // an unlocked read-modify-write drops the other run's per-show results — #893
  // again, from a different cause. This satisfies the plan's S0 acceptance
  // ("--show=X twice concurrently → no lost data"), proven by
  // scripts/lib/gap-audit-merge.concurrent.test.mjs.
  const { audit, mergedResults, unknownOutlets, blast, lockHeld, riskyShowIds, quarantined, outletsWritten } = withFileLock(`${AUDIT_PATH}.lock`, (held) => {
  let prevAudit = null;
  let prevUnreadable = null;
  if (fs.existsSync(AUDIT_PATH)) {
    try {
      prevAudit = JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf8'));
      if (!prevAudit || !Array.isArray(prevAudit.results)) {
        prevUnreadable = 'file parsed but has no results array';
        prevAudit = null;
      }
    } catch (e) {
      prevUnreadable = (e.message || String(e)).slice(0, 200);
      prevAudit = null;
    }
  }
  const audit = mergeGapAudit(prevAudit, runAudit);
  const mergedResults = audit.results;
  const nextRiskAll = riskStateMap(mergedResults);

  // Blast-radius guard (plan S0): a run that flips >5% of shows' coverage state
  // is far more likely to be a broken input (dead SERP provider, empty census,
  // partial core-data checkout) than a real mass change. Refuse the write and
  // say so. Fail-open by construction — small/scoped runs and an absent
  // previous file both return ok. Force through with
  // COVERAGE_BLAST_RADIUS_OVERRIDE=1.
  const blast = prevUnreadable
    ? {
      ok: false, compared: 0, changed: 0, changedPct: 0, changedIds: [],
      reason: `previous ${AUDIT_PATH} exists but could not be read (${prevUnreadable}) — refusing to write, because merging against an empty prior would drop every show not audited this run (#893). Delete or repair the file, then re-run.`,
    }
    : (() => {
      // Compare ONLY the shows this run actually re-examined. Comparing the
      // whole merged file against the whole previous file would dilute the
      // signal into uselessness: carried-forward entries are copies, so they
      // can never change state, but they still count toward the denominator.
      // The checkpoint tracks ~490 shows while a throttled hourly run audits a
      // few dozen — a 100%-corrupted batch from a dead SERP provider would land
      // at 20/490 = 4% and slip under the 5% threshold, which is the exact
      // outage this guard exists to catch (ship-check finding, task #902).
      const auditedIds = new Set(results.map(r => r && r.showId).filter(Boolean));
      const only = (m) => Object.fromEntries(Object.entries(m).filter(([id]) => auditedIds.has(id)));
      // BRO-513 (2026-08-26, recurrence of a 2026-08-03 16.7% refusal): a
      // bare verdict diff can't tell "the census found a genuine NEW gap"
      // (complete → incomplete, benign) apart from "we lost coverage we used
      // to have" (also complete → incomplete, but the exact broken-input
      // failure this guard exists to catch). riskStateMap/isRiskyGapChange
      // (gap-audit-merge.js) compare liveCount/candidateCount instead of the
      // verdict word — see their doc comments for the full rationale.
      // BRO-4185: a quarantined show whose re-audit reproduces its
      // quarantined state is a deterministic rule change, not a broken input
      // — accept it as baseline (see confirmQuarantinedStates).
      const nextRisk = only(nextRiskAll);
      const { prevStates, confirmed, settled, settleBatch } = confirmQuarantinedStates(
        only(riskStateMap(prevAudit && prevAudit.results, { now: audit.generatedAt })), nextRisk, prevAudit && prevAudit.results, { now: audit.generatedAt });
      if (confirmed.length) console.log(`  ✓ ${confirmed.length} quarantined show(s) accepted as baseline: ${confirmed.slice(0, 20).join(', ')}`);
      // BRO-9561: name each held show a second run settled without an exact match.
      for (const s of (settled || []).slice(0, 20)) console.log(`    settled ${s.showId}: ${s.from} -> ${s.to} (${s.why})`);
      if (settleBatch && !settleBatch.ok) console.log(`  held shows not settled this run: batch check failed (${settleBatch.risky} of ${settleBatch.fresh} never-held shows changed riskily; need 5+ shows and at most 5%)`);
      const checked = blastRadiusCheck(prevStates, nextRisk, { label: 'review-gap', isRiskyChange: isRiskyGapChange });
      // BRO-7568: the refused run's new states are never persisted, so without this
      // a later session cannot tell which inputs tripped the guard (BRO-7497 was
      // left ENVIRONMENT-BLOCKED on exactly that). Print prev -> next per show.
      checked.stateDiff = formatBlastStateDiff(checked.changedIds, prevStates, nextRisk);
      return checked;
    })();

  // Roll up unknown outlet hosts: hosts that aggregator articles linked to
  // but our outlet-registry.json doesn't recognize. These are the gather
  // chain's blind spots — gather rejects them with "Could not resolve outlet
  // from URL" and the review never lands. (gaycitynews.com and theknockturnal.com
  // on 2026-05-27 — both registered after this audit surfaced them.)
  // Rolled up over the MERGED results, not just this run's — same clobber class
  // as the audit file itself (#893): a `--show=X` run used to blank the
  // unknown-outlet list for every other show.
  function computeUnknownOutlets(resultsArr) {
    const hosts = new Map();
    for (const r of resultsArr) {
      for (const m of (r.missing || [])) {
        if (m.knownOutletId) continue;
        if (!hosts.has(m.host)) {
          hosts.set(m.host, { host: m.host, provisionalOutletId: provisionalOutletIdFromHost(m.host), occurrences: 0, sampleUrls: [], shows: new Set() });
        }
        const e = hosts.get(m.host);
        e.occurrences++;
        if (e.sampleUrls.length < 3) e.sampleUrls.push(m.url);
        e.shows.add(r.showId);
      }
    }
    return [...hosts.values()].map(e => ({ ...e, shows: [...e.shows] })).sort((a, b) => b.occurrences - a.occurrences);
  }
  const unknownOutlets = computeUnknownOutlets(mergedResults);

  // BRO-3002: a batch that mixes a handful of genuinely-changed shows into a
  // much larger set the checkpoint happened to select together must not have
  // its ENTIRE write refused — see partitionAuditedResults's doc comment
  // (gap-audit-merge.js) for the self-perpetuating loop this caused (the same
  // ~9-show set recurred across three straight hourly runs, each rolling the
  // WHOLE batch's checkpoint back to the identical stale baseline). Split the
  // write: shows blastRadiusCheck did NOT flag persist and advance normally;
  // the flagged subset falls back to its carried-forward prior entry (still
  // parked, still re-selected, still alerting) instead of being lost.
  // `prevUnreadable` stays an absolute block — merging fresh results against
  // an unreadable prior would silently drop every OTHER show (#893) — and a
  // batch where EVERY examined show is risky (safeResults empty) degrades to
  // the same full-block behavior as before.
  const { safe: safeResults, risky: riskyResults } = (!prevUnreadable && blast.changedIds.length > 0)
    ? partitionAuditedResults(results, blast.changedIds)
    : { safe: [], risky: [] };
  const canPartialWrite = !blast.ok && !prevUnreadable && riskyResults.length > 0 && safeResults.length > 0;
  // protectedIds (Codex adversarial review, BRO-3002): a quarantined show's
  // carried-forward entry is otherwise just an ordinary stale row to
  // mergeGapAudit's retention clock — its computedAt is frozen at the run
  // BEFORE it got quarantined and never advances (it's excluded from
  // freshIds every subsequent run for as long as it stays risky), so once
  // real wall-clock time exceeds DEFAULT_RETENTION_DAYS it would silently
  // get pruned — the exact "lost, not just parked" outcome this whole fix
  // exists to prevent. Exempt it from the retention drop (still carried
  // forward, still comparable, just never evicted purely for staleness).
  const quarantined = canPartialWrite
    ? mergeGapAudit(prevAudit, { ...runAudit, results: safeResults }, { protectedIds: new Set(riskyResults.map(r => r.showId)) })
    : null;
  // Stamp the state each quarantined show was held at, so the next run can
  // tell a reproduced state (accept) from a transient one (keep holding).
  if (quarantined) {
    const at = audit.generatedAt || new Date().toISOString();
    const riskyIds = new Set(riskyResults.map(r => r.showId));
    for (const row of quarantined.results) {
      if (!row || !riskyIds.has(row.showId)) continue;
      const ns = nextRiskAll[row.showId];
      const same = row.quarantine && row.quarantine.nextState === ns;
      // heldSince survives state changes (BRO-9561): SERP churn changes the held
      // state run to run, and a reset clock meant a hold could never age into settling.
      const heldSince = (row.quarantine && (row.quarantine.heldSince || row.quarantine.since)) || at;
      row.quarantine = { nextState: ns, since: same ? row.quarantine.since : at, heldSince, lastAt: at };
    }
  }

  if (!dryRun && (blast.ok || canPartialWrite)) {
    const toWrite = blast.ok ? audit : quarantined;
    // mergeGapAudit builds a fresh object, so the run's staleness rides on
    // whichever object is written. A --show run leaves the previous value.
    const prevStaleness = prevAudit && prevAudit.staleness;
    if (staleness) toWrite.staleness = staleness;
    else if (prevStaleness) toWrite.staleness = prevStaleness;
    const outletsToWrite = blast.ok ? unknownOutlets : computeUnknownOutlets(quarantined.results);
    fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
    writeJsonAtomic(AUDIT_PATH, toWrite);
    if (blast.ok) {
      console.log(`\nWrote audit: ${AUDIT_PATH} (${toWrite.auditedThisRun} audited this run, ${toWrite.carriedForward} carried forward, ${toWrite.prunedStale} pruned >${toWrite.retentionDays}d)`);
    } else {
      console.log(`\nWrote audit (PARTIAL — ${riskyResults.length} risky show(s) quarantined, not persisted): ${AUDIT_PATH} (${toWrite.auditedThisRun} audited this run, ${toWrite.carriedForward} carried forward, ${toWrite.prunedStale} pruned >${toWrite.retentionDays}d). Quarantined: ${riskyResults.map(r => r.showId).slice(0, 20).join(', ')}`);
    }
    writeJsonAtomic(UNKNOWN_OUTLETS_PATH, {
      generatedAt: toWrite.generatedAt,
      count: outletsToWrite.length,
      outlets: outletsToWrite,
    });
    console.log(`Wrote unknown-outlets: ${UNKNOWN_OUTLETS_PATH} (${outletsToWrite.length} hosts)`);
    // BRO-6762: propose registry entries for the unregistered hosts instead of leaving them
    // as a silent 'unregistered-host' block. Advisory output; never fails the audit.
    try {
      const { buildProposals } = require('./lib/outlet-registry-proposals');
      const reg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'outlet-registry.json'), 'utf8'));
      const { proposals, skipped } = buildProposals({ outlets: outletsToWrite }, reg.outlets || reg);
      writeJsonAtomic(path.join(path.dirname(UNKNOWN_OUTLETS_PATH), 'outlet-registry-proposals.json'), {
        generatedAt: toWrite.generatedAt, count: proposals.length, skippedCount: skipped.length, proposals,
      });
      console.log(`Wrote outlet-registry-proposals: ${proposals.length} proposed, ${skipped.length} skipped`);
    } catch (e) {
      console.warn(`outlet-registry-proposals skipped: ${e.message}`);
    }
    return { audit, mergedResults, unknownOutlets, blast, lockHeld: held, riskyShowIds: riskyResults.map(r => r.showId), quarantined, outletsWritten: outletsToWrite };
  }
  return { audit, mergedResults, unknownOutlets, blast, lockHeld: held, riskyShowIds: riskyResults.map(r => r.showId), quarantined, outletsWritten: unknownOutlets };
  }); // end withFileLock

  if (!lockHeld) {
    console.error('::warning::gap-audit lock could not be acquired (assumed stale and broken, or lock dir unwritable) — the read-modify-write ran unprotected. A concurrent audit run could have lost data.');
  }

  // BRO-3002: true only when SOME (not all) of this run's examined shows were
  // quarantined — i.e. the write above was a partial success, not a full
  // block. Read at the exit-code line too: a partial write made real forward
  // progress and must not keep the cron permanently red the way a genuine
  // full block should.
  const partial = !!(riskyShowIds && riskyShowIds.length && riskyShowIds.length < results.length);

  // Alerting is deliberately OUTSIDE the lock: routeAlert does network I/O and
  // must not hold the write lock across an await.
  if (!dryRun && !blast.ok) {
    console.error(`::error::${blast.reason}`);
    console.error(`Changed shows (first 20): ${blast.changedIds.slice(0, 20).join(', ')}`);
    if (blast.stateDiff) console.error(`State changes (state:live:candidates, prev -> next): ${blast.stateDiff}`);
    try {
      const { routeAlert } = require('./lib/owner-alert-router');
      await routeAlert({
        conditionKey: BLAST_RADIUS_ALERT_KEY,
        title: `Review-gap audit refused to write — ${blast.changedPct.toFixed(1)}% of shows changed coverage state`,
        description: `${blast.reason}\n\nChanged shows: ${blast.changedIds.slice(0, 30).join(', ')}${blast.stateDiff ? `\n\nState changes (prev -> next): ${blast.stateDiff}` : ''}\n\n${partial ? `PARTIAL write: the other ${results.length - riskyShowIds.length} show(s) audited this run were NOT risky and were persisted normally. Only the ${riskyShowIds.length} changed show(s) above were quarantined (kept at their prior entry).` : `The previous ${AUDIT_PATH} is intact — nothing was lost (every examined show this run was risky, so nothing could be safely split out).`} Check the scraper/SERP providers and the core-data checkout, then re-run. To force the quarantined show(s) through as-is: COVERAGE_BLAST_RADIUS_OVERRIDE=1 node scripts/audit-show-review-gap.js …`,
        severity: 'error',
        disposition: 'human',
        cooldownHours: 6,
      });
    } catch (e) {
      // Alerting must never mask the guard: the ::error:: above already fired.
      console.error(`::warning::blast-radius alert routing failed: ${(e.message || '').slice(0, 120)}`);
    }
    // The refused run's checkpoint stamps are just as suspect as its results,
    // and newsletter-preflight's HARD gate reads the checkpoint, not this file
    // (lib/newsletter-preflight.js completenessFindings). Leaving `uncollected:
    // 0, at: <now>` behind would let a refused audit bless the weekly send.
    // Roll the checkpoint back so those shows re-audit — but ONLY the entries
    // for shows THIS run touched, and under the checkpoint's own lock.
    // Re-writing the whole start-of-run snapshot would clobber a concurrent
    // run's freshly-saved stamps for shows this run never looked at (the
    // wholesale-overwrite bug this whole task exists to kill, reintroduced on
    // the sibling file). rollbackCheckpointEntries re-reads under the lock so
    // it merges against current state rather than our stale in-memory copy.
    //
    // BRO-3002: when the write above was a PARTIAL (quarantine) write, only
    // the risky subset's stamps are suspect — the safe majority was just
    // persisted with fresh data and must keep its advanced checkpoint entry,
    // or the next run's least-recently-audited selection would immediately
    // re-pick the same batch and reproduce the exact stuck loop this split
    // exists to break. `riskyShowIds` is empty (falls back to the full
    // audited set) whenever the write was a full block, matching prior
    // behavior exactly.
    const auditedIds = results.map(r => r && r.showId).filter(Boolean);
    const rollbackIds = (riskyShowIds && riskyShowIds.length) ? riskyShowIds : auditedIds;
    if (useCheckpoint && checkpointAtStart && rollbackIds.length) {
      try {
        rollbackCheckpointEntries(CHECKPOINT_PATH, rollbackIds, checkpointAtStart);
        console.error(`::warning::rolled ${rollbackIds.length} show(s) back in the gap-audit checkpoint — this run's freshness stamps are not trustworthy.${rollbackIds.length < auditedIds.length ? ` (${auditedIds.length - rollbackIds.length} other audited show(s) were safe and persisted normally)` : ''}`);
      } catch (e) {
        console.error(`::warning::checkpoint rollback failed: ${(e.message || '').slice(0, 120)}`);
      }
    }
  }
  if (verbose) console.log(`Blast radius: ${blast.reason}`);
  // BRO-5516: close the loop once the guard stops refusing (quiet-gap debounced).
  if (useCheckpoint) {
    try {
      const { resolveQuietConditions } = require('./lib/owner-alert-router');
      const cleared = resolveQuietConditions(blastRadiusClearedKeys(blast, { dryRun }), { reason: 'review-gap: blast-radius guard passed on a real run and the refusal has not fired for the incident gap' });
      if (cleared.length) console.log(`[Alert Router] resolved cleared blast-radius condition: ${cleared.join(', ')}`);
    } catch (e) {
      console.error(`::warning::resolving blast-radius condition failed: ${(e.message || '').slice(0, 120)}`);
    }
  }
  // BRO-3002: on a partial (quarantine) write, `audit`/`mergedResults` still
  // describe the FULL unpartitioned merge — including the risky shows'
  // rejected fresh data, which was never persisted. Report against
  // `quarantined` (what's actually on disk) whenever it exists, so the CI log
  // matches the file a reader would open to debug the discrepancy.
  const reportedAudit = (partial && quarantined) ? quarantined : audit;
  const reportedResults = reportedAudit.results;
  // BRO-5349: rows for ids no longer in shows.json (retired duplicates) are
  // carried forward forever; they must never alert, only resolve.
  // null on an implausibly small shows.json: no filter, never a mass resolve.
  const liveShowIds = plausibleLiveShowIds(new Set(allShows.map(s => s && s.id).filter(Boolean)));
  const showById = new Map(allShows.filter(s => s && s.id).map(s => [s.id, s]));
  const holdsLiveUrl = (showId, url) => showCoversUrl(showById.get(showId), url, allShows);
  const liveReportedResults = liveShowIds ? reportedResults.filter(r => r && liveShowIds.has(r.showId)) : reportedResults;
  if (liveShowIds && liveReportedResults.length < reportedResults.length) console.log(`Ignoring ${reportedResults.length - liveReportedResults.length} row(s) on file for show ids no longer in shows.json (alerts only resolve).`);
  console.log(`Summary: ${reportedAudit.counts.withGap}/${reportedResults.length} shows on file with gaps (${results.length} audited this run) | ${reportedAudit.counts.missingCurrentRun} URLs not in dir | ${reportedAudit.counts.totalFlaggedMisses} URLs in dir but flagged out (${reportedAudit.counts.totalRecoverable} recoverable, ${reportedAudit.counts.totalRecovered} self-healed, ${reportedAudit.counts.humanExcluded} human-excluded, ${reportedAudit.counts.automatedExcludedListed} automated-excluded to re-verify) | ${outletsWritten.length} unknown outlets${reportedAudit.counts.priorProductionCitations ? ` | +${reportedAudit.counts.priorProductionCitations} prior-production citation(s) on file, permanently report-only, NOT counted above` : ''}${otherShowArticlesSummary(liveReportedResults, { freshShowIds: new Set(results.map(r => r && r.showId)) })}`);
  if (useCheckpoint) {
    console.log(`Checkpoint: ${results.length} shows audited this run${budgetHit ? ' (time-budget partial — remaining shows resume next run)' : ' (full eligible set complete)'}. State: ${CHECKPOINT_PATH}`);
  }

  // BRO-3928 item 3: --fail-on-gap exists but nothing wires its signal to a
  // human — it only reddens this hourly CI job's own log, which "nobody
  // reads" (the ticket's framing). Queue ONE routeAlert(disposition:'digest')
  // line per opening-window show with a genuine current-run gap, same pattern
  // as the T1 scoreboard in audit-opening-night-coverage.js, so a real gap on
  // a show readers will see this week reaches the daily digest.
  //   - Reads from `reportedResults` (the blast-radius-accepted, ACTUALLY
  //     PERSISTED data), not the raw per-run `results` — a quarantined show's
  //     unvetted fresh numbers must never reach the owner (ship-check/Codex
  //     finding: queuing before the blast-radius decision could advertise a
  //     result the write path itself judged untrustworthy).
  //   - `currentRunUncollected` nets out this run's own successful ingests, so
  //     a gap this same run just closed isn't reported as still open.
  //   - Per-show conditionKey (not one combined key for the whole run): the
  //     checkpoint's time budget means a hurried run only touches a handful
  //     of shows, and one combined key's cooldown would suppress a genuinely
  //     NEW gap on a different show found in a later run for up to
  //     cooldownHours (Codex finding).
  //   - Skipped entirely on --dry-run — a dry run must never have the one
  //     real side effect (queuing owner-facing content) that isn't gated on
  //     `!dryRun` everywhere else in this file.
  //   - Gated on --checkpoint, matching this file's existing convention (see
  //     the WE completeness alert above): a manual `--show=X` debugging run
  //     has no dedup state and the operator is watching stdout, not the
  //     digest — it must not queue a real alert every invocation.
  if (!dryRun && useCheckpoint) {
    try {
      const { routeAlert, removeDigestLines, resolveQuietConditions } = require('./lib/owner-alert-router');
      // BRO-5133: close the loop once a show's gap is gone, the health-check
      // way (BRO-2458): resolveQuietConditions only resolves a condition not
      // fired for the router's incident gap (96h), so a flapping gap stays one
      // incident and the cooldown is never reset by a quiet hour. Without this
      // the per-show condition stayed 'open' forever and its card's
      // check-alert-condition-absent VERIFY could never pass.
      try {
        const cleared = resolveQuietConditions(openingWindowClearedKeys(reportedResults, Date.now(), { liveShowIds, holdsLiveUrl }), { reason: 'review-gap: no uncollected cited reviews on the latest audit, only SERP-census gaps, or show id retired' });
        if (cleared.length) console.log(`[Alert Router] resolved ${cleared.length} cleared opening-window gap condition(s): ${cleared.join(', ')}`);
      } catch (e) {
        console.error(`::warning::resolving cleared opening-window gap conditions failed: ${(e.message || '').slice(0, 120)}`);
      }
      for (const r of liveReportedResults) {
        if (!r || !r.showId) continue;
        const state = alertShowState(r, showById);
        if (!inOpeningWindow(state)) continue;
        const conditionKey = openingWindowConditionKey(r.showId);
        // BRO-7116: census gaps never alert, in or out of window (see alertUncollected).
        const uncollected = alertUncollected(withoutCollected(r, holdsLiveUrl));
        if (uncollected <= 0) {
          // Trim the not-yet-sent digest queue. The ledger resolve is the
          // debounced resolveQuietConditions call above, never a per-run
          // resolveCondition (the anti-pattern at audit-opening-night-coverage.js's
          // "No resolveCondition() call" comment: a quiet hour resetting the cooldown).
          removeDigestLines(conditionKey);
          continue;
        }
        await routeAlert({
          conditionKey,
          title: `Review gap — "${r.title || r.showId}" missing ${uncollected} cited review(s)`,
          description: `${r.title || r.showId} (${r.showId}): ${uncollected} review(s) already cited by aggregators are not yet collected. node scripts/audit-show-review-gap.js --show=${r.showId} --checkpoint --ingest-missing`,
          severity: 'warning',
          disposition: 'digest',
          cooldownHours: 20,
        }).catch((e) => console.error(`::error::opening-window gap digest queue failed for ${r.showId}: ${(e.message || '').slice(0, 120)}`));
      }
    } catch (e) {
      console.error(`::error::opening-window gap digest routing failed: ${(e.message || '').slice(0, 120)}`);
    }
  }
  if (verbose && outletsWritten.length > 0) {
    console.log('\nUnknown outlets (not in outlet-registry.json):');
    for (const u of outletsWritten) {
      console.log(`  ${u.host} — ${u.occurrences} occurrence(s) across ${u.shows.length} show(s): ${u.sampleUrls[0]}`);
    }
  }

  // Collector-outage floor (plan-review 2026-05-31): tolerate one bad URL, but
  // if every attempted article fetch threw, the scraper stack is down — redden
  // CI so a dead Bright Data zone / exhausted SB doesn't masquerade as "no gaps
  // found" (which would silently miss reviews during opening night). Distinct
  // from --fail-on-gap: this fires on infrastructure failure, not on gaps.
  if (_fetchStats.attempts >= 3 && _fetchStats.errors === _fetchStats.attempts) {
    console.error(`::error::collector outage — all ${_fetchStats.errors}/${_fetchStats.attempts} aggregator article fetches threw (Bright Data / ScrapingBee / Playwright all failing). Check BRIGHTDATA_ZONE + ScrapingBee credits; this audit found nothing because nothing could be fetched.`);
    process.exit(1);
  }
  // Discovery-outage floor (ship-check 2026-06-01): the article-fetch floor
  // above only fires once we reach fetching. If SERP discovery itself is down,
  // 0 articles are found, fetching never happens, and the audit would otherwise
  // report "no gaps" during a total blackout. If every SERP query errored,
  // redden. Requires >=3 attempts so a tiny --show run can't false-trigger.
  if (_serpStats.attempts >= 3 && _serpStats.errors === _serpStats.attempts) {
    console.error(`::error::discovery outage — all ${_serpStats.errors}/${_serpStats.attempts} SERP queries errored (SCRAPINGBEE_API_KEY / SERP provider down). No aggregator articles could be discovered; "no gaps" here is meaningless.`);
    process.exit(1);
  }

  // Expected-vs-captured alert (girl-interrupted 2026-06-05): after auto-ingest,
  // surface any show that STILL has roundup-cited reviews we couldn't capture.
  // Unlike check-opening-night-completeness.js (which only detects DISAPPEARANCE
  // vs a prior snapshot), this catches reviews that were never captured at all —
  // absence at first sight. A cited URL is by definition already published, so no
  // settle window is needed. Fires on every run (not just --fail-on-gap) so the
  // hourly cron surfaces residual gaps in the daily digest via ::warning::.
  const residualShows = [];
  for (const r of results) {
    const counts = computeResidualCounts(r, ingestMissing);
    if (counts.residual > 0) {
      const conflicts = (r.ingestResults || []).filter(x => x.conflict).map(x => x.reason);
      residualShows.push({ showId: r.showId, title: r.title, ...counts, conflicts });
    }
  }
  if (residualShows.length > 0) {
    for (const s of residualShows) {
      console.log(`::warning::review gap — ${s.showId} (${s.title}): ${s.residual} roundup-cited review(s) still uncaptured after auto-ingest (failed=${s.failedIngest} capped=${s.capped} uningested=${s.uningested} flaggedOut=${s.flaggedOut} recovered=${s.recovered}${s.noopIngest ? ` noop=${s.noopIngest}` : ''}${s.conflictIngest ? ` conflict=${s.conflictIngest}` : ''}${s.expectedIngest ? ` expected=${s.expectedIngest}` : ''}${s.unclassifiedIngest ? ` unclassified=${s.unclassifiedIngest}` : ''})`);
      // Conflicts get their own ::error:: line naming the other side. A count
      // buried in the residual tally is what let the I'm Every Woman / Car Man
      // ownership conflict sit unresolved (2026-08-09) — the operator must be
      // able to act straight from the log without re-deriving anything.
      for (const c of (s.conflicts || [])) {
        console.log(`::error::review conflict — ${c}`);
      }
    }
    console.log(`Expected-vs-captured: ${residualShows.length} show(s) with residual review gaps after auto-ingest.`);
  }

  // Opening-window alert (BRO-4272): CI runs only (manual runs have an operator
  // watching stdout and no committed ledger).
  // Same inputs and gates as the opening-window alert above: liveReportedResults (the
  // blast-radius-accepted set) and never on --dry-run.
  if (!dryRun && useCheckpoint && process.env.GITHUB_ACTIONS === 'true') {
    const plan = planRoundupGapAlerts(liveReportedResults, ingestMissing, Date.now(), { showById, holdsLiveUrl });
    const alertOpts = buildRoundupGapAlert(plan);
    try {
      const { loadLedger, resolveQuietConditions } = require('./lib/owner-alert-router');
      const legacy = resolveQuietConditions(openLegacyRoundupGapKeys(loadLedger().conditions), { reason: 'per-show roundup-gap key retired by the rollup (BRO-5493); quiet past the incident gap' });
      if (legacy.length) console.log(`[Alert Router] resolved ${legacy.length} retired per-show roundup-gap condition(s): ${legacy.join(', ')}`);
    } catch (e) { console.error(`::warning::legacy roundup-gap resolve failed: ${(e.message || '').slice(0, 120)}`); }
    if (alertOpts || plan.resolve.length) {
      const { routeAlert, resolveQuietConditions } = require('./lib/owner-alert-router');
      // Fold-in (BRO-5493): one rollup condition per run instead of one card per
      // show. The rollup resolves on the router's quiet-gap debounce (not on a
      // single clean run: a checkpoint run audits only some shows, so "this
      // subset is clean" must not close a card other shows still hold open).
      // The pre-fold per-show keys go quiet and resolve the same way.
      try {
        resolveQuietConditions([...(alertOpts ? [] : [ROUNDUP_GAP_ROLLUP_KEY]), ...plan.resolve.map(roundupGapLegacyKey), ...plan.alert.map((g) => roundupGapLegacyKey(g.showId))],
          { reason: 'no residual roundup gap after auto-ingest' });
      } catch (e) { console.error(`::warning::roundup-gap resolve failed: ${(e.message || '').slice(0, 120)}`); }
      if (alertOpts) {
        try {
          const priorMembers = snapshotRollupMembers(ROUNDUP_GAP_ROLLUP_KEY);
          const routed = await routeAlert(alertOpts);
          await syncRollupCard(plan, routed, { priorMembers });
        } catch (e) {
          console.error(`::error::roundup-gap alert failed: ${(e.message || '').slice(0, 120)}`);
        }
      }
    }
  }

  // Contract drift, reported OUTSIDE the residual loop (ship-check 2026-08-09,
  // finding B). The first version printed this only for shows that already had
  // residual > 0, so a run whose ONLY problem was an unrecognised skip reason
  // said nothing at all — the module built to stop silent skips had a silent
  // skip in its own reporting. It now both counts toward `residual` (above) and
  // prints unconditionally here, naming the reason strings so the fix does not
  // require re-running the ingest by hand to discover which one drifted.
  const driftReasons = new Map(); // reason -> [showId]
  for (const r of results) {
    for (const x of (r.ingestResults || [])) {
      if (!x.unclassified) continue;
      const key = x.unclassifiedReason || '(no reason string parsed)';
      if (!driftReasons.has(key)) driftReasons.set(key, []);
      driftReasons.get(key).push(r.showId);
    }
  }
  for (const [reason, showIds] of driftReasons) {
    console.log(`::error::ingest skip reason "${reason}" is in NO list in scripts/lib/ingest-skip-classify.js `
      + `(${showIds.length} occurrence(s), e.g. ${showIds.slice(0, 3).join(', ')}). Add it to CONFLICT_REASONS, `
      + 'EXPECTED_REJECTION_REASONS or BENIGN_REASONS — until then it defaults to quiet, which is the failure '
      + 'mode that module exists to remove.');
  }

  // Expected rejections: visible every run, never residual. One aggregate line
  // per reason rather than per URL — enough to notice a spike (an extractor
  // returning empty in bulk shows up as empty-unknown climbing) without
  // re-arming a per-show alarm nobody can action.
  const expectedByReason = new Map();
  for (const r of results) {
    for (const x of (r.ingestResults || [])) {
      if (!x.expected) continue;
      const key = x.expectedReason || 'unknown';
      expectedByReason.set(key, (expectedByReason.get(key) || 0) + 1);
    }
  }
  if (expectedByReason.size > 0) {
    const parts = [...expectedByReason].map(([k, n]) => `${k}=${n}`).join(' ');
    console.log(`Expected rejections this run (correct + permanent, not counted as gaps): ${parts}`);
  }

  // Force a clean exit. fetchPage can leave a Playwright/Browserbase browser or
  // socket handle open, so without an explicit exit Node lingers on the event loop
  // after the audit finishes (especially after a soft-budget break) until the
  // 40-min job HARD-cancel — which then starves the commit/push step of its window
  // and the run shows 'cancelled' with the checkpoint+ingests un-pushed (the
  // steady-state maintenance-cancel bug, 2026-06-16). Close the scraper and exit.
  // --fail-on-gap judges THIS run, not the whole file. Since #893 made the
  // audit file cumulative (carried-forward entries from earlier runs), reading
  // audit.counts here would redden CI on gaps this run never looked at — and
  // keep it red until every historical entry aged out.
  const runWithGap = countsFor(results).withGap;
  // A refused write — full OR partial (BRO-3002) — must redden the run.
  // Exiting 0 would leave the workflow green while a real, unresolved issue
  // (a show whose coverage state disagrees with its own recent history)
  // sits quarantined indefinitely — the exact "green run, nobody notices"
  // shape as the collector/discovery outage floors above, which both exit 1.
  // The alert alone is not enough: it is cooldown'd and email-delivery can
  // fail. Unlike the write/checkpoint split above, staying red here is
  // deliberately NOT relaxed for a partial write (adversarial review, BRO-3002
  // follow-up): the quarantined shows' underlying flag never heals on its
  // own, so a green partial-write run would let check-cron-health's
  // CRITICAL_CRONS entry report "healthy" while genuinely unresolved coverage
  // sat parked — the workflow now makes real progress (the fix's whole
  // point) but still surfaces loudly until a human resolves or overrides the
  // specific quarantined shows.
  const { exitCode } = auditExitDecision({ dryRun, blast, failOnGap, runWithGap });
  try { await scraperCleanup(); } catch { /* best-effort */ }
  process.exit(exitCode);
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error('Fatal:', e.message);
    try { await scraperCleanup(); } catch { /* best-effort */ }
    process.exit(1);
  });
}

// bumpRecoveryCount is exported for the integration test that proves the retry
// cap actually persists to disk (acceptance: "retry cap proven"). It writes to
// the module-level REVIEW_TEXTS_DIR captured at require time, so the test sets
// REVIEW_TEXTS_DIR before requiring this module.
// main + USAGE are exported so scripts/audit-show-review-gap.test.mjs can
// prove --help never falls through to a real gh call (task #266).
module.exports = { otherShowArticlesSummary, urlMatchesShowTitle, matchingTitleVariants, auditShow, dropRoundupsOwnedByOtherShows, roundupOwnerMap, planRoundupGapAlerts, openLegacyRoundupGapKeys, buildRoundupGapAlert, syncRollupCard, ROUNDUP_GAP_ROLLUP_KEY, isInVerdictWindow, findAggregatorArticles, urlMatchesShow, namesLongerShowTitle, namesShorterShowTitleHref, titleTokens, provisionalOutletIdFromHost, freshnessMsFor, hostOf, registrableHost, getKnownDomainMap, isReviewUrl, normalizeReviewUrl, gapUrlIdentity, classifyShowFile, isCoveredFile, showCoversUrl, bumpRecoveryCount, acceptSerpCensusResult, isShowEligible, closedShowStillInWindow, otherProductionUrlSignal, computeResidualCounts, currentRunUncollected, alertUncollected, openingWindowClearedKeys, main, USAGE, dispatchGatherFor };
