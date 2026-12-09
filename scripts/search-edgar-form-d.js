#!/usr/bin/env node
'use strict';
/**
 * search-edgar-form-d.js (BRO-9017 item 6)
 *
 * For every Broadway production in commercial scope that has no capitalization, or one with no citation, search
 * EDGAR for its Form D and queue a cited candidate in data/commercial-pending-review.json. It never writes
 * commercial.json: the pending path (commercial-pending-daily) verifies the cited filing and applies it.
 *
 * Usage: node scripts/search-edgar-form-d.js [--dry-run] [--limit=N] [--show=id] [--report=path] [--budget-min=N]
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { isCommercialScope } = require('./lib/commercial-scope');
const { carryHumanReviewHold } = require('./lib/commercial-apply-gate');
const { searchFormDFilings, parseFormDFiling } = require('./lib/sec-edgar-scraper');
const { needsCapitalization, pickBestFiling, buildPendingRow, rotateTargets } = require('./lib/edgar-form-d-search');

const DATA = path.join(__dirname, '..', 'data');
const PENDING = path.join(DATA, 'commercial-pending-review.json');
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

  const targets = shows.filter((s) => (!only || s.id === only) && inScope(s))
    .filter((s) => needsCapitalization(commercial[s.id] || commercial[s.slug]));
  const ordered = rotateTargets(targets, Math.floor(Date.now() / (7 * 86400000))).slice(0, limit);
  const budgetMs = (parseFloat(arg('budget-min')) || 9) * 60000; // the weekly step has a 15 min limit; stop cleanly before it
  const started = Date.now();
  const report = { searched: [], hits: [], queued: [], skippedPending: [], stoppedEarly: false, eligible: targets.length };

  for (const show of ordered) {
    if (Date.now() - started > budgetMs) { report.stoppedEarly = true; break; }
    console.log(`  searching ${show.id} (${report.searched.length + 1}/${ordered.length})`);
    let filings = [];
    try { filings = await searchFormDFilings({ showName: show.title }); } catch (e) { report.searched.push({ id: show.id, error: e.message }); continue; }
    const candidates = [];
    for (const filing of filings.slice(0, 4)) {
      try { candidates.push({ filing, parsed: await parseFormDFiling(filing.filingUrl) }); } catch { /* unreadable filing: skip */ }
    }
    report.searched.push({ id: show.id, title: show.title, filings: filings.length });
    const hit = pickBestFiling(show, candidates);
    if (!hit) continue;
    report.hits.push({ id: show.id, capitalization: hit.cap.amount, basis: hit.cap.basis, url: hit.filing.filingUrl });
    if (pending.shows[show.id] || (show.slug && pending.shows[show.slug])) { report.skippedPending.push(show.id); continue; }
    pending.shows[show.id] = carryHumanReviewHold(pending.shows[show.id], buildPendingRow(show, hit));
    report.queued.push(show.id);
  }

  if (!DRY && report.queued.length) {
    pending.generatedAt = new Date().toISOString();
    fs.writeFileSync(PENDING, JSON.stringify(pending, null, 2) + '\n');
  }
  for (const s of report.searched) console.log(`  searched ${s.id}: ${s.error ? 'ERROR ' + s.error : s.filings + ' Form D filing(s) under the show name'}`);
  for (const h of report.hits) console.log(`  HIT ${h.id}: $${h.capitalization.toLocaleString('en-US')} (${h.basis}) ${h.url}`);
  console.log(`[search-edgar-form-d] searched ${report.searched.length} of ${report.eligible} uncited production(s)${report.stoppedEarly ? ' (stopped at the time budget; the next weekly run starts at a different show)' : ''}, ${report.hits.length} cited hit(s), ${report.queued.length} queued for pending review${DRY ? ' (dry run, nothing written)' : ''}`);
  if (arg('report')) fs.writeFileSync(arg('report'), JSON.stringify(report, null, 1));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
module.exports = { inScope };
