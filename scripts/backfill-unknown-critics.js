#!/usr/bin/env node
/**
 * Backfill unknown outlets and critics across ALL review sources.
 *
 * Phase A: Outlet resolution (local, no HTTP) — resolves "unknown" outletId from URL domain
 * Phase B: Critic enrichment (HTTP fetch) — extracts author from review page HTML
 *
 * Usage:
 *   node scripts/backfill-unknown-critics.js [options]
 *
 * Options:
 *   --dry-run         Show what would change without modifying files
 *   --limit=N         Process at most N files per phase
 *   --outlets-only    Run only Phase A (outlet resolution)
 *   --critics-only    Run only Phase B (critic enrichment)
 *   --skip-http       Skip HTTP fetches in Phase B (only use existing extractedByline)
 *   --source=X        Filter to specific source (e.g., playbill-verdict, showscore)
 *   --show=X          Filter to specific show directory
 *   --outlet-id=X,Y   Filter to specific outletId(s), comma-separated
 *   --time-budget-min=N  Wall-clock budget in minutes for Phase B's HTTP
 *                     fetch loop (0/omitted = unlimited)
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');

// Load .env if available (launchd/cron/worktree runs don't inherit a login shell)
require('./lib/load-env').loadEnv();

const { safeWriteReview, safeRenameReview, safeUnlinkReview, shouldSkipLockedEnrichment } = require('./lib/review-write-guard');
const { mergeUniqueReviewFields } = require('./lib/merge-review-fields');
const { listShowDirs } = require('./lib/list-show-dirs');
const { pageReaderVersion } = require('./lib/outlet-page-author');
const { createFetchErrorBreaker } = require('./lib/fetch-error-breaker');

let lockedSkipCount = 0;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const outletsOnly = args.includes('--outlets-only');
const criticsOnly = args.includes('--critics-only');
const skipHttp = args.includes('--skip-http');
const limitArg = args.find(a => a.startsWith('--limit='));
const limit = limitArg ? parseInt(limitArg.split('=')[1]) : 0;
const sourceArg = args.find(a => a.startsWith('--source='));
const sourceFilter = sourceArg ? sourceArg.split('=')[1] : null;
const showArg = args.find(a => a.startsWith('--show='));
const showFilter = showArg ? showArg.split('=')[1] : null;
const outletIdArg = args.find(a => a.startsWith('--outlet-id='));
const outletIdFilter = outletIdArg ? new Set(outletIdArg.split('=')[1].split(',')) : null;

const reviewsDir = 'data/review-texts';
const normalization = require('./lib/review-normalization');
const { isValidAuthorName, cleanAuthorName } = require('./lib/content-quality');
// BRO-7798: the shared byline reader (outlet rules first), never extractAuthorFromHtml directly.
const { readPageBylineForShow } = require('./lib/page-byline-for-show');
const { resolveOutletFromUrl, getOutletDisplayName } = require('./lib/review-normalization');
const { fetchPage, cleanup: cleanupScraper } = require('./lib/scraper');
const { withSpendShow } = require('./lib/provider-telemetry'); // BRO-8325: per-show spend attribution
const { isJunkCriticName, nameFromJunkCriticName } = require('./lib/byline-recovery');
const { extractBylineFromText } = require('./lib/byline-from-text');
const { extractCriticFromFullText, needsCriticBackfill } = require('./lib/critic-byline-backfill');

const { displayCriticName } = require('./lib/critic-display-name');
const { shouldFillDefaultCritic } = require('./lib/critic-fill-rules');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

const USAGE = `backfill-unknown-critics.js — Backfill unknown outlets and critics across ALL review sources.

Usage:
  node scripts/backfill-unknown-critics.js [options]
  node scripts/backfill-unknown-critics.js --help, -h    print this usage and exit
`;
const timeBudget = createRunBudget(parseTimeBudgetMin(args));
// --- Names that are NOT theater critics (outlet names, wire service labels, etc.) ---
const REJECT_NAMES = new Set([
  'condé nast', 'conde nast', 'the associated press', 'associated press',
  'ap', 'reuters', 'staff', 'staff writer', 'editorial', 'editor',
  'admin', 'administrator', 'contributor', 'guest', 'anonymous',
  'broadway world', 'broadwayworld', 'broadway.com', 'playbill',
  'the new yorker', 'the guardian', 'variety', 'the wrap',
  'the hollywood reporter', 'the daily beast', 'entertainment weekly',
  'ny1', 'time out', 'timeout', 'new york times', 'the new york times',
  'bww news desk', 'broadway news desk', 'news desk',
  'financial times', 'the stage', 'the playlist', 'the reviews hub',
]);

function isRejectName(name) {
  if (!name || name.length < 4) return true;
  if (isJunkCriticName(name)) return true;
  if (REJECT_NAMES.has(name.toLowerCase())) return true;
  if (/^(the |a |an )/i.test(name) && !name.includes(' ')) return true;
  if (name.includes(',') && name.split(',').length > 2) return true;
  if (/\band\b/i.test(name) && name.split(/\band\b/i).length > 2) return true;
  if (name.includes('http') || name.includes('.com')) return true;
  if (name === name.toUpperCase() && name.length > 5) return true;
  if (name === name.toLowerCase()) return true;
  if (/^(reviewed by|written by|by |photo |image |credit)/i.test(name)) return true;
  if (/^(staff|desk|team|wire|bureau|press|agency|service)/i.test(name)) return true;
  if (/^(updated|originally|published|posted|modified|created)\s/i.test(name)) return true;
  if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s/i.test(name)) return true;
  if (!name.includes(' ')) return true;
  return false;
}

let _outlets = null;
/**
 * The stored name is one the site drops, such as the outlet's own ("All That Dazzles", "The Reviews
 * Hub - London"), so the review goes out unnamed. A one-person site shown by name ("Keith Gow") is
 * not, nor an outlet whose registry defaultCritic the rebuild fills in without a page read.
 */
function publishesUnnamed(data) {
  if (displayCriticName(data.criticName, data.outletId)) return false;
  if (!_outlets) _outlets = require('../data/outlet-registry.json').outlets;
  return !shouldFillDefaultCritic(_outlets[data.outletId]);
}

// --- Scan all review files ---
function scanReviewFiles() {
  const dirs = listShowDirs(reviewsDir).filter(d => {
    if (showFilter && d !== showFilter) return false;
    return true;
  });

  const unknownOutlets = [];
  const unknownCritics = [];

  for (const d of dirs) {
    const files = fs.readdirSync(path.join(reviewsDir, d)).filter(f =>
      isReviewTextFile(f)
    );
    for (const f of files) {
      try {
        const filePath = path.join(reviewsDir, d, f);
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

        if (sourceFilter && data.source !== sourceFilter) continue;
        if (outletIdFilter && !outletIdFilter.has(data.outletId)) continue;

        const entry = { dir: d, file: f, filePath, outletId: data.outletId, url: data.url || '', data };

        if ((!data.outletId || data.outletId === 'unknown') && data.url) {
          unknownOutlets.push(entry);
        }

        // BRO-4502: a junk byline ("Read more articles by X", "Sam - Admin",
        // "nick730") is as unnamed as Unknown; Phase B re-reads it through the
        // same guarded applyPageByline path.
        // BRO-10093: so is any name the site refuses to show (publishesUnnamed); this job used to
        // skip those, so nothing ever read the page.
        if (needsCriticBackfill(data.criticName) && data.url) {
          unknownCritics.push(entry);
        } else if (data.url && publishesUnnamed(data)) {
          unknownCritics.push({ ...entry, placeholderNamed: true });
        }
      } catch {}
    }
  }

  return { unknownOutlets, unknownCritics };
}

// --- HTTP fetch via scraper infrastructure (Bright Data → ScrapingBee → Playwright) ---
async function fetchHtml(url) {
  try {
    const result = await fetchPage(url);
    if (result && result.content && result.content.length > 100) {
      return { html: result.content };
    }
    return { html: null };
  } catch (e) {
    return { html: null, error: e.message };
  }
}

// --- Update file and optionally rename ---
// Joe Turner postmortem P0 #2 (2026-04-26): criticName + outletId are
// non-PROTECTED — safeWriteReview's lockedOverride does not block them.
// shouldSkipLockedEnrichment short-circuits the whole update on locked files
// so a manually-canonical record can't have its byline silently rewritten by
// HTML extraction or domain re-aliasing.
function updateReviewFile(filePath, dir, oldFile, outletId, criticName, data) {
  const skip = shouldSkipLockedEnrichment(data);
  if (skip.skip) {
    lockedSkipCount++;
    return { renamed: false, lockedSkipped: true };
  }

  if (criticName) data.criticName = criticName;
  if (outletId && typeof outletId === 'string' && outletId !== data.outletId) {
    data.outletId = outletId;
    data.outlet = getOutletDisplayName(outletId) || outletId;
  }

  const crit = typeof data.criticName === 'string' ? data.criticName : 'unknown';
  const out = typeof data.outletId === 'string' ? data.outletId : 'unknown';
  const normalizedCritic = normalization.normalizeCritic(crit);
  const normalizedOutlet = normalization.normalizeOutlet(out);
  const newFile = `${normalizedOutlet}--${normalizedCritic}.json`;
  const newPath = path.join(reviewsDir, dir, newFile);

  if (oldFile === newFile) {
    if (!dryRun) {
      const r = safeWriteReview(filePath, data);
      if (r.lockedSkipped) lockedSkipCount++;
    }
    return { renamed: false, newFile };
  }

  if (fs.existsSync(newPath)) {
    return { renamed: false, duplicate: true, newFile };
  }

  if (!dryRun) {
    const renameResult = safeRenameReview(filePath, newPath, { newData: data });
    if (renameResult.skipped === 'locked') {
      lockedSkipCount++;
      return { renamed: false, lockedSkipped: true };
    }
    if (renameResult.skipped === 'conflict') {
      // TOCTOU: another writer created newPath between our existsSync check
      // above and the rename. Treat as duplicate.
      return { renamed: false, duplicate: true, newFile };
    }
    if (!renameResult.wrote) {
      return { renamed: false };
    }
  }

  return { renamed: true, newFile };
}


// --- Phase A: Outlet resolution (local, no HTTP) ---
function phaseA(unknownOutlets) {
  console.log('\n=== PHASE A: Outlet Resolution (local) ===');
  const toProcess = limit ? unknownOutlets.slice(0, limit) : unknownOutlets;
  console.log(`Found ${unknownOutlets.length} files with unknown outlet, processing ${toProcess.length}`);

  let resolved = 0;
  let duplicatesRemoved = 0;
  let keptCount = 0;
  let renamed = 0;
  let noMatch = 0;
  const unresolvedDomains = new Map(); // domain → count

  for (let i = 0; i < toProcess.length; i++) {
    const u = toProcess[i];
    const urlResult = resolveOutletFromUrl(u.url);
    const newOutletId = urlResult ? urlResult.outletId : null;

    if (!newOutletId) {
      noMatch++;
      try {
        const hostname = new URL(u.url).hostname.replace(/^www\./, '');
        unresolvedDomains.set(hostname, (unresolvedDomains.get(hostname) || 0) + 1);
      } catch {}
      continue;
    }

    const fileResult = updateReviewFile(u.filePath, u.dir, u.file, newOutletId, null, u.data);
    resolved++;

    if (fileResult.duplicate) {
      // BRO-5130: this path deleted the source with no merge at all, so a
      // person's clear (or the source's text) vanished with it. Fold it through
      // the same guarded merge the rebuild's stale-filename passes use; any
      // result other than 'merged' (flagged or human-cleared source) keeps it.
      const targetPath = path.join(reviewsDir, u.dir, fileResult.newFile);
      let targetData;
      try {
        targetData = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      } catch (e) {
        keptCount++;
        console.log(`  [${i+1}] KEPT (unreadable target): ${u.dir}/${u.file}; ${fileResult.newFile}: ${e.message}`);
        continue;
      }
      const mergeResult = mergeUniqueReviewFields(targetData, u.data);
      if (mergeResult.action !== 'merged') {
        keptCount++;
        console.log(`  [${i+1}] KEPT (${mergeResult.action}): ${u.dir}/${u.file} duplicates ${fileResult.newFile} but carries a flag or human clear`);
        continue;
      }
      if (!dryRun) {
        if (mergeResult.changed) {
          const w = safeWriteReview(targetPath, targetData);
          if (w.lockedSkipped) lockedSkipCount++;
          // The merged fields (and the absorbed mergedDuplicates URL) live only
          // in memory until this write lands; deleting the source now loses them.
          if (!w.wrote) {
            keptCount++;
            console.log(`  [${i+1}] KEPT (target write refused): ${u.dir}/${u.file}`);
            continue;
          }
        }
        // Honor _locked on the duplicate-delete path (ship-check P0 2026-04-29).
        // The rename path went through safeRenameReview; this delete path was a
        // raw fs.unlinkSync that bypassed _locked. Migrate it too.
        const u1 = safeUnlinkReview(u.filePath);
        if (u1.lockedSkipped) {
          lockedSkipCount++;
          console.log(`  [${i+1}] LOCKED-SKIP: ${u.dir}/${u.file} would be a duplicate of ${fileResult.newFile} but is _locked — kept`);
          continue;
        }
        if (u1.skipped) { keptCount++; continue; }
      }
      duplicatesRemoved++;
      if (duplicatesRemoved <= 10) {
        console.log(`  [${i+1}] DUPE: ${u.dir}/${u.file} → ${fileResult.newFile} already exists`);
      }
      continue;
    }

    if (fileResult.renamed) renamed++;

    if (i < 20 || i % 100 === 0) {
      console.log(`  [${i+1}] ${fileResult.renamed ? 'RENAME' : 'UPDATE'}: ${u.dir}/${u.file} → ${newOutletId}`);
    }
  }

  console.log(`\nPhase A Results${dryRun ? ' (DRY RUN)' : ''}:`);
  console.log(`  Resolved: ${resolved}`);
  console.log(`  Renamed: ${renamed}`);
  console.log(`  Duplicates removed: ${duplicatesRemoved}`);
  console.log(`  Duplicates kept (flagged or human-cleared): ${keptCount}`);
  console.log(`  No match: ${noMatch}`);

  if (unresolvedDomains.size > 0) {
    const sorted = Array.from(unresolvedDomains.entries()).sort((a, b) => b[1] - a[1]);
    console.log(`\n  Unresolved domains (add to outlet-registry.json):`);
    for (const [domain, count] of sorted.slice(0, 20)) {
      console.log(`    ${domain}: ${count} files`);
    }
  }

  return { resolved, renamed, duplicatesRemoved, noMatch, unresolvedDomains };
}

// --- Phase B: Critic enrichment (HTTP fetch) ---
//
// BRO-4485. Phase B used to take unknownCritics.slice(0, limit) in directory
// order with no memory of attempts, so each 4x-daily run re-fetched the same
// head of the list and ~1,155 Unknown reviews were never reached (the NYT
// Degenerates review sat Unknown with "By Helen Shaw" on the page). It also
// deleted the --unknown file whenever a named file existed, which can drop a
// scored review when the named sibling is flagged (the #27 pattern).
//
// Now: flagged/locked/manual files are skipped, open shows come first, every
// attempt is stamped (criticBackfillAttempt) and a file is not retried for
// CRITIC_RETRY_DAYS, and every write goes through review-file-writer's
// applyPageByline (plausible name, not an outlet name, not a credited
// creative, not an aggregator URL, no sibling with this URL/critic, rename at
// once). Nothing is ever deleted here.
const CRITIC_RETRY_DAYS = 14;
const namedShows = new Set(); // shows where a review got its critic in this run
// Which generation of stored-text readers a no-author stamp was made with (BRO-7165). Bump it when an
// outlet reader is added to byline-from-text.js / critic-byline-backfill.js: files stamped by an older
// generation whose text now names the critic skip the cooldown once. 3 = The 100 Word Review sign-off. 5 = LouReviews hand-off line.
const STORED_TEXT_VERSION = 5;
// A fetch error says nothing about the page (scraper outage, credits out),
// so it cools down for a day, not two weeks. fetch-error-breaker.js stops a run
// whose failures span several sites instead of stamping its whole batch.
const FETCH_ERROR_RETRY_DAYS = 1;

/**
 * Pure: which Unknown-critic entries to try this run, in order.
 * Verbatim-name junk bylines first (no fetch), then files hasFreeName(u)
 * says the stored text already names (no fetch), then open/previews shows,
 * then never-attempted, then oldest attempt.
 */
function orderCriticCandidates(entries, { openShowIds = new Set(), now = Date.now(), retryDays = CRITIC_RETRY_DAYS, hasFreeName = null } = {}) {
  const eligible = entries.filter(u => {
    const d = u.data || {};
    if (d.wrongProduction || d.duplicateOf || d._locked === true || d.criticNameManual) return false;
    const attempt = d.criticBackfillAttempt;
    const at = attempt && Date.parse(attempt.at);
    if (!at) return true;
    // BRO-7165: a cooldown exists to avoid re-fetching a page; a name the stored text already
    // prints costs no fetch, so a no-author stamp from before a pattern existed must not hide it.
    if (attempt.result === 'no-author' && attempt.textV !== STORED_TEXT_VERSION && d.fullText && extractCriticFromFullText(u.outletId || d.outletId, d.fullText, { showTitle: d.showTitle })) return true;
    // BRO-9989: the same for a page rule written after the stamp; that page is worth one more fetch.
    if (attempt.result === 'no-author' && (attempt.pageV || 0) < pageReaderVersion(u.outletId || d.outletId)) return true;
    const days = attempt.result === 'fetch-error' ? FETCH_ERROR_RETRY_DAYS : retryDays;
    return at <= now - days * 24 * 3600 * 1000;
  });
  const lastAt = u => (u.data.criticBackfillAttempt && Date.parse(u.data.criticBackfillAttempt.at)) || 0;
  // BRO-4502: junk bylines that carry the real name verbatim cost no fetch,
  // so they go first; behind ~1,150 Unknowns at 150/run they waited days.
  const verbatim = u => (nameFromJunkCriticName(u.data.criticName) ? 0 : 1);
  // Computed once per entry: hasFreeName may run the extractors and writer guards.
  const free = new Map(eligible.map(u => [u, typeof hasFreeName === 'function' && verbatim(u) === 1 && hasFreeName(u) ? 0 : 1]));
  return eligible.sort((a, b) => {
    if (verbatim(a) !== verbatim(b)) return verbatim(a) - verbatim(b);
    if (free.get(a) !== free.get(b)) return free.get(a) - free.get(b);
    const ao = openShowIds.has(a.dir) ? 0 : 1;
    const bo = openShowIds.has(b.dir) ? 0 : 1;
    if (ao !== bo) return ao - bo;
    return lastAt(a) - lastAt(b);
  });
}

/**
 * A byline already on file for this Unknown entry, no fetch: the collector's
 * extractedByline (Strategy 1), else the stored fullText (Strategy 1b, BRO-171:
 * talkinbroadway prints "Theatre Review by <Name> - <date>" in the body).
 * outletRule: the name came from this outlet's own printed-credit rule (byline-from-text.js),
 * the only source trusted enough to jump the queue; the generic readers and an old collector
 * extractedByline have misread epigraphs and line breaks ("Anton Chekhov", "Ross\n\nAndrew").
 * @returns {{critic: string, method: 'extractedByline'|'stored-text', outletRule?: true}|null}
 */
function storedBylineFor(u) {
  const d = (u && u.data) || {};
  if (d.extractedByline && d.extractedByline !== 'Unknown' && !isRejectName(d.extractedByline)
    && !(u.placeholderNamed && !displayCriticName(d.extractedByline, d.outletId))) { // the same hidden name again: read the text
    return { critic: d.extractedByline, method: 'extractedByline' };
  }
  if (!d.fullText) return null;
  // Outlets that print the critic as a credit line in the article (South London "writes X",
  // All That Dazzles "Review by X", Time Out "Written by X <role>"): read it from the text first.
  // BRO-7165: then the head/closing-credit patterns (markaspen, firstnightmagazine,
  // a-youngish-perspective, Plays International in any town) before the generic HTML guess.
  const printed = extractBylineFromText(u.outletId, d.fullText);
  if (printed && printed.known && printed.name) {
    return isRejectName(printed.name) ? null : { critic: printed.name, method: 'stored-text', outletRule: true };
  }
  const fromText = (extractCriticFromFullText(u.outletId, d.fullText, { showTitle: d.showTitle }) || {}).name
    || readPageBylineForShow({ html: d.fullText, text: d.fullText, url: u.url, outletId: u.outletId && u.outletId !== 'unknown' ? u.outletId : undefined }).criticName;
  return fromText && !isRejectName(fromText) ? { critic: fromText, method: 'stored-text' } : null;
}

function loadOpenShowIds() {
  try {
    const raw = JSON.parse(fs.readFileSync('data/shows.json', 'utf8'));
    const shows = Array.isArray(raw) ? raw : (raw.shows || []);
    return new Set(shows.filter(x => x.status === 'open' || x.status === 'previews').map(x => x.id));
  } catch { return new Set(); }
}

function stampAttempt(u, result) {
  if (dryRun) return;
  u.data.criticBackfillAttempt = { at: new Date().toISOString(), result, textV: STORED_TEXT_VERSION, pageV: pageReaderVersion(u.outletId || u.data.outletId) };
  const r = safeWriteReview(u.filePath, u.data);
  if (r && r.lockedSkipped) lockedSkipCount++;
}

const CRITIC_FETCH_WORKERS = 4;

function hostKey(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return String(url); }
}

/**
 * Pure scheduling: run task(0..total-1), `workers` at a time, taking the first waiting item whose
 * keyOf(i) (its site) is not already being read. shouldStop(started, waiting) is asked right before
 * each start, so nothing begins after the budget is spent; a task resolving false stops new starts.
 * Items already running finish; the first error is thrown once they have.
 */
async function runCriticPool({ total, workers, keyOf, shouldStop, task }) {
  const waiting = Array.from({ length: total }, (_, i) => i);
  const busy = new Set();
  const running = new Set();
  let started = 0;
  let stopped = false;
  let failure = null;
  for (;;) {
    while (!stopped && running.size < workers && waiting.length) {
      const at = waiting.findIndex((i) => !busy.has(keyOf(i)));
      if (at < 0) break;
      if (shouldStop(started, waiting.length)) { stopped = true; break; }
      const [i] = waiting.splice(at, 1);
      const key = keyOf(i);
      started++;
      busy.add(key);
      const run = (async () => {
        try { if ((await (async () => task(i))()) === false) stopped = true; }
        catch (e) { stopped = true; failure = failure || e; }
        finally { busy.delete(key); running.delete(run); }
      })();
      running.add(run);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  if (failure) throw failure;
}

async function phaseB(unknownCritics) {
  console.log('\n=== PHASE B: Critic Enrichment ===');
  const { applyPageByline } = require('./lib/review-file-writer');
  const { extractArticleTextFromUrl } = require('./lib/article-extractor');
  // BRO-5572: a file whose stored text names a critic by the outlet's own credit rule, which the
  // writer guards accept, costs no fetch, so it goes ahead of the fetch queue; behind ~3,700 due
  // files at 150 per 12-minute run, ~180 such files waited days while the budget went on fetches.
  const freeName = (u) => {
    const s = storedBylineFor(u);
    if (!s || !s.outletRule) return false;
    try {
      return applyPageByline(u.filePath, u.data, { showId: u.dir, criticName: s.critic, source: s.method, dryRun: true, placeholderNamed: u.placeholderNamed }).applied === true;
    } catch { return false; }
  };
  const ordered = orderCriticCandidates(unknownCritics, { openShowIds: loadOpenShowIds(), hasFreeName: freeName });
  // The limit counts files tried; ones skipped because their site kept failing do not use it up.
  const toProcess = ordered;
  const maxTried = limit || ordered.length;
  console.log(`Found ${unknownCritics.length} files with unknown or junk critic, ${ordered.length} due (not flagged, not tried in ${CRITIC_RETRY_DAYS}d), processing up to ${Math.min(maxTried, ordered.length)}`);

  const counts = { applied: 0, refused: 0, noAuthor: 0, fetchError: 0, skippedHttp: 0, siteFailing: 0 };
  const refusals = {};
  const breaker = createFetchErrorBreaker();

  // BRO-10093: one page at a time read ~60 a run against ~3,000 waiting. Pages of different sites are
  // read side by side; everything up to the first await, and each write, still runs alone.
  const processOne = async (i) => {
    const u = toProcess[i];
    const tryName = (critic, method, pageText = null) => {
      try {
        return applyPageByline(u.filePath, u.data, { showId: u.dir, criticName: critic, source: method, pageText, dryRun, placeholderNamed: u.placeholderNamed });
      } catch (e) {
        return { applied: false, reason: `error:${e.message.slice(0, 60)}` };
      }
    };
    const report = (res, critic, method) => {
      if (res.applied) {
        counts.applied++;
        namedShows.add(u.dir);
        if (counts.applied <= 40 || i % 100 === 0) {
          console.log(`  [${i + 1}] ${dryRun ? 'WOULD NAME' : 'NAMED'} (${method}): ${u.dir}/${u.file} → ${critic}${res.newPath ? ` (${path.basename(res.newPath)})` : ''}`);
        }
        return;
      }
      counts.refused++;
      refusals[res.reason] = (refusals[res.reason] || 0) + 1;
      stampAttempt(u, `refused:${res.reason}`);
      if (counts.refused <= 20) console.log(`  [${i + 1}] REFUSED ${res.reason}: ${u.dir}/${u.file} ← "${critic}"`);
    };

    // Strategy 0 (BRO-4502): the junk byline carries the real name verbatim
    // ("Read more articles by Carol Rocamora"). No fetch: the page would only
    // repeat it, and a refusal here (e.g. a named sibling already exists)
    // would not change on a refetch.
    const fromJunk = nameFromJunkCriticName(u.data.criticName);
    if (fromJunk) { report(tryName(fromJunk, 'junk-byline'), fromJunk, 'junk-byline'); return true; }

    // Strategies 1/1b (storedBylineFor): a byline already on file, no fetch.
    // A stored name the guards refuse falls through to a fresh page fetch.
    const stored = storedBylineFor(u);
    if (stored) {
      const res = tryName(stored.critic, stored.method);
      if (res.applied || skipHttp) { report(res, stored.critic, stored.method); return true; }
    }

    // Strategy 2: fetch the page (Bright Data → ScrapingBee → Playwright).
    if (skipHttp) { counts.skippedHttp++; return true; }
    // Before the stamp: a page never requested must not cool down as a failed fetch.
    if (breaker.skipHost(u.url)) { counts.siteFailing++; return true; }
    // BRO-9413: stamp before fetching. One blocked page can take minutes across the provider
    // chain, and the opening-night poller kills this script at 90s; without this the file was
    // never stamped and every poll refetched it. The real result overwrites the stamp below.
    stampAttempt(u, 'fetch-error');
    const result = await withSpendShow(u.dir, () => fetchHtml(u.url)); // BRO-8325: u.dir is the show id
    await new Promise(r => setTimeout(r, 1000));
    if (!result.html) {
      counts.fetchError++;
      breaker.error(u.url);
      stampAttempt(u, 'fetch-error');
      if (breaker.scraperDown()) {
        console.log(`\n  ⛔ ${breaker.consecutive} fetch errors in a row across several sites — scraper likely down; stopping Phase B (the rest are left for the next run).`);
        return false;
      }
      return true;
    }
    breaker.success(u.url);
    let text = null;
    try { text = extractArticleTextFromUrl(result.html, u.url) || null; } catch { text = null; }
    // BRO-7792: the shared reader (outlet rules, printed credit), not extractAuthorFromHtml directly.
    let critic = readPageBylineForShow({ html: result.html, text: text || '', url: u.url, outletId: u.outletId && u.outletId !== 'unknown' ? u.outletId : undefined }).criticName;
    if (critic && isRejectName(critic)) critic = null;

    if (!critic) {
      counts.noAuthor++;
      stampAttempt(u, 'no-author');
      if (i < 5 || i % 200 === 0) console.log(`  [${i + 1}/${toProcess.length}] no author: ${u.outletId} ${u.url.slice(0, 60)}`);
      return true;
    }
    report(tryName(critic, 'http-fetch', text), critic, 'http-fetch');
    return true;
  };
  await runCriticPool({
    total: toProcess.length,
    workers: CRITIC_FETCH_WORKERS,
    keyOf: (i) => hostKey(toProcess[i].url),
    shouldStop: (started, waiting) => {
      if (started - counts.siteFailing >= maxTried) return true;
      if (!timeBudget.exceeded()) return false;
      console.log(`\n  ⏱ Time budget (${timeBudget.minutes} min) reached — ${waiting} file(s) deferred to next run.`);
      return true;
    },
    task: processOne,
  });

  console.log(`\nPhase B Results${dryRun ? ' (DRY RUN)' : ''}:`);
  console.log(`  Named: ${counts.applied}`);
  console.log(`  Refused by guards: ${counts.refused} ${JSON.stringify(refusals)}`);
  console.log(`  No author on page: ${counts.noAuthor}`);
  console.log(`  Fetch errors: ${counts.fetchError}`);
  if (counts.siteFailing) console.log(`  Skipped (site kept failing this run): ${counts.siteFailing}`);
  if (counts.skippedHttp) console.log(`  Skipped (--skip-http): ${counts.skippedHttp}`);
  return counts;
}

// --- Main ---
async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  console.log('Scanning review files...');
  const { unknownOutlets, unknownCritics } = scanReviewFiles();
  console.log(`Unknown outlets: ${unknownOutlets.length} files`);
  console.log(`Unknown critics: ${unknownCritics.length} files`);

  if (dryRun) console.log('DRY RUN — no files will be modified');
  if (sourceFilter) console.log(`Source filter: ${sourceFilter}`);
  if (showFilter) console.log(`Show filter: ${showFilter}`);

  if (!criticsOnly) {
    phaseA(unknownOutlets);
  }

  if (!outletsOnly) {
    await phaseB(unknownCritics);
  }

  if (!dryRun) require('./lib/flag-copies-after-naming').flagCopiesAfterNaming(namedShows);
  await cleanupScraper();
  console.log('\nDone.');
}

module.exports = { scanReviewFiles, runCriticPool, updateReviewFile, orderCriticCandidates, storedBylineFor, CRITIC_RETRY_DAYS, FETCH_ERROR_RETRY_DAYS, STORED_TEXT_VERSION };

if (require.main === module) {
  main()
    .then(() => console.log(`[LOCKED-SKIP-COUNT] backfill-unknown-critics: ${lockedSkipCount}`))
    .catch(console.error);
}
