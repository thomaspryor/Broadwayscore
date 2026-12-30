#!/usr/bin/env node
/**
 * discover-opening-night-reviews.js
 *
 * Proactively discovers reviews from top outlets on opening night using
 * Google SERP searches — no reliance on aggregator sites.
 *
 * Two strategies:
 *   1. Site-specific: `site:{domain} "{showTitle}" [Broadway|West End] review {year}`
 *      for each Tier 1 + Tier 2 outlet (market-specific outlet lists)
 *   2. Google News: `"{showTitle}" [Broadway|West End] review` filtered to recent
 *      results (~2-3 searches, catches unlisted outlets)
 *
 * Writes review-text stubs to data/review-texts/{showId}/ for the rebuild
 * pipeline to pick up.
 *
 * Usage: node scripts/discover-opening-night-reviews.js --show=SLUG [--dry-run] [--tiers=1,2]
 *
 * Env: SCRAPINGBEE_API_KEY
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const { hasHelpFlag } = require('./lib/cli-help.js');
const path = require('path');
const { normalizeOutlet, normalizeCritic, generateReviewFilename, getOutletDisplayName } = require('./lib/review-normalization');
const { createOrMergeReviewFile } = require('./lib/review-file-writer');
const { prefetchDiscoveredArticle, applyPrefetch } = require('./lib/discovery-prefetch');
const { isUrlYearOutsideWindow } = require('./lib/content-filters');
const { namesOtherProductionYear } = require('./lib/title-year'); // BRO-8990: "The Dead, 1904"
const { isSerpUrlWrongProductionForOpeningNight } = require('./lib/opening-night-discovery');
const { isUsProductionUrlForUkShow } = require('./lib/us-production-url');
const { OUTLET_DOMAINS: _OUTLET_DOMAINS, REGISTRY_DOMAIN_ALIASES: _REGISTRY_DOMAIN_ALIASES, serpQuery, serpNewsQuery, hasSerpProvider } = require('./lib/url-discovery');
const { isLondonMarket } = require('./lib/venue-classification');
const { getLondonSupplementalOutlets, reviewSearchKeyword, strategyOneCap, planStrategyOneTargets } = require('./lib/opening-night-discovery-policy');
const { isSyndicationHost, makeRegisteredOutletPredicate, resolveSyndicatedHit } = require('./lib/syndication-canonical');
const { resolveIntEnv } = require('./lib/resolve-int-env');

// Validate before the help exit so a bad override is visible even in a dry check.
const SERP_CALL_BUDGET = resolveIntEnv(process.env.OPENING_NIGHT_SERP_BUDGET, {
  fallback: 80,
  name: 'OPENING_NIGHT_SERP_BUDGET',
});

const DRY_RUN = process.argv.includes('--dry-run');
const SHOW_ARG = process.argv.find(a => a.startsWith('--show='));
const TIERS_ARG = process.argv.find(a => a.startsWith('--tiers='));

if (!SHOW_ARG || hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/discover-opening-night-reviews.js --show=SLUG [--dry-run] [--tiers=1,2]');
  process.exit(0);
}

const TARGET_SHOW = SHOW_ARG.split('=')[1];
const TIERS = (TIERS_ARG ? TIERS_ARG.split('=')[1] : '1,2').split(',').map(Number);

const DATA_DIR = path.join(__dirname, '..', 'data');
const SHOWS_PATH = path.join(DATA_DIR, 'shows.json');
const REVIEW_TEXTS_DIR = path.join(DATA_DIR, 'review-texts');

const OUTLET_DOMAINS = _OUTLET_DOMAINS;

// Tier 1/2 outlet lists — derived from outlet-registry.json (single source of truth).
// Includes canonical IDs + aliases so OUTLET_DOMAINS lookup works with either form.
// BW: non-London outlets (or dual-market). WE: London outlets (or dual-market).
const _reg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'outlet-registry.json'), 'utf8'));
const TIER1_OUTLETS_BW = [];
const TIER2_OUTLETS_BW = [];
const TIER1_OUTLETS_WE = [];
const TIER2_OUTLETS_WE = [];
for (const [id, info] of Object.entries(_reg.outlets || {})) {
  if (info.tier !== 1 && info.tier !== 2) continue;
  const ids = [id, ...(info.aliases || []).map(a => a.toLowerCase())];
  const isLondon = info.region === 'london';
  const isDual = info.isDualMarket || false;
  // BW: include if not London-only (non-London or dual-market)
  if (!isLondon || isDual) {
    if (info.tier === 1) TIER1_OUTLETS_BW.push(...ids);
    else TIER2_OUTLETS_BW.push(...ids);
  }
  // WE: include if London or dual-market, plus any alias containing "london"
  if (isLondon || isDual) {
    if (info.tier === 1) TIER1_OUTLETS_WE.push(...ids);
    else TIER2_OUTLETS_WE.push(...ids);
  } else if (ids.some(i => i.includes('london'))) {
    // Catch London-specific aliases of non-London outlets (e.g., timeout-london)
    const londonIds = ids.filter(i => i.includes('london'));
    if (info.tier === 1) TIER1_OUTLETS_WE.push(...londonIds);
    else TIER2_OUTLETS_WE.push(...londonIds);
  }
}

// Domain filtering — use canonical source from domain-filters.js
const { isBlockedReviewUrl } = require('./lib/domain-filters');

function loadJSON(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch { return null; }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function slugifyHostname(str) {
  return str.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const SCRAPINGBEE_KEY = process.env.SCRAPINGBEE_API_KEY;
const BRIGHTDATA_TOKEN = process.env.BRIGHTDATA_TOKEN;
// Set by searchGoogle() when the shared serpQuery() chain reports no provider
// could answer at all (both keys missing, or every provider in the chain
// failed). Strategy 2b's own SERP-provider gate reads this — see T7 note below.
let _serpUnavailable = false;
// Strategy 2 (Google News) routes through url-discovery.js's serpNewsQuery()
// (task #1005) and sets this from that call's own `exhausted` flag. It no
// longer reflects Strategy 1/2b exhaustion — those route through the shared
// organic chain, which doesn't expose per-provider exhaustion state.
// Acceptable narrowing per the T7 scope (routing change only): Strategy 2
// still self-latches on its own SB exhaustion; it just can't see Strategy 1's.
let _scrapingBeeExhausted = false;

// Per-run SERP call budget. searchGoogle() and the inline news query hit
// SERP APIs bypassing scraper.js's SB_CREDIT_BUDGET guard, so without this a
// pathological run could spend unbounded credits (plan-review: Codex).
// Counts every SERP call across Strategy 1 + 2 + 2b. The broad web query (2b)
// is gated on remaining budget so it can never be the thing that blows the
// cap. Override via OPENING_NIGHT_SERP_BUDGET.
let _serpCallsUsed = 0;
function underSerpBudget() {
  return _serpCallsUsed < SERP_CALL_BUDGET;
}

/**
 * Search Google via the shared BD/SB/ScrapingDog SERP chain (Scraping v2
 * Sprint 1 T7: scripts/lib/url-discovery.js's serpQuery — same chain
 * url-discovery.js/opening-night-poller.js use). Replaces this file's former
 * private ScrapingBee->BrightData-only chain; serpQuery gains a ScrapingDog
 * tier, the 24h disk cache, and cost telemetry for free. Routing change
 * only — call sites and budget accounting below are unchanged.
 */
async function searchGoogle(query, nbResults = 5) {
  _serpCallsUsed++;
  const results = await serpQuery(query, { nbResults });
  if (results === null) {
    _serpUnavailable = true;
    return [];
  }
  return results;
}

/**
 * Get existing review URLs for a show to avoid duplicates.
 */
function getExistingUrls(showId) {
  const urls = new Set();
  const dir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(dir)) return urls;

  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (data.url) urls.add(data.url.toLowerCase());
    } catch { /* skip */ }
  }
  return urls;
}

/**
 * Count existing reviews per outlet domain for a show.
 * Returns Map<domain, count> for outlets with 2+ reviews.
 */
function getOutletReviewCounts(showId) {
  const counts = new Map(); // domain → count
  const dir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(dir)) return counts;

  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      // Skip flagged/invalid reviews
      if (data.wrongShow || data.wrongProduction || data.duplicateOf) continue;
      const outlet = data.outlet || file.split('--')[0];
      const domain = OUTLET_DOMAINS[outlet] || OUTLET_DOMAINS[normalizeOutlet(outlet)];
      if (domain) {
        counts.set(domain, (counts.get(domain) || 0) + 1);
      }
    } catch { /* skip */ }
  }
  return counts;
}

/**
 * Extract outlet ID from a URL domain.
 */
function domainToOutletId(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    // Reverse lookup in OUTLET_DOMAINS
    for (const [id, domain] of Object.entries(OUTLET_DOMAINS)) {
      if (hostname === domain || hostname === `www.${domain}`) {
        return id;
      }
    }
    return normalizeOutlet(slugifyHostname(hostname.replace(/\.(com|org|net|co\.uk|me)$/, '')));
  } catch {
    return null;
  }
}

/**
 * Extract critic name from SERP result title (best effort).
 * Common patterns: "Review: Show Title - Name, Outlet" or "Show Title Review by Name"
 */
function extractCriticFromTitle(title) {
  // Pattern: "... by CriticName" or "... - CriticName"
  const byMatch = title.match(/\bby\s+([A-Z][a-z]+ [A-Z][a-z]+)/);
  if (byMatch) return byMatch[1];

  const dashMatch = title.match(/\s[-–—]\s+([A-Z][a-z]+ [A-Z][a-z]+)\s*$/);
  if (dashMatch) return dashMatch[1];

  return 'Unknown';
}

// BRO-3188: a SERP hit on a syndication host (msn, msnbctv.news, yahoo, aol...)
// is a reprint, never the review's outlet. Resolve it to the registered-outlet
// source URL (canonical / og:url / first in-body outlet link) so the review
// goes through the normal dedupe + guards under its real URL. Unresolvable
// reprints stay rejected (null).
const _isRegisteredOutletUrl = makeRegisteredOutletPredicate(_OUTLET_DOMAINS, _REGISTRY_DOMAIN_ALIASES);
const _syndicationCache = new Map(); // reprint url -> resolved url|null (Strategy 2 and 2b see the same hits)
async function resolveSerpHitUrl(rawUrl, showTitle) {
  if (!isSyndicationHost(rawUrl)) return rawUrl;
  if (!_syndicationCache.has(rawUrl)) _syndicationCache.set(rawUrl, await _resolveSyndicated(rawUrl, showTitle));
  return _syndicationCache.get(rawUrl);
}
async function _resolveSyndicated(rawUrl, showTitle) {
  const { fetchPage } = require('./lib/scraper');
  const resolved = await resolveSyndicatedHit(rawUrl, {
    fetch: async (u) => (await fetchPage(u, { skipVerify: true })).content,
    isRegisteredOutletUrl: _isRegisteredOutletUrl,
    isRejectedUrl: (u) => isBlockedReviewUrl(u),
  });
  if (!resolved) {
    console.log(`    [SKIP] Syndicated reprint, no registered-outlet source found: ${rawUrl}`);
    return null;
  }
  // A body-link is the weakest signal (reprint pages carry "related" links to
  // other reviews): require the target's own slug to name the show.
  if (resolved.via === 'body-link' && !serpResultMentionsShow('', resolved.url, showTitle)) {
    console.log(`    [SKIP] Syndicated reprint body-link does not name "${showTitle}": ${resolved.url}`);
    return null;
  }
  console.log(`    [SYNDICATION] ${rawUrl} -> ${resolved.url} (${resolved.via})`);
  return resolved.url;
}

function isAggregatorUrl(url) {
  return isBlockedReviewUrl(url);
}

function isReviewUrl(url, title) {
  const lower = (title || '').toLowerCase() + ' ' + (url || '').toLowerCase();
  return lower.includes('review') || lower.includes('critic') || lower.includes('verdict');
}

/**
 * Check if a SERP result title or URL mentions the target show.
 * Uses word-boundary matching so "Bug" doesn't match "debug", "Six" doesn't match "sixth".
 * Also checks URL slug and primary title (before : or -) for subtitled shows.
 */
const { serpResultMentionsShow } = require('./lib/serp-show-match');
const { passesProductionMatch } = require('./lib/production-match-gate');

/**
 * BRO-7162 F01: URL-first dedupe + byline prefetch. Returns {skip:true} for a duplicate article/named slot,
 * otherwise {pre} (the prefetch, reused for the write). An unknown-critic slot holding a different URL is
 * logged and queued in data/audit/discovery-slot-collisions.jsonl instead of silently dropped.
 */
async function prefetchWithSlotGate({ showId, showDir, url, criticName, canonicalOutletId }) {
  const dedupe = require('./lib/discovery-slot-dedupe');
  const norm = { normalizeOutlet, normalizeCritic };
  const input = { url, canonicalOutletId, criticName };
  const first = dedupe.decideBeforePrefetch(showDir, input, norm);
  if (first.action === 'skip') return { skip: true, reason: first.reason };
  const pre = await prefetchDiscoveredArticle(url, { criticName, outletId: canonicalOutletId, showId });
  if (first.action === 'proceed') return { skip: false, pre };
  const second = dedupe.decideAfterPrefetch(showDir, input, pre && pre.criticName, norm, first.slotFile);
  if (second.action === 'skip') return { skip: true, reason: second.reason };
  if (second.action === 'unresolved-collision') {
    console.log(`  [QUEUED] ${url}: byline unresolved and ${second.slotFile} holds a different review; recorded for review, not merged`);
    try {
      const f = path.join(__dirname, '..', 'data', 'audit', 'discovery-slot-collisions.jsonl');
      fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), showId, outletId: canonicalOutletId, url, slotFile: second.slotFile }) + '\n');
    } catch { /* telemetry only */ }
    return { skip: true, reason: 'unresolved-collision', queued: true };
  }
  return { skip: false, pre };
}

async function main() {
  if (!hasSerpProvider()) {
    console.error('Missing SERP provider keys (SCRAPINGBEE_API_KEY, BRIGHTDATA_TOKEN or SCRAPINGDOG_API_KEY) — need at least one');
    process.exit(1);
  }

  console.log('Opening Night Review Discovery');
  console.log('==============================\n');
  if (DRY_RUN) console.log('** DRY RUN — no files will be written **\n');

  // Load show data
  const showsData = loadJSON(SHOWS_PATH);
  if (!showsData) { console.error('Cannot load shows.json'); process.exit(1); }
  const showsArr = showsData.shows || showsData;
  const showsList = Array.isArray(showsArr) ? showsArr : Object.values(showsArr);

  const show = showsList.find(s => s.id === TARGET_SHOW || s.slug === TARGET_SHOW);
  if (!show) {
    console.error(`Show not found: ${TARGET_SHOW}`);
    process.exit(1);
  }

  const showId = show.id || show.slug;
  // BRO-6648 S1-T4: a show the opening-night lane holds is the lane's to write.
  if (!require('./lib/opening-night-lane/lease-guard').writableShowIds([showId], { label: 'discover' }).length) return;
  const showTitle = show.title;
  const year = (show.openingDate || '').substring(0, 4);

  const isWestEnd = isLondonMarket(show.category);
  const isOB = show.category === 'off-broadway';
  const marketLabel = isWestEnd ? 'West End' : isOB ? 'Off-Broadway' : 'Broadway';
  const reviewKeyword = reviewSearchKeyword(show);

  // Calculate tight opening-night date range for SERP filtering
  const DAY = 86400000;
  const opening = show.openingDate ? new Date(show.openingDate) : null;
  let dateFilter = '';
  if (opening) {
    const dateMin = new Date(opening.getTime() - 7 * DAY);
    const dateMax = new Date(opening.getTime() + 14 * DAY);
    const fmtD = d => d.toISOString().split('T')[0];
    dateFilter = ` after:${fmtD(dateMin)} before:${fmtD(dateMax)}`;
  }

  console.log(`Show: ${showTitle} (${showId})`);
  console.log(`Market: ${marketLabel}`);
  console.log(`Year: ${year}`);
  console.log(`Date filter: ${dateFilter ? `opening ±7/+14 days` : 'none (no opening date)'}`);
  console.log(`Tiers: ${TIERS.join(', ')}\n`);

  // Get existing URLs to dedup
  const existingUrls = getExistingUrls(showId);
  const outletCounts = getOutletReviewCounts(showId);
  console.log(`Existing review files: ${existingUrls.size} URLs\n`);

  // Ensure review-texts directory exists
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!DRY_RUN && !fs.existsSync(showDir)) {
    fs.mkdirSync(showDir, { recursive: true });
  }

  let discovered = 0;
  let searched = 0;
  let skippedDupe = 0;
  let skippedCovered = 0;
  let strategyOneCalls = 0; // attempts, so searches that throw still count against the cap

  // === Strategy 1: Site-specific SERP for each outlet ===
  const TIER1_OUTLETS = isWestEnd ? TIER1_OUTLETS_WE : TIER1_OUTLETS_BW;
  const TIER2_OUTLETS = isWestEnd ? TIER2_OUTLETS_WE : TIER2_OUTLETS_BW;
  const outletIds = [];
  if (TIERS.includes(1)) outletIds.push(...TIER1_OUTLETS);
  if (TIERS.includes(2)) outletIds.push(...TIER2_OUTLETS);
  // The opening-night workflow passes --tiers=1,2. Fringe coverage also needs the poller's specialist
  // sweep. BRO-7162 F07: Strategy 1 keeps calls for the news and broad queries (total cap unchanged),
  // the list is one entry per domain with covered domains removed first, it rotates by 12h run index so
  // every domain is reached over successive runs, and specialists sit inside the cap rather than behind
  // a general list long enough to use the whole budget.
  const specialistIds = show.category === 'off-west-end'
    ? getLondonSupplementalOutlets(_reg, new Set(), show).map(o => o.id)
    : [];
  const uncovered = id => (outletCounts.get(OUTLET_DOMAINS[id]) || 0) < 2;
  const plannedIds = planStrategyOneTargets(outletIds.filter(uncovered), specialistIds.filter(uncovered), id => OUTLET_DOMAINS[id], {
    cap: strategyOneCap(SERP_CALL_BUDGET),
    runIndex: Math.floor(Date.now() / (12 * 3600000)),
  });
  outletIds.length = 0;
  outletIds.push(...plannedIds);

  // Deduplicate outlet domains (some IDs map to same domain)
  const searchedDomains = new Set();

  console.log(`Strategy 1: Site-specific search (${outletIds.length} outlets)...`);

  for (const outletId of outletIds) {
    const domain = OUTLET_DOMAINS[outletId];
    if (!domain || searchedDomains.has(domain)) continue;
    searchedDomains.add(domain);

    // Skip outlets that already have 2+ reviews for this show (saves 25 SERP credits each)
    if ((outletCounts.get(domain) || 0) >= 2) {
      skippedCovered++;
      continue;
    }

    // Hard per-run SERP cap — applies to Strategy 1 too, so the budget actually
    // bounds total spend (ship-check: Codex + Claude) rather than only gating 2b
    // after Strategy 1 already overspent.
    if (!underSerpBudget() || strategyOneCalls >= strategyOneCap(SERP_CALL_BUDGET)) {
      console.log(`  ⚠ Strategy 1 stopped at ${searched} outlet searches (SERP budget ${SERP_CALL_BUDGET}, used ${_serpCallsUsed}); remaining budget kept for news + broad`);
      break;
    }

    const query = `site:${domain} "${showTitle}" ${reviewKeyword}${year ? ` ${year}` : ''}${dateFilter}`;

    strategyOneCalls++;
    try {
      const results = await searchGoogle(query, 3);
      searched++;

      for (const result of results) {
        const url = result.url || result.link;
        if (!url) continue;

        // Dedup check
        if (existingUrls.has(url.toLowerCase())) {
          skippedDupe++;
          continue;
        }

        // Skip non-review pages
        if (!isReviewUrl(url, result.title)) continue;

        // Skip results not about this show (SERP returns other reviews from same outlet/date)
        if (!serpResultMentionsShow(result.title, url, showTitle)) {
          console.log(`    [SKIP] Not about "${showTitle}": "${(result.title || '').slice(0, 70)}"`);
          continue;
        }

        // Skip results where URL year falls outside the show's production window
        const openYear = year && year.length === 4 ? parseInt(year) : null;
        const closeYear = show.closingDate ? new Date(show.closingDate).getFullYear() : null;
        if (openYear && isUrlYearOutsideWindow(url, openYear, closeYear, show)) {
          console.log(`    [SKIP] URL year outside production window for ${showId}`);
          continue;
        }

        // Zero-grace opening-night guard (BRO-736) — this whole script IS the
        // opening-night discovery path, so always apply it (isUrlYearOutsideWindow
        // above grants a -3y grace that let a 2024 same-title production's reviews
        // through for a 2026 revival; see scripts/lib/opening-night-discovery.js).
        if (isSerpUrlWrongProductionForOpeningNight(url, show)) {
          console.log(`    [SKIP] Embedded URL year doesn't match opening year (opening-night guard, BRO-736)`);
          continue;
        }
        // BRO-9180: a US outlet's piece on the Broadway run is not a review of a UK show.
        if (isUsProductionUrlForUkShow(show, url)) {
          console.log(`    [SKIP] URL names a Broadway/US production, ${showId} plays in the UK (BRO-9180)`);
          continue;
        }

        // Skip results whose title mentions a year far from this production
        if (namesOtherProductionYear(result.title, show.title, openYear)) {
          console.log(`    [SKIP] Title year outside window: "${result.title}"`);
          continue;
        }

        const criticName = extractCriticFromTitle(result.title || '');
        const discoveredOutletId = domainToOutletId(url) || outletId;

        console.log(`  FOUND: ${result.title?.slice(0, 80) || url}`);
        console.log(`         ${url}`);
        console.log(`         Outlet: ${discoveredOutletId}, Critic: ${criticName}`);

        if (!DRY_RUN) {
          const canonicalOutletId = normalizeOutlet(discoveredOutletId);
          const filename = generateReviewFilename(discoveredOutletId, criticName);
          const filepath = path.join(showDir, filename);

          // BRO-7162 F01: dedupe by article (URL), then by NAMED-critic slot; an unknown-critic slot never vetoes a
          // distinct URL before its byline is fetched.
          const _gate = await prefetchWithSlotGate({ showId, showDir, url, criticName, canonicalOutletId });
          if (_gate.skip) { skippedDupe++; continue; }
          const _pre = _gate.pre;
          // Route through createOrMergeReviewFile for Guard E (auto-flag
          // BWW Review-Roundup URLs) and URL-based outletId refinement
          // (resolveOutletFromUrl handles cases like metro.co.uk → metro-uk
          // that the local domainToOutletId fallback misses).
          const writeResult = createOrMergeReviewFile(showId, applyPrefetch({
            outletId: canonicalOutletId,
            outlet: getOutletDisplayName(canonicalOutletId) || result.title?.split(/[-–—|]/)[0]?.trim() || canonicalOutletId,
            criticName: criticName || 'Unknown',
            url,
            source: 'opening-night-discovery',
            fields: {
              publishDate: null,
              fullText: null,
              contentTier: 'excerpt',
            },
          }, _pre));
          if (writeResult.action === 'skipped') {
            console.log(`  skipped (${writeResult.reason}): ${url}`);
            continue;
          }
        }

        existingUrls.add(url.toLowerCase());
        discovered++;
      }
    } catch (err) {
      console.error(`  Error searching ${domain}: ${err.message}`);
    }

    // Rate limit between SERP calls
    await sleep(500);
  }

  // === Strategy 2: Google News SERP (ScrapingBee only — no BrightData news equivalent) ===
  console.log(`\nStrategy 2: Google News search...`);

  if (_scrapingBeeExhausted || !SCRAPINGBEE_KEY) {
    console.log('  Skipping news search (ScrapingBee exhausted or unavailable)');
  } else if (!underSerpBudget()) {
    console.log(`  Skipping news search (per-run SERP budget ${SERP_CALL_BUDGET} reached, used ${_serpCallsUsed})`);
  } else {
  const newsQuery = `"${showTitle}" ${reviewKeyword}${dateFilter}`;
  _serpCallsUsed++;
  try {
    // Routed through url-discovery.js's serpNewsQuery() (task #1005) so this
    // call's spend lands in data/audit/scraper-spend-ledger.jsonl — was a raw
    // store/google fetch that never called recordSbCall().
    const newsResult = await serpNewsQuery(newsQuery, { nbResults: 10 });
    if (newsResult === null) {
      console.log('    ⚠ No ScrapingBee key — skipping news search');
      throw new Error('SERP unavailable');
    }
    if (newsResult.exhausted) _scrapingBeeExhausted = true;
    // A transient failure (timeout, 5xx after retries) is NOT the same as a
    // genuine zero-result search — old hand-rolled retry loop threw here too,
    // which the outer catch logs and (unlike a real empty search) does NOT
    // count toward `searched`. Only exhaustion (no fallback provider for
    // news) proceeds to the empty-results path below (ship-check finding,
    // task #1005 — parity with prior per-caller retry behavior).
    if (newsResult.failed && !newsResult.exhausted) {
      throw new Error('News SERP call failed (non-exhaustion)');
    }
    const results = newsResult.results;
    searched++;

    for (const result of results) {
      const url = await resolveSerpHitUrl(result.url || result.link, showTitle);
      if (!url) continue;

      // Skip aggregators
      if (isAggregatorUrl(url)) continue;

      // Skip already known
      if (existingUrls.has(url.toLowerCase())) {
        skippedDupe++;
        continue;
      }

      // Skip non-reviews
      if (!isReviewUrl(url, result.title)) continue;

      // Skip results not about this show
      if (!serpResultMentionsShow(result.title, url, showTitle)) {
        console.log(`    [SKIP] Not about "${showTitle}": "${(result.title || '').slice(0, 70)}"`);
        continue;
      }

      // Skip results where URL year falls outside the show's production window
      const openYearNews = year && year.length === 4 ? parseInt(year) : null;
      const closeYearNews = show.closingDate ? new Date(show.closingDate).getFullYear() : null;
      if (openYearNews && isUrlYearOutsideWindow(url, openYearNews, closeYearNews, show)) {
        console.log(`    [SKIP] URL year outside production window for ${showId}`);
        continue;
      }

      // Zero-grace opening-night guard (BRO-736) — see Strategy 1's comment above.
      if (isSerpUrlWrongProductionForOpeningNight(url, show)) {
        console.log(`    [SKIP] Embedded URL year doesn't match opening year (opening-night guard, BRO-736)`);
        continue;
      }
      // BRO-9180: a US outlet's piece on the Broadway run is not a review of a UK show.
      if (isUsProductionUrlForUkShow(show, url)) {
        console.log(`    [SKIP] URL names a Broadway/US production, ${showId} plays in the UK (BRO-9180)`);
        continue;
      }

      // Skip results whose title mentions a year far from this production
      if (namesOtherProductionYear(result.title, show.title, openYearNews)) {
        console.log(`    [SKIP] Title year outside window: "${result.title}"`);
        continue;
      }

      const criticName = extractCriticFromTitle(result.title || '');
      const outletId = domainToOutletId(url) || 'unknown';

      console.log(`  FOUND (news): ${result.title?.slice(0, 80) || url}`);
      console.log(`         ${url}`);
      console.log(`         Outlet: ${outletId}, Critic: ${criticName}`);

      if (!DRY_RUN) {
        const canonicalOutletId = normalizeOutlet(outletId);
        const _gate = await prefetchWithSlotGate({ showId, showDir, url, criticName, canonicalOutletId });
        if (_gate.skip) { skippedDupe++; continue; }
        // Route through createOrMergeReviewFile for Guard E (auto-flag
        // BWW Review-Roundup URLs) and URL-based outletId refinement.
        const _pre = _gate.pre;
        const writeResult = createOrMergeReviewFile(showId, applyPrefetch({
          outletId: canonicalOutletId,
          outlet: getOutletDisplayName(canonicalOutletId) || canonicalOutletId,
          criticName: criticName || 'Unknown',
          url,
          source: 'opening-night-discovery',
          fields: {
            publishDate: null,
            fullText: null,
            contentTier: 'excerpt',
          },
        }, _pre));
        if (writeResult.action === 'skipped') {
          console.log(`  skipped (${writeResult.reason}): ${url}`);
          continue;
        }
      }

      existingUrls.add(url.toLowerCase());
      discovered++;
    }
  } catch (err) {
    console.error(`  Error in news search: ${err.message}`);
  }
  } // end else (ScrapingBee not exhausted)

  // === Strategy 2b: broad WEB search (open-ended) ===
  // Catches UNREGISTERED outlets that Strategy 1's outlet list and Strategy 2's
  // Google-News index both miss (e.g. London Theatre Direct + indie blogs).
  // Gated by passesProductionMatch() because a plain "{title} review" web search
  // returns OTHER productions of generic-title plays ("The Truth", "Much Ado",
  // "The Misanthrope") — a wrong-production review on a public page is worse than
  // a missing one (plan-review: User-Impact + Pre-mortem). Writes are tagged
  // source:'broad-web-serp' so they're traceable and pass the normal downstream
  // wrong-production/wrong-show classifier. Notion 38a637c5-416f-81a7.
  console.log(`\nStrategy 2b: broad web search (unregistered outlets)...`);
  // Day-0 guard: on opening morning SERP hasn't indexed the reviews yet, so a
  // broad "{title} review" search is most likely to surface OTHER productions —
  // the highest wrong-production risk for generic titles. Skip until day 1+
  // (ship-check: Claude). Mirrors the gather-side day-0 aggregators-only rule.
  const daysSinceOpening = opening ? Math.floor((Date.now() - opening.getTime()) / 86400000) : null;
  if (_serpUnavailable) {
    console.log('  Skipping broad web search (no SERP provider available)');
  } else if (daysSinceOpening !== null && daysSinceOpening < 1) {
    console.log('  Skipping broad web search on opening day (SERP not indexed; avoids early wrong-production hits)');
  } else if (!underSerpBudget()) {
    console.log(`  Skipping broad web search (per-run SERP budget ${SERP_CALL_BUDGET} reached, used ${_serpCallsUsed})`);
  } else {
    const webQuery = `"${showTitle}" ${reviewKeyword}${dateFilter}`;
    try {
      const results = await searchGoogle(webQuery, 10);
      searched++;
      let gated = 0;
      for (const result of results) {
        const url = await resolveSerpHitUrl(result.url || result.link, showTitle);
        if (!url) continue;
        if (isAggregatorUrl(url)) continue;
        if (existingUrls.has(url.toLowerCase())) { skippedDupe++; continue; }
        if (!isReviewUrl(url, result.title)) continue;
        if (!serpResultMentionsShow(result.title, url, showTitle)) {
          console.log(`    [SKIP] Not about "${showTitle}": "${(result.title || '').slice(0, 70)}"`);
          continue;
        }
        // Stronger production gate — broad search is the wrong-production risk.
        if (!passesProductionMatch({ title: result.title, url, description: result.description || result.snippet }, show)) {
          gated++;
          console.log(`    [SKIP] No production-match signal (broad web): "${(result.title || '').slice(0, 70)}"`);
          continue;
        }
        const openYearWeb = year && year.length === 4 ? parseInt(year) : null;
        const closeYearWeb = show.closingDate ? new Date(show.closingDate).getFullYear() : null;
        if (openYearWeb && isUrlYearOutsideWindow(url, openYearWeb, closeYearWeb, show)) {
          console.log(`    [SKIP] URL year outside production window for ${showId}`);
          continue;
        }
        // Zero-grace opening-night guard (BRO-736) — see Strategy 1's comment above.
        if (isSerpUrlWrongProductionForOpeningNight(url, show)) {
          console.log(`    [SKIP] Embedded URL year doesn't match opening year (opening-night guard, BRO-736)`);
          continue;
        }
        // BRO-9180: a US outlet's piece on the Broadway run is not a review of a UK show.
        if (isUsProductionUrlForUkShow(show, url)) {
          console.log(`    [SKIP] URL names a Broadway/US production, ${showId} plays in the UK (BRO-9180)`);
          continue;
        }
        // Title/snippet year-window (Strategy 1/2 parity, extended to the snippet):
        // a generic venue token (Lyric, Apollo, National...) can otherwise let a
        // same-venue review from a DIFFERENT year pass the gate. A year far from
        // the opening, with no near year present, is a wrong production.
        if (namesOtherProductionYear(`${result.title || ''} ${result.description || result.snippet || ''}`, show.title, openYearWeb)) {
          console.log(`    [SKIP] Year outside window (broad web): "${(result.title || '').slice(0, 70)}"`);
          continue;
        }
        const criticName = extractCriticFromTitle(result.title || '');
        const outletId = domainToOutletId(url) || 'unknown';
        console.log(`  FOUND (broad web): ${result.title?.slice(0, 80) || url}`);
        console.log(`         ${url}`);
        console.log(`         Outlet: ${outletId}, Critic: ${criticName}`);
        if (!DRY_RUN) {
          const canonicalOutletId = normalizeOutlet(outletId);
          const _gate = await prefetchWithSlotGate({ showId, showDir, url, criticName, canonicalOutletId });
          if (_gate.skip) { skippedDupe++; continue; }
          const _pre = _gate.pre;
          const writeResult = createOrMergeReviewFile(showId, applyPrefetch({
            outletId: canonicalOutletId,
            outlet: getOutletDisplayName(canonicalOutletId) || canonicalOutletId,
            criticName: criticName || 'Unknown',
            url,
            source: 'broad-web-serp',
            fields: {
              publishDate: null,
              fullText: null,
              contentTier: 'excerpt',
            },
          }, _pre));
          if (writeResult.action === 'skipped') {
            console.log(`  skipped (${writeResult.reason}): ${url}`);
            continue;
          }
        }
        existingUrls.add(url.toLowerCase());
        discovered++;
      }
      if (gated > 0) console.log(`  (${gated} result(s) rejected by production-match gate)`);
    } catch (err) {
      console.error(`  Error in broad web search: ${err.message}`);
    }
  }

  console.log(`\nResults: ${discovered} new reviews discovered, ${skippedDupe} duplicates skipped, ${skippedCovered} outlets skipped (2+ reviews), ${searched} SERP calls made, ${_serpCallsUsed} SERP budget used`);
  if (_scrapingBeeExhausted && BRIGHTDATA_TOKEN) {
    console.log('Note: ScrapingBee credits exhausted — used BrightData SERP as fallback');
  }
}

// BRO-8932: every SERP row this run bills was showId-null in the spend ledger (4,840 searches / 2.9d unattributed).
require('./lib/provider-telemetry').withSpendShow(TARGET_SHOW, main).catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
