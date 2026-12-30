#!/usr/bin/env node
/**
 * Outlet-First SERP Review Collector
 *
 * Discovers missing reviews by searching known T1/T2 outlets directly via Google
 * SERP with date filtering. This is the PRIMARY review discovery mechanism —
 * aggregators (ShowScore, DTLI, BWW) supplement with star ratings and T3 discovery.
 *
 * Date filtering prevents cross-production contamination for revivals.
 *
 * Usage:
 *   node scripts/collect-outlet-reviews.js --market broadway [options]
 *   node scripts/collect-outlet-reviews.js --shows hamilton-2015,cabaret-2024
 *
 * Options:
 *   --market west-end|broadway|off-broadway  Market to collect for
 *   --shows ID1,ID2,...                      Specific show IDs (auto-detects market)
 *   --show SHOW_ID                           Single show ID (legacy alias for --shows)
 *   --tier 1                                 Only search tier 1 outlets
 *   --max-tier 3                             Include up to tier 3 (default: 2)
 *   --dry-run                                Show what would be searched, don't write files
 *   --no-skip-existing                       Search even if outlet already has a review
 *                                            (NOTE: use --retry-urlless instead for the
 *                                            common case of re-searching outlets with
 *                                            url:null files — 90% less SERP waste)
 *   --retry-urlless                          Re-search outlets whose existing file has
 *                                            no URL (e.g., theatre.reviews, BWW roundups
 *                                            that provide scores without URLs). Honors
 *                                            skip-existing for outlets with healthy files.
 *   --max-shows N                            Limit to N shows (for testing)
 *   --max-searches N                         Limit total SERP searches (for cost control)
 *   --result-json PATH                       Write one row per (show, outlet) cell looked at
 *                                            (BRO-7312 expected-critics recovery reads it)
 *   --require-publish-window                 Reject a find whose article date falls outside the
 *                                            show's window (West End: a missing date rejects too)
 *   --max-outlets N                           Max outlets per show (default: 60, T1/T2 first)
 *   --outlets id1,id2,...                    Only search these specific outlet IDs
 *   --open-only                              Only search open/previews shows (for weekly cron)
 */

require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const { tourSerpHitProblem } = require('./lib/regional-serp-discovery');
const { toDateMs } = require('./lib/date-utils'); // BRO-8865: ordinal-safe publishDate parse
const path = require('path');
const { beginPressNightSpend } = require('./lib/spend-purpose');
const { discoverCorrectUrl, OUTLET_DOMAINS, calculateDateWindow } = require('./lib/url-discovery');
const { generateReviewFilename, findExistingReviewFile, resolveOutletFromUrl } = require('./lib/review-normalization');
const { createOrMergeReviewFile } = require('./lib/review-file-writer');
const { domainMatchesExpected } = require('./lib/scraper');
const { isLondonMarket, isBroadwayCategory } = require('./lib/venue-classification');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const { prefetchDiscoveredArticle, applyPrefetch } = require('./lib/discovery-prefetch');
const { standingOutletIds } = require('./lib/standing-outlets');

const REVIEW_TEXTS_DIR = path.join(__dirname, '..', 'data', 'review-texts');
const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const REGISTRY_PATH = path.join(__dirname, '..', 'data', 'outlet-registry.json');

// Hardcoded fallback outlet lists (used only if registry has no outlets for a market)
const MARKET_OUTLETS_FALLBACK = {
  'west-end': {
    tier1: ['guardian', 'telegraph', 'standard', 'times-uk', 'daily-mail'],
    tier2: ['thestage', 'whatsonstage', 'timeout-london', 'independent', 'financialtimes', 'london-theatre', 'i-paper'],
    tier3: ['artsdesk', 'everything-theatre', 'thereviewshub', 'metro-uk', 'west-end-best-friend', 'londonist'],
  },
  'off-west-end': {
    tier1: ['guardian', 'telegraph', 'standard', 'times-uk', 'daily-mail'],
    tier2: ['thestage', 'whatsonstage', 'timeout-london', 'independent', 'financialtimes', 'london-theatre', 'i-paper'],
    tier3: ['artsdesk', 'everything-theatre', 'thereviewshub', 'metro-uk', 'west-end-best-friend', 'londonist'],
  },
  'broadway': {
    tier1: ['nytimes', 'vulture', 'variety', 'hollywood-reporter'],
    tier2: ['timeout', 'theatermania', 'nypost', 'deadline', 'ew', 'nydailynews', 'observer', 'wsj', 'newyorker'],
    tier3: ['broadwayworld', 'theater-scene', 'talkinbroadway', 'theatrely', 'nyt-theater', 'frontmezzjunkies'],
  },
  'off-broadway': {
    tier1: ['nytimes', 'vulture', 'variety', 'hollywood-reporter'],
    tier2: ['timeout', 'theatermania', 'nypost', 'deadline', 'ew', 'observer', 'theatrely'],
    tier3: ['nyt-theater', 'talkinbroadway', 'stageandcinema', 'frontmezzjunkies', 'broadwayworld'],
  },
};

const VALID_MARKETS = ['broadway', 'off-broadway', 'west-end', 'off-west-end', 'regional'];

// Domain filtering removed — was dead code (defined but never referenced).
// If needed in the future, import from scripts/lib/domain-filters.js.

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    market: null,
    showIds: null,        // --shows or --show
    minTier: 1,
    maxTier: 2,
    dryRun: false,
    skipExisting: true,
    retryUrlless: false,
    maxShows: Infinity,
    maxSearches: Infinity,
    maxOutlets: 60,       // Cap outlets per show (T1/T2 first, T3 fills remainder)
    openOnly: false,
    outlets: null,        // --outlets id1,id2,... — only search these specific outlets
    resultJson: null,     // --result-json PATH — one row per searched (show, outlet) cell (BRO-7312)
    requirePublishWindow: false, // --require-publish-window — reject finds dated outside the show's window (BRO-7312)
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--market': opts.market = args[++i]; break;
      case '--show': opts.showIds = [args[++i]]; break;
      case '--shows': opts.showIds = args[++i].split(',').map(s => s.trim()).filter(Boolean); break;
      case '--tier': opts.minTier = parseInt(args[++i]); opts.maxTier = opts.minTier; break;
      case '--max-tier': opts.maxTier = parseInt(args[++i]); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--no-skip-existing': opts.skipExisting = false; break;
      case '--retry-urlless': opts.retryUrlless = true; break;
      case '--max-shows': opts.maxShows = parseInt(args[++i]); break;
      case '--max-searches': opts.maxSearches = parseInt(args[++i]); break;
      case '--max-outlets': opts.maxOutlets = parseInt(args[++i]); break;
      case '--open-only': opts.openOnly = true; break;
      case '--outlets': opts.outlets = new Set(args[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean)); break;
      case '--result-json': opts.resultJson = args[++i]; break;
      case '--require-publish-window': opts.requirePublishWindow = true; break;
    }
  }

  // --shows auto-detects market, --market required otherwise
  if (!opts.showIds && (!opts.market || !VALID_MARKETS.includes(opts.market))) {
    console.error('Usage: node scripts/collect-outlet-reviews.js --market west-end|broadway|off-broadway [options]');
    console.error('   or: node scripts/collect-outlet-reviews.js --shows show-id-1,show-id-2');
    console.error('Available markets:', VALID_MARKETS.join(', '));
    process.exit(1);
  }

  return opts;
}

/**
 * Build target outlet list from registry. Falls back to hardcoded list if registry
 * yields no results for a market.
 *
 * Market filtering:
 *   - west-end: region === 'london' OR isDualMarket
 *   - broadway / off-broadway: region is undefined/null OR is a US city (NOT 'london') OR isDualMarket
 *
 * Sorted by tier (T1 first), then alphabetically within tier.
 * Capped at maxOutlets.
 *
 * onlyIds (the --outlets filter) is applied BEFORE the cap (BRO-7312): applied
 * after it, a named outlet sorted past position maxOutlets was silently dropped
 * (theatermania sat at index 63 of 71 for Broadway, so `--outlets theatermania`
 * searched nothing and the weekly cron never searched it either).
 */
function getTargetOutlets(market, minTier, maxTier, registry, maxOutlets, onlyIds = null) {
  const outlets = [];

  for (const [id, info] of Object.entries(registry.outlets)) {
    if (onlyIds && !onlyIds.has(id)) continue;
    // Must have a domain to be SERP-searchable
    if (!info.domain && !OUTLET_DOMAINS[id]) continue;

    // Tier filter
    const tier = info.tier || 3;
    if (tier < minTier || tier > maxTier) continue;

    // Market filter
    const isLondon = info.region === 'london';
    const isDual = info.isDualMarket === true;

    if (isLondonMarket(market)) {
      // West End / Off-West End: London-based outlets + dual-market outlets
      if (!isLondon && !isDual) continue;
    } else {
      // Broadway / Off-Broadway: non-London outlets + dual-market outlets
      if (isLondon && !isDual) continue;
    }

    outlets.push({ id, tier });
  }

  // Sort: the market's standing outlets (usual critics) first, then T1, T2,
  // T3, alphabetical within tier. BRO-7312: a plain tier+alpha order put
  // theatermania/theatrely/thewrap/theater-scene past the 60 cap, so the
  // weekly sweep never searched the critics that review nearly every opening.
  const standing = new Set(standingOutletIds(registry.outlets, market));
  outlets.sort((a, b) => (standing.has(b.id) - standing.has(a.id)) || a.tier - b.tier || a.id.localeCompare(b.id));

  // Cap at maxOutlets
  const capped = maxOutlets ? outlets.slice(0, maxOutlets) : outlets;

  // Fallback to hardcoded list if registry yielded nothing
  if (capped.length === 0) {
    const config = MARKET_OUTLETS_FALLBACK[market];
    if (!config) return [];
    const fallback = [];
    if (minTier <= 1 && maxTier >= 1) fallback.push(...config.tier1.map(id => ({ id, tier: 1 })));
    if (minTier <= 2 && maxTier >= 2) fallback.push(...config.tier2.map(id => ({ id, tier: 2 })));
    if (minTier <= 3 && maxTier >= 3) fallback.push(...(config.tier3 || []).map(id => ({ id, tier: 3 })));
    return onlyIds ? fallback.filter(o => onlyIds.has(o.id)) : fallback;
  }

  return capped;
}

/**
 * Return outlets that already have review files for this show.
 *
 * When `retryUrlless` is true, outlets are EXCLUDED from the set if all their
 * files lack a URL (incompleteReason='no_url' or url===null). Those outlets
 * become eligible for re-search — this covers theatre.reviews and BWW roundup
 * reviews that provide scores without URLs and need SERP to find the review
 * article. Replaces --no-skip-existing which wastefully re-searched every
 * outlet regardless of file state.
 */
function getExistingOutlets(showId, registry, options = {}) {
  const { retryUrlless = false, notThisProductionFor = null, reviewTextsDir = REVIEW_TEXTS_DIR } = options;
  // BRO-9139: in a targeted recovery run (notThisProductionFor = the show), a
  // file already judged not this production's review (an interview, an
  // announcement, an old run's review) must not stand in for the outlet's
  // review: Other Bodies' TheaterMania interview blocked every search for 4
  // weeks. Same predicate the recovery re-judges with, so the two agree.
  const { fileNotThisProduction } = require('./lib/expected-critics-recovery');
  const notThis = notThisProductionFor ? (data, fp) => fileNotThisProduction(data, notThisProductionFor, fp) : () => false;
  const showDir = path.join(reviewTextsDir, showId);
  const existing = new Set();
  if (!fs.existsSync(showDir)) return existing;

  // Accumulate by outletId → { hasUrl: bool, aliases: string[] } so we can
  // decide per outlet whether any of its files has a URL worth preserving.
  const outletState = new Map();

  const files = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
      if (data.fabricatedEntry || data.wrongProduction) continue;
      if (notThis(data, path.join(showDir, f))) continue;
      const oid = (data.outletId || data.outlet || '').toLowerCase();
      if (!oid) continue;
      const hasUrl = !!(data.url && typeof data.url === 'string' && data.url.length > 0);
      const prev = outletState.get(oid) || { hasAnyWithUrl: false };
      prev.hasAnyWithUrl = prev.hasAnyWithUrl || hasUrl;
      outletState.set(oid, prev);
    } catch (e) {}
  }

  for (const [oid, state] of outletState) {
    // Under retryUrlless, skip outlets where NO file has a URL — those should
    // be re-searched. Keep outlets with at least one URL-having file.
    if (retryUrlless && !state.hasAnyWithUrl) continue;
    existing.add(oid);
    // Also add aliases so the "missing" filter downstream treats them uniformly
    if (registry.outlets[oid] && registry.outlets[oid].aliases) {
      for (const alias of registry.outlets[oid].aliases) {
        existing.add(alias.toLowerCase());
      }
    }
  }

  return existing;
}

// URL path patterns that are clearly NOT reviews
const NON_REVIEW_URL_PATTERNS = [
  /[/-]box-?office/i, /\/grosses?\b/i, /\/gross-?report/i,
  /\/gallery\b/i, /\/photos?\b/i, /\/pictures?\b/i, /\/slideshow/i,
  /\/video\b/i, /\/videos\b/i, /\/podcast/i,
  /\/contributor/i, /\/author\//i, /\/writers?\//i, /\/staff\//i,
  /\/listing\b/i, /\/listings\b/i, /\/events?\//i,
  /\/first-look/i, /\/behind-the-scenes/i, /\/sneak-peek/i,
  /\/best-of\b/i, /\/ranked\b/i, /\/ranking\b/i,
  /\/closing-?notice/i, /\/closing-?date/i, /\/closing-?announcement/i,
  /\/tv-review/i, /\/film-review/i, /\/movie-review/i, /\/book-review/i,
  /\/album-review/i, /\/concert-review/i, /\/music-review/i,
  /\/award/i, /\/tony-?award/i, /\/nomination/i, /tony-nomin/i, /roundtable/i,
  /\/ticket/i, /\/deals?\b/i, /\/discount/i, /\/lottery\b/i, /\/rush\b/i,
  /\/cast-?announcement/i, /\/casting\b/i,
  // Announcement/preview articles (not reviews) — TheaterMania, Playbill, BWW commonly rank these above reviews
  /returning-to-broadway/i, /coming-to-broadway/i, /will-star-in/i,
  /announces?-(its|their|the|new|a)-/i, /announces?-cast/i, /announces?-.*-run\b/i,
  /set-to-(star|open|debut|premiere)/i, /to-make-(his|her|their)-broadway/i,
  // Closing/ending articles — only match "closing"/"closes" (not "close" which is Glenn Close's name)
  /broadway.{0,30}clos(es|ing)|clos(es|ing).{0,30}broadway/i, /-to-end-(its|their)-broadway/i,
  // Listing/show-info pages (TheaterMania, WhatsOnStage, LondonTheatre)
  /\/shows\/[^/]+\/(broadway|west-end)/i, /\/show\/\d+-.*-tickets/i,
  // Wrong-medium content sections
  /\/tv\/tv-/i,
  // Infrastructure pages
  /\/sitemap/i,
  // HR lifestyle-news (ticket guides, lifestyle features — not reviews)
  /\/lifestyle\/lifestyle-news\//i,
  // Business/business-news section (HR box office reports)
  /\/business\/business-news\//i,
  // Listicles (Variety /lists/, EW ranked lists, etc.)
  /\/lists\//i,
];

/**
 * Check if a SERP result looks like an actual theater review.
 * Uses both URL path and SERP title. Errs on the side of inclusion
 * (only blocks clear non-review patterns).
 */
function looksLikeReview(url, serpTitle) {
  const urlLower = url.toLowerCase();
  const combined = `${urlLower} ${(serpTitle || '').toLowerCase()}`;

  // If title or URL contains strong review signals, rescue from blocklist
  const hasReviewSignal = /\breview\b/.test(combined) || /\bcritic\b/.test(combined) || /\bverdict\b/.test(combined);
  if (hasReviewSignal) return true;

  // Block obvious non-review URL patterns (only if no review signal)
  for (const pattern of NON_REVIEW_URL_PATTERNS) {
    if (pattern.test(urlLower)) return false;
  }

  // Otherwise, pass through — downstream quality gates catch false positives
  return true;
}

async function writeReviewFile(showId, outletId, url, showTitle, outletName, opts) {
  const reviewTextsDir = opts.reviewTextsDir || REVIEW_TEXTS_DIR;
  const showDir = path.join(reviewTextsDir, showId);

  // Pre-check under the caller's own outlet identity (read-only): the shared
  // writer refines outletId from the URL, so without this an existing file
  // under the SERP-supplied identity would be shadowed by a refined-identity
  // duplicate. findExistingReviewFile skips flagged files by design — a
  // flagged copy must not be recreated, so also check the exact filename.
  const fileName = generateReviewFilename(outletId, 'unknown');
  const existing = findExistingReviewFile(showDir, outletId, 'unknown');
  const skip = (reason) => { if (opts.onSkip) opts.onSkip(reason); return false; };
  if (existing) {
    console.log(`    SKIP (file exists): ${existing.filename}`);
    return skip('file-exists');
  }
  // Only a flagged copy holds the name (BRO-7312 follow-up). The article is
  // still judged by its date below before giving up, so an earlier
  // production's review reads as "not this run", not as "a copy on file".
  const flaggedPath = path.join(showDir, fileName);
  let flagged = null;
  if (fs.existsSync(flaggedPath)) {
    try { flagged = JSON.parse(fs.readFileSync(flaggedPath, 'utf8')); } catch { flagged = {}; }
    // No date window (ordinary collector runs): nothing to judge, skip as before.
    if (!opts.publishWindow) {
      console.log(`    SKIP (file exists): ${fileName}`);
      return skip('file-exists');
    }
  }

  // BRO-3133: fetch the body now, as opening-night discovery does (BRO-4933).
  // A text-less stub waited for the next collect-review-texts pass with no
  // alert (Jane Eyre's London Theatre review sat empty on opening night).
  // Failure is non-fatal: the file is written as the old empty stub.
  // A publish-window check needs the date even on a dry run (read-only fetch).
  const window = opts.publishWindow || null;
  const prefetch = ((opts.dryRun && !window) || opts.prefetch === false) ? null
    : await (opts.prefetchFn || prefetchDiscoveredArticle)(url, { criticName: 'Unknown', outletId, showId });

  // BRO-7312: targeted recovery searches revivals (ENO's Tosca) whose earlier
  // productions share the title. West End searches carry no SERP date filter,
  // so the article's own date decides. Missing date rejects only when the
  // search itself was unfiltered (window.requireDate).
  const verdict = publishWindowVerdict(prefetch && prefetch.publishDate, window, opts.serpTitle, showTitle);
  if (verdict) {
    console.log(`    SKIP (${verdict}${prefetch && prefetch.publishDate ? `: ${prefetch.publishDate}` : ''})`);
    return skip(verdict);
  }
  if (flagged) {
    // The article passed the date check, so only a ruled non-review copy of
    // this same URL (canonical, human clears honored) settles it; a wrong-
    // production flag on an in-window article may be the flag that is wrong.
    const { sameUrl, isRuledNonReview } = require('./lib/expected-critics-recovery');
    const reason = sameUrl(flagged.url, url) && isRuledNonReview(flagged) ? 'existing-file-not-this-production' : 'flagged-file-collision';
    console.log(`    SKIP (${reason}): ${fileName}`);
    return skip(reason);
  }

  // Route through the shared save-time chokepoint (card 38b637c5) so every
  // guard applies (junk outlet, domain validation, cross-market reroute,
  // cross-show URL ownership, roundup detection). onMerge aborts — this
  // discovery path only CREATES stubs, never enriches.
  const res = createOrMergeReviewFile(showId, applyPrefetch({
    outlet: outletName,
    outletId,
    criticName: 'Unknown',
    url,
    source: 'outlet-serp-discovery',
    fields: {
      showTitle,
      contentTier: 'stub',
      collectedAt: new Date().toISOString(),
    },
  }, prefetch), { dryRun: opts.dryRun, onMerge: () => false, reviewTextsDir });

  if (res.action !== 'new') {
    console.log(`    SKIP (${res.reason || res.action})`);
    return skip(res.reason || res.action);
  }

  if (opts.dryRun) {
    console.log(`    DRY RUN: Would write ${path.basename(res.filepath || fileName)}`);
  } else {
    console.log(`    WROTE: ${path.basename(res.filepath || fileName)}`);
  }
  return true;
}

/**
 * null when a candidate's publish date is acceptable, else a rejection reason.
 * window: {dateMin: Date, dateMax: Date, requireDate: boolean} or null (no check).
 */
function publishWindowVerdict(publishDate, window, serpTitle = null, showTitle = null) {
  if (!window) return null;
  const t = publishDate ? toDateMs(publishDate) : NaN;
  if (!Number.isFinite(t)) {
    if (!window.requireDate) return null;
    // A paywalled page often has no readable date, but its search title ends
    // in a dateline year ("... review, Palace, London, 2016"). Only that
    // trailing form counts (body years like "transfers from 2024" do not), a
    // year in the show's own title ("1984") is ignored, and it can only
    // reject, never accept.
    const m = /[,(]\s*((?:19|20)\d{2})\)?\s*$/.exec(String(serpTitle || '').trim());
    const inTitle = m && new RegExp(`\\b${m[1]}\\b`).test(String(showTitle || ''));
    if (m && !inTitle && Number(m[1]) < window.dateMin.getUTCFullYear()) return 'outside-publish-window';
    return 'no-publish-date';
  }
  if (t < window.dateMin.getTime() || t > window.dateMax.getTime()) return 'outside-publish-window';
  return null;
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function validateUrl(url) {
  const https = require('https');
  const http = require('http');
  return new Promise((resolve) => {
    try {
      const mod = url.startsWith('https') ? https : http;
      const req = mod.request(url, { method: 'HEAD', timeout: 10000 }, (res) => {
        resolve(res.statusCode >= 200 && res.statusCode < 400);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.end();
    } catch (e) {
      resolve(false);
    }
  });
}

async function main() {
  const opts = parseArgs();
  // BRO-3887: the outlet-serp job in gather-reviews.yml was being cancelled at
  // its timeout-minutes cap (20m20s in 3/3 runs sampled 2026-09-19..20), which
  // marks the whole run "cancelled" even though every other job succeeded. The
  // cap is a SIGKILL, so it can also lose the ledger/push steps. A wall-clock
  // budget lets this script stop cleanly and exit 0 inside the cap instead.
  //
  // parseTimeBudgetMin only understands the `--time-budget-min=N` EQUALS form,
  // unlike this file's own space-separated parseArgs() — passing
  // `--time-budget-min 12` would silently parse as 0 and disable the budget with
  // no error (review finding). The workflow passes the equals form; the guard
  // below makes a space-form mistake loud instead of silent.
  const timeBudget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  if (process.argv.includes('--time-budget-min') && !timeBudget.enabled) {
    console.error('ERROR: --time-budget-min takes the equals form, e.g. --time-budget-min=16');
    process.exit(1);
  }
  const shows = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));

  // Get SERP API keys from environment
  // secret-optional: SCRAPINGDOG_API_KEY preflight only; with neither key the run stops here with an error, as before BRO-9399.
  const scrapingBeeKey = require('./lib/sb-switch').scrapingBeeKey(); // BRO-9399: always '' (ScrapingBee permanently off)
  const brightDataKey = process.env.BRIGHTDATA_TOKEN || '';
  if (!scrapingBeeKey && !brightDataKey && !process.env.SCRAPINGDOG_API_KEY) {
    console.error('ERROR: Need BRIGHTDATA_TOKEN or SCRAPINGDOG_API_KEY in environment (ScrapingBee is off)');
    console.error('Load from .env: eval $(grep -E "^(SCRAPINGDOG|BRIGHTDATA)" .env | sed "s/^/export /")');
    process.exit(1);
  }

  // Build target show list
  let targetShows;
  if (opts.showIds) {
    // --shows mode: find each show by ID, auto-detect market
    targetShows = opts.showIds
      .map(id => shows.shows.find(s => s.id === id))
      .filter(s => {
        if (!s) return false;
        // Skip shows in previews — no reviews exist yet
        if (s.status === 'previews') {
          console.log(`SKIP (previews): ${s.id}`);
          return false;
        }
        return true;
      });
  } else {
    // --market mode: filter by category
    targetShows = shows.shows
      .filter(s => opts.market === 'broadway' ? isBroadwayCategory(s) : (isLondonMarket(opts.market) ? isLondonMarket(s.category) : s.category === opts.market))
      .filter(s => s.status !== 'previews')
      .filter(s => !opts.showIds || opts.showIds.includes(s.id));
  }

  // --open-only: filter to open shows (for weekly cron targeting current shows)
  // Note: previews already excluded on line 337 for --market mode
  if (opts.openOnly) {
    targetShows = targetShows.filter(s => s.status === 'open');
  }

  targetShows = targetShows.slice(0, opts.maxShows);

  // Show outlet counts for first show to give a sense of registry coverage
  const sampleMarket = targetShows.length > 0 ? (targetShows[0].category || opts.market || 'broadway') : (opts.market || 'broadway');
  const sampleOutlets = getTargetOutlets(sampleMarket, opts.minTier, opts.maxTier, registry, opts.maxOutlets, opts.outlets);
  const tierCounts = {};
  sampleOutlets.forEach(o => { tierCounts[`T${o.tier}`] = (tierCounts[`T${o.tier}`] || 0) + 1; });

  console.log(`=== Outlet-First SERP Review Collector ===`);
  console.log(`Mode: ${opts.showIds ? `specific shows (${opts.showIds.length})` : `market: ${opts.market}`}`);
  console.log(`Shows: ${targetShows.length}`);
  console.log(`Tiers: ${opts.minTier}-${opts.maxTier}`);
  const filteredSample = sampleOutlets;
  console.log(`Outlets per show: ${filteredSample.length} (${Object.entries(tierCounts).map(([k, v]) => `${k}:${v}`).join(', ')})`);
  if (opts.outlets) console.log(`Outlet filter: ${[...opts.outlets].join(', ')}`);
  console.log(`Max outlets: ${opts.maxOutlets}`);
  console.log(`Date filtering: enabled`);
  console.log(`Dry run: ${opts.dryRun}`);
  console.log(`Max searches: ${opts.maxSearches === Infinity ? 'unlimited' : opts.maxSearches}`);
  console.log(`Time budget: ${timeBudget.enabled ? `${timeBudget.minutes}min` : 'unlimited'}`);
  console.log('');

  let totalSearches = 0;
  let totalFound = 0;
  let totalWritten = 0;
  let totalSkipped = 0;
  // BRO-7312 --result-json: one row per (show, outlet) cell this run looked at.
  // Outcomes reuse gap-recovery-ledger's words: written | no_evidence (searched,
  // nothing found) | rejected (found, refused; reason says why) | non_evidence
  // (the search itself did not happen or broke) | existing_file | not_searchable.
  const results = [];
  const record = (showId, outletId, outcome, extra = {}) => {
    if (opts.resultJson) results.push({ showId, outletId, outcome, ...extra, at: new Date().toISOString() });
  };

  for (const [showIdx, show] of targetShows.entries()) {
    const restoreSpend = beginPressNightSpend(show);
    try {
      // Determine market for this show (auto-detect from category)
      const market = show.category || opts.market || 'broadway';
      const targetOutlets = getTargetOutlets(market, opts.minTier, opts.maxTier, registry, opts.maxOutlets, opts.outlets);
      // A requested outlet that cannot be searched for this market (no domain,
      // outside the tier range, wrong region) gets a row, so the caller can
      // tell "never searchable" from "the run died".
      if (opts.outlets) {
        const targeted = new Set(targetOutlets.map((o) => o.id));
        for (const id of opts.outlets) if (!targeted.has(id)) record(show.id, id, 'not_searchable', { reason: registry.outlets[id] ? 'not-a-target-outlet' : 'unknown-outlet' });
      }

      if (targetOutlets.length === 0) {
        console.log(`SKIP (no outlets for market ${market}): ${show.id}`);
        continue;
      }

      const existingOutlets = opts.skipExisting
        ? getExistingOutlets(show.id, registry, { retryUrlless: opts.retryUrlless, notThisProductionFor: opts.outlets ? show : null })
        : new Set();

      // Find which target outlets are missing
      const missing = targetOutlets.filter(o => {
        const info = registry.outlets[o.id];
        const has = existingOutlets.has(o.id)
          || !!(info && info.aliases && info.aliases.some(a => existingOutlets.has(a.toLowerCase())));
        if (has && opts.outlets) record(show.id, o.id, 'existing_file');
        return !has;
      });

      if (missing.length === 0) {
        continue;
      }

      // Calculate date window for this show
      // Skip date filter for WE shows — Google's after:/before: operators are unreliable
      // for UK content and cause false negatives. The site: + title query is precise enough.
      const isWEShow = isLondonMarket(show.category);
      const dateRange = isWEShow ? null : calculateDateWindow(show);
      // Recovery mode: the article's own date must sit in the show's window.
      const fullWindow = opts.requirePublishWindow ? calculateDateWindow(show) : null;
      const writeOpts = fullWindow
        ? { ...opts, publishWindow: { ...fullWindow, requireDate: isWEShow } }
        : opts;
      if (dateRange) {
        const fmtDate = d => d.toISOString().split('T')[0];
        console.log(`\n${show.title} (${show.id}) — ${missing.length} missing outlets [${fmtDate(dateRange.dateMin)} to ${fmtDate(dateRange.dateMax)}]`);
      } else {
        console.log(`\n${show.title} (${show.id}) — ${missing.length} missing outlets [no date filter${isWEShow ? ' — WE: date filter disabled' : ''}]`);
      }

      // --- Site-scoped T1/T2 outlet searches ---
      const foundOutlets = new Set();

      for (const outlet of missing) {
        if (totalSearches >= opts.maxSearches) {
          console.log('\n--- Max searches reached ---');
          break;
        }
        // Checked in the INNER loop, not just the per-show loop: the unit of work
        // here is one outlet SERP call (~10s including the 1500ms sleep below),
        // and a single show can hold the whole --max-searches allowance (80 on
        // opening night ≈ 13min). Gating only the outer loop would let one
        // in-flight show overshoot the budget by 13min and blow the job cap
        // anyway — the exact failure this budget exists to prevent (review
        // finding). Overshoot is now bounded to one SERP call.
        if (timeBudget.exceeded()) {
          console.log(`\n⏱ Time budget (${timeBudget.minutes}min) exceeded after ${timeBudget.elapsedMin()}min — stopping`);
          break;
        }

        const outletInfo = registry.outlets[outlet.id];
        const outletName = outletInfo ? outletInfo.displayName : outlet.id;
        const domain = OUTLET_DOMAINS[outlet.id] || (outletInfo ? outletInfo.domain : null);

        if (!domain) {
          console.log(`  [${outlet.id}] SKIP — no domain configured`);
          record(show.id, outlet.id, 'not_searchable', { reason: 'no-domain' });
          totalSkipped++;
          continue;
        }

        // Skip uncollectable outlets — no online content to discover via SERP
        if (outletInfo && (outletInfo.accessModel === 'print-only' || outletInfo.accessModel === 'defunct')) {
          console.log(`  [${outlet.id}] SKIP — ${outletInfo.accessModel} outlet`);
          record(show.id, outlet.id, 'not_searchable', { reason: outletInfo.accessModel });
          totalSkipped++;
          continue;
        }

        const fakeReview = {
          showId: show.id,
          outletId: outlet.id,
          outlet: outletName,
          criticName: null,
          url: null,
        };

        console.log(`  [T${outlet.tier}] [${outlet.id}] site:${domain} "${show.title}"...`);
        totalSearches++;

        try {
          const result = await discoverCorrectUrl(fakeReview, scrapingBeeKey, {
            brightDataKey,
            dateRange,
            domainOverride: domain,  // Use registry domain for site: query
            returnMetadata: true,
            log: () => {},
          });

          if (result && result !== '__SERP_UNAVAILABLE__' && typeof result === 'object') {
            const { url: foundUrl, serpTitle } = result;
            console.log(`    FOUND: ${foundUrl}`);
            if (serpTitle) console.log(`    TITLE: ${serpTitle}`);

            // Domain validation: SERP sometimes returns wrong-domain URLs even with site: query
            try {
              const foundHostname = new URL(foundUrl).hostname.replace(/^www\./, '');
              if (domain && !domainMatchesExpected(domain, foundHostname)) {
                console.log(`    SKIP (wrong domain: expected ${domain}, got ${foundHostname})`);
                record(show.id, outlet.id, 'rejected', { url: foundUrl, serpTitle, reason: 'wrong-domain' });
                totalSkipped++;
                await sleep(1500);
                continue;
              }
            } catch (e) { /* invalid URL, let downstream handle it */ }

            // Review-relevance filter: block obvious non-review URLs
            // or, on a national tour, the film, the Broadway run or a news item (BRO-10189)
            const notTour = tourSerpHitProblem(show, { url: foundUrl, title: serpTitle });
            if (notTour || !looksLikeReview(foundUrl, serpTitle)) {
              console.log(`    SKIP (${notTour ? `not this tour: ${notTour}` : 'non-review URL pattern'})`);
              record(show.id, outlet.id, 'rejected', { url: foundUrl, serpTitle, reason: 'non-review-url' });
              totalSkipped++;
            } else {
              totalFound++;
              foundOutlets.add(outlet.id);

              // Skip URL validation for paywalled/metered outlets — they block HEAD requests
              const accessModel = outletInfo ? outletInfo.accessModel : 'free';
              const skipValidation = accessModel === 'paywalled' || accessModel === 'metered';

              const valid = skipValidation || await validateUrl(foundUrl);
              if (valid) {
                if (skipValidation) console.log(`    SKIP validation (${accessModel} outlet)`);
                let skipReason = null;
                const written = await writeReviewFile(show.id, outlet.id, foundUrl, show.title, outletName,
                  { ...writeOpts, serpTitle, onSkip: (r) => { skipReason = r; } });
                if (written) totalWritten++;
                record(show.id, outlet.id, written ? 'written' : 'rejected',
                  { url: foundUrl, serpTitle, ...(written ? { dryRun: !!opts.dryRun } : { reason: skipReason || 'write-skipped' }) });
              } else {
                console.log(`    INVALID (HTTP error): ${foundUrl}`);
                record(show.id, outlet.id, 'rejected', { url: foundUrl, serpTitle, reason: 'http-error' });
              }
            }
          } else if (result === '__SERP_UNAVAILABLE__') {
            console.log(`    SERP UNAVAILABLE — stopping`);
            record(show.id, outlet.id, 'non_evidence', { reason: 'serp-unavailable' });
            break;
          } else {
            console.log(`    Not found`);
            record(show.id, outlet.id, 'no_evidence');
          }
        } catch (e) {
          console.log(`    ERROR: ${e.message}`);
          record(show.id, outlet.id, 'non_evidence', { reason: `error: ${e.message}`.slice(0, 200) });
        }

        await sleep(1500);
      }

      if (totalSearches >= opts.maxSearches) break;
      if (timeBudget.exceeded()) {
        // DROPPED, not "deferred": nothing persists a backlog and the outlet-serp
        // job hands this script a fixed --shows list, so these shows are simply
        // not searched this tick (same semantics as the maxSearches break above).
        // They are re-attempted only because opening-night-reviews.yml re-dispatches
        // the same day-1..3 window 8x/day (cron 0 5,17 + 0 2,8,11,14,20,23) — this
        // workflow is workflow_dispatch-only and has no queue of its own.
        //
        // Indexed by position, not indexOf(show): repeating an id in --shows puts
        // the SAME object in targetShows twice, and indexOf would return the first
        // position and over-report the tail as dropped (ship-check finding).
        const dropped = targetShows.slice(showIdx + 1).map((s) => s.id);
        // The current show is partially searched, not untouched — name it
        // separately so the log does not imply it completed.
        console.log(`⏱ Time budget spent after ${timeBudget.elapsedMin()}min — ${show.id} only partially searched this run`);
        if (dropped.length) {
          console.log(`⏱ Dropping ${dropped.length} unsearched show(s) this run: ${dropped.join(', ')}`);
        }
        break;
      }
    } finally {
      restoreSpend();
    }
  }

  console.log('\n=== Summary ===');
  console.log(`Searches: ${totalSearches}`);
  console.log(`Time budget: ${timeBudget.enabled ? `${timeBudget.minutes}min, used ${timeBudget.elapsedMin()}min${timeBudget.exceeded() ? ' (EXCEEDED — run truncated)' : ''}` : 'unlimited'}`);
  console.log(`Found: ${totalFound}`);
  console.log(`Written: ${totalWritten}`);
  console.log(`Skipped (no domain / non-review): ${totalSkipped}`);
  console.log(`Open only: ${opts.openOnly}`);
  console.log(`Dry run: ${opts.dryRun}`);
  if (opts.resultJson) {
    fs.mkdirSync(path.dirname(path.resolve(opts.resultJson)), { recursive: true });
    fs.writeFileSync(opts.resultJson, `${JSON.stringify({ results }, null, 2)}\n`);
    console.log(`Result rows: ${results.length} -> ${opts.resultJson}`);
  }
}

// Export the write path for tests (CLAUDE.md §15 — test the real function).
module.exports = { main, writeReviewFile, getExistingOutlets, looksLikeReview, getTargetOutlets, publishWindowVerdict, MARKET_OUTLETS_FALLBACK };

if (require.main === module) {
  main().catch(e => {
    console.error('Fatal error:', e);
    process.exit(1);
  });
}
