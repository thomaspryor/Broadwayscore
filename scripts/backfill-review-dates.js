#!/usr/bin/env node
/**
 * backfill-review-dates.js — Fetch pages for undated reviews to extract publishDate.
 *
 * Lightweight alternative to collect-review-texts.js: only fetches the page to
 * extract datePublished from JSON-LD/meta tags. Does NOT re-collect full text.
 *
 * Usage:
 *   node scripts/backfill-review-dates.js [--limit=N] [--show=SHOW_ID] [--dry-run]
 *
 * Options:
 *   --limit=N            Max reviews to process (default: 50)
 *   --show=ID            Only process a specific show
 *   --dry-run            Show what would be updated without writing files
 *   --offset=N           Skip first N undated reviews (for batching)
 *   --domains=high-yield Only process reviews from high-yield domains (>70% date rate)
 *   --domains=a.com,b.com  Only process specific domains
 *   --opened-year=2026   Only shows whose openingDate is in these years (comma list), BRO-9312
 *   --prioritize         Sort high-yield domains first (even without --domains filter)
 *   --free-only          Only use free sources (cookies + Archive.org), no paid scrapers
 *   --live-only          Only undated reviews present in data/reviews.json (not with --recheck-dates)
 *   --retry-failed       Re-try reviews that previously failed (ignores dateBackfillAttempted marker)
 *   --recheck-dates      Instead of undated reviews, re-read the page date of reviews dated more than
 *                        2 days before opening night by a non-page source (needsOpeningWindowDateRecheck,
 *                        BRO-5674). Skips the URL and text pre-checks: only a page date replaces them.
 *
 * Source priority:
 *   1. URL pattern extraction (free, no fetch)
 *   2. Text regex from existing fullText (free, no fetch)
 *   3. Direct fetch with cookies (free, paywalled sites)
 *   4. Archive.org Wayback Machine (free)
 *   5. ScrapingBee/Bright Data (paid, only if --free-only NOT set)
 * Before the fetched batch, every undated candidate whose stored text already prints a dateline is dated
 * (printed-dateline.js: no fetch, so --limit and the attempted markers do not apply; BRO-9312).
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const axios = require('axios');

// Load .env if available (launchd/cron/worktree runs don't inherit a login shell)
require('./lib/load-env').loadEnv();

const { fetchPage, verifyFetchedUrl } = require('./lib/scraper');
const { safeWriteReview } = require('./lib/review-write-guard');
const { runPublishDateBackfillTriage } = require('./lib/publish-date-backfill-triage');
const { listShowDirs } = require('./lib/list-show-dirs');
const { parseOpenedYears, showOpenedIn, attemptBlocksSweep, flaggedOut } = require('./lib/backfill-opened-year');
const { loadLiveUndatedFilter } = require('./lib/backfill-live-reviews');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `backfill-review-dates.js — Fetch pages for undated reviews to extract publishDate.

Usage:
  node scripts/backfill-review-dates.js [options]
  node scripts/backfill-review-dates.js --help, -h    print this usage and exit

  --live-only    Only undated reviews present in data/reviews.json; incompatible with --recheck-dates
`;
const args = process.argv.slice(2);
const limit = parseInt(args.find(a => a.startsWith('--limit='))?.split('=')[1] || '50');
const showFilter = args.find(a => a.startsWith('--show='))?.split('=')[1];
const dryRun = args.includes('--dry-run');
const offset = parseInt(args.find(a => a.startsWith('--offset='))?.split('=')[1] || '0');
const domainMode = args.find(a => a.startsWith('--domains='))?.split('=')[1]; // high-yield, custom list, or omit for all
const prioritize = args.includes('--prioritize'); // sort by high-yield domains first
const freeOnly = args.includes('--free-only'); // skip paid scrapers (Archive.org + direct fetch only)
const liveOnly = args.includes('--live-only');
const retryFailed = args.includes('--retry-failed'); // re-try reviews that previously failed backfill
const openedYearArg = args.find(a => a.startsWith('--opened-year='))?.split('=')[1]; // BRO-9312: only shows opened in these years
const openedYears = parseOpenedYears(openedYearArg);
if (openedYearArg && !openedYears) { console.error('ERROR: --opened-year takes 4-digit years, e.g. 2026 or 2025,2026'); process.exit(1); }
const recheckDates = args.includes('--recheck-dates'); // BRO-5674: re-read early non-page dates
const { needsOpeningWindowDateRecheck, isDateRecheckCandidate, resolvePageDateReplacement } = require('./lib/publish-date-provenance');

// Rate limit Archive.org to ~6 req/min (CDX limit is ~15/min)
let lastArchiveRequest = 0;
const ARCHIVE_MIN_DELAY_MS = 1500;

// Domains with >70% existing date rate — HTML fetching works well on these
const HIGH_YIELD_DOMAINS = new Set([
  'hollywoodreporter.com', 'ew.com', 'nydailynews.com', 'vulture.com',
  'timeout.com', 'variety.com', 'theatermania.com', 'wsj.com', 'nypost.com',
  'deadline.com', 'observer.com', 'talkinbroadway.com', 'ny1.com',
  'telegraph.co.uk', 'newyorktheatreguide.com', 'standard.co.uk',
  'theaterlife.com', 'ft.com', 'whatsonstage.com', 'independent.co.uk',
  'thestage.co.uk', 'chicagotribune.com', 'nytimes.com', 'washingtonpost.com',
  'theguardian.com', 'npr.org', 'latimes.com', 'usatoday.com',
]);

// Domains that never/rarely have structured date metadata — skip to save API credits
const { SKIP_DOMAINS } = require('./lib/date-backfill-skip-domains');

// --- Date extraction from HTML: shared with collect-review-texts.js (BRO-5674) ---
const { pageDatePreferringRecord, normalizeExtractedDate } = require('./lib/html-publish-date');
const { backfillDateRefusal, storedTextDateline } = require('./lib/gap-acceptance');
const { wpRestPublishDate } = require('./lib/wp-rest-publish-date');

function extractDateFromText(text) {
  if (!text || text.length < 50) return null;
  const first500 = text.substring(0, 500);
  // Skip context words that indicate run dates, not publish dates
  const contextWords = /(?:running|runs|through|until|closes|closing|opened|opens|previews|performances)/i;

  const datePatterns = [
    /(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}/gi,
    /\d{1,2}(?:st|nd|rd|th)?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December),?\s+\d{4}/gi,
  ];

  const found = [];
  for (const pat of datePatterns) {
    let m;
    while ((m = pat.exec(first500)) !== null) {
      // Check surrounding context — reject if near run/closing date words
      const start = Math.max(0, m.index - 30);
      const context = first500.substring(start, m.index + m[0].length + 30);
      if (!contextWords.test(context)) {
        found.push(m[0]);
      }
    }
  }

  if (found.length === 1) {
    return normalizeExtractedDate(found[0]);
  }
  return null;
}

// Mark a review file as "attempted but failed" to skip on future runs.
// Writes dateBackfillAttempted + reason to avoid wasted re-processing.
function markAttempted(filePath, reason) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (recheckDates) {
      // A dated file keeps its date; record the recheck separately so the
      // undated sweep's marker means what it always meant.
      data.dateRecheckAttempted = new Date().toISOString();
      data.dateRecheckAttemptReason = reason;
      safeWriteReview(filePath, data);
      return;
    }
    if (freeOnly) {
      // BRO-9312: any free-only failure says nothing about the paid scrapers, so it must not bury the file for
      // them. Own marker; only free-only runs honour it, and only for 30 days (an Archive snapshot may appear).
      data.dateBackfillFreeAttempted = new Date().toISOString();
      safeWriteReview(filePath, data);
      return;
    }
    data.dateBackfillAttempted = new Date().toISOString();
    data.dateBackfillAttemptReason = reason;
    safeWriteReview(filePath, data);
  } catch (e) { /* don't fail the whole run over this */ }
}

// --- Free fetchers (no API credits) ---

/**
 * Fetch HTML from Archive.org Wayback Machine. Free, no credits.
 * Uses the availability API to find the closest snapshot.
 */
async function fetchFromArchiveOrg(url) {
  // Rate limit
  const elapsed = Date.now() - lastArchiveRequest;
  if (elapsed < ARCHIVE_MIN_DELAY_MS) {
    await new Promise(r => setTimeout(r, ARCHIVE_MIN_DELAY_MS - elapsed));
  }
  lastArchiveRequest = Date.now();

  // Check availability
  const availUrl = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
  // BRO-8099: archive-cdx throws e.kind === 'archive_auth_required' for the IA refusal.
  const avail = await require('./lib/archive-cdx').fetchArchiveIndexJson(availUrl, { timeoutMs: 15000 });
  const snapshot = avail?.archived_snapshots?.closest;
  if (!snapshot || !snapshot.url) {
    throw new Error('No archive snapshot');
  }

  // Fetch the archived page
  const resp = await axios.get(snapshot.url, {
    timeout: 30000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    maxRedirects: 5,
  });
  return { html: resp.data, archiveTimestamp: snapshot.timestamp };
}

/**
 * Fetch HTML directly with cookies (for paywalled domains where we have cookies).
 * Free, no credits — local fetch + cookie jar.
 */
async function fetchWithCookies(url) {
  const { loadCookiesForDomain } = require('./lib/cookie-loader');
  const { fetchSignedIn } = require('./lib/cookie-redirect-walk');
  const domain = new URL(url).hostname.replace(/^www\./, '');
  const cookies = loadCookiesForDomain(domain);
  if (!cookies || cookies.length === 0) {
    throw new Error(`No cookies for ${domain}`);
  }

  // Build Cookie header
  const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

  const resp = await fetchSignedIn(url, {
    signal: AbortSignal.timeout(30000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      'Cookie': cookieHeader,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
    },
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return { html: require('./lib/archive-first').refuseStageAccountHtml(url, await resp.text()) }; // BRO-10119
}

// --- Main ---

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  if (liveOnly && recheckDates) throw new Error('--live-only cannot be combined with --recheck-dates');
  const isLiveUndated = liveOnly
    ? loadLiveUndatedFilter(path.join(__dirname, '..', 'data', 'reviews.json'), {
      normalizeOutlet: require('./lib/review-normalization').normalizeOutlet,
      normalizeCritic: require('./lib/review-normalization').normalizeCritic,
    }) : null;
  const baseDir = path.join(__dirname, '..', 'data', 'review-texts');
  if (!fs.existsSync(baseDir)) {
    console.error('ERROR: data/review-texts/ not found');
    process.exit(1);
  }

  // Find all undated reviews with URLs
  const shows = listShowDirs(baseDir);

  let showById = new Map();
  {
    try {
      const sj = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
      showById = new Map((sj.shows || sj).map(s => [s.id, s]));
    } catch (e) {
      if (recheckDates || openedYears) {
        console.error('ERROR: --recheck-dates / --opened-year need data/shows.json');
        process.exit(1);
      }
    }
  }

  // BRO-9312: a run over recent shows (the daily 15-page sweep) spends its pages on reviews that are on the site
  // first. In folder order six of seven pages went to files the site does not show.
  let liveFirst = null;
  if (openedYears && !recheckDates) {
    try {
      const { normalizeOutlet, normalizeCritic } = require('./lib/review-normalization');
      liveFirst = isLiveUndated || loadLiveUndatedFilter(path.join(__dirname, '..', 'data', 'reviews.json'), { normalizeOutlet, normalizeCritic });
    } catch (e) { console.log(`Live reviews not put first: ${e.message}`); }
  }

  const candidates = [];
  const printed = [];
  let skippedDomain = 0;
  let skippedAttempted = 0;
  let skippedNotLive = 0;
  for (const show of shows) {
    if (showFilter && show !== showFilter) continue;
    if (openedYears && !showOpenedIn(showById.get(show), openedYears)) continue;
    const dir = path.join(baseDir, show);
    const files = fs.readdirSync(dir).sort().filter(f => f.endsWith('.json'));
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        const wanted = recheckDates
          ? isDateRecheckCandidate(data, showById.get(show))
          : !data.publishDate;
        if (wanted && data.url && !(recheckDates ? (data.wrongProduction || data.wrongShow) : flaggedOut(data))) {
          // Filter both the unbounded printed-dateline pass and the fetched batch.
          if (isLiveUndated && !isLiveUndated(show, data)) { skippedNotLive++; continue; }
          if (!recheckDates && !domainMode) {
            const p = storedTextDateline(data, { show: showById.get(show) || null });
            if (p && p.skip) console.log(`  – ${show}/${file}: printed dateline ${p.skip}`);
            else if (p) { printed.push({ show, file, filePath: path.join(dir, file), ...p }); continue; }
          }
          // Skip previously-attempted files unless --retry-failed is set
          const attempted = recheckDates ? data.dateRecheckAttempted : attemptBlocksSweep(data, { freeOnly });
          if (attempted && !retryFailed) { skippedAttempted++; continue; }

          let domain;
          try { domain = new URL(data.url).hostname.replace(/^www\./, ''); } catch { continue; }

          // Skip known-zero-yield domains
          if (SKIP_DOMAINS.has(domain)) { skippedDomain++; continue; }

          // Domain filter: only include specified domains
          if (domainMode === 'high-yield' && !HIGH_YIELD_DOMAINS.has(domain)) continue;
          if (domainMode && domainMode !== 'high-yield') {
            // Custom comma-separated domain list
            const customDomains = new Set(domainMode.split(',').map(d => d.trim()));
            if (!customDomains.has(domain)) continue;
          }

          const isHighYield = HIGH_YIELD_DOMAINS.has(domain);
          candidates.push({ show, file, url: data.url, filePath: path.join(dir, file), domain, isHighYield, live: !!liveFirst && liveFirst(show, data) });
        }
      } catch (e) { /* skip invalid JSON */ }
    }
  }

  // Sort: high-yield domains first (when --prioritize or --domains=high-yield)
  if (prioritize || domainMode === 'high-yield') {
    candidates.sort((a, b) => {
      if (a.isHighYield && !b.isHighYield) return -1;
      if (!a.isHighYield && b.isHighYield) return 1;
      return 0;
    });
  }

  if (liveFirst) candidates.sort((a, b) => Number(b.live) - Number(a.live));

  console.log(`Found ${candidates.length} ${recheckDates ? 'early-dated reviews to recheck' : 'undated reviews'} with URLs`);
  if (liveOnly) console.log(`Live-only: skipped ${skippedNotLive} reviews absent or already dated in the live feed, or excluded locally`);
  if (skippedDomain > 0) console.log(`Skipped ${skippedDomain} reviews from zero-yield domains`);
  if (skippedAttempted > 0) console.log(`Skipped ${skippedAttempted} reviews already attempted (use --retry-failed to retry)`);
  console.log(`Domain filter: ${domainMode || 'all (no filter)'}`);
  if (offset > 0) console.log(`Skipping first ${offset}`);

  const batch = candidates.slice(offset, offset + limit);
  console.log(`Processing batch of ${batch.length} (limit=${limit}, offset=${offset})`);
  if (dryRun) console.log('DRY RUN — no files will be modified');

  let extracted = 0, failed = 0, errors = 0;
  const touchedFiles = new Set();

  // BRO-9312: the stored text already prints the date; no fetch, so not part of the batch.
  let printedDated = 0;
  for (const p of printed) {
    if (dryRun) { console.log(`  ✓ ${p.show}/${p.file}: ${p.date} printed in the stored text (${p.method})`); printedDated++; continue; }
    const data = JSON.parse(fs.readFileSync(p.filePath, 'utf8'));
    if (data.publishDate) continue;
    // Read again from the file being written: its text or url may have changed since the scan.
    const t = storedTextDateline(data, { show: showById.get(p.show) || null });
    if (!t || t.skip) { console.log(`  – ${p.show}/${p.file}: changed since the scan${t ? `, printed dateline ${t.skip}` : ''}`); continue; }
    console.log(`  ✓ ${p.show}/${p.file}: ${t.date} printed in the stored text (${t.method})`);
    data.publishDate = t.date;
    data.dateSource = 'text-regex-backfill';
    const result = safeWriteReview(p.filePath, data);
    if (result && result.wrote === false) continue;
    printedDated++;
    touchedFiles.add(path.relative(baseDir, p.filePath));
  }
  console.log(`Dated from the stored text's own dateline: ${printedDated} of ${printed.length}`);

  for (let i = 0; i < batch.length; i++) {
    const { show, file, url, filePath } = batch[i];
    console.log(`\n[${i + 1}/${batch.length}] ${show}/${file}`);
    console.log(`  URL: ${url.substring(0, 100)}`);

    try {
      // A date parsed from the URL is never stored as publishDate (BRO-5614, CLAUDE.md
      // rule 3). The page's own date, found below, is the only source; a dateless
      // file is dated at rebuild time by resolveBackfillPublishDate.

      // Pre-check: try text-based extraction from existing fullText (free)
      {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (data.fullText && !recheckDates) {
          // Same vetoes as the dateline pass: a date refused there is not written here (BRO-9312).
          const t = storedTextDateline(data, { show: showById.get(show) || null, readDate: extractDateFromText });
          if (t && t.skip) console.log(`  – Text date ${t.skip}`);
          const textDate = t && t.date;
          if (textDate) {
            console.log(`  ✓ Date from text regex (no fetch needed): ${textDate}`);
            if (!dryRun) {
              data.publishDate = textDate;
              data.dateSource = 'text-regex-backfill';
              const result = safeWriteReview(filePath, data);
              if (result && result.wrote === false) { failed++; continue; }
              touchedFiles.add(path.relative(baseDir, filePath));
            }
            extracted++;
            continue;
          }
        }
      }

      // Try free sources first (no API credits). --recheck-dates tries the
      // live page (paid chain) before archive.org: an archived copy is only a
      // fallback there (dateSource html-archive-org is not trusted, BRO-5674).
      let html = null;
      let dateSource = null;

      const tryCookies = async () => {
        try {
          const result = await fetchWithCookies(url);
          if (result.html && result.html.length > 500) {
            html = result.html;
            dateSource = 'html-cookies';
            console.log('  → Got HTML via cookies (free)');
          }
        } catch (e) { /* try next */ }
      };
      const tryArchive = async () => {
        try {
          const result = await fetchFromArchiveOrg(url);
          if (result.html && result.html.length > 500) {
            html = result.html;
            dateSource = 'html-archive-org';
            console.log(`  → Got HTML via Archive.org (free, snapshot=${result.archiveTimestamp})`);
          }
        } catch (e) { /* try next */ }
      };
      // BRO-7272: free plain HTTP (no paid or browser fallback). Most outlets are not
      // paywalled; before this a --free-only sweep could only use cookies/archive.org
      // and left e.g. New York Theatre Guide reviews undated.
      const tryDirect = async () => {
        try {
          const result = await fetchPage(url, { timeout: 15000, directOnly: true });
          const h = typeof result === 'string' ? result : (result?.html || result?.content || '');
          // directOnly skips the scraper's own verification, so a dead URL that redirects to a section page
          // or the homepage must be rejected here or it would be dated with that page's date.
          const vr = h && h.length > 500 ? verifyFetchedUrl(h, url) : null;
          if (vr && !vr.verified) console.log(`  [rejected:${vr.reason}] direct fetch`);
          if (vr && vr.verified) {
            html = h;
            dateSource = 'html-direct';
            console.log('  → Got HTML via direct fetch (free)');
          }
        } catch (e) { /* try next */ }
      };
      const tryPaid = async () => {
        if (freeOnly) return;
        try {
          const result = await fetchPage(url, { timeout: 15000 });
          html = typeof result === 'string' ? result : (result?.html || result?.content || '');
          if (html && html.length > 100) {
            dateSource = 'html-paid';
            console.log('  → Got HTML via paid scraper');
          } else {
            html = null;
          }
        } catch (e) { /* fall through */ }
      };
      for (const step of recheckDates ? [tryCookies, tryDirect, tryPaid, tryArchive] : [tryCookies, tryDirect, tryArchive, tryPaid]) {
        if (html) break;
        await step();
      }

      if (!html) {
        console.log(freeOnly ? '  ✗ No free source available' : '  ✗ All sources failed');
        failed++;
        // BRO-5769: without a marker the scheduled free-only sweep re-picks the same unreachable files every
        // week and starves the rest. BRO-9312: undated mode marks too (own free-run marker, see markAttempted),
        // or the daily sweep re-picks the same unreachable files forever. --retry-failed retries them.
        if (!dryRun && (recheckDates || freeOnly)) markAttempted(filePath, freeOnly ? 'no-free-source' : 'all-sources-failed');
        continue;
      }

      // BRO-9312: a WordPress page without date metadata names its own REST record (one free direct request;
      // the ingest path already does this, BRO-8710). Live pages only: an archived copy rewrites the link.
      const date = await pageDatePreferringRecord(html, url, dateSource === 'html-archive-org' ? null : () => wpRestPublishDate(html, url));

      if (date) {
        console.log(`  ✓ Extracted date: ${date} (${dateSource})`);
        extracted++;
        const current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        // Never store a date implausible for this production (another run's page, a recent-posts date): kept as a
        // candidate. needsDateRecheck only on a dated record, or the recheck sweep would store it later.
        const refusal = backfillDateRefusal(date, current, showById.get(show) || null);
        if (refusal) {
          console.log(`  ✗ Not stored, kept as pageDateCandidate: ${refusal}`);
          extracted--;
          failed++;
          if (!dryRun) {
            current.pageDateCandidate = date;
            current.pageDateCandidateSource = dateSource;
            if (current.publishDate) current.needsDateRecheck = true;
            safeWriteReview(filePath, current);
            markAttempted(filePath, 'page-date-implausible');
          }
          continue;
        }
        // BRO-5674: a page date more than 7 days from the stored one replaces it
        // only when the stored date is already in doubt (early, non-page).
        const decision = resolvePageDateReplacement({
          storedDate: recheckDates ? current.publishDate : null,
          pageDate: date,
          allowDivergent: recheckDates && needsOpeningWindowDateRecheck(current, showById.get(show)),
        });
        if (!decision.replace) {
          console.log(`  ✗ Page date ${date} is ${decision.divergentDays} days from stored ${current.publishDate}: kept as pageDateCandidate`);
          extracted--;
          failed++;
          if (!dryRun) {
            current.pageDateCandidate = date;
            current.pageDateCandidateSource = dateSource;
            current.needsDateRecheck = true;
            current.dateRecheckAttempted = new Date().toISOString();
            current.dateRecheckAttemptReason = 'page-date-diverges';
            safeWriteReview(filePath, current);
          }
        } else if (!dryRun) {
          const data = current;
          if (recheckDates && data.publishDate !== date) console.log(`  → replaces ${data.publishDate} (${data.dateSource || 'no dateSource'})`);
          delete data.pageDateCandidate;
          delete data.pageDateCandidateSource;
          data.publishDate = date;
          data.dateSource = dateSource;
          data.dateReadAt = new Date().toISOString(); // BRO-9922: an older file's date may have been read today by the timezone-aware reader
          delete data.dateBackfillAttempted;
          delete data.dateBackfillFreeAttempted; // clear failed marker on success
          delete data.dateRecheckAttempted;
          // A live-page date is trusted; an archived copy keeps the file marked (BRO-5674).
          // Marked attempted too, so the next sweep does not refetch the same snapshot (--retry-failed does).
          if (dateSource === 'html-archive-org' && recheckDates) {
            data.needsDateRecheck = true;
            data.dateRecheckAttempted = new Date().toISOString();
            data.dateRecheckAttemptReason = 'archive-copy-only';
          } else {
            delete data.needsDateRecheck;
          }
          const result = safeWriteReview(filePath, data, { force: true });
          if (result && result.wrote === false) {
            extracted--;
            failed++;
          } else {
            touchedFiles.add(path.relative(baseDir, filePath));
          }
        }
      } else {
        console.log('  ✗ No date in HTML metadata');
        failed++;
        if (!dryRun) markAttempted(filePath, 'no-date-in-html');
      }
    } catch (e) {
      console.log(`  ✗ Error: ${e.message}`);
      errors++;
      if (!dryRun) markAttempted(filePath, `error:${e.message.substring(0, 50)}`);
    }

    // Rate limiting: 2 seconds between fetches
    if (i < batch.length - 1) {
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  runPublishDateBackfillTriage({ touchedFiles, dryRun, repoRoot: path.resolve(__dirname, '..') });

  console.log(`\n=== SUMMARY ===`);
  console.log(`Processed: ${batch.length}`);
  console.log(`Dates extracted: ${extracted} (${(extracted / batch.length * 100).toFixed(0)}%)`);
  console.log(`No date found: ${failed}`);
  console.log(`Errors: ${errors}`);
  console.log(`Remaining undated: ${candidates.length - offset - extracted}`);

  process.exit(0);
}

// Never run on require() (BRO-5261 S11: a load test wrote corpus files).
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
