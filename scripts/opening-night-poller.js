#!/usr/bin/env node
/**
 * Opening Night Review Poller
 *
 * Discovers reviews faster than SERP using 4 layers:
 *   1. Aggregators (BWW RR, Show Score, DTLI) — fastest, update within minutes
 *   2. RSS feeds (Variety, NYT, Guardian) — free, no API cost
 *   3. Direct site search (outlet search endpoints) — instant on publish
 *   4. SERP backup (Google via ScrapingBee/BrightData) — catches the rest
 *
 * Each poll cycle discovers new URLs, creates review files, and reports progress.
 * Google News RSS runs alongside outlet feeds during the opening window.
 * Designed to be called repeatedly by a CI workflow every 15 min on opening night.
 *
 * Usage:
 *   node scripts/opening-night-poller.js --show=show-id-2026
 *   node scripts/opening-night-poller.js --show=show-id-2026 --dry-run
 *     (dry run writes no backoff state and no roundup-miss ledgers; the spend ledger still
 *      records real provider spend)
 *   node scripts/opening-night-poller.js --show=show-id-2026 --skip-serp
 *   node scripts/opening-night-poller.js --show=show-id-2026 --skip-site-search
 *   node scripts/opening-night-poller.js --lane-live-smoke --show=show-id --url=archived-review-url [--out=empty-sandbox]
 *   node scripts/opening-night-poller.js --show=show-id-2026 --bww-roundup-url=https://www.broadwayworld.com/article/Review-Roundup-...
 *   node scripts/opening-night-poller.js --show=show-id-2026 --tb-review-url=https://www.talkinbroadway.com/page/world/giant2026.html
 *
 * Environment Variables:
 *   SCRAPINGBEE_API_KEY - For SERP + JS-rendered site search
 *   BRIGHTDATA_TOKEN    - SERP fallback
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { urllessStubSlots, attachSerpUrlsToStubs, pickStubOutletsForCycle, URLLESS_STUB_SERP_PER_CYCLE } = require('./lib/urlless-stub-serp'); // BRO-7171 Stage 4
const { updateFileUrlWithInvariant } = require('./lib/url-change-invariant');
const fs = require('fs');
const path = require('path');
const { beginPressNightSpend } = require('./lib/spend-purpose');

// Reuse existing infrastructure
const {
  searchDTLI,
  searchShowScore,
  searchBWWRoundup,
  extractDTLIReviews,
  extractShowScoreReviews,
  extractBWWRoundupReviews,
  validateBWWRoundupYear,
  createReviewFile,
  loadShowData,
  gatherReviewsForShow,
} = require('./gather-reviews');

const { checkRSSFeeds } = require('./lib/rss-discovery');
const { serpDeadlineSec, serpTimeLeft } = require('./lib/poller-serp-deadline');
const POLLER_START_MS = Date.now();
const { discoverGoogleNewsReviews } = require('./lib/google-news-rss');
const { searchOutletSites, jsSiteSearchAvailable, selectApplicableSiteSearchOutlets, SITE_SEARCH_ENDPOINTS } = require('./lib/site-search-discovery');
const { discoverCorrectUrl, OUTLET_DOMAINS, hasSerpProvider } = require('./lib/url-discovery');
// 1 Minute Critic direct-discovery. Its RSS feed isn't in rss-discovery.js's
// outlet list, and the T3 SERP fallback below is Broadway-only, so without
// this per-show hook OMC coverage relies entirely on aggregator pickup —
// which historically missed Giant/Cats/Fallen Angels/Proof at opening.
const { discoverNewReviews: discoverOMCReviews, OUTLET_NAME: OMC_OUTLET_NAME } = require('./lib/omc-discovery');
const { isSerpUrlWrongProductionForOpeningNight } = require('./lib/opening-night-discovery');
const { serpNegativeCacheTtlMs } = require('./lib/serp-negative-cache-policy');
const { isSlowTrickleMarket, serpSecondOpinionForShow } = require('./lib/serp-second-opinion-policy');
const { validatePageMatchesShow } = require('./lib/page-validator');
const { isLondonMarket } = require('./lib/venue-classification');
const { llmFallbackExtractIfNeeded } = require('./lib/llm-extractor');
const { normalizeOutlet, normalizeUrl: normalizeUrlCanonical, generateReviewFilename } = require('./lib/review-normalization');
const { resolveArchiveRowOutletId } = require('./lib/archive-outlet-identity');
const { logExclusion } = require('./lib/exclusion-logger');
const { shouldLogRejection } = require('./lib/gather-review-stats');
const { extractReviewsFromLBO } = require('./scrape-london-box-office-roundups');
const { extractReviews: extractTheatreReviews } = require('./scrape-theatre-reviews');
const { isArchiveIdentityMismatch: isStagedoorArchiveMismatch } = require('./lib/stagedoor-identity');
const { matchTitleToShow, buildSiblingCategoriesFromShows, pageTitleConfirmsShow } = require('./lib/show-matching');
const { checkArchiveCategory } = require('./lib/archive-cache-guard');
const { fetchPage } = require('./lib/scraper');
const { discoverLboRoundupHtml } = require('./lib/lbo-roundup-discover');
const { discoverTrRoundupHtml } = require('./lib/tr-roundup-discover');
const { discoverWetRoundupRows } = require('./lib/wet-roundup-discover');
const { tryTbDirectUrl, tbFileHoldsReview } = require('./lib/tb-direct-url');
const { shouldAttemptTb, nextTbState, tbInOpeningWindow, tbSlowTrickle, tbObCandidatesExpired } = require('./lib/tb-direct-backoff'); // BRO-8920, BRO-9733, BRO-9801
// Talkin' Broadway direct-discovery state for this run ({ misses, lastAttemptAt }); null until the TB step decides.
let _tbDirectState = null;
const { isInOpeningWindow, nextPollDelayMs } = require('./lib/opening-window-backoff');
const { getLondonSupplementalOutlets, rotateMissingOutlets, advanceSerpOutletOffset, warnStalledReviewStubs } = require('./lib/opening-night-discovery-policy');
const {
  DEFAULT_SERP_BURST_CONFIG,
  DEFAULT_BW_SERP_BURST_CONFIG,
  PRESS_WINDOW_SERP_BURST_CONFIG,
  checkSerpBurstAllowed,
  planSerpOutlets,
} = require('./lib/serp-burst-caps');
const {
  DEFAULT_SERP_SESSION_CONFIG,
  checkSerpSessionAllowed,
} = require('./lib/serp-session-cap');
const { routeAlert } = require('./lib/owner-alert-router');
const { maybeAlertSerpBurstTripwire } = require('./lib/serp-burst-tripwire');
const { getFoundOutletIds, getFlaggedOnlyOutletIds, isInDiscoveryUnblockWindow } = require('./lib/found-outlet-ids');
const { addClaimedOutletIds, buildStagedoorRow } = require('./lib/outlet-coverage-claim'); // BRO-6762: url-less stagedoor rows must not claim an outlet
const { isPressWindowSerpSlot } = require('./lib/press-window-serp');
const { DEFAULT_GIVEUP_THRESHOLD, isOutletGivenUp, updateOutletMisses, countableMissIds } = require('./lib/js-outlet-giveup');

// Paths
const DATA_DIR = path.join(__dirname, '..', 'data');
const REVIEW_TEXTS_DIR = path.join(DATA_DIR, 'review-texts');
const REVIEWS_PATH = path.join(DATA_DIR, 'reviews.json');
const SHOWS_PATH = path.join(DATA_DIR, 'shows.json');
const OUTLET_REGISTRY_PATH = path.join(DATA_DIR, 'outlet-registry.json');
const BACKOFF_DIR = path.join(DATA_DIR, 'audit', 'poller-backoff');
// Env override exists for tests only (tests/unit/serp-burst-ledger.test.mjs).
const SERP_BURST_LEDGER_PATH = process.env.SERP_BURST_LEDGER_PATH || path.join(DATA_DIR, 'audit', 'serp-burst-ledger.json');
const SERP_SESSION_LEDGER_PATH = path.join(DATA_DIR, 'audit', 'serp-session-ledger.json');

// Lazy-loaded showId -> sibling categories index for checkArchiveCategory()'s
// cross-market-sibling check (BRO-3616) — mirrors the identical
// siblingCategoriesByShowId() memoization pattern gather-reviews.js added for
// its own archive-read call sites (BRO-3610), which itself mirrors the 5
// scraper scripts (BRO-2565), so opening-night-poller.js's own archive-read
// call sites apply the same category-aware guard.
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

/**
 * Balusters postmortem CLASS 7 — exponential backoff for no-op polls.
 *
 * After N consecutive no-op runs, skip the cycle based on schedule:
 *   3 no-ops → next run 30 min out
 *   5 no-ops → next run 60 min out
 *   8+ no-ops → next run 120 min out
 * Aggressive-window carve-out: [openingDate-1d, openingDate+3d] we always poll
 * (widened by card #1314 — see scripts/lib/opening-window-backoff.js).
 * On any successful discovery, reset the counter.
 */
function loadBackoffState(showId) {
  const p = path.join(BACKOFF_DIR, `${showId}.json`);
  if (!fs.existsSync(p)) return { consecutiveNoOp: 0, lastNewReviewAt: null, nextRunAfter: 0, jsOutletMisses: {} };
  try {
    const state = JSON.parse(fs.readFileSync(p, 'utf8'));
    state.jsOutletMisses = state.jsOutletMisses || {};
    return state;
  }
  catch { return { consecutiveNoOp: 0, lastNewReviewAt: null, nextRunAfter: 0, jsOutletMisses: {} }; }
}

function saveBackoffState(showId, state) {
  // BRO-7176: a --dry-run must not leave a live show backed off.
  if (DRY_RUN) return;
  if (!fs.existsSync(BACKOFF_DIR)) fs.mkdirSync(BACKOFF_DIR, { recursive: true });
  const p = path.join(BACKOFF_DIR, `${showId}.json`);
  fs.writeFileSync(p, JSON.stringify(state, null, 2));
}

function computeNextBackoffDelayMs(consecutiveNoOp) {
  if (consecutiveNoOp >= 8) return 120 * 60 * 1000;
  if (consecutiveNoOp >= 5) return 60 * 60 * 1000;
  if (consecutiveNoOp >= 3) return 30 * 60 * 1000;
  return 0;
}

// Predicate extracted to scripts/lib/opening-window-backoff.js (card #1314) —
// widened from [openingDate, openingDate+6h) to [openingDate-1d, openingDate+3d]
// so quiet-preview backoff can't suppress cadence into the actual review drop.
const isInAggressiveWindow = (show) => isInOpeningWindow(show);

/**
 * Daily ledger for the WE SERP burst (see scripts/lib/serp-burst-caps.js). Provides a
 * best-effort DAILY-GLOBAL + per-show ceiling across independent CI poller runs. Persisted as
 * data/audit/serp-burst-ledger.json in the MAIN repo working tree (tracked in the public repo,
 * NOT the core-data overlay), committed by the workflow's backoff step — the exact same
 * persistence model as poller-backoff state. Resets on UTC date rollover.
 *
 * Concurrency caveat (deliberate, bounded — NOT a hard cross-run guarantee): two WE shows
 * opening the same morning run as parallel poller jobs and share this one ledger. The
 * read-modify-write (plus push-with-retry's "keep local" rebase of audit/) can lose an
 * increment, so the daily ceiling is ADVISORY — under concurrency it can be exceeded by up to
 * ~(Nconcurrent-1) bursts per tick. The TRUE hard bound is the per-cycle SERP_BUDGET (12
 * outlet calls); with realistic concurrency of 2-3 WE openings the worst-case overspend is a
 * few hundred SERP calls/day, nowhere near a cascade. Emergency kill-switch (set the
 * DISABLE_WE_SERP_BURST variable) is the ultimate backstop.
 */
function utcDateKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function loadSerpBurstLedger(now = new Date()) {
  const today = utcDateKey(now);
  let raw = null;
  try {
    if (fs.existsSync(SERP_BURST_LEDGER_PATH)) {
      raw = JSON.parse(fs.readFileSync(SERP_BURST_LEDGER_PATH, 'utf8'));
    }
  } catch { raw = null; }
  // lastBurstAt (BRO-4272) is kept OUTSIDE the daily reset: Broadway's opening window
  // crosses 00:00 UTC, and the hourly spacing must hold across it. Entries older than
  // 2 days are dropped so the map doesn't grow forever.
  const lastBurstAt = {};
  for (const [id, at] of Object.entries((raw && raw.lastBurstAt) || {})) {
    const ms = Date.parse(at);
    if (Number.isFinite(ms) && now.getTime() - ms < 2 * 86400000) lastBurstAt[id] = at;
  }
  if (!raw || raw.date !== today) {
    // BRO-6801 ship-check: the OB press-night slot (21Z-05Z) crosses 00:00 UTC, so the 'pw' counts
    // carry over from yesterday's ledger while we are still inside the slot's early-morning tail.
    // Otherwise perShowCap 2 / dailyGlobalCap 8 would silently double at midnight.
    const yesterday = new Date(now.getTime() - 86400000).toISOString().slice(0, 10);
    const carryPw = raw && raw.date === yesterday && raw.pw && now.getUTCHours() < 6;
    const pwCarry = carryPw
      ? { globalBursts: raw.pw.globalBursts || 0, perShow: raw.pw.perShow || {} }
      : { globalBursts: 0, perShow: {} };
    return { date: today, globalBursts: 0, perShow: {}, tripwireAlerted: false, bw: { globalBursts: 0, perShow: {} }, pw: pwCarry, lastBurstAt };
  }
  return {
    date: today,
    globalBursts: raw.globalBursts || 0,
    perShow: raw.perShow || {},
    tripwireAlerted: raw.tripwireAlerted || false,
    bw: { globalBursts: (raw.bw && raw.bw.globalBursts) || 0, perShow: (raw.bw && raw.bw.perShow) || {} },
    pw: { globalBursts: (raw.pw && raw.pw.globalBursts) || 0, perShow: (raw.pw && raw.pw.perShow) || {} },
    lastBurstAt,
  };
}

function writeSerpBurstLedger(ledger) {
  try {
    const dir = path.dirname(SERP_BURST_LEDGER_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SERP_BURST_LEDGER_PATH, JSON.stringify(ledger, null, 2));
  } catch (e) {
    console.log(`  [SERP burst] ledger write failed (non-fatal): ${e.message}`);
  }
}

// bucket 'bw' counts Broadway bursts, 'pw' counts OB/OWE press-window bursts (BRO-6801),
// each apart from the WE caps + tripwire.
function incrementSerpBurstLedger(showId, now = new Date(), { bucket = 'we' } = {}) {
  const ledger = loadSerpBurstLedger(now);
  const counts = bucket === 'bw' ? ledger.bw : bucket === 'pw' ? ledger.pw : ledger;
  counts.globalBursts += 1;
  counts.perShow[showId] = (counts.perShow[showId] || 0) + 1;
  ledger.lastBurstAt[showId] = now.toISOString();
  writeSerpBurstLedger(ledger);
  return ledger;
}

/**
 * Daily ledger for the SERP-SESSION cap (Sprint 1, scripts/lib/serp-session-cap.js).
 * Counts EVERY SERP-running poller cycle (burst or normal), per-show and globally, as a
 * hard daily ceiling so the now-poller-owned SERP (after the Sprint-2 orchestrator-deferral
 * removal) can never run unbounded. Same persistence model as the burst ledger and
 * poller-backoff state: a plain JSON file in the MAIN repo working tree under data/audit/,
 * committed by the workflow's backoff/ledger step, reset on UTC date rollover. Like the
 * burst ledger it is ADVISORY under cross-run concurrency (read-modify-write can lose an
 * increment); the TRUE hard per-cycle bound remains SERP_BUDGET (12 outlet calls).
 */
function loadSerpSessionLedger(now = new Date()) {
  const today = utcDateKey(now);
  let raw = null;
  try {
    if (fs.existsSync(SERP_SESSION_LEDGER_PATH)) {
      raw = JSON.parse(fs.readFileSync(SERP_SESSION_LEDGER_PATH, 'utf8'));
    }
  } catch { raw = null; }
  if (!raw || raw.date !== today) {
    return { date: today, globalSessions: 0, perShow: {} };
  }
  return {
    date: today,
    globalSessions: raw.globalSessions || 0,
    perShow: raw.perShow || {},
  };
}

function writeSerpSessionLedger(ledger) {
  try {
    const dir = path.dirname(SERP_SESSION_LEDGER_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SERP_SESSION_LEDGER_PATH, JSON.stringify(ledger, null, 2));
  } catch (e) {
    console.log(`  [SERP session] ledger write failed (non-fatal): ${e.message}`);
  }
}

function incrementSerpSessionLedger(showId, now = new Date()) {
  const ledger = loadSerpSessionLedger(now);
  ledger.globalSessions += 1;
  ledger.perShow[showId] = (ledger.perShow[showId] || 0) + 1;
  writeSerpSessionLedger(ledger);
  return ledger;
}

// CLI args
const SHOW_ID = (process.argv.find(a => a.startsWith('--show=')) || '').replace('--show=', '');
// One show per process: tag every spend-ledger row with it (BRO-3386).
if (SHOW_ID && !process.env.SCRAPER_SPEND_SHOW_ID) process.env.SCRAPER_SPEND_SHOW_ID = SHOW_ID;
const DRY_RUN = process.argv.includes('--dry-run');
const SKIP_SERP = process.argv.includes('--skip-serp');
const FORCE_SERP = process.argv.includes('--force-serp');
// WE opening-night SERP burst: ON by default (this is an automated system — no human
// watches openings). The burst overrides the orchestrator's iteration-1-8 --skip-serp
// deferral for aggressive-window WE shows, bounded entirely by AUTOMATED safety:
//   - hard daily-global + per-show caps (auto-stop runaway with zero human input)
//   - the existing 3h-post-opening gate
//   - per-cycle SERP_BUDGET (hard per-invocation bound)
//   - it adds SERP calls only inside poller cycles that already run on fixed crons, so it
//     CANNOT trigger a workflow cascade
//   - a tripwire that fires a real owner email (sendAlert) if daily bursts get unusually high
// Emergency kill-switch (rarely needed): gh variable set DISABLE_WE_SERP_BURST --body true
const ENABLE_WE_SERP_BURST = process.env.DISABLE_WE_SERP_BURST !== 'true';
// Broadway hourly SERP sweep (BRO-4272): same override, one burst per show
// per hour after first reviews land, own caps (DEFAULT_BW_SERP_BURST_CONFIG).
// Kill switch: gh variable set DISABLE_BW_SERP_BURST --body true
const ENABLE_BW_SERP_BURST = process.env.DISABLE_BW_SERP_BURST !== 'true';
const SKIP_SITE_SEARCH = process.argv.includes('--skip-site-search');
const SKIP_OMC = process.argv.includes('--skip-omc');
const VERBOSE = process.argv.includes('--verbose') || true; // Always verbose for CI logs
// Escape hatches: bypass SERP discovery when discovery fails (wrong Google result, unindexed page)
// CLI args take priority; falls back to shows.json fields (bwwRoundupUrl, tbReviewUrl)
// so orchestrator-dispatched pollers also get the URL without needing CLI args.
const BWW_ROUNDUP_URL_CLI = (process.argv.find(a => a.startsWith('--bww-roundup-url=')) || '').replace('--bww-roundup-url=', '') || '';
const TB_REVIEW_URL_CLI = (process.argv.find(a => a.startsWith('--tb-review-url=')) || '').replace('--tb-review-url=', '') || '';

// Readiness thresholds — market-aware (must match send-opening-night-broadcast.js).
// getThresholds/getMissingT1T2Outlets/checkReadiness moved to
// ./lib/opening-night-readiness.js (card #1413) so the opening-night monitor
// launcher — which needs only "is this show's coverage done?" and runs
// unconditionally every 20 min for up to 31h — doesn't have to require() this
// whole file's ~45-line scraper/discovery dependency block. Re-exported here
// (not just re-required at the bottom) so every existing caller of this
// module keeps working unchanged.
const { getThresholds, getMissingT1T2Outlets, checkReadiness } = require('./lib/opening-night-readiness');

/**
 * Market-gated + time-tiered polling cadence.
 *
 * Returns one of: 'aggressive' | 'daily' | 'every-3d' | 'weekly' | 'skip'.
 *
 * openingDate is stored as 'YYYY-MM-DD' and parses to UTC-midnight, but actual
 * openings happen in the evening (BW ~23:00 UTC = 7pm ET; WE ~18:30 UTC =
 * 7:30pm BST). The aggressive windows below are therefore expressed as UTC
 * hour-offsets from the parsed midnight that LAND ON the real review-drop
 * window, not nominal "hours post opening":
 *
 *   - Broadway:      h 22-36   → 22 UTC opening day through 12 UTC next day
 *                                (covers 7pm ET opening → next-morning indexing)
 *   - West End:      h 12-30   → noon UTC opening day through 06 UTC next day
 *                                (covers press-night evening + next-morning drops)
 *   - Off-Broadway/Off-West-End: none — reviews trickle over weeks
 *
 * Tiered cadence (SERP gated to morning slot only via shouldRunSerpForMode):
 *   - Days 1-14:     daily
 *   - Days 15-60:    every 3 days
 *   - Days 61-90:    weekly
 *   - Day 90+:       skip
 *   - Pre-opening:   skip if >48h before parsed opening
 *
 * Note: layers 1-3 (aggregators, RSS, SSR site search) still run unless mode='skip'.
 * Only layer 4 (SERP, the expensive BD-backed layer) is gated by mode. Outside the
 * opening window the backoff gate spaces whole polls at least 6h apart
 * (nextPollDelayMs, scripts/lib/opening-window-backoff.js, BRO-5861).
 */
function pollMode(show, now = new Date()) {
  if (!show.openingDate) return 'daily'; // conservative default
  const h = (now.getTime() - new Date(show.openingDate).getTime()) / 3600000;
  const d = h / 24;
  const cat = show.category || show.market || 'broadway';
  const isBW = cat === 'broadway';
  const isWE = cat === 'west-end';

  if (h < -48) return 'skip';
  if (d > 90) return 'skip';

  // Aggressive windows cover the actual review-drop hours.
  // BW reviews drop 01-03 UTC next day (9-11pm ET opening night) → window 22-36
  //   captures the 23:00 + 00:00 + 08:00 UTC cron fires on opening night + next
  //   morning before broadcast.
  // WE reviews drop 06-10 UTC next day (next-morning BST) → window 12-30 captures
  //   the 18:00 UTC press-night evening cron and the 05:00 UTC next-morning cron.
  if (isBW && h >= 22 && h < 36) return 'aggressive';
  if (isWE && h >= 12 && h < 30) return 'aggressive';

  if (d < 14) return 'daily';
  if (d < 60) return 'every-3d';
  return 'weekly';
}

/**
 * Decide whether the expensive SERP layer (Layer 4) should run this cron fire,
 * given the show's poll mode and the current UTC hour.
 *
 * - 'aggressive': always (let the 3h-since-opening gate in pollCycle control freshness)
 * - 'daily':      only on the market's morning-cron slot
 * - 'every-3d':   morning slot AND (daysSinceOpening % 3 === 0)
 * - 'weekly':     morning slot AND (daysSinceOpening % 7 === 0)
 * - 'skip':       never
 *
 * Morning-slot windows account for GitHub cron delay (~1-2h):
 *   BW morning cron at 08:00 UTC fires ~09:00-10:00 UTC → accept 07-13 UTC
 *   WE morning cron at 05:00 UTC fires ~06:00-07:00 UTC → accept 04-09 UTC
 */
function shouldRunSerpForMode(mode, show, now = new Date()) {
  if (mode === 'skip') return false;
  if (mode === 'aggressive') return true;

  const cronHour = now.getUTCHours();
  const cat = show.category || show.market || 'broadway';
  const isWE = cat === 'west-end' || cat === 'off-west-end';
  const inMorningSlot = isWE
    ? (cronHour >= 4 && cronHour <= 9)
    : (cronHour >= 7 && cronHour <= 13);

  if (mode === 'daily') return inMorningSlot || isPressWindowSerpSlot(show, now, process.env, (loadSerpSessionLedger(now).perShow || {})[show.id] || 0);

  if (!show.openingDate) return inMorningSlot;
  const daysSince = Math.floor(
    (now.getTime() - new Date(show.openingDate).getTime()) / 86400000
  );
  if (daysSince < 0) return false;
  if (mode === 'every-3d') return inMorningSlot && (daysSince % 3 === 0);
  if (mode === 'weekly') return inMorningSlot && (daysSince % 7 === 0);
  return false;
}

/**
 * Pre-wipe: mark preview-period files as isPreviewPlaceholder at T-2h.
 *
 * Preview-period SERP/aggregator runs create review files BEFORE opening night
 * that are almost always contamination (preview articles, wrong-production reviews,
 * wrong-year roundups). The flag system catches most of them but leaks ~9%.
 *
 * This function scans the show directory and marks any unscored file modified
 * more than 2 hours BEFORE the show's opening date as a preview placeholder.
 * The post-opening mergeReviews(existing, incoming, {fromPostOpening:true}) path
 * then replaces these files wholesale with fresh post-opening reviews.
 *
 * SAFE: already-scored files (llmScore or humanReviewScore present) are never touched.
 *
 * @param {string} showId
 * @param {string} openingDate - ISO date string (YYYY-MM-DD)
 * @returns {number} count of files marked
 */
function preWipePreOpeningFiles(showId, openingDate) {
  if (!openingDate) return 0;
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(showDir)) return 0;

  const openingMs = new Date(openingDate).getTime();
  // Only mark files modified more than 2h before opening
  const cutoffMs = openingMs - (2 * 60 * 60 * 1000);
  const now = Date.now();

  // Only run within 36h window before opening (don't wipe historical shows)
  if (now < openingMs - (36 * 60 * 60 * 1000)) return 0;
  // Don't run if opening was more than 7 days ago (past opening window)
  if (now > openingMs + (7 * 24 * 60 * 60 * 1000)) return 0;

  let marked = 0;
  for (const file of fs.readdirSync(showDir)) {
    if (!isReviewTextFile(file)) continue; // _blocklist.json is a sidecar
    try {
      const filePath = path.join(showDir, file);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

      // Never touch already-scored files
      if ((data.llmScore && data.llmScore.score != null) || data.humanReviewScore != null) continue;
      // Never touch human-flagged files
      if (data.humanReviewedWrongProduction != null || data.wrongShowReason) continue;
      // Never touch already-marked files
      if (data.isPreviewPlaceholder) continue;

      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoffMs) {
        const hoursBeforeOpening = Math.round((openingMs - stat.mtimeMs) / 3600000);
        data.isPreviewPlaceholder = true;
        data.previewPlaceholderReason = `Pre-wipe: file modified ${hoursBeforeOpening}h before opening`;
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
        marked++;
        console.log(`  [PRE-WIPE] ${file} → isPreviewPlaceholder (modified ${hoursBeforeOpening}h before opening)`);
      }
    } catch (e) { /* skip unreadable files */ }
  }
  if (marked > 0) {
    console.log(`  Pre-wipe: marked ${marked} preview-period files as placeholders`);
  }
  return marked;
}

/**
 * Get all known URLs for a show (from existing review-text files on disk).
 * @param {string} showId
 * @param {{show?: object, market?: string}} [ctx] - when provided, in-window
 *   T1/T2 rejected-non-review files (interview/feature/preview/news, garbage,
 *   invalid tier) also stop blocking rediscovery (S1-T5). Omit for the historical
 *   behavior (used by non-poller callers).
 */
function getKnownUrls(showId, ctx) {
  const urls = new Set();
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(showDir)) return urls;

  const scoped = !!(ctx && ctx.show && isInDiscoveryUnblockWindow(ctx.show));
  let isRejectedNonReview, getTier, showCategory;
  if (scoped) {
    ({ isRejectedNonReview } = require('./lib/review-guards'));
    ({ getTier } = require('./lib/outlet-tiers'));
    showCategory = isLondonMarket(ctx.market) ? 'west-end' : 'broadway';
  }

  for (const file of fs.readdirSync(showDir)) {
    if (!isReviewTextFile(file)) continue; // _blocklist.json is a sidecar
    try {
      const data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
      // Skip wrongProduction/wrongShow files — their URLs shouldn't block fresh discovery
      // EXCEPTION: if the file is already scored (llmScore present), the wrongProduction flag
      // may be a false-positive from LLM contentVerification (44% FP on opening night).
      // Keep scored files in knownUrls so their URLs don't get re-discovered and clobber them.
      // (Proof 2026-04-17 P0: LLM FP set wrongProduction → URL excluded → second run clobbered 9 reviews)
      const isScored = (data.llmScore && data.llmScore.score != null) || data.humanReviewScore != null;
      // Skip preview placeholders — post-opening discoveries must be allowed to replace them
      // Skip confirmed non-reviews — interviews/news/previews should not block the real review URL
      if ((data.wrongProduction || data.wrongShow) && !isScored) continue;
      if (data.isPreviewPlaceholder || data.rejectionReason === 'not_a_review') continue;
      // S1-T5: in-window T1/T2 — a rejected NON-review occupying the outlet slot
      // must not block the real review's URL. Guarded by !isScored so the
      // scored-wrongProd-FP carve-out above is preserved (isRejectedNonReview
      // also excludes wrongProduction/wrongShow by construction).
      if (scoped && !isScored && data.outletId
          && getTier(data.outletId.toLowerCase(), { showCategory }) <= 2
          && isRejectedNonReview(data)) continue;
      if (data.url) urls.add(data.url);
      if (data.reviewUrl) urls.add(data.reviewUrl);
    } catch {}
  }
  return urls;
}

/**
 * Run Layer 1: Aggregators
 * Calls the existing aggregator functions from gather-reviews.js
 */
async function runAggregators(show) {
  console.log('\n[Layer 1] Aggregators...');
  const results = [];
  // Guarded like every other openingYear call site (gather-reviews.js,
  // scrape-dtli.js, scrape-playbill-verdict.js, scrape-bww-reviews.js,
  // scrape-nyc-theatre-roundups.js): an unguarded new Date(null) produces the
  // epoch (year 1970), which validatePageMatchesShow's year-mismatch check
  // (page-validator.js) then uses to reject every real 2025/2026 page — this
  // was a latent bug because a null-openingDate show could never reach this
  // function before the stuck-previews poll backstop (opening-signal.js)
  // started admitting them.
  //
  // A bare `null` isn't enough for the stuck-preview cohort specifically: it
  // doesn't just degrade gracefully, it fully DISABLES year-based
  // disambiguation — validatePageMatchesShow's year checks are gated
  // `if (options.openingYear)` (page-validator.js:255,265), and the same
  // `year` also flows into the BWW SERP query (gather-reviews.js:2076's
  // `${year}` template literal — a literal "null" poisons the search) and
  // into tryTbDirectUrl's guessed URLs (tb-direct-url.js:45). Falling back to
  // previewsStartDate's year keeps that disambiguation live: the
  // stuck-preview backstop (opening-signal.js) only admits shows whose
  // previewsStartDate is 5-30 days old, so the real opening year matches
  // previewsStartDate's year in every case except a preview run spanning a
  // Dec->Jan boundary — same residual risk the codebase already accepts
  // elsewhere for previews/opening date estimates.
  // Validate parseability, not just truthiness — a malformed-but-truthy date
  // string would otherwise silently produce NaN here, which then leaks into
  // the BWW SERP query (gather-reviews.js) and tryTbDirectUrl's guessed URLs
  // (tb-direct-url.js) as the literal string "NaN". Found in a 2026-09-29
  // ship-check re-review of this fallback (BRO-3138 class).
  const openingYearRaw = show.openingDate ? new Date(show.openingDate).getFullYear() : NaN;
  const previewsYearRaw = show.previewsStartDate ? new Date(show.previewsStartDate).getFullYear() : NaN;
  const year = !Number.isNaN(openingYearRaw) ? openingYearRaw : (!Number.isNaN(previewsYearRaw) ? previewsYearRaw : null);
  const isOffBroadway = show.category === 'off-broadway';
  const isWestEnd = isLondonMarket(show.category);

  // 1a. DTLI (Broadway/OB only — DTLI doesn't cover London)
  if (!isWestEnd) {
    try {
      console.log('  Checking DTLI...');
      const dtli = await searchDTLI(show);
      if (dtli && dtli.html) {
        const validation = await validatePageMatchesShow(dtli.html, show.title, { targetShow: show,
          openingYear: year,
        });
        // checkArchiveCategory (BRO-3616), run ALONGSIDE validatePageMatchesShow
        // (not instead of it) — mirrors gather-reviews.js's own DTLI site
        // (BRO-3610). year/LLM checks catch a same-title stale revival that
        // the category-aware check alone can't see; checkArchiveCategory
        // catches the cross-market-sibling case (a regional show vs. its
        // later Broadway transfer) that year/LLM checks alone can't see.
        // Replacing instead of adding was flagged in BRO-2565's own review
        // (Codex) as a regression — do not repeat it here.
        const dtliCatCheck = checkArchiveCategory(dtli.html, show, siblingCategoriesByShowId()[show.id]);
        if (validation.valid && dtliCatCheck.ok) {
          let reviews = extractDTLIReviews(dtli.html, show.id, dtli.url, show.title);
          reviews = await llmFallbackExtractIfNeeded(dtli.html, reviews, {
            aggregator: 'dtli', showTitle: show.title, showId: show.id,
          });
          console.log(`  DTLI: ${reviews.length} reviews found`);
          results.push(...reviews);
        } else {
          console.log(`  DTLI: page mismatch — ${!validation.valid ? validation.reason : dtliCatCheck.reason}`);
        }
      } else {
        console.log('  DTLI: not found');
      }
    } catch (err) {
      console.log(`  DTLI error: ${err.message}`);
    }
  } else {
    console.log('  DTLI: skipped (London market — DTLI is US-only)');
  }

  // 1b. Show Score
  try {
    console.log('  Checking Show Score...');
    const ss = await searchShowScore(show);
    if (ss && ss.html) {
      // skipLlm: the LLM tiebreaker was rejecting genuinely correct Show
      // Score pages (see page-validator.js / scrape-show-score-audience.js
      // fix) — keeps the deterministic year-mismatch + short-title guards,
      // drops only the flaky LLM step.
      const validation = await validatePageMatchesShow(ss.html, show.title, { targetShow: show,
        openingYear: year,
        pageType: 'audience-aggregator',
        skipLlm: true,
      });
      // checkArchiveCategory (BRO-3616), run ALONGSIDE validatePageMatchesShow —
      // see the DTLI site above for why both must pass (mirrors
      // gather-reviews.js's own Show Score site, BRO-3610).
      const ssCatCheck = checkArchiveCategory(ss.html, show, siblingCategoriesByShowId()[show.id]);
      if (validation.valid && ssCatCheck.ok) {
        // Playwright-extracted reviews take priority
        if (ss.reviews && ss.reviews.length > 0) {
          console.log(`  Show Score: ${ss.reviews.length} reviews (Playwright): ${ss.reviews.map(r => r.outlet || 'unknown').join(', ')}`);
          for (const r of ss.reviews) {
            results.push({
              showId: show.id,
              outletId: r.outlet ? r.outlet.toLowerCase().replace(/[^a-z0-9]+/g, '-') : 'unknown',
              outlet: r.outlet || 'Unknown',
              criticName: r.critic || 'Unknown',
              url: r.url,
              excerpt: r.excerpt,
              publishDate: r.date,
              source: 'show-score',
            });
          }
        } else {
          const reviews = extractShowScoreReviews(ss.html, show.id, show.title);
          console.log(`  Show Score: ${reviews.length} reviews (HTML)`);
          results.push(...reviews);
        }
      } else {
        console.log(`  Show Score: page mismatch — ${!validation.valid ? validation.reason : ssCatCheck.reason}`);
      }
    } else {
      console.log('  Show Score: not found');
    }
  } catch (err) {
    console.log(`  Show Score error: ${err.message}`);
  }

  // 1c. BWW Review Roundup (skip for off-Broadway AND West End/off-West End —
  // reviews.php is the paid Browserbase fallback and those categories skip it
  // by default; the cheap section scan + cheap reviews.php scan still run)
  // Resolve BWW RR URL: CLI arg > shows.json field > reviews.php listing (Browserbase) > SERP fallback
  let BWW_ROUNDUP_URL = BWW_ROUNDUP_URL_CLI || show.bwwRoundupUrl || '';
  let bwwResolvedVia = BWW_ROUNDUP_URL_CLI ? 'CLI' : (show.bwwRoundupUrl ? 'shows.json' : null);

  // Primary auto-discovery for Broadway, off-Broadway, AND West End/off-West
  // End. OB roundups live on BWW's /off-broadway/ section page, WE roundups
  // on /westend/ (both cheap ScrapingBee scans, no Browserbase) —
  // discoverBwwRoundupUrl tries the matching section page first, then the
  // cheap reviews.php scan, then falls back to paid reviews.php for Broadway
  // only (shouldSkipReviewsPhp defaults off-broadway/west-end/off-west-end to
  // skip it — #756 audit, 2026-08-02). SERP/Google indexing lags BWW
  // publication by 1-6 hours; the listing pages update within minutes.
  // Before 2026-08-02 this whole block was gated `!isWestEnd`, so WE shows
  // never got auto-discovery at all — the live 2026-07-31 verification that
  // reviews.php-cheap matched midnight-at-the-never-get-west-end-2026 never
  // reached shows.json because this gate short-circuited it first.
  if (!BWW_ROUNDUP_URL) {
    const browserbaseReady = process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID;
    // reviews.php (the Broadway-only paid fallback) needs Browserbase; the
    // section scan + cheap reviews.php scan do not — only fail-loud about
    // missing Browserbase when it actually matters (Broadway shows).
    if (!browserbaseReady && !(isOffBroadway || isWestEnd)) {
      // Silent skip on missing secrets is the Beaches-2026-04-22 failure mode —
      // poller falls through to SERP/URL-guessing which hits wrong/unpublished URLs.
      console.log('::warning::BWW reviews.php discovery SKIPPED — BROWSERBASE_API_KEY or BROWSERBASE_PROJECT_ID missing from env. Set secrets on this workflow.');
    } else {
      // T6 negative-cache check: skip discovery entirely if this show is in
      // miss cooldown (opening-window shows are always exempt — see
      // bww-roundup-persistence.js). Wrapped so a ledger read failure never
      // blocks discovery — worst case is a redundant fetch, not a missed one.
      let skipViaCooldown = false;
      try {
        const { readRoundupMisses, lastMissForShow, isInRoundupMissCooldown } = require('./lib/bww-roundup-persistence.js');
        const lastMiss = lastMissForShow(show.id, readRoundupMisses());
        skipViaCooldown = isInRoundupMissCooldown(show, lastMiss);
        if (skipViaCooldown) {
          console.log(`  BWW discovery: skipped (miss cooldown active, last miss ${lastMiss.ts})`);
        }
      } catch { /* never block discovery on a ledger read failure */ }

      if (!skipViaCooldown) {
        try {
          const { discoverBwwRoundupUrl } = require('./lib/bww-rr-discover.js');
          console.log('  Trying BWW roundup discovery (section scan → reviews.php)...');
          const discovery = await discoverBwwRoundupUrl(show);
          if (discovery.url) {
            BWW_ROUNDUP_URL = discovery.url;
            bwwResolvedVia = discovery.via || 'bww-discover';
            console.log(`  BWW RR URL auto-discovered (${bwwResolvedVia}): ${BWW_ROUNDUP_URL}`);
            // Persistence moved to AFTER the fetch+year-validate block below —
            // discoverBwwRoundupUrl only title-token-scores anchors (score.js
            // scoreCandidate), it never fetches the page. Persisting here would
            // write an unverified candidate (e.g. a same-title different-
            // production roundup) straight into shows.json before
            // validateBWWRoundupYear gets a chance to reject it.
          } else {
            const tried = (discovery.candidates || []).length;
            console.log(`  BWW discovery: no matching RR (${tried} anchors seen, 0 matched show) — falling through to SERP/guessing`);
            // Only record a cooldown-worthy miss on a confident negative
            // (via==='not-found': the section scan and the reviews listing
            // were read and nothing matched; since BRO-8262 the listing may be
            // the cheap scan alone, discovery.tier==='cheap-listing'). 'cap-exhausted'/'provider-error' are
            // transient — cooldown-ing those hides discovery for 24h after
            // a temporary Browserbase/SD outage. 'section-only' means
            // reviews.php was never even tried (skipReviewsPhp) — also not
            // a confident answer. See discoverBwwRoundupUrl's via contract.
            if (discovery.via === 'not-found' && !DRY_RUN) { // BRO-7176: dry run writes no miss ledger
              try {
                const { recordRoundupMiss } = require('./lib/bww-roundup-persistence.js');
                recordRoundupMiss(show.id);
              } catch { /* ledger append failure is never fatal to discovery */ }
            }
          }
        } catch (err) {
          console.log(`::warning::BWW discovery error (falling through to SERP): ${err.message}`);
        }
      }
    }
  }

  if (!isWestEnd || BWW_ROUNDUP_URL) {
    try {
      if (BWW_ROUNDUP_URL) console.log(`  BWW RR URL: ${BWW_ROUNDUP_URL} (${bwwResolvedVia || 'SERP'})`);
      console.log('  Checking BWW Review Roundup...');
      // Pass runtime override when reviews.php/SERP discovery fails.
      const bwwOptions = BWW_ROUNDUP_URL ? { overrideUrl: BWW_ROUNDUP_URL } : {};
      const bww = await searchBWWRoundup(show, year, bwwOptions);
      if (bww && bww.html) {
        let reviews = extractBWWRoundupReviews(bww.html, show.id, bww.url, show.title);
        reviews = await llmFallbackExtractIfNeeded(bww.html, reviews, {
          aggregator: 'bww', showTitle: show.title, showId: show.id,
        });
        // Validate roundup year — reject if from older production (e.g., OB roundup for Broadway show)
        // previewsStartDate fallback: stuck-previews shows (null openingDate) are
        // exactly the ones this backstop polls for.
        reviews = validateBWWRoundupYear(reviews, bww.html, show.openingDate || show.previewsStartDate, show.id, bww.url, { openEnded: !show.openingDate });
        console.log(`  BWW RR: ${reviews.length} reviews found`);
        results.push(...reviews);
        // Persist only now: fetched, extracted, AND year-validated as this
        // show's own roundup. bwwResolvedVia==='shows.json' means this run
        // re-verified an already-persisted URL — nothing new to write.
        if (BWW_ROUNDUP_URL && bwwResolvedVia !== 'shows.json' && reviews.length > 0) {
          try {
            const { persistBwwRoundupUrlIfMissing } = require('./lib/bww-roundup-persistence.js');
            persistBwwRoundupUrlIfMissing(show.id, BWW_ROUNDUP_URL);
          } catch (persistErr) {
            console.log(`::warning::BWW roundup URL persistence failed (non-fatal): ${persistErr.message}`);
          }
        }
      } else {
        console.log('  BWW RR: not found');
        // T6 revalidation: the URL fetch/verify came from a PERSISTED
        // shows.json field (not a fresh discovery this run) and failed —
        // most likely the page 404s now. Clear it so the next poll
        // rediscovers instead of retrying a dead URL forever.
        if (bwwResolvedVia === 'shows.json') {
          try {
            const { clearStaleBwwRoundupUrl } = require('./lib/bww-roundup-persistence.js');
            clearStaleBwwRoundupUrl(show.id);
            console.log('  BWW RR: cleared stale persisted bwwRoundupUrl for rediscovery');
          } catch { /* revalidation failure is never fatal */ }
        }
      }
    } catch (err) {
      console.log(`  BWW RR error: ${err.message}`);
    }
  }

  // 1d. Playbill Verdict (Broadway + off-Broadway + WE — Playbill covers all three).
  //
  // Hits playbill.com/category/the-verdict and matches the article title
  // against this specific show. Bridges a gap where the batch scraper
  // (scrape-playbill-verdict.js, runs on its own cron) rejects medium-confidence
  // matches against the 700-show corpus; per-show polling is narrow enough to
  // trust medium matches, so long article titles like "Reviews: What Do the
  // Critics Think of {Show} on Broadway?" land here instead of waiting for SERP.
  // Shared helpers live in scripts/lib/playbill-verdict-discover.js — the batch
  // scraper still owns file creation + archiving.
  try {
    console.log('  Checking Playbill Verdict...');
    const {
      searchPlaybillVerdict,
      extractReviewLinksFromArticle,
    } = require('./lib/playbill-verdict-discover');
    const hit = await searchPlaybillVerdict(show);
    if (hit && hit.articleUrl) {
      console.log(`  Playbill Verdict article: ${hit.articleUrl}`);
      const articleFetch = await fetchPage(hit.articleUrl, { skipVerify: true });
      if (articleFetch && articleFetch.content) {
        const identity = checkArchiveCategory(articleFetch.content, show, siblingCategoriesByShowId()[show.id]);
        if (!identity.ok) console.log(`  Playbill Verdict rejected: ${identity.reason}`);
        const links = identity.ok ? extractReviewLinksFromArticle(articleFetch.content, show.id) : [];
        // resolveOutletFromUrl lives in review-normalization; using it here
        // sets outletId up-front so processDiscoveredReviews doesn't have to
        // fall back to a slugified domain (which misses aliases — e.g.
        // 'nytimes-com' vs registry's 'nytimes').
        let resolveOutletFromUrl;
        try {
          ({ resolveOutletFromUrl } = require('./lib/review-normalization'));
        } catch { /* best-effort resolution; fallback handles null */ }
        let converted = 0;
        for (const link of links) {
          const resolved = resolveOutletFromUrl ? (resolveOutletFromUrl(link.url) || null) : null;
          results.push({
            showId: show.id,
            // audit-only: BRO-3474 keeps Playbill domain-dash fallback pending owner decision; resolver migration changes 194/10452 archived link IDs
            outletId: resolved?.outletId
              || (link.outletDomain ? link.outletDomain.replace(/\./g, '-') : 'unknown'),
            outlet: resolved?.outletName || link.outlet || link.outletDomain || 'Unknown',
            criticName: link.critic || 'Unknown',
            url: link.url,
            source: 'playbill-verdict',
          });
          converted++;
        }
        console.log(`  Playbill Verdict: ${converted} review link(s) extracted from "${hit.articleTitle.slice(0, 80)}"`);
      } else {
        console.log('  Playbill Verdict: article fetch returned no content');
      }
    } else {
      console.log('  Playbill Verdict: no matching article on the category page');
    }
  } catch (err) {
    console.log(`  Playbill Verdict error: ${err.message}`);
  }

  // 1c2. Talkin' Broadway direct URL (Broadway and off-Broadway)
  // SERP returns forum posts (All That Chat) instead of the review, so we construct the URL.
  // Verification (title match + byline + date window) lives in scripts/lib/tb-direct-url.js
  // so the gate is tight enough to reject soft-404s and old-production revival pages.
  // Off-Broadway pages are dated (/page/ob/M_D_YY.html), built from openingDate (BRO-8148).
  if (!isWestEnd) {
    try {
      const showReviewDir = path.join(REVIEW_TEXTS_DIR, show.id);
      const tbFiles = fs.existsSync(showReviewDir)
        ? fs.readdirSync(showReviewDir).filter(f => f.startsWith('talkinbroadway--'))
        : [];
      // Stale-URL guard: if every existing TB file has an empty URL OR its URL
      // doesn't match TB's canonical CamelCase format (/page/world/CamelCase.html
      // or /page/world/CamelCase2026.html), treat it as "no good URL yet" and
      // re-run discovery. FA had fallenangels2026.html hand-entered but TB
      // published it as FallenAngels.html — lowercased slugs are 404s on TB.
      // Regex requires first slug char to be uppercase (TB's actual URL convention).
      // Off-Broadway: a dated review page counts; the OB front page (index.html) does not (BRO-4437).
      // Logic in tb-direct-url.js tbFileHoldsReview (BRO-8148).
      let anyGoodUrl = false;
      for (const f of tbFiles) {
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(showReviewDir, f), 'utf8'));
          if (tbFileHoldsReview(rec, { offBroadway: isOffBroadway })) { anyGoodUrl = true; break; }
        } catch { /* ignore parse errors, treat as no good URL */ }
      }
      const hasTbReview = tbFiles.length > 0 && anyGoodUrl;
      if (tbFiles.length > 0 && !anyGoodUrl) {
        console.log(`  Talkin' Broadway: ${tbFiles.length} existing file(s) but URL looks stale/invalid — re-running discovery`);
      }
      if (hasTbReview) {
        console.log('  Talkin\' Broadway: already have review file, skipping');
      } else {
        const overrideUrl = TB_REVIEW_URL_CLI || show.tbReviewUrl || '';
        // Every show.id ends in its opening year (BRO-2023) — the old
        // `|| /\b(19|20)\d{2}\b/.test(show.id)` clause matched EVERY show,
        // so isRevival was always true here regardless of show.isRevival,
        // wrongly tightening the TB date window (1 day vs 7) for non-revivals.
        // BRO-8920: each pass paid for ~5 guessed TB urls (61% failing on Cloudflare) while the review was unpublished.
        // After a few clean misses, attempts are spaced out (scripts/lib/tb-direct-backoff.js). An explicit URL or
        // --force-serp always attempts.
        const priorTb = loadBackoffState(show.id).tbDirect || { misses: 0, lastAttemptAt: null };
        const gate = shouldAttemptTb(priorTb, { inOpeningWindow: tbInOpeningWindow(show, isInOpeningWindow), slowTrickle: tbSlowTrickle(show), obCandidatesExpired: tbObCandidatesExpired(show, isOffBroadway), force: !!overrideUrl || FORCE_SERP });
        _tbDirectState = priorTb;
        const isRevival = !!show.isRevival;
        const tb = gate.attempt ? await tryTbDirectUrl({
            show,
            year,
            overrideUrl,
            fetchPage,
            isRevival,
            offBroadway: isOffBroadway,
          })
          : { found: false, skipped: true, reason: gate.capped
            ? `Off-Broadway dated pages are more than a week past opening (${show.openingDate}); guessing stopped (BRO-9801)`
            : `backed off after ${priorTb.misses} misses; next attempt in ${Math.ceil(gate.waitMs / 60000)}m` };
        if (gate.attempt) _tbDirectState = nextTbState(priorTb, tb);
        if (tb.found) {
          results.push({
            showId: show.id,
            outletId: 'talkinbroadway',
            outlet: "Talkin' Broadway",
            criticName: 'Unknown',
            url: tb.url,
            source: tb.source,
            ...(tb.publishDate ? { publishDate: tb.publishDate } : {}),
          });
        } else {
          // A budget stop says nothing about whether the review exists; only a clean miss does.
          const suffix = /time budget exhausted/.test(tb.reason || '') ? '' : ' — review may not be published yet';
          console.log(`  Talkin' Broadway: ${tb.reason}${suffix}`);
        }
      }
    } catch (err) {
      console.log(`  Talkin' Broadway error: ${err.message}`);
    }
  }

  // 1d. London Box Office roundups (WE/OWE only)
  // Discovery (curated map → archive → sitemap, title-validated) extracted to
  // lib/lbo-roundup-discover.js (2026-07-10) so the review-gap audit shares it.
  if (isWestEnd) {
    try {
      console.log('  Checking London Box Office roundup...');
      const lbo = await discoverLboRoundupHtml(show, { dataDir: DATA_DIR });
      if (lbo) {
        const lboReviews = extractReviewsFromLBO(lbo.html, show.id, lbo.url);
        console.log(`  LBO: ${lboReviews.length} reviews found`);
        // BRO-3121: a prior production's roundup keeps its excerpts, not its stars.
        const lboProd = require('./lib/aggregator-page-production').checkAggregatorPageProduction({ html: lbo.html, show });
        if (lboProd.outOfRun) {
          console.log(`  LBO: roundup is another production (${lboProd.reason}) — none of its rows used`);
          lboReviews.length = 0;
        } else if (!lboProd.corroborated) {
          console.log(`  LBO: roundup not corroborated as this production (${lboProd.reason}) — star scores dropped`);
          for (const r of lboReviews) { r.stars = null; r.score = null; }
        }
        for (const r of lboReviews) {
          results.push({
            showId: show.id,
            outletId: resolveArchiveRowOutletId({ url: r.url, outletLabel: r.outlet, cachedOutletId: r.outletId, sourceOutletId: 'london-box-office' }),
            outlet: r.outlet || 'Unknown',
            criticName: r.critic || 'Unknown',
            url: r.url || '',
            excerpt: r.excerpt || '',
            score: r.score,
            scoreSource: r.score !== null ? 'lbo-star-rating' : undefined,
            source: r.isIndividual ? 'lbo-individual' : 'lbo-roundup',
          });
        }
      } else {
        console.log('  LBO: no roundup found');
      }
    } catch (err) {
      console.log(`  LBO error: ${err.message}`);
    }
  }

  // 1e. theatre.reviews roundups (WE/OWE only — best structured WE aggregator)
  // Discovery (bounded URL construction → WP-API, cross-show-guarded) extracted
  // to lib/tr-roundup-discover.js (2026-07-10) so the review-gap audit shares it.
  if (isWestEnd) {
    try {
      // Negative cache: a recent miss means skip the (paid) URL guesses. Ledger
      // read failure fails open to a normal discovery.
      const trMiss = require('./lib/tr-roundup-miss');
      let trCooldown = false;
      try { trCooldown = trMiss.isTrDiscoveryInCooldown(show, trMiss.readRoundupMisses()); } catch { /* fail open */ }
      if (trCooldown) console.log('  theatre.reviews: skipped (no roundup on recent check)');
      if (!trCooldown) {
        console.log('  Checking theatre.reviews...');
        const tr = await discoverTrRoundupHtml(show);
        const trStats = discoverTrRoundupHtml.lastStats || {};
        if (tr) {
          // checkArchiveCategory (BRO-3616) — discoverTrRoundupHtml's own
          // verifyAggregatorUrl gate validates the candidate URL, but this
          // freshly-discovered HTML was previously written straight to the
          // shared archive cache (read back later by gather-reviews.js's own
          // guarded TR site, BRO-3610) with ZERO category/cross-market-sibling
          // check of its own — a regional show's page vs. its later Broadway
          // transfer could still poison the write.
          const trCatCheck = checkArchiveCategory(tr.html, show, siblingCategoriesByShowId()[show.id]);
          const trClaimLib = require('./lib/tr-archive-claim');
          const trClaim = trCatCheck.ok ? trClaimLib.checkTrArchiveClaim(tr.html, show.id, trClaimLib.loadCoverageClaims()) : { ok: true };
          if (!trCatCheck.ok) {
            console.log(`  theatre.reviews: page mismatch (${trCatCheck.reason}) — not archiving`);
          } else if (!trClaim.ok) {
            // BRO-6089: another production's round-up (matched to a different show)
            console.log(`  theatre.reviews: ${trClaim.reason} — not archiving`);
          } else {
            // Cache to archive for future runs
            const archivePath = path.join(DATA_DIR, 'aggregator-archive', 'theatre-reviews', `${show.id}.html`);
            if (!fs.existsSync(path.dirname(archivePath))) fs.mkdirSync(path.dirname(archivePath), { recursive: true });
            fs.writeFileSync(archivePath, tr.html);

            const trReviews = extractTheatreReviews(tr.html, show.id);
            console.log(`  theatre.reviews: ${trReviews.length} reviews found`);
            for (const r of trReviews) {
              results.push({
                showId: show.id,
                outletId: resolveArchiveRowOutletId({ url: r.url, outletLabel: r.outlet, cachedOutletId: r.outletId }),
                outlet: r.outlet || 'Unknown',
                criticName: r.critic || 'Unknown',
                url: r.url || '',
                excerpt: r.excerpt || '',
                // TR rates shows independently — don't use as outlet's score
                theatreReviewsStars: r.stars ? `${r.stars}/${r.starsOutOf || 5}` : undefined,
                source: 'theatre-reviews',
              });
            }
          }
        } else {
          console.log('  theatre.reviews: no roundup found');
          try { if (!DRY_RUN) trMiss.recordTrMiss(show, trStats); } catch { /* ledger write is best-effort */ }
        }
      }
    } catch (err) {
      console.log(`  theatre.reviews error: ${err.message}`);
    }
  }

  // 1f. Stagedoor critic reviews (WE/OWE only — needs archive, can't fetch live due to Cloudflare)
  if (isWestEnd) {
    try {
      console.log('  Checking Stagedoor archive...');
      const sdArchivePath = path.join(DATA_DIR, 'aggregator-archive', 'stagedoor', `${show.id}.json`);
      if (fs.existsSync(sdArchivePath)) {
        const sdData = JSON.parse(fs.readFileSync(sdArchivePath, 'utf8'));
        // BRO-3616: this read previously had ZERO validation — mirrors the
        // identical gap gather-reviews.js's own Stagedoor read had before
        // BRO-3610. Same two-check design (neither sufficient alone):
        //   1. ourShowId must match the showId this file is keyed under —
        //      scrape-stagedoor-critics.js always writes it, so a file that
        //      arrived some other way under the wrong showId is caught here
        //      regardless of its title.
        //   2. sdData.title must word-match show.title (pageTitleConfirmsShow)
        //      — a missing/empty title fails CLOSED (quarantined), not open.
        // CAVEAT (inherited from gather-reviews.js's BRO-3610 review): for 2 of
        // scrape-stagedoor-critics.js's 3 write paths, title/ourShowId are
        // stamped from OUR OWN show record, not independently verified against
        // the fetched page — so a wrong-production file matched to the wrong
        // show at WRITE time can still pass both checks here. Tracked as a
        // write-side follow-up, not fixed by this read-time guard.
        const sdIdentityMismatch = isStagedoorArchiveMismatch(sdData, show.id, show.title); // BRO-3615: shared predicate, includes pageTitle
        if (sdIdentityMismatch) {
          console.log(`  Stagedoor: archive identity mismatch (title "${sdData.title}" vs "${show.title}"${sdData.ourShowId ? `, ourShowId "${sdData.ourShowId}" vs "${show.id}"` : ''}) — quarantining`);
          try { fs.renameSync(sdArchivePath, sdArchivePath + '.mismatch'); } catch {}
          throw new Error('quarantined');
        }
        const sdReviews = sdData.criticReviews || [];
        console.log(`  Stagedoor: ${sdReviews.length} reviews from archive`);
        for (const r of sdReviews) {
          results.push(buildStagedoorRow(r, {
            showId: show.id,
            outletId: resolveArchiveRowOutletId({ outletLabel: r.outlet, sourceOutletId: 'stagedoor' }),
          }));
        }
      } else {
        console.log('  Stagedoor: no archive found');
      }
    } catch (err) {
      console.log(`  Stagedoor error: ${err.message}`);
    }
  }

  // 1g. WestEndTheatre.com roundups (WE/OWE only — WP API + rendered page fallback)
  // Discovery + dual-format row extraction extracted to lib/wet-roundup-discover.js
  // (2026-07-10) so the review-gap audit shares it. This block keeps: archive
  // marker write, per-row URL-date validation, results mapping (wetStars policy).
  if (isWestEnd) {
    try {
      console.log('  Checking WestEndTheatre.com (WP API)...');
      const wet = await discoverWetRoundupRows(show);
      if (wet) {
        const { rows: wetReviews, post } = wet;
        console.log(`  WestEndTheatre: ${wetReviews.length} ratings found`);

        // Archive (BRO-3616 checked: this is a write-only metadata marker —
        // ourShowId/wpPostId/fetchedAt only, no HTML/review content — and
        // nothing in the repo reads it back for extraction (confirmed via
        // grep for its path; scrape-westendtheatre-roundups.js writes its own
        // separate raw-API archive). The reviews pushed to `results` below
        // come from `wetReviews`, already per-post title-matched against
        // `show` inside discoverWetRoundupRows (≥60%-of-words check) in the
        // same call above — no additional checkArchiveCategory guard needed
        // here since there's no untrusted cached content being trusted.
        const wetArchiveDir = path.join(DATA_DIR, 'aggregator-archive', 'westendtheatre');
        if (!fs.existsSync(wetArchiveDir)) fs.mkdirSync(wetArchiveDir, { recursive: true });
        fs.writeFileSync(path.join(wetArchiveDir, `${show.id}.json`),
          JSON.stringify({ ourShowId: show.id, wpPostId: post.id, fetchedAt: new Date().toISOString().slice(0, 10) }, null, 2) + '\n');

        for (const r of wetReviews) {
          // Validate URL date: extract date from URL slug and reject if >60 days before opening
          let urlDate = null;
          if (r.url) {
            // Common UK URL date patterns: /2026/mar/26/ or /2026-03-26/ or /2026/03/26/
            const dateMatch = r.url.match(/\/(\d{4})\/(\w{3}|\d{2})\/(\d{1,2})\//);
            if (dateMatch) {
              const months = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
              const y = parseInt(dateMatch[1]);
              const m = months[dateMatch[2].toLowerCase()] ?? (parseInt(dateMatch[2]) - 1);
              const d = parseInt(dateMatch[3]);
              if (!isNaN(y) && !isNaN(m) && !isNaN(d)) urlDate = new Date(y, m, d);
            }
          }
          const openingMs = show.openingDate ? new Date(show.openingDate).getTime() : null;
          if (urlDate && openingMs && (openingMs - urlDate.getTime()) > 60 * 86400000) {
            console.log(`    ✗ Rejecting ${r.outlet} URL: date ${urlDate.toISOString().slice(0,10)} is >60 days before opening ${show.openingDate}`);
            // Clear the bad URL so it falls back to the roundup post link
            r.url = '';
          }
          results.push({
            showId: show.id,
            outletId: resolveArchiveRowOutletId({ url: r.url || post.link, outletLabel: r.outlet, sourceOutletId: 'westendtheatre' }),
            outlet: r.outlet,
            criticName: r.critic,
            url: r.url || post.link || '',
            excerpt: '',
            // WET rates shows independently — don't use as outlet's score
            wetStars: r.stars ? `${r.stars}/5` : undefined,
            source: 'westendtheatre',
            // Pass roundup post date so createReviewFile can validate against opening date
            publishDate: post.date || undefined,
          });
        }
      } else {
        console.log('  WestEndTheatre: no matching roundup');
      }
    } catch (err) {
      console.log(`  WestEndTheatre error: ${err.message}`);
    }
  }

  // 1h. The Stage roundups (WE/OWE only — archive first, live fetch via BrowserBase if available)
  if (isWestEnd) {
    try {
      console.log('  Checking The Stage...');
      const { extractReviews: extractStageReviews } = require('./scrape-thestage-roundups');
      const tsArchiveDir = path.join(DATA_DIR, 'aggregator-archive', 'thestage-roundups');
      const tsArchivePath = path.join(tsArchiveDir, `${show.id}.html`);
      let tsHtml = null;

      // Try archive first
      if (fs.existsSync(tsArchivePath)) {
        const candidateHtml = fs.readFileSync(tsArchivePath, 'utf8');
        // checkArchiveCategory (BRO-3616) — this archive-read branch previously
        // had ZERO validation before extraction, unlike gather-reviews.js's own
        // guarded TS site (BRO-3610) reading the SAME cache file. Quarantine
        // and fall through to the live-fetch path below (gated on `!tsHtml`)
        // instead of aborting the block, since that recovery path exists here.
        const tsCatCheck = checkArchiveCategory(candidateHtml, show, siblingCategoriesByShowId()[show.id]);
        if (tsCatCheck.ok) {
          tsHtml = candidateHtml;
          console.log('  The Stage: found archive');
        } else {
          console.log(`  The Stage: archive page-title mismatch (${tsCatCheck.reason}) — quarantining`);
          try { fs.renameSync(tsArchivePath, tsArchivePath + '.mismatch'); } catch {}
        }
      }

      // Live fetch via BrowserBase if no archive and cookies are present
      const { loadCookiesForDomain: loadStageCookies } = require('./lib/cookie-loader');
      const stageCookies = loadStageCookies('thestage.co.uk');
      if (!tsHtml && process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID
          && stageCookies) {
        console.log('  The Stage: no archive — attempting live fetch via BrowserBase (cookie auth)...');
        try {
          const { chromium } = require('playwright');
          const { createBbSession } = require('./lib/browserbase-session');

          const session = await createBbSession({
            caller: 'opening-night-poller.js:the-stage',
            purpose: 'The Stage cookie-auth live fetch',
            host: 'thestage.co.uk',
            category: 'discovery',
            body: { browserSettings: { solveCaptchas: true } },
          });

          const browser = await chromium.connectOverCDP(session.connectUrl);
          try {
            const context = browser.contexts()[0] || await browser.newContext();
            const page = context.pages()[0] || await context.newPage();

            // Inject cookies instead of logging in (avoids creating new sessions)
            const pwCookies = stageCookies.map(c => ({
              name: c.name, value: c.value,
              domain: c.domain || '.thestage.co.uk',
              path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly,
              ...(c.sameSite ? { sameSite: c.sameSite } : {}),
            }));
            await context.addCookies(pwCookies);
            console.log('  The Stage: cookies injected');

            // Navigate to listing and discover the roundup URL for this show
            // Stage URLs are unpredictable (include venue, creative team) — must discover, not construct
            await page.goto('https://www.thestage.co.uk/review-round-ups/review-round-ups', {
              waitUntil: 'networkidle', timeout: 30000,
            });
            await page.waitForTimeout(3000);

            // Extract all roundup links and find one matching our show title
            // Uses matchTitleToShow (same fuzzy matching as weekly scraper) for robustness
            const allLinks = await page.$$eval('a[href*="/review-round-ups/"]', (anchors) => {
              return anchors.map(a => ({
                href: a.href,
                text: a.textContent.trim(),
              })).filter(l =>
                l.href.includes('-review-round-up') &&
                !l.href.endsWith('/review-round-ups') &&
                !l.href.includes('/review-round-ups/review-round-ups')
              );
            });

            let roundupUrl = null;
            for (const link of allLinks) {
              // Try matching link text against our show
              const textMatch = matchTitleToShow(link.text, [show], { market: 'west-end' });
              if (textMatch && textMatch.show) {
                roundupUrl = link.href;
                break;
              }
              // Also try extracting title from URL slug (strips venue info like the weekly scraper)
              const slug = link.href.match(/review-round-ups\/(.+?)(?:-review-round-up)?\/?$/)?.[1] || '';
              const slugTitle = slug
                .replace(/-review-round-up$/, '')
                .replace(/-at-the-.*$/, '').replace(/-at-.*$/, '')
                .split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
              if (slugTitle) {
                const slugMatch = matchTitleToShow(slugTitle, [show], { market: 'west-end' });
                if (slugMatch && slugMatch.show) {
                  roundupUrl = link.href;
                  break;
                }
              }
            }

            if (!roundupUrl) {
              console.log(`  The Stage: no matching roundup found on listing page (${allLinks.length} links checked)`);
            } else {
              console.log(`  The Stage: found roundup → ${roundupUrl}`);

              // Step 3: Fetch the roundup page
              await page.goto(roundupUrl, { waitUntil: 'networkidle', timeout: 30000 });
              await page.waitForTimeout(3000);

              tsHtml = require('./lib/archive-first').refuseStageAccountHtml(roundupUrl, await page.content()); // BRO-10119

              // Guard: don't archive paywalled/truncated content
              // Real roundups have star ratings (★ or *) in the content
              const hasStars = tsHtml && (tsHtml.includes('★') || /\*{2,5}/.test(tsHtml));
              const hasPaywall = tsHtml && (tsHtml.includes('create a free account') || tsHtml.includes('Subscribe to continue'));
              // checkArchiveCategory (BRO-3616) — content-shape checks alone
              // (stars/paywall/length) don't verify IDENTITY: roundupUrl above
              // was picked by matchTitleToShow's title-only matching against
              // the listing page, the same matching class that let the
              // Stuart King cross-market-sibling page through originally. Add
              // this check alongside the content-shape checks (not instead of
              // them) so a live-fetch can't immediately re-poison the same
              // file the archive-read branch above just quarantined.
              const tsLiveCatCheck = tsHtml ? checkArchiveCategory(tsHtml, show, siblingCategoriesByShowId()[show.id]) : { ok: false, reason: 'no-html' };

              if (tsHtml && hasStars && !hasPaywall && tsHtml.length > 2000 && tsLiveCatCheck.ok) {
                if (!fs.existsSync(tsArchiveDir)) fs.mkdirSync(tsArchiveDir, { recursive: true });
                fs.writeFileSync(tsArchivePath, tsHtml);
                console.log('  The Stage: live fetch successful, archived');
              } else if (hasPaywall) {
                console.log('  The Stage: page is paywalled (login may have failed), skipping archive');
                tsHtml = null;
              } else if (tsHtml && hasStars && tsHtml.length > 2000 && !tsLiveCatCheck.ok) {
                console.log(`  The Stage: live-fetched page mismatch (${tsLiveCatCheck.reason}) — skipping archive`);
                tsHtml = null;
              } else {
                console.log(`  The Stage: content looks incomplete (stars=${!!hasStars}, len=${tsHtml?.length || 0}), skipping archive`);
                tsHtml = null;
              }
            }
          } finally {
            await browser.close().catch(() => {});
          }
        } catch (fetchErr) {
          console.log(`  The Stage live fetch error: ${fetchErr.message}`);
        }
      } else if (!tsHtml) {
        const missing = [];
        if (!process.env.BROWSERBASE_API_KEY) missing.push('BROWSERBASE_API_KEY');
        if (!process.env.BROWSERBASE_PROJECT_ID) missing.push('BROWSERBASE_PROJECT_ID');
        if (!stageCookies) missing.push('THESTAGE_COOKIES (no cookies in bundle/env/file)');
        console.log(`  The Stage: no archive, live fetch skipped (missing: ${missing.join(', ')})`);
      }

      // Extract reviews from HTML (archive or live-fetched)
      if (tsHtml) {
        const tsReviews = extractStageReviews(tsHtml, show.id);
        console.log(`  The Stage: ${tsReviews.length} reviews extracted`);
        for (const r of tsReviews) {
          results.push({
            showId: show.id,
            outletId: resolveArchiveRowOutletId({ url: r.url, outletLabel: r.outlet, cachedOutletId: r.outletId, sourceOutletId: 'thestage' }),
            outlet: r.outlet || 'Unknown',
            criticName: r.critic || 'Unknown',
            url: r.url || '',
            excerpt: r.excerpt || '',
            score: r.stars ? Math.round((r.stars / 5) * 100) : null,
            scoreSource: r.stars ? 'thestage-roundup-star-rating' : undefined,
            source: 'thestage-roundup',
          });
        }
      }
    } catch (err) {
      console.log(`  The Stage error: ${err.message}`);
    }
  }

  console.log(`  [Layer 1 Total] ${results.length} reviews from aggregators`);
  // Return discovered aggregator URLs via non-enumerable property so existing
  // call sites using spread (`...aggResults`) continue to work unchanged.
  Object.defineProperty(results, '_aggregatorUrls', {
    value: { bwwRoundupUrl: BWW_ROUNDUP_URL || null },
    enumerable: false,
  });
  return results;
}

/**
 * Run Layer 2: RSS Feeds
 * @param {string} showTitle
 * @param {Set} knownUrls
 * @param {string} [openingDate] - Show's opening date (YYYY-MM-DD). Enables date-window
 *   filtering on narrow theater feeds instead of title matching.
 */
async function runRSSFeeds(showTitle, knownUrls, openingDate = null, market = 'broadway') {
  console.log('\n[Layer 2] RSS Feeds...');
  try {
    const results = await checkRSSFeeds(showTitle, {
      maxHoursAgo: 72,
      knownUrls,
      verbose: true,
      openingDate,
      market,
    });
    console.log(`  [Layer 2 Total] ${results.length} reviews from RSS`);
    return results;
  } catch (err) {
    console.log(`  RSS error: ${err.message}`);
    return [];
  }
}

/**
 * Run Layer 2b: 1 Minute Critic direct RSS discovery.
 *
 * Independent from Layer 2 (rss-discovery.js) — that module's feed list does
 * not include the OMC feed, and adding it there would apply its market-gated
 * broad matcher; OMC needs its own per-show matcher (title + date-window +
 * `-review/`-slug guard).
 *
 * Market-gated to US markets ONLY. omc-discovery's outlet registry entry
 * is region=us, and its title matcher is 80% word-overlap — a shared-title
 * transfer (Cats, Chicago, Fallen Angels have all had trans-Atlantic
 * productions) would otherwise file a Broadway 1MC review onto the WE show.
 * The prior abandoned integration had the same guard.
 *
 * @param {string} showId
 * @param {Object} show   Full show object (openingDate/previewsStartDate anchor discovery).
 * @param {string} market Show's market (broadway | off-broadway | west-end | off-west-end | opera).
 */
async function runOMC(showId, show, market) {
  if (market === 'west-end' || market === 'off-west-end') {
    console.log(`\n[Layer 2b] 1 Minute Critic RSS... SKIPPED (US-only outlet; show is ${market})`);
    return [];
  }
  console.log('\n[Layer 2b] 1 Minute Critic RSS...');
  try {
    const results = await discoverOMCReviews(showId, show, undefined, { verbose: VERBOSE });
    console.log(`  [Layer 2b Total] ${results.length} reviews from ${OMC_OUTLET_NAME}`);
    return results;
  } catch (err) {
    console.log(`  OMC error: ${err.message}`);
    return [];
  }
}

/**
 * Run Layer 3: Direct Site Search
 * @param {string} showTitle
 * @param {string[]} missingOutletIds
 * @param {Set} knownUrls
 * @param {string} [market]
 * @param {string} [openingDate] - Show's opening date. Passed to date-aware endpoints (e.g. TheaterMania).
 * @param {Object} [show] - Full show object; passed to applies() predicates (e.g. opera-only outlets).
 */
async function runSiteSearch(showTitle, missingOutletIds, knownUrls, market = 'broadway', openingDate = null, show = null, outcomes = null) {
  console.log('\n[Layer 3] Site Search...');

  // Only search outlets that have site-search configs AND are missing
  const searchable = missingOutletIds.filter(id => SITE_SEARCH_ENDPOINTS[id]);
  if (searchable.length === 0) {
    console.log('  No searchable outlets missing');
    return [];
  }

  console.log(`  Searching ${searchable.length} outlets: ${searchable.join(', ')}`);

  try {
    const results = await searchOutletSites(showTitle, searchable, {
      knownUrls,
      verbose: true,
      skipJs: !jsSiteSearchAvailable(), // BRO-8323: keyless runs use Playwright/Scrapingdog rescue
      market,
      openingDate,
      show,
      outcomes,
    });
    console.log(`  [Layer 3 Total] ${results.length} reviews from site search`);
    return results;
  } catch (err) {
    console.log(`  Site search error: ${err.message}`);
    if (outcomes) for (const id of searchable) outcomes[id] = 'failed'; // BRO-7162 F04: an error is not a miss
    return [];
  }
}

// Per-cycle SERP budget. Poller re-runs every iteration (~15 min), so a
// smaller budget still covers missing outlets across ~20 iterations —
// stragglers get picked up on the next cycle instead of in one expensive pass.
const SERP_BUDGET = 12;

/**
 * Gate BrightData away from OB/OWE. Their reviews trickle over weeks so a
 * 1-2h SERP discovery delay is invisible, and SB alone is enough. Cuts BD
 * spend without affecting opening-night quality on BW/WE.
 *
 * Exclusion (not inclusion) is deliberate: shows sometimes ship with null
 * category on opening day (Schmigadoon incident), and the conservative
 * default is to keep BD available — better to overspend a couple dollars
 * than silently drop opening-night SERP quality for a misclassified show.
 *
 * @param {{ category?: string, market?: string }} show
 * @returns {boolean} true when BD should be used for this show
 */
function isBrightDataAllowedForShow(show) {
  // Shared with serpSecondOpinionForShow (BRO-7531) so the two OB/OWE gates cannot drift.
  return !isSlowTrickleMarket(show);
}

/**
 * Run Layer 4: SERP Backup
 */
async function runSERPBackup(show, missingOutlets, knownUrls, stats = null) {
  console.log('\n[Layer 4] SERP Backup...');
  // BRO-7162 F08: report how many outlets of the list were really reached so the caller advances its
  // rotation cursor by that many, not by the budget. Stays 0 when the run stopped before the first one.
  if (stats) stats.consumed = 0;

  if (!hasSerpProvider()) {
    console.log('  Skipped: no SERP API keys');
    return [];
  }

  const results = [];
  let calls = 0;
  const bdAllowedForShow = isBrightDataAllowedForShow(show);
  const deadlineSec = serpDeadlineSec();

  for (const outlet of missingOutlets) {
    if (calls >= SERP_BUDGET) {
      console.log(`  SERP budget exhausted (${SERP_BUDGET} calls)`);
      break;
    }
    // BRO-5674: the workflow kills this process at 600s, and discovered
    // reviews are only written after SERP returns. Stop in time to save them.
    if (!serpTimeLeft(POLLER_START_MS, Date.now(), deadlineSec)) {
      console.log(`  SERP stopped: ${deadlineSec}s wall-clock deadline reached (${calls} calls) — saving discovered reviews first`);
      break;
    }
    if (stats) stats.consumed++;
    if (!outlet.domain) continue;

    try {
      process.stdout.write(`  ${outlet.name}... `);
      calls++;

      const reviewObj = {
        showId: show.id,
        outletId: outlet.id,
        outlet: outlet.name,
        criticName: 'Unknown',
        url: '',
      };
      // Tight date range for opening night SERP: only reviews from last 14 days
      // Prevents cross-production contamination (e.g., 2022 revival reviews appearing for 2026)
      const DAY = 86400000;
      const openingNightDateRange = {
        dateMin: new Date(Date.now() - 14 * DAY),
        dateMax: new Date(Date.now() + 7 * DAY),
      };

      // NOTE: No lifecycle SERP gate here — this is a FRESH per-outlet
      // discovery during opening night polling, not a retry of an existing
      // review file. reviewObj has no incompleteReason/serpRetryCount/
      // serpRetryAfter so shouldRetryUrlDiscovery would return not_gated
      // regardless. The tight date range (±14d/7d) and showCoverageBudget
      // in the caller are the cost controls here.
      const result = await discoverCorrectUrl(
        reviewObj,
        process.env.SCRAPINGBEE_API_KEY || '',
        {
          brightDataKey: bdAllowedForShow ? (process.env.BRIGHTDATA_TOKEN || '') : '',
          preferSpeed: false, // BD-first: SERP only runs after 3h gate so latency no longer critical
          // A Scrapingdog SERP success with 0 results here often means "review
          // hasn't published yet," not a genuine zero — must keep falling
          // through to BD/SB rather than caching/accepting it as final
          // (task #213; see shouldAcceptEmptyScrapingdogSerp).
          emptyAuthoritative: false,
          // T11: OB/WE shows opt into a 45-min negative cache on top of that —
          // Broadway (serpNegativeCacheTtlMs returns null there) always re-asks
          // fresh next tick; see serp-negative-cache-policy.js for why.
          negativeCacheTtlMs: serpNegativeCacheTtlMs(show),
          // BRO-7531: OB / off-West-End accept a clean Scrapingdog empty for
          // this tick instead of re-asking ScrapingBee (25 credits, 0 finds in
          // ~750 re-asks). Still never cached 24h; Scrapingdog failures still
          // fail over. See serp-second-opinion-policy.js.
          secondOpinion: serpSecondOpinionForShow(show),
          dateRange: openingNightDateRange,
        }
      );

      const url = (result && result !== '__SERP_UNAVAILABLE__') ? result : null;
      // The ±14d/7d dateRange above filters Google's indexing metadata, which
      // can be stale/wrong for an old article; this is an independent check
      // against the URL itself. Zero-grace (unlike discoverCorrectUrl's own
      // -3y-grace isUrlYearOutsideWindow) — every call here IS an opening-night
      // poll, so a mismatched embedded year is always the wrong production
      // unless a declared priorRuns/tourLegs window says otherwise (BRO-736).
      if (url && isSerpUrlWrongProductionForOpeningNight(url, show)) {
        console.log(`rejected — embedded URL year doesn't match opening year (opening-night guard, BRO-736): ${url}`);
      } else if (url && !knownUrls.has(url)) {
        console.log('found');
        results.push({
          showId: show.id,
          outletId: outlet.id,
          outlet: outlet.name,
          criticName: 'Unknown',
          url,
          source: 'serp-discovery',
        });
      } else {
        console.log(url ? 'already known' : 'not found');
      }
    } catch (err) {
      console.log(`error: ${err.message}`);
    }
  }

  console.log(`  [Layer 4 Total] ${results.length} reviews from SERP (${calls} calls)`);
  return results;
}

/**
 * Create review files for newly discovered reviews.
 * Handles dedup against existing files.
 */
function processDiscoveredReviews(showId, reviews, knownUrls, options = {}) {
  const { allowOffBroadway = false, allowWestEnd = false, allowOpera = false, allowRegional = false } = options;
  let created = 0;
  let skipped = 0;
  let rejected = 0;

  for (const review of reviews) {
    // Skip if URL already known
    if (review.url && knownUrls.has(review.url)) {
      skipped++;
      continue;
    }

    // Skip BWW excerpt-only reviews (no URL) — they need special handling
    if (!review.url && review.bwwExcerpt) {
      continue; // BWW excerpt merge is handled by gatherReviewsForShow
    }

    if (!review.url) {
      skipped++;
      continue;
    }

    // Skip creating --unknown files when a named-critic file already exists for this outlet
    // (Titanique postmortem: amny--unknown.json, chicagotribune--unknown.json alongside named files)
    const criticName = review.criticName || '';
    const isUnknownCritic = !criticName || criticName.toLowerCase() === 'unknown';
    if (isUnknownCritic && review.outletId) {
      const showDir = path.join(REVIEW_TEXTS_DIR, showId);
      if (fs.existsSync(showDir)) {
        // outletId from the pipeline is already a canonical slug (e.g., "nyt-theater",
        // "new-york-times"). Use it directly — don't strip hyphens or we miss collisions.
        const outletSlug = normalizeOutlet(review.outletId);
        const namedFiles = fs.readdirSync(showDir).filter(f =>
          f.startsWith(outletSlug + '--') && !f.includes('--unknown') && f.endsWith('.json')
        );
        // Balusters postmortem CLASS 2 — allow multi-critic-per-outlet.
        // Only skip if the incoming URL matches an existing file's URL. Different URL =
        // almost certainly a different critic (Theatrely/andrew-martini interview on disk
        // shouldn't block Theatrely/joey-sims review at a distinct URL).
        // Ship-check P1 #6: use canonical normalizeUrl (handles http/https, www., query
        // tracking params, fragments). A UTM-tagged variant of the same URL should dedup.
        const incomingUrl = normalizeUrlCanonical(review.url || '');
        const hasExactUrlMatch = namedFiles.some(f => {
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
            const existingUrl = normalizeUrlCanonical(rec.url || '');
            return existingUrl && incomingUrl && existingUrl === incomingUrl;
          } catch { return false; }
        });
        if (hasExactUrlMatch) {
          console.log(`  [SKIP] ${outletSlug}--unknown: named-critic file with same URL already exists`);
          skipped++;
          continue;
        }
        if (namedFiles.length > 0) {
          console.log(`  [ALLOW] ${outletSlug}--unknown: ${namedFiles.length} existing named file(s) for outlet but URL is distinct — treating as new critic`);
        }
      }
    }

    if (DRY_RUN) {
      // BRO-8266: a dry run that skips createReviewFile's ingest gate reports
      // reviews it would in fact refuse (and hid that a 2012 page was being read).
      const _opShow = require('./lib/production-verifier').getShowData(showId);
      const _op = require('./lib/other-production-signal');
      const _sig = _opShow && _op.showMarket(_opShow)
        ? _op.otherProductionSignal(review, _opShow, { only: _op.INGEST_SIGNALS, minDateGapDays: _op.INGEST_DATE_GAP_DAYS })
        : null;
      if (_sig) {
        console.log(`  [DRY RUN] Would REJECT (other production, ${_sig.signal}: ${_sig.detail}): ${review.outletId || review.outlet} — ${review.url}`);
        skipped++;
        continue;
      }
      console.log(`  [DRY RUN] Would create: ${review.outletId || review.outlet} — ${review.url}`);
      created++;
      continue;
    }

    const result = createReviewFile(showId, review, { allowOffBroadway, allowWestEnd, allowOpera, allowRegional, fromPostOpening: true });
    if (result === true) {
      created++;
      knownUrls.add(review.url);
    } else if (shouldLogRejection(result)) {
      rejected++;
      // BRO-931 #1 follow-up (adversarial ship-check finding): this caller's
      // createReviewFile rejections only ever fed a blind `rejected++` total
      // with no per-reason breakdown — the exact "silent failure" pattern the
      // gather-reviews.js caller was fixed for, just a second, uncovered call
      // site of the same function. Routes through the same shared audit
      // trail rebuild-all-reviews.js and gather-reviews.js already use.
      logExclusion({
        script: 'opening-night-poller',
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
    } else {
      skipped++; // Already exists
    }
  }

  return { created, skipped, rejected };
}

/**
 * Main poll cycle
 */
async function pollCycle() {
  if (!SHOW_ID) {
    console.error('Usage: node scripts/opening-night-poller.js --show=SHOW_ID');
    process.exit(1);
  }

  // BRO-4786: the opening-night lane holds this show's night lease; the poller must not write it.
  const leaseGuard = require('./lib/opening-night-lane/lease-guard');
  const leased = leaseGuard.leaseSkipReason(SHOW_ID);
  if (leased) {
    console.log(`Opening-night lease: ${leaseGuard.describe(leased)}. Poller skipping.`);
    return;
  }

  console.log('╔══════════════════════════════════════════════╗');
  console.log('║     Opening Night Review Poller              ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log(`Show: ${SHOW_ID}`);
  console.log(`Time: ${new Date().toISOString()}`);
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);

  // Load show data
  const show = loadShowData(SHOW_ID);
  if (!show) {
    console.error(`Show not found: ${SHOW_ID}`);
    process.exit(1);
  }

  // BRO-9337: a stale-ahead openingDate must not hide an opening whose BWW Review Roundup is already out.
  // In-memory only (shows.json is corrected by update-show-status); the windows below then see the real date.
  {
    const { openingDateCorrectionFromRoundup } = require('./lib/opening-signal');
    const early = openingDateCorrectionFromRoundup(show, (d) => Date.parse(d) <= Date.now());
    if (early) {
      console.log(`  EARLY OPENING: BWW Review Roundup ${early.roundupDate} precedes stored openingDate ${show.openingDate}; polling as opened ${early.date}`);
      show.openingDate = early.date;
      if (show.status === 'previews' || show.status === 'upcoming') show.status = 'open';
    }
  }

  const restoreSpend = beginPressNightSpend(show);
  try {
    return await pollShow(show);
  } finally {
    restoreSpend();
  }
}

async function pollShow(show) {
  _tbDirectState = null; // BRO-8920: per-show back-off state never carries over from a previous show in this process
  const market = isLondonMarket(show.category) ? 'west-end' : (show.category === 'regional' ? 'regional' : 'broadway');
  const isOffBroadway = show.category === 'off-broadway';
  const isWestEnd = isLondonMarket(show.category);
  // Regional Broadway/West-End feeder tryouts (RSC Stratford, A.R.T., etc) —
  // isNotBroadway() rejects "world premiere" language unless allowRegional is
  // set, and a regional tryout's own roundup coverage says exactly that. Both
  // createReviewFile() call sites below must carry this or every regional
  // show's reviews silently vanish as "non-Broadway" (found investigating
  // card #1405 — Game of Thrones: The Mad King discovered the BWW roundup,
  // paired 8 thumbs, then wrote zero review files).
  const isRegional = show.category === 'regional';
  console.log(`Title: ${show.title}`);
  console.log(`Market: ${market}`);

  // Check collection independently of new discoveries and scored readiness.
  warnStalledReviewStubs(show, path.join(REVIEW_TEXTS_DIR, SHOW_ID));

  // Balusters postmortem CLASS 7 — backoff guard. Skip cycle if still in cooldown,
  // unless we're in the opening window (#1314: [openingDate-1d, openingDate+3d]),
  // which always runs regardless of backoff.
  // FORCE_SERP also bypasses the gate for manual dispatches that explicitly want to retry.
  const backoff = loadBackoffState(SHOW_ID);
  let nextSerpOutletOffset = backoff.serpOutletOffset || 0;
  if (!FORCE_SERP && !isInAggressiveWindow(show) && backoff.nextRunAfter && Date.now() < backoff.nextRunAfter) {
    const waitMinutes = Math.ceil((backoff.nextRunAfter - Date.now()) / 60000);
    console.log(`\n[BACKOFF] Skipping poll — ${backoff.consecutiveNoOp} consecutive no-op runs; next run in ${waitMinutes}m. Pass --force-serp to bypass.`);
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `backoff_skipped=true\nbackoff_wait_minutes=${waitMinutes}\n`);
    }
    process.exit(0);
  }

  // Pre-wipe: mark preview-period stubs as placeholders before discovery runs.
  // Any unscored file modified >2h before opening is almost certainly contamination
  // (preview-period SERP/aggregator). Marking them lets mergeReviews replace wholesale.
  if (show.openingDate) {
    const wiped = preWipePreOpeningFiles(SHOW_ID, show.openingDate);
    if (wiped > 0) console.log(`  Pre-wipe: ${wiped} preview-period files marked as placeholders`);
  }

  // Pre-poll state
  const knownUrls = getKnownUrls(SHOW_ID, { show, market });
  const preStatus = checkReadiness(SHOW_ID, market);
  console.log(`\nPre-poll: ${preStatus.total} scored reviews (T1:${preStatus.t1} T2:${preStatus.t2} hi-conf:${preStatus.highConfidence})`);
  if (preStatus.ready) {
    console.log('Show is ALREADY broadcast-ready!');
  }

  // ── Layers 1+2+3: Parallel Discovery ──
  // Aggregators, RSS, and SSR site-search run simultaneously.
  // JS-rendered site-search (ScrapingBee cost) runs after, with missing-outlet filter,
  // to avoid burning SB credits on outlets already found by aggregators/RSS.
  if (SKIP_SITE_SEARCH) console.log('\n[Layer 3] Site Search... SKIPPED (--skip-site-search)');
  if (SKIP_OMC) console.log('\n[Layer 2b] 1 Minute Critic RSS... SKIPPED (--skip-omc)');

  // SSR outlets are free (plain HTTP) — run unconditionally in parallel.
  // JS-rendered outlets cost SB credits — run only for still-missing outlets after parallel phase.
  // applies() gate: opera outlets only fire when show.type === 'opera'. Without this,
  // bachtrack/parterre/operawire/nycr/cva would fire on every Broadway show, burning
  // ~5 extra HTTP calls per poll cycle across 700+ Broadway shows.
  const ssrSiteSearchIds = !SKIP_SITE_SEARCH
    ? selectApplicableSiteSearchOutlets(market, show, new Set(), false)
    : [];

  // BRO-7162 F06: persist each layer the moment it settles. Promise.allSettled is a barrier, so one
  // slow layer (aggregators can run for minutes) used to hold every other layer's finds in memory
  // until the 600s kill discarded them. processDiscoveredReviews dedupes through knownUrls, so
  // incremental calls are idempotent and the later pre-SERP pass only sees what is still new.
  const processOpts = { allowOffBroadway: isOffBroadway, allowWestEnd: isWestEnd, allowOpera: show.type === 'opera', allowRegional: isRegional };
  const layerTotals = { created: 0, skipped: 0, rejected: 0 };
  // Review objects already handled at settle; the pre-SERP pass skips them so a rejected or already-existing
  // result is not written, counted or logged a second time (rejections never enter knownUrls).
  const settledReviews = new WeakSet();
  const persistLayerOnSettle = (label, promise) => promise.then((results) => {
    if (Array.isArray(results) && results.length > 0) {
      try {
        const r = processDiscoveredReviews(SHOW_ID, results, knownUrls, processOpts);
        for (const item of results) if (item && typeof item === 'object') settledReviews.add(item);
        layerTotals.created += r.created; layerTotals.skipped += r.skipped; layerTotals.rejected += r.rejected;
        console.log(`  [${label}] persisted on completion: ${r.created} created, ${r.skipped} skipped, ${r.rejected} rejected`);
      } catch (e) {
        // Keep the layer's results so the pre-SERP pass still gets them (and fails loudly there if it must).
        console.error(`  [${label}] persist-on-completion failed (${e.message}); results kept for the pre-SERP pass`);
      }
    }
    return results;
  });

  const [aggSettled, rssSettled, ssrSettled, omcSettled, googleNewsSettled] = await Promise.allSettled([
    persistLayerOnSettle('Layer 1', runAggregators(show)),
    persistLayerOnSettle('Layer 2', runRSSFeeds(show.title, knownUrls, show.openingDate || null, market)),
    persistLayerOnSettle('Layer 3 SSR', ssrSiteSearchIds.length > 0
      ? runSiteSearch(show.title, ssrSiteSearchIds, knownUrls, market, show.openingDate || null, show)
      : Promise.resolve([])),
    persistLayerOnSettle('Layer 2b', SKIP_OMC ? Promise.resolve([]) : runOMC(SHOW_ID, show, market)),
    persistLayerOnSettle('google-news-rss', discoverGoogleNewsReviews(show, { knownUrls, verbose: true })),
  ]);
  const aggResults = aggSettled.status === 'fulfilled' ? aggSettled.value : (console.log(`  [Layer 1] ERROR: ${aggSettled.reason?.message}`), []);
  const rssResults = rssSettled.status === 'fulfilled' ? rssSettled.value : (console.log(`  [Layer 2] ERROR: ${rssSettled.reason?.message}`), []);
  const ssrSiteSearchResults = ssrSettled.status === 'fulfilled' ? ssrSettled.value : (console.log(`  [Layer 3 SSR] ERROR: ${ssrSettled.reason?.message}`), []);
  const omcResults = omcSettled.status === 'fulfilled' ? omcSettled.value : (console.log(`  [Layer 2b] ERROR: ${omcSettled.reason?.message}`), []);
  const googleNewsResults = googleNewsSettled.status === 'fulfilled' ? googleNewsSettled.value : (console.log(`  [google-news-rss] ERROR: ${googleNewsSettled.reason?.message}`), []);

  // JS-rendered site-search: only for outlets still missing after parallel phase.
  // Prevents burning SB credits on outlets aggregators/RSS already found.
  // BRO-2941: also suppresses outlets that have been attempted-and-missing
  // DEFAULT_GIVEUP_THRESHOLD ticks in a row for THIS show — a market-agnostic
  // outlet (vulture, THR, deadline, timeout, ew; telegraph-search is disabled, BRO-6898) that will
  // never cover a given show (e.g. THR on an Off-Broadway transfer) would
  // otherwise re-render at 5 SB credits (ew: 1 Scrapingdog credit first, BRO-6908) on every single poll tick forever.
  //
  // Two carve-outs (ship-check/Codex review) keep this from misfiring:
  //   - Aggressive opening window: misses still ACCUMULATE (so suppression can
  //     kick in promptly once the window ends), but the SKIP filter itself is
  //     bypassed — same rationale as the show-level backoff carve-out above,
  //     T2/T3 reviews routinely land on day 2-3 of the window and a give-up
  //     mid-window would drop exactly the outlets this window exists to catch.
  //   - No SCRAPINGBEE_API_KEY: searchOutletSites sets skipJs and never
  //     actually renders anything, so "not found" isn't evidence of anything —
  //     counting it would exhaust every outlet's budget with zero real attempts.
  let jsSiteSearchResults = [];
  let jsOutletMisses = { ...(backoff.jsOutletMisses || {}) };
  if (!SKIP_SITE_SEARCH) {
    const foundAfterParallel = getFoundOutletIds(SHOW_ID, { show, market });
    addClaimedOutletIds(foundAfterParallel, [...aggResults, ...rssResults, ...ssrSiteSearchResults, ...omcResults, ...googleNewsResults], getFlaggedOnlyOutletIds(SHOW_ID, { show, market }));
    // A find via ANY channel clears stale misses — otherwise an outlet found
    // here, later rejected as wrongProduction/not-a-review and reopened by
    // getFoundOutletIds, would inherit a give-up count from before it was ever
    // actually found and get re-suppressed with no fresh attempts.
    for (const id of foundAfterParallel) delete jsOutletMisses[id];

    const allJsIds = selectApplicableSiteSearchOutlets(market, show, foundAfterParallel, true)
      .filter(id => SITE_SEARCH_ENDPOINTS[id].requiresJs);
    const inOpeningWindow = isInOpeningWindow(show);
    const givenUpIds = allJsIds.filter(id => {
      const ep = SITE_SEARCH_ENDPOINTS[id];
      const effectiveId = (ep.outletIdOverride || id).toLowerCase();
      return isOutletGivenUp(jsOutletMisses, effectiveId);
    });
    const skipGivenUp = !FORCE_SERP && !inOpeningWindow;
    const missingJsIds = skipGivenUp ? allJsIds.filter(id => !givenUpIds.includes(id)) : allJsIds;
    if (skipGivenUp && givenUpIds.length > 0) {
      console.log(`  [JS outlet give-up] skipping ${givenUpIds.length} outlet(s) with ${DEFAULT_GIVEUP_THRESHOLD}+ consecutive misses: ${givenUpIds.join(', ')} (pass --force-serp to retry)`);
    } else if (!skipGivenUp && givenUpIds.length > 0) {
      console.log(`  [JS outlet give-up] ${givenUpIds.length} outlet(s) past the miss threshold but still attempted (${FORCE_SERP ? '--force-serp' : 'inside opening window'}): ${givenUpIds.join(', ')}`);
    }
    if (missingJsIds.length > 0) {
      const jsOutcomes = {};
      jsSiteSearchResults = await runSiteSearch(show.title, missingJsIds, knownUrls, market, show.openingDate || null, show, jsOutcomes);
      if (process.env.SCRAPINGBEE_API_KEY) {
        const foundEffectiveIds = new Set(jsSiteSearchResults.filter(r => r.outletId).map(r => r.outletId.toLowerCase()));
        // BRO-7162 F04: only searches that completed count toward give-up; errors/timeouts are skipped.
        const attemptedEffectiveIds = countableMissIds(missingJsIds, jsOutcomes, id => (SITE_SEARCH_ENDPOINTS[id].outletIdOverride || id).toLowerCase());
        jsOutletMisses = updateOutletMisses(jsOutletMisses, attemptedEffectiveIds, foundEffectiveIds);
      }
    }
  }

  const siteSearchResults = [...ssrSiteSearchResults, ...jsSiteSearchResults];

  // ── Layer 4: SERP — gated by (a) 3h since opening AND (b) market+time cadence ──
  // (a) SERP indexes major outlets ~3h after publication (measured: Giant/Proof opening nights).
  //     Skip entirely until 3h after openingDate — calls before then return nothing.
  // (b) Beyond the 3h gate, market/time cadence (pollMode + shouldRunSerpForMode) decides.
  //     Aggressive window (BW 0-14h, WE 12-30h): run every cron fire.
  //     Outside aggressive: gate to morning-cron slot, with day-cadence thinning further
  //     for older shows (days 15-60 every 3d, 61-90 weekly, 90+ skip).
  //     Keeps layers 1-3 (aggregators/RSS/SSR) running; only expensive SERP is thinned.
  const SERP_MIN_HOURS_AFTER_OPENING = 3;
  const _mode = pollMode(show);
  console.log(`  Poll mode: ${_mode}`);

  function shouldRunSerp() {
    if (!show.openingDate) return true; // No opening date — can't gate, run normally
    const hoursSinceOpening = (Date.now() - new Date(show.openingDate).getTime()) / 3600000;
    if (hoursSinceOpening < SERP_MIN_HOURS_AFTER_OPENING) {
      console.log(`\n[Layer 4] SERP Backup... SKIPPED (${hoursSinceOpening.toFixed(1)}h since opening, gate is ${SERP_MIN_HOURS_AFTER_OPENING}h)`);
      return false;
    }
    if (!FORCE_SERP && !shouldRunSerpForMode(_mode, show)) {
      const cronHour = new Date().getUTCHours();
      console.log(`\n[Layer 4] SERP Backup... SKIPPED (mode=${_mode}, UTC hour=${cronHour} — not a SERP slot for this cadence; pass --force-serp to bypass)`);
      return false;
    }
    if (FORCE_SERP && !shouldRunSerpForMode(_mode, show)) {
      console.log(`  --force-serp: bypassing cadence gate (mode=${_mode})`);
    }
    return true;
  }

  // WE opening-night SERP burst (ON by default, hard-capped). Corrected diagnosis
  // (data/audit/we-serp-diagnosis-corrected.md): the orchestrator forces --skip-serp on
  // iterations 1-8, and those runs are usually cancelled before the deferred SERP (iter
  // 9-10) ever runs — so aggressive-window WE shows get no SERP at all. We override
  // --skip-serp for those shows, bounded by the daily-global + per-show ceilings in
  // scripts/lib/serp-burst-caps.js (the per-cycle SERP_BUDGET still bounds outlet fan-out).
  // Disabled only via the DISABLE_WE_SERP_BURST kill-switch.
  // Broadway (BRO-4272): the same override on an hourly spacing, with its
  // own caps + ledger bucket + DISABLE_BW_SERP_BURST kill switch. School Girls 2026 got no
  // SERP at all on opening night, so the curated T3 list (stageandcinema) never ran.
  const _burstCat = show.category || show.market || '';
  const _isBwBurst = DEFAULT_BW_SERP_BURST_CONFIG.markets.includes(_burstCat);
  const _burstEnabled = _isBwBurst ? ENABLE_BW_SERP_BURST : ENABLE_WE_SERP_BURST;
  const _burstConfig = _isBwBurst ? DEFAULT_BW_SERP_BURST_CONFIG : DEFAULT_SERP_BURST_CONFIG;
  let serpBurstActive = false;
  if (SKIP_SERP && _burstEnabled) {
    const hoursSinceOpening = show.openingDate
      ? (Date.now() - new Date(show.openingDate).getTime()) / 3600000
      : null;
    const ledger = loadSerpBurstLedger();
    const counts = _isBwBurst ? ledger.bw : ledger;
    const lastAt = ledger.lastBurstAt[SHOW_ID] ? Date.parse(ledger.lastBurstAt[SHOW_ID]) : NaN;
    const decision = checkSerpBurstAllowed({
      flagEnabled: true,
      show,
      mode: _mode,
      hoursSinceOpening,
      burstsToday: counts.globalBursts,
      burstsForShowToday: counts.perShow[SHOW_ID] || 0,
      minutesSinceLastBurstForShow: Number.isFinite(lastAt) ? (Date.now() - lastAt) / 60000 : null,
      // Stored state, not this cycle's results: late cycles that find nothing new are
      // exactly when the stragglers publish.
      firstReviewsLanded: getFoundOutletIds(SHOW_ID, { show, market }).size > 0,
      config: _burstConfig,
    });
    if (decision.allowed) {
      serpBurstActive = true;
      console.log(
        `\n[Layer 4] SERP BURST: overriding --skip-serp for aggressive-window ${_isBwBurst ? 'Broadway' : 'WE'} show ` +
        `(${counts.perShow[SHOW_ID] || 0}/${_burstConfig.perShowCap} this show, ` +
        `${counts.globalBursts}/${_burstConfig.dailyGlobalCap} used today)`
      );
    } else {
      console.log(`\n[Layer 4] SERP burst not allowed (${decision.reason}) — honoring --skip-serp`);
    }
  }

  // Press-night slot (BRO-6801): off-Broadway / off-West-End shows get no aggressive window, so
  // the orchestrator's iteration 1-8 --skip-serp left them with no SERP until iteration 9+, which
  // runs are usually cancelled before. Inside isPressWindowSerpSlot's hours, override --skip-serp
  // under its own 'pw' caps (serp-burst-caps.js PRESS_WINDOW_SERP_BURST_CONFIG). Kill switch:
  // DISABLE_OB_PRESS_WINDOW_SERP=true.
  let pressWindowBurstActive = false;
  if (SKIP_SERP && !serpBurstActive && PRESS_WINDOW_SERP_BURST_CONFIG.markets.includes(_burstCat)) {
    const _pwLedger = loadSerpBurstLedger();
    const _pwSessions = (loadSerpSessionLedger().perShow || {})[SHOW_ID] || 0;
    const _pwSlot = isPressWindowSerpSlot(show, new Date(), process.env, _pwSessions);
    if (_pwSlot) {
      const hoursSinceOpening = show.openingDate
        ? (Date.now() - new Date(show.openingDate).getTime()) / 3600000
        : null;
      const _pwLast = _pwLedger.lastBurstAt[SHOW_ID] ? Date.parse(_pwLedger.lastBurstAt[SHOW_ID]) : NaN;
      const _pwDecision = checkSerpBurstAllowed({
        flagEnabled: true,
        show,
        mode: 'aggressive', // the slot predicate above already decided "now is the window"
        hoursSinceOpening,
        burstsToday: _pwLedger.pw.globalBursts,
        burstsForShowToday: _pwLedger.pw.perShow[SHOW_ID] || 0,
        minutesSinceLastBurstForShow: Number.isFinite(_pwLast) ? (Date.now() - _pwLast) / 60000 : null,
        firstReviewsLanded: false,
        config: PRESS_WINDOW_SERP_BURST_CONFIG,
      });
      if (_pwDecision.allowed) {
        pressWindowBurstActive = true;
        serpBurstActive = true;
        console.log(
          `\n[Layer 4] SERP PRESS-WINDOW: overriding --skip-serp for ${_burstCat} show ` +
          `(${_pwLedger.pw.perShow[SHOW_ID] || 0}/${PRESS_WINDOW_SERP_BURST_CONFIG.perShowCap} this show, ` +
          `${_pwLedger.pw.globalBursts}/${PRESS_WINDOW_SERP_BURST_CONFIG.dailyGlobalCap} used today)`
        );
      } else {
        console.log(`\n[Layer 4] SERP press-window slot open but not allowed (${_pwDecision.reason}) — honoring --skip-serp`);
      }
    }
  }

  // ── Process layers 1-3 before SERP (BRO-5674) ──
  // The workflow kills this process at 600s, and one SERP outlet can run for
  // minutes on provider timeouts. Write what we already found first so a kill
  // during SERP can no longer discard it (Other Desert Cities 2026 lost 36).
  const preSerpDiscovered = [...aggResults, ...rssResults, ...siteSearchResults, ...omcResults, ...googleNewsResults]
    .filter(r => !(r && typeof r === 'object' && settledReviews.has(r)));
  console.log(`\n━━━ Processing ${preSerpDiscovered.length} discovered reviews (before SERP) ━━━`);
  const preSerpPass = processDiscoveredReviews(SHOW_ID, preSerpDiscovered, knownUrls, processOpts);
  // Layers 1-3 were already persisted as they settled; fold those counts in so the summary stays whole.
  const preSerp = {
    created: layerTotals.created + preSerpPass.created,
    skipped: layerTotals.skipped + preSerpPass.skipped,
    rejected: layerTotals.rejected + preSerpPass.rejected,
  };

  let serpResults = [];
  if ((!SKIP_SERP && shouldRunSerp()) || serpBurstActive) {
    const foundOutletIds = getFoundOutletIds(SHOW_ID, { show, market });
    addClaimedOutletIds(foundOutletIds, [...aggResults, ...rssResults, ...siteSearchResults, ...omcResults, ...googleNewsResults], getFlaggedOnlyOutletIds(SHOW_ID, { show, market }));
    // Sort T1 before T2 so the 30-call SERP budget goes to highest-value outlets first
    let missingOutlets = getMissingT1T2Outlets(SHOW_ID, market, show)
      .filter(o => !foundOutletIds.has(o.id.toLowerCase()))
      .sort((a, b) => (a.tier || 3) - (b.tier || 3));
    // Broadway T3 SERP: ~11 historically high-activity Broadway T3 outlets
    // Curated by 2024-26 review count (covers ~85% of T3 volume vs 800+ total).
    // Same 3h SERP gate as T1/T2 — Broadway T3 outlets DO publish opening night.
    // Cost: T3 sorted last, capped by 30/cycle budget. Once found, getFoundOutletIds
    // excludes them next cycle → natural decay.
    // NOTE: 'one-minute-critic' removed 2026-09-29 — Layer 2b (runOMC) now covers
    // it via free RSS on every cycle for all US markets, so a paid SERP retry
    // would duplicate discovery work with no additional coverage.
    if (market === 'broadway') {
      const BROADWAY_T3_SERP_OUTLETS = [
        'theater-scene', 'theater-life', 'culturesauce', 'front-row-center',
        'pages-on-stages', 'theatre-reviews-limited',
        'cititour', 'digital-journal', 'stageandcinema', 'frontmezzjunkies',
        'exeunt-magazine', 'cote-notices',
      ];
      const reg = JSON.parse(fs.readFileSync(OUTLET_REGISTRY_PATH, 'utf8'));
      const allOutlets = reg.outlets || reg;
      let added = 0;
      for (const t3Id of BROADWAY_T3_SERP_OUTLETS) {
        if (foundOutletIds.has(t3Id.toLowerCase())) continue;
        const outlet = allOutlets[t3Id];
        if (outlet) {
          missingOutlets.push({ id: t3Id, name: outlet.displayName || t3Id, tier: outlet.tier || 3, domain: outlet.domain });
          added++;
        }
      }
      if (added > 0) console.log(`  [Broadway T3 SERP: queued ${added} high-activity outlets]`);
      missingOutlets.sort((a, b) => (a.tier || 3) - (b.tier || 3));
    }

    if (isLondonMarket(market)) {
      const reg = JSON.parse(fs.readFileSync(OUTLET_REGISTRY_PATH, 'utf8'));
      const allOutlets = reg.outlets || reg;
      const queuedIds = new Set([...foundOutletIds, ...missingOutlets.map(o => o.id.toLowerCase())]);
      missingOutlets.push(...getLondonSupplementalOutlets(reg, queuedIds, show));
      // Keep UK outlets ahead of dual-market US outlets under the SERP cap.
      const isUK = o => ['london', 'uk'].includes(allOutlets[o.id]?.region);
      missingOutlets = [...missingOutlets.filter(isUK), ...missingOutlets.filter(o => !isUK(o))];
      // A fringe show may never get national coverage. Rotate across polls
      // so the same missing nationals cannot consume every 12-call budget.
      if (show.category === 'off-west-end') {
        missingOutlets = rotateMissingOutlets(missingOutlets, nextSerpOutletOffset);
      }
    }
    // BRO-7171 Stage 4: a url-less stub (review known only from an aggregator
    // quote) counts as found above, so SERP never looked for its link. Queue
    // those outlets first; a hit is attached to the stub after the SERP call.
    const urllessSlots = urllessStubSlots(path.join(REVIEW_TEXTS_DIR, SHOW_ID), {
      inWindow: isInDiscoveryUnblockWindow(show),
      isReviewTextFile,
    });
    if (urllessSlots.size > 0) {
      const reg = JSON.parse(fs.readFileSync(OUTLET_REGISTRY_PATH, 'utf8'));
      const allOutlets = reg.outlets || reg;
      const queued = new Set(missingOutlets.map((o) => o.id.toLowerCase()));
      const stubAll = [...urllessSlots.keys()].filter((id) => !queued.has(id) && allOutlets[id]);
      // At most URLLESS_STUB_SERP_PER_CYCLE per cycle, rotating hourly, so stubs
      // never crowd the outlets that are really missing out of the 12-call budget.
      const stubOutlets = pickStubOutletsForCycle(stubAll, URLLESS_STUB_SERP_PER_CYCLE, Math.floor(Date.now() / 3600000))
        .map((id) => ({ id, name: allOutlets[id].displayName || id, tier: allOutlets[id].tier || 3, domain: allOutlets[id].domain }));
      missingOutlets = [...missingOutlets, ...stubOutlets];
      console.log(`  [url-less stubs: ${urllessSlots.size} in window, ${stubOutlets.length}/${stubAll.length} queued for SERP this cycle]`);
    }
    if (missingOutlets.length > 0) {
      // Daily SERP-SESSION cap (Sprint 1, scripts/lib/serp-session-cap.js). A hard per-show +
      // daily-global ceiling on SERP-running cycles, consulted for ALL SERP runs (burst or
      // normal) right before the network fan-out. Strict no-op at today's ~2 cycles/opening
      // (perShowCap 30, dailyGlobalCap 60); the real safety net once the Sprint-2 orchestrator
      // deferral removal makes the poller the sole owner of "when to run SERP". Increment only
      // when SERP actually runs (missing outlets exist AND not capped), so a capped or no-op
      // cycle never consumes the budget and starves another opening.
      const sessionLedger = loadSerpSessionLedger();
      const sessionDecision = checkSerpSessionAllowed({
        perShowToday: sessionLedger.perShow[SHOW_ID] || 0,
        globalToday: sessionLedger.globalSessions,
      });
      if (!sessionDecision.allowed) {
        console.log(
          `\n[Layer 4] SERP Backup... SKIPPED (daily SERP-session cap reached: ` +
          `${sessionDecision.reason} ${sessionDecision.used}/${sessionDecision.limit})`
        );
        // Leave serpResults = [] and fall through; layers 1-3 results still process below.
      } else {
      incrementSerpSessionLedger(SHOW_ID);
      console.log(
        `  [SERP session ${(sessionLedger.perShow[SHOW_ID] || 0) + 1}/${DEFAULT_SERP_SESSION_CONFIG.perShowCap} this show, ` +
        `${sessionLedger.globalSessions + 1}/${DEFAULT_SERP_SESSION_CONFIG.dailyGlobalCap} today]`
      );
      // Count the burst against the daily ledger only when SERP actually runs (missing
      // outlets exist) — a no-op cycle where everything is already found must not consume
      // the daily/per-show cap and starve another opening.
      if (pressWindowBurstActive) {
        // OB/OWE press-window bucket: own caps, no WE tripwire.
        incrementSerpBurstLedger(SHOW_ID, new Date(), { bucket: 'pw' });
      } else if (serpBurstActive && _isBwBurst) {
        // Broadway bucket: own caps, no WE tripwire (its threshold is sized for WE).
        incrementSerpBurstLedger(SHOW_ID, new Date(), { bucket: 'bw' });
      } else if (serpBurstActive) {
        const updated = incrementSerpBurstLedger(SHOW_ID);
        // Automated tripwire: if daily bursts get unusually high, fire ONE real owner
        // notification per UTC day — no human log-watching required. The hard daily cap
        // still auto-stops further bursts regardless. tripwireAlerted (persisted in the
        // ledger) dedupes so we don't call routeAlert() every cycle.
        // Routed through owner-alert-router (BRO-1699 migration): this used to call
        // sendAlert(email:true) directly, bypassing the ACTION-only policy and the
        // alert ledger's dedup — one of the two direct-bypass senders this card exists
        // to close. conditionKey is static (not per-show) because the tripwire is a
        // global daily-cascade signal, matching the local tripwireAlerted gate above.
        // BRO-5490 (owner chose option A, 2026-10-16): the tripwire routes to the
        // morning digest (disposition 'digest'), not an owner email; the hard
        // daily cap stops the runaway on its own. opening-night-poller.yml
        // commits alert-digest-queue.json so the line survives the runner.
        // cooldownHours is intentionally short (1h, not the router's 7-day
        // default): the LOCAL tripwireAlerted flag above is the real once-per-day
        // dedup (it resets at the UTC-day boundary with the rest of the SERP
        // burst ledger). A 24h router cooldown would silence a genuine NEXT-day
        // tripwire that lands soon after a late-UTC-day one — 1h only guards
        // against a duplicate routeAlert() call within the same brief window.
        // Extracted to scripts/lib/serp-burst-tripwire.js (BRO-2438 finding 2):
        // write-after-notify — tripwireAlerted persists only once routeAlert
        // actually delivers, so a failed sendAlert() (missing RESEND_API_KEY,
        // Resend 5xx) leaves the ledger untouched and the next cycle retries.
        await maybeAlertSerpBurstTripwire({
          ledger: updated,
          config: DEFAULT_SERP_BURST_CONFIG,
          routeAlert,
          writeSerpBurstLedger,
        });
      }
      // Broadway: ~70 T1/T2 outlets read as missing against a 12-call budget, so a plain
      // tier sort re-searches the same first 12 every pass and never reaches the T3 list
      // (BRO-4272). Rotate by the passes already run today and keep 3 slots for T3.
      if (market === 'broadway') {
        missingOutlets = planSerpOutlets(missingOutlets, {
          budget: SERP_BUDGET,
          lowTierReserve: 3,
          rotation: sessionLedger.perShow[SHOW_ID] || 0,
        });
      }
      const serpStats = {};
      serpResults = await runSERPBackup(show, missingOutlets, knownUrls, serpStats);
      if (DRY_RUN && urllessSlots.size > 0 && serpResults.length > 0) {
        console.log('  [url-less stub] dry run: links not attached');
      } else if (urllessSlots.size > 0 && serpResults.length > 0) {
        const att = attachSerpUrlsToStubs(serpResults, urllessSlots, (fp, u) => updateFileUrlWithInvariant(
          fp, u, { urlSource: 'opening-night-poller-serp', urlUpdatedAt: new Date().toISOString() }, { stampOnNoop: true }));
        serpResults = att.remaining;
        for (const a of att.attached) console.log(`  [url-less stub] link attached: ${path.basename(a.filePath)} <- ${a.url}`);
        for (const r of att.refused) console.log(`  [url-less stub] link refused by the url invariant: ${path.basename(r.filePath)} <- ${r.url}`);
      }
      if (show.category === 'off-west-end') {
        nextSerpOutletOffset = advanceSerpOutletOffset(nextSerpOutletOffset, serpStats.consumed, missingOutlets.length);
      }
      } // end: daily SERP-session cap allowed
    } else {
      console.log('\n[Layer 4] SERP Backup... all T1/T2 outlets found');
    }
  } else if (!SKIP_SERP) {
    // shouldRunSerp() already logged the skip reason
  } else if (!ENABLE_WE_SERP_BURST) {
    console.log('\n[Layer 4] SERP Backup... SKIPPED (--skip-serp)');
  }
  // else: ENABLE_WE_SERP_BURST on but burst disallowed — the "burst not allowed" line above already logged it

  // ── Process SERP results (layers 1-3 were processed before SERP) ──
  const allDiscovered = [...preSerpDiscovered, ...serpResults];
  console.log(`\n━━━ Processing ${serpResults.length} SERP-discovered reviews ━━━`);
  const postSerp = processDiscoveredReviews(SHOW_ID, serpResults, knownUrls, processOpts);
  const created = preSerp.created + postSerp.created;
  const skipped = preSerp.skipped + postSerp.skipped;
  const rejected = preSerp.rejected + postSerp.rejected;

  // ── Aggregator thumb enrichment pass ──
  // When reviews arrive via non-aggregator paths (RSS, SERP, outlet-domain-supplement),
  // dtliThumb / bwwThumb never get populated. This pass re-fetches the aggregator
  // pages and merges thumbs onto already-ingested review files. Best-effort, non-fatal.
  // Card: 34c637c5-416f-8147-b7de-dcc260d0a151
  if (!isWestEnd) {
    try {
      const { enrichDtliThumbsForShow } = require('./enrich-dtli-thumbs');
      console.log('\n[Enrichment] DTLI thumbs...');
      await enrichDtliThumbsForShow(SHOW_ID, { verbose: false });
    } catch (e) {
      console.log(`  [DTLI enrichment] non-fatal: ${e.message}`);
    }
  }
  const bwwUrlFromPoll = (aggResults && aggResults._aggregatorUrls && aggResults._aggregatorUrls.bwwRoundupUrl)
    || BWW_ROUNDUP_URL_CLI
    || show.bwwRoundupUrl
    || null;
  if (!isOffBroadway && bwwUrlFromPoll) {
    try {
      const { enrichBwwThumbsForShow } = require('./enrich-bww-thumbs');
      console.log('\n[Enrichment] BWW RR thumbs...');
      await enrichBwwThumbsForShow(SHOW_ID, { url: bwwUrlFromPoll });
    } catch (e) {
      console.log(`  [BWW enrichment] non-fatal: ${e.message}`);
    }
  }

  // ── Post-poll status ──
  const postStatus = checkReadiness(SHOW_ID, market);
  const newReviews = postStatus.total - preStatus.total;

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  POLL CYCLE RESULTS');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Discovered: ${allDiscovered.length} (agg:${aggResults.length} rss:${rssResults.length} site:${siteSearchResults.length} serp:${serpResults.length} omc:${omcResults.length} google-news-rss:${googleNewsResults.length}) [parallel: layers 1-3+2b]`);
  console.log(`  Files created: ${created} | Skipped: ${skipped} | Rejected: ${rejected}`);
  console.log(`  Scored reviews: ${preStatus.total} → ${postStatus.total} (+${newReviews})`);
  console.log(`  T1: ${postStatus.t1} | T2: ${postStatus.t2} | Hi-conf: ${postStatus.highConfidence}`);

  if (postStatus.ready) {
    console.log('  Status: BROADCAST READY ✅');
  } else {
    console.log(`  Status: NOT READY — ${postStatus.reasons.join(', ')}`);
  }
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  // Zero-review alert: warn if show has been open >24h with very few reviews
  if (show.openingDate) {
    const hoursSinceOpening = (Date.now() - new Date(show.openingDate).getTime()) / 3600000;
    if (hoursSinceOpening > 24 && postStatus.total < 3) {
      const msg = `⚠️ LOW COVERAGE: ${show.title} opened ${Math.round(hoursSinceOpening)}h ago but only has ${postStatus.total} scored reviews. Expected 8+ by now.`;
      console.log(`\n${msg}`);
      // Emit as GitHub Actions warning annotation
      if (process.env.GITHUB_ACTIONS) {
        console.log(`::warning::${msg}`);
      }
    }
  }

  // Balusters postmortem CLASS 7 — update backoff state.
  // New reviews reset the counter; no-ops increment and schedule next run.
  try {
    const nextBackoff = {
      consecutiveNoOp: created > 0 ? 0 : (backoff.consecutiveNoOp || 0) + 1,
      lastNewReviewAt: created > 0 ? new Date().toISOString() : backoff.lastNewReviewAt || null,
      lastRunAt: new Date().toISOString(),
      nextRunAfter: 0,
      jsOutletMisses,
      ...((_tbDirectState || backoff.tbDirect) ? { tbDirect: _tbDirectState || backoff.tbDirect } : {}),
      ...(show.category === 'off-west-end' ? { serpOutletOffset: nextSerpOutletOffset } : {}),
    };
    // BRO-5861: outside the opening window, also wait at least 6h between full polls.
    nextBackoff.nextRunAfter = Date.now() + nextPollDelayMs(computeNextBackoffDelayMs(nextBackoff.consecutiveNoOp), show);
    saveBackoffState(SHOW_ID, nextBackoff);
    if (nextBackoff.nextRunAfter > Date.now()) {
      console.log(`  [BACKOFF] ${nextBackoff.consecutiveNoOp} consecutive no-ops — next full poll after ${new Date(nextBackoff.nextRunAfter).toISOString()}`);
    }
  } catch (e) {
    console.log(`  [BACKOFF] state update failed (non-fatal): ${e.message}`);
  }

  // Balusters postmortem CLASS 4 — Guardian per-show redispatch.
  // If any discovered file is a Guardian URL and the existing guardian review file
  // lacks an originalScore, emit GitHub Actions output so the workflow can dispatch
  // fetch-guardian-reviews.yml for THIS show (normal cron may have already fired).
  let guardianNeedsRedispatch = false;
  try {
    const guardianReviews = allDiscovered.filter(r => (r.outletId || '').toLowerCase() === 'guardian');
    if (guardianReviews.length > 0) {
      // Check on-disk Guardian file to see if originalScore is already set
      const showDir = path.join(REVIEW_TEXTS_DIR, SHOW_ID);
      if (fs.existsSync(showDir)) {
        const guardianFiles = fs.readdirSync(showDir).filter(f => f.startsWith('guardian--'));
        guardianNeedsRedispatch = guardianFiles.some(f => {
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
            return !rec.originalScore && !rec.scoreSource;
          } catch { return false; }
        });
      } else {
        guardianNeedsRedispatch = true; // New discovery, no file yet
      }
      if (guardianNeedsRedispatch) {
        console.log(`  [GUARDIAN] Guardian URL discovered without originalScore — redispatch fetch-guardian-reviews.yml for ${SHOW_ID}`);
      }
    }
  } catch (e) {
    console.log(`  [GUARDIAN] redispatch check failed (non-fatal): ${e.message}`);
  }

  // GitHub Actions outputs
  console.log(`\n::set-output name=ready::${postStatus.ready}`);
  console.log(`::set-output name=new_reviews::${newReviews}`);
  console.log(`::set-output name=total_scored::${postStatus.total}`);
  console.log(`::set-output name=t1_count::${postStatus.t1}`);
  console.log(`::set-output name=t2_count::${postStatus.t2}`);
  console.log(`::set-output name=files_created::${created}`);

  // Also write to GITHUB_OUTPUT if available
  if (process.env.GITHUB_OUTPUT) {
    const outputLines = [
      `ready=${postStatus.ready}`,
      `new_reviews=${newReviews}`,
      `total_scored=${postStatus.total}`,
      `t1_count=${postStatus.t1}`,
      `t2_count=${postStatus.t2}`,
      `files_created=${created}`,
      `guardian_redispatch_needed=${guardianNeedsRedispatch}`,
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, outputLines + '\n');
  }
}

if (require.main === module) {
  const liveSmoke = process.argv.includes('--lane-live-smoke');
  const run = liveSmoke ? require('./lib/opening-night-lane/live-smoke').liveSmokeFromArgs() : pollCycle();
  run.then(result => {
    if (liveSmoke) console.log(JSON.stringify(result));
    process.exit(liveSmoke && !result.pass ? 1 : 0);
  }).catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { pollCycle, checkReadiness, getMissingT1T2Outlets, getKnownUrls, getFoundOutletIds, isInDiscoveryUnblockWindow, getThresholds, preWipePreOpeningFiles, pollMode, shouldRunSerpForMode, isBrightDataAllowedForShow, SERP_BUDGET, runSERPBackup, loadSerpBurstLedger, incrementSerpBurstLedger, SERP_BURST_LEDGER_PATH, loadSerpSessionLedger, incrementSerpSessionLedger, SERP_SESSION_LEDGER_PATH };
