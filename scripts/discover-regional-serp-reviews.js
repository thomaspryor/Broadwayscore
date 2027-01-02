#!/usr/bin/env node
/**
 * discover-regional-serp-reviews.js — SERP review discovery for regional
 * (pre-Broadway tryout) shows, beyond aggregator (BWW/Playbill Verdict) roundups.
 *
 * Regional shows only get reviews that happen to land in a roundup article.
 * gather-reviews.js's isLikelyTourReview() guard (review-guards.js:741) has no
 * carve-out for market='regional' showIds and would reject exactly the local
 * coverage (BroadwayWorld city subdirectories, local papers) that IS the
 * legitimate signal for a regional tryout — so nothing else searches for it.
 * Dolly Nashville proof: BroBible + Bethany Writes were page-1 Google results
 * invisible to the pipeline until found manually 2026-07-19 (Notion 3a3637c5).
 *
 * Pipeline per show:
 *   1. Build one SERP query: "{title}" review {city} (city parsed from venue).
 *   2. serpQuery() from lib/url-discovery.js — Bright Data first, ScrapingBee
 *      fallback, date-windowed to the show's run to avoid cross-production noise.
 *   3. Filter results to URLs whose domain resolves unambiguously to a
 *      REGISTERED outlet (outlet-registry.json) — unregistered domains are
 *      logged as candidates for manual onboarding, never auto-ingested.
 *   4. Skip URLs the show already has a review file for (idempotent).
 *   5. urlLooksLikeReview() sanity filter (rejects /tag/, /ticket, etc).
 *   6. Ingest survivors via ingest-review-from-url.js (same guard chain as the
 *      /submit-review form — operatorTrust:false, subject to all content guards).
 *
 * National tours (market 'tour') are searched too, with "{title}" national
 * tour review in place of the city (BRO-4509).
 *
 * Usage:
 *   node scripts/discover-regional-serp-reviews.js [--show=ID[,ID]] [--time-budget-min=N] [--dry-run]
 *
 * Each run also reads Google News for free (lib/regional-news-discovery.js, BRO-10446) and searches every current
 * show every 4 to 5 days (lib/regional-search-pick.js). A UK show also gets the links in its Best of Theatre round-up,
 * free (lib/uk-roundup-reviews.js, BRO-10515). Off: UK_ROUNDUPS_DISABLED=1.
 *
 * Cost: one SERP query per show plus up to 4 follow-ups for hidden links (lib/regional-hidden-results.js), at most
 * 60 shows a day: typically 180 queries, 300 at worst (about $9 to $15 a month). Bright
 * Data is the default primary provider (see url-discovery.js), so ScrapingBee
 * usage should stay near zero. The workflow sets SERP_SB_MAX_CALLS_PER_RUN to
 * bound worst-case batch-wide SERP cost — SB_CREDIT_BUDGET only bounds the
 * page-fetch inside each spawned ingest-review-from-url.js subprocess (resets
 * per-process, does not accumulate across shows/candidates).
 */

'use strict';

require('./lib/cli-help').exitOnHelp(module);
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
// Labels every ingest-review-from-url.js run this script starts (BRO-6588).
process.env.INGEST_CALLER = process.env.INGEST_CALLER || 'discover-regional-serp-reviews';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ingestFailureReason } = require('./lib/ingest-failure-reason');
const { serpQuery } = require('./lib/url-discovery');
const { selectDiscoveryShows, buildDiscoveryQuery, buildDiscoveryDateRange, tourCandidateIsTour, normalizeUrl, looksLikeAggregationOrReaction, resolveRegisteredOutlet } = require('./lib/regional-serp-discovery');
const { urlLooksLikeReview } = require('./lib/review-guards');
const { isNonReviewUrl } = require('./lib/serp-non-review-url');
const { _parseDomain } = require('./lib/outlet-canonicalize');
const { validateSerpCandidate } = require('./lib/serp-candidate-validator');
const { serpCensusPreflight } = require('./lib/serp-census-preflight');
const { pickShows, mergeStamps, localOutletIndex, MAX_SHOWS_PER_RUN } = require('./lib/regional-search-pick');
const { discoverRegionalNews, isNotThisStagingsReview } = require('./lib/regional-news-discovery');
const { addHiddenResults } = require('./lib/regional-hidden-results');
const { roundupLinksFor } = require('./lib/uk-roundup-reviews');
const { isUkTourVenue, isUkRegionalVenue } = require('./lib/market-label');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

// Hard cap on ingest subprocess wall time. A slow/paywalled fetch (WSJ took
// ~2min in testing) must not be allowed to eat the workflow's 20-min budget
// across every show in the pool — one bad URL fails, the rest still run.
const INGEST_TIMEOUT_MS = 3 * 60 * 1000;

const ROOT = path.join(__dirname, '..');
const REVIEW_TEXTS_DIR = path.join(ROOT, 'data', 'review-texts');
const AUDIT_PATH = path.join(ROOT, 'data', 'audit', 'regional-serp-discovery.json');

const args = process.argv.slice(2);
function getArg(name) {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split('=').slice(1).join('=') : null;
}
function hasFlag(name) {
  return args.includes(`--${name}`);
}

const showFilter = getArg('show');
const dryRun = hasFlag('dry-run');
// Free Google News search beside the paid one (BRO-10446). Off: REGIONAL_NEWS_DISABLED=true.
const newsOn = process.env.REGIONAL_NEWS_DISABLED !== 'true';
// Stop cleanly before the job's timeout; shows not reached stay least recently searched, so they go first next run.
const budget = createRunBudget(parseTimeBudgetMin(args));

const readAudit = () => { try { return JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf8')); } catch { return {}; } };
const readDirect = (u) => require('./lib/scraper').fetchPage(u, { directOnly: true });
let _local = null;
function isLocalOutlet(show, url) {
  if (!_local) {
    const read = (f) => { try { return require(path.join(ROOT, 'data', f)); } catch { return {}; } };
    const r = read('reviews.json');
    _local = localOutletIndex(read('shows.json').shows || [], Array.isArray(r) ? r : r.reviews);
  }
  const set = _local[show.city];
  return Boolean(set && set.has(resolveRegisteredOutlet(url)));
}

function getExistingUrls(showId) {
  const urls = new Set();
  const dir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(dir)) return urls;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      for (const u of [data.url, ...(Array.isArray(data.alternateUrls) ? data.alternateUrls : [])]) if (u) urls.add(u.toLowerCase().replace(/\/$/, ''));
    } catch {
      // skip unreadable file
    }
  }
  return urls;
}

function selectRegionalShows() {
  const showsData = require(path.join(ROOT, 'data', 'shows.json'));
  return selectDiscoveryShows(showsData.shows, showFilter);
}


function ingestUrl(showId, url, outletId) {
  if (dryRun) {
    console.log(`  [dry-run] would ingest ${outletId}: ${url}`);
    return { action: 'dry-run' };
  }
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(__dirname, 'ingest-review-from-url.js'), `--show=${showId}`, `--url=${url}`, `--outlet=${outletId}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: INGEST_TIMEOUT_MS }
    );
    if (/✅ Created/.test(out)) return { action: 'new', log: out };
    if (/✅ Updated/.test(out)) return { action: 'updated', log: out };
    return { action: 'skipped', log: out };
  } catch (e) {
    const output = (e.stdout || '') + (e.stderr || '');
    const reason = e.signal === 'SIGTERM' ? `timed out after ${INGEST_TIMEOUT_MS / 1000}s` : ((e.stderr || '').split('\n').find((l) => l.includes('❌')) || ingestFailureReason(e)).trim(); // the child marks its refusal; registry warnings come first
    console.log(`  ✗ ingest failed for ${url}: ${reason}`);
    return { action: 'error', log: output };
  }
}

async function processShow(show) {
  const query = buildDiscoveryQuery(show);
  if (!query) {
    console.log(`⚠️  ${show.id}: could not parse city from venue "${show.venue}" — skipping`);
    return { showId: show.id, skipped: 'no-city' };
  }

  console.log(`\n${show.id} — query: ${query}`);

  const allShows = require(path.join(ROOT, 'data', 'shows.json')).shows;
  const dateRange = buildDiscoveryDateRange(show);
  const existingUrls = getExistingUrls(show.id);
  const hiddenRows = [];
  let serp = await serpQuery(query, { nbResults: 10, dateRange, preferSpeed: false, hiddenRows });
  // Null means every provider failed. News pages are still ingested, but the show is not marked as searched, and a run
  // where the paid search failed for every show still goes red.
  const serpFailed = serp === null || serp === undefined;
  let newsOk = null;
  let unfinished = false;
  if (!serpFailed && show.market !== 'tour') {
    const h = await addHiddenResults(show, serp, hiddenRows, {
      // The same dates as the first search: a headline can open like an earlier staging's review on the same site.
      search: (q) => serpQuery(q, { nbResults: 5, dateRange, preferSpeed: false }),
      isOutlet: (u) => !!resolveRegisteredOutlet(u), knownUrls: existingUrls, budget,
    });
    if (h.followed) console.log(`  hidden links: ${hiddenRows.length}, looked up ${h.followed}, found ${h.found}`);
    serp = h.results;
  }
  let results = serp;
  // National tours have their own daily search by stop (discover-tour-stop-reviews.js).
  if (newsOn && show.market !== 'tour') {
    const news = await discoverRegionalNews(show, {
      shows: allShows,
      skipUrl: (u) => existingUrls.has(normalizeUrl(u)) || isNonReviewUrl(u),
      isLocal: (u) => isLocalOutlet(show, u),
      fetchPageImpl: (u) => require('./lib/scraper').fetchPage(u, { directOnly: true }),
    }, budget).catch((e) => { console.log(`  ✗ Google News: ${e.message}`); return { ok: false, items: [], unproven: 0 }; });
    newsOk = news.ok;
    unfinished = !!news.stopped;
    console.log(news.ok ? `  Google News: ${news.items.length} new review page(s), ${news.unproven} not shown to be this production` : '  ✗ Google News feed did not load');
    const fromNews = new Set(news.items.map((i) => normalizeUrl(i.url)));
    // News first: its headline is already checked, and the same page from the search would be refused for a URL with no title in it.
    if (news.items.length) results = [...news.items, ...(serp || []).filter((r) => !fromNews.has(normalizeUrl(r.url)))];
  }

  // A UK show's round-up links every review its compilers found, for this title at this theatre (BRO-10515).
  if (process.env.UK_ROUNDUPS_DISABLED !== '1' && (isUkTourVenue(show.venue) || isUkRegionalVenue(show.venue))) {
    try {
      const links = await roundupLinksFor(show, { fetchPage: readDirect }, budget);
      const seen = new Set(links.map((l) => normalizeUrl(l.url)));
      console.log(`  Best of Theatre: ${links.length} review link(s) in its round-up`);
      if (links.length) results = [...links.map((l) => ({ ...l, fromNews: true })), ...(results || []).filter((r) => !seen.has(normalizeUrl(r.url)))];
    } catch (e) { console.log(`  ✗ Best of Theatre: ${e.message}`); }
  }

  if (results === null || results === undefined) {
    // serpQuery returns null when every provider failed (revoked key,
    // exhausted quota) and [] for a real empty search. Recording null as
    // "0 candidates" would read as a searched-and-empty week.
    console.log('  ✗ SERP provider chain returned nothing (provider failure, not an empty search)');
    return { showId: show.id, query, newsOk, serpFailed: true, ingested: [], newOutletCandidates: [] };
  }
  if (results.length === 0) {
    console.log('  (no SERP results)');
    return { showId: show.id, query, newsOk, unfinished, candidates: 0, ingested: [], newOutletCandidates: [] };
  }

  const ingested = [];
  const newOutletCandidates = [];
  let skippedExisting = 0;
  let skippedUnregistered = 0;
  let skippedNotReview = 0;

  for (const r of results) {
    if (budget.exceeded()) { unfinished = true; console.log('  run budget used up; the rest of this show waits for the next run'); break; }
    const url = r.url;
    if (!url) continue;
    const norm = normalizeUrl(url);
    if (existingUrls.has(norm)) {
      skippedExisting++;
      continue;
    }
    if (isNonReviewUrl(url) || (!r.fromNews && !urlLooksLikeReview(url, show.title)) || looksLikeAggregationOrReaction(url, r.title, show.title)) {
      skippedNotReview++;
      continue;
    }
    // Cross-market / wrong-production hard-marker check (same guard collect-outlet-reviews.js
    // and gather-reviews.js's SERP path rely on) — cheap, synchronous, no network cost.
    const candidate = { url, title: r.title, snippet: r.description };
    const validation = validateSerpCandidate({ show, candidate });
    if (!validation.ok) {
      console.log(`  · rejected by validateSerpCandidate (${validation.reason}): ${url}`);
      skippedNotReview++;
      continue;
    }
    if (!tourCandidateIsTour(show, candidate)) {
      console.log(`  · rejected (tour candidate without tour marker): ${url}`);
      skippedNotReview++;
      continue;
    }
    const outletId = resolveRegisteredOutlet(url);
    if (!outletId) {
      const domain = _parseDomain(url);
      console.log(`  · unregistered domain (candidate for onboarding): ${domain} — ${url}`);
      newOutletCandidates.push({ url, domain, title: r.title || null, ...(r.fromNews ? { fromNews: true } : {}) });
      skippedUnregistered++;
      continue;
    }

    // News pages were checked above; a national tour has its own search by stop.
    if (!r.fromNews && show.market !== 'tour' && await isNotThisStagingsReview(show, candidate, {
      shows: allShows, isLocal: (u) => isLocalOutlet(show, u), readPage: async (u) => (await require('./lib/scraper').fetchPage(u, { directOnly: true }) || {}).content,
    })) {
      console.log(`  · rejected (news, or not this staging): ${url}`);
      skippedNotReview++;
      continue;
    }

    console.log(`  → candidate: ${outletId} — ${url}`);
    const result = ingestUrl(show.id, url, outletId);
    if (result.action === 'new' || result.action === 'updated') {
      console.log(`    ✅ ${result.action}: ${outletId}`);
      ingested.push({ url, outletId, action: result.action, ...(r.fromNews ? { fromNews: true } : {}) });
    } else if (result.action === 'dry-run') {
      ingested.push({ url, outletId, action: 'dry-run' });
    } else {
      console.log(`    (${result.action})`);
    }
  }

  console.log(
    `  summary: ${ingested.length} ingested, ${skippedExisting} already-known, ` +
    `${skippedUnregistered} unregistered-domain, ${skippedNotReview} not-review-shaped`
  );

  return {
    showId: show.id,
    query,
    newsOk,
    ...(serpFailed ? { serpFailed: true } : {}),
    ...(unfinished ? { unfinished } : {}),
    candidates: results.length,
    ingested,
    newOutletCandidates,
    skippedExisting,
    skippedUnregistered,
    skippedNotReview,
  };
}

async function main() {
  // Precondition (BRO-4139 cousin): keyless, serpQuery returns null for every
  // show, processShow records `candidates: 0`, and the audit log is rewritten
  // with a fresh lastRun, identical to a real "searched, found nothing" week.
  // Refuse instead; the scheduled workflow passes both keys, so a keyless run
  // there means a dropped secret and should go red.
  const preflight = serpCensusPreflight(process.env, {
    disableVar: null,
    consequence:
      'Every regional show would record 0 SERP candidates and the audit log would be '
      + 'rewritten with a fresh lastRun, indistinguishable from a real empty week. Refusing to run.',
    workflowHint: '.github/workflows/discover-regional-serp-reviews.yml',
  });
  if (!preflight.ok) {
    console.error(`::error::regional SERP discovery preflight failed — ${preflight.reason}`);
    process.exit(1);
  }

  let shows = selectRegionalShows();
  const poolIds = shows.map((s) => s.id);
  const prevAudit = readAudit();
  if (!showFilter) {
    const r = pickShows(shows, prevAudit.searchedAt);
    shows = r.shows;
    console.log(`Pool of ${poolIds.length}: ${r.current} of ${r.currentTotal} current shows searched first (${r.overdue} more due, next run), ${shows.length - r.current} older ones (cap ${MAX_SHOWS_PER_RUN})`);
  }
  console.log(`Regional SERP discovery — ${shows.length} show(s) in pool${dryRun ? ' (dry-run)' : ''}`);
  if (shows.length === 0) {
    console.log(showFilter ? `No regional/tour show found matching --show=${showFilter}` : 'No regional or tour shows in the discovery window.');
    return;
  }

  // One show's failure (SERP provider exception, etc.) must not abort the
  // whole run — the audit log and rebuild trigger for every other show's
  // real ingests would be lost with it.
  const perShow = [];
  // Only the full run keeps the audit file: it is the one writer, and a --show run's few rows used to replace everyone's.
  // Written after every show, so a cancelled job still remembers what it searched.
  const startedAt = new Date().toISOString();
  const saveAudit = () => {
    if (dryRun || showFilter || !perShow.some((r) => !r.skipped && !r.error && !r.serpFailed)) return;
    // A show that failed outright is stamped too, or it would hold a slot every day; a provider outage is not its fault.
    const done = perShow.filter((r) => !r.serpFailed && !r.unfinished).map((r) => r.showId);
    fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
    fs.writeFileSync(AUDIT_PATH, JSON.stringify({ lastRun: startedAt, searchedAt: mergeStamps(prevAudit.searchedAt, done, poolIds, startedAt), shows: perShow }, null, 2));
  };
  for (const show of shows) {
    if (budget.exceeded()) { console.log(`\nRun budget used up after ${perShow.length} of ${shows.length} show(s); the rest go first next run.`); break; }
    try {
      perShow.push(await processShow(show));
    } catch (e) {
      console.error(`✗ ${show.id} failed: ${e.message}`);
      perShow.push({ showId: show.id, error: e.message });
    }
    saveAudit();
  }

  const totalIngested = perShow.reduce((n, s) => n + (s.ingested ? s.ingested.length : 0), 0);
  const totalCandidateOutlets = perShow.reduce((n, s) => n + (s.newOutletCandidates ? s.newOutletCandidates.length : 0), 0);
  console.log(`\nDone. ${totalIngested} review(s) ingested across ${shows.length} show(s). ${totalCandidateOutlets} unregistered-outlet candidate(s) logged.`);

  const searched = perShow.filter((r) => !r.skipped && !r.error);
  const serpFailed = searched.filter((r) => r.serpFailed);
  if (searched.length > 0 && serpFailed.length === searched.length) {
    console.error(`::error::SERP provider chain failed for all ${searched.length} regional show(s) — not writing the audit log (it would read as an empty week).`);
    process.exit(1);
  }
  if (serpFailed.length > 0) console.warn(`::warning::SERP provider failure for ${serpFailed.length}/${searched.length} regional show(s): ${serpFailed.map((r) => r.showId).join(', ')}`);

  const news = perShow.filter((r) => r.newsOk !== undefined && r.newsOk !== null);
  if (news.length > 0 && news.every((r) => !r.newsOk)) console.warn(`::warning::Google News did not load for any of ${news.length} show(s); only the paid search ran.`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Regional SERP discovery failed:', e.stack || e.message);
    process.exit(1);
  });
}

