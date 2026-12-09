#!/usr/bin/env node
'use strict';
/**
 * search-edgar-form-d.js (BRO-9017 item 6)
 *
 * For every Broadway production in commercial scope that has no capitalization, or one with no citation, search
 * EDGAR for its Form D and queue a cited candidate in data/commercial-pending-review.json. It never writes
 * commercial.json: the pending path (commercial-pending-daily) verifies the cited filing and applies it.
 *
 * Order: never-searched shows first, then the one searched longest ago (ledger data/audit/edgar-form-d-searched.json),
 * so a run that stops at --max-minutes (default 12, under the weekly job's timeout) resumes there next week. Each
 * queued row and each ledger stamp is saved as it happens. Only shows with an opening date are searched.
 *
 * Usage: node scripts/search-edgar-form-d.js [--dry-run] [--limit=N] [--show=id] [--report=path] [--max-minutes=N]
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { isCommercialScope } = require('./lib/commercial-scope');
const { carryHumanReviewHold } = require('./lib/commercial-apply-gate');
const { searchFormDFilings, parseFormDFiling } = require('./lib/sec-edgar-scraper');
const {
  needsCapitalization, pickBestFiling, buildPendingRow, BROADWAY_PRODUCTION_PATTERNS, orderTargets, deadlinePassed, searchable, searchCompleted, MAX_FILINGS_READ,
} = require('./lib/edgar-form-d-search');

const DATA = path.join(__dirname, '..', 'data');
const PENDING = path.join(DATA, 'commercial-pending-review.json');
const LEDGER = path.join(DATA, 'audit', 'edgar-form-d-searched.json');
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
const DRY = process.argv.includes('--dry-run');

function inScope(show, now = Date.now()) {
  if (!isCommercialScope(show)) return false;
  if (['open', 'previews', 'upcoming', 'announced'].includes(show.status)) return true;
  if (show.status !== 'closed' || !show.openingDate) return false;
  return now - Date.parse(show.openingDate) <= 2 * 365 * 86400000; // opened in the last 2 years
}

async function main() {
  const shows = require(path.join(DATA, 'shows.json')).shows;
  const commercial = require(path.join(DATA, 'commercial.json')).shows || {};
  const only = arg('show'), limit = parseInt(arg('limit'), 10) || Infinity;
  let pending = { generatedAt: null, shows: {} };
  try { pending = JSON.parse(fs.readFileSync(PENDING, 'utf8')); if (!pending.shows) pending.shows = {}; } catch { /* none yet */ }

  let ledger = { searchedAt: {} };
  try { ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); if (!ledger.searchedAt) ledger.searchedAt = {}; } catch { /* none yet */ }

  const targets = orderTargets(shows.filter((s) => (!only || s.id === only) && inScope(s) && searchable(s))
    .filter((s) => needsCapitalization(commercial[s.id] || commercial[s.slug])), ledger.searchedAt)
    .slice(0, limit);
  const report = { searched: [], hits: [], queued: [], skippedPending: [], leftForNextRun: [] };
  const maxMinutes = parseFloat(arg('max-minutes')) || 12;
  const started = Date.now();
  const writeAtomic = (file, obj) => { // a stopped run never leaves half a file
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(`${file}.tmp`, file);
  };
  const savePending = () => {
    if (DRY) return;
    pending.generatedAt = new Date().toISOString();
    writeAtomic(PENDING, pending);
  };
  const stampSearched = (id) => { // a failed search is not stamped, so it stays at the front for next week
    if (DRY) return;
    ledger.searchedAt[id] = new Date().toISOString();
    writeAtomic(LEDGER, ledger);
  };
  const saveReport = () => { if (arg('report')) fs.writeFileSync(arg('report'), JSON.stringify(report, null, 1)); };

  for (const [i, show] of targets.entries()) {
    if (deadlinePassed(started, maxMinutes)) {
      report.leftForNextRun = targets.slice(i).map((s) => s.id);
      console.log(`  time limit (${maxMinutes} min) reached: ${report.leftForNextRun.length} show(s) left for the next run`);
      break;
    }
    let filings = [];
    const stats = { failedRequests: 0, disabled: false };
    try {
      filings = await searchFormDFilings({ showName: show.title, patterns: BROADWAY_PRODUCTION_PATTERNS, stats });
    } catch (e) {
      report.searched.push({ id: show.id, error: e.message });
      console.log(`  searched ${show.id}: ERROR ${e.message}`);
      continue;
    }
    const candidates = [];
    for (const filing of filings.slice(0, MAX_FILINGS_READ)) {
      try { candidates.push({ filing, parsed: await parseFormDFiling(filing.filingUrl) }); } catch { /* unreadable filing: skip */ }
    }
    const complete = searchCompleted({ filingCount: filings.length, loadedCount: candidates.length, ...stats });
    report.searched.push({ id: show.id, title: show.title, filings: filings.length, complete, failedRequests: stats.failedRequests });
    console.log(`  searched ${show.id}: ${filings.length} Form D filing(s) under the show name${complete ? '' : ` (incomplete: ${stats.disabled ? 'EDGAR disabled' : `${stats.failedRequests} failed name search(es), ${candidates.length} of ${Math.min(filings.length, MAX_FILINGS_READ)} filing(s) read`}; retried first next run)`}`);
    // An incomplete search neither queues a hit (it may be an older filing than the one that failed
    // to load) nor stamps the ledger, so it stays at the front of the rotation.
    if (!complete) continue;
    const hit = pickBestFiling(show, candidates);
    if (!hit) { stampSearched(show.id); continue; }
    report.hits.push({ id: show.id, capitalization: hit.cap.amount, basis: hit.cap.basis, url: hit.filing.filingUrl });
    console.log(`  HIT ${show.id}: $${hit.cap.amount.toLocaleString('en-US')} (${hit.cap.basis}) ${hit.filing.filingUrl}`);
    if (pending.shows[show.id] || (show.slug && pending.shows[show.slug])) { report.skippedPending.push(show.id); stampSearched(show.id); continue; }
    pending.shows[show.id] = carryHumanReviewHold(pending.shows[show.id], buildPendingRow(show, hit));
    report.queued.push(show.id);
    savePending(); // saved as found, so a later stop keeps it
    stampSearched(show.id); // only after the pending row is on disk: a stop in between re-searches, never loses the hit
    saveReport();
  }

  console.log(`[search-edgar-form-d] searched ${report.searched.length} of ${targets.length} uncited production(s) in ${((Date.now() - started) / 60000).toFixed(1)} min, ${report.hits.length} cited hit(s), ${report.queued.length} queued for pending review${DRY ? ' (dry run, nothing written)' : ''}`);
  saveReport();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
module.exports = { inScope };
