#!/usr/bin/env node
'use strict';
/**
 * verify-pending-recoupment-claims.js (BRO-9017 item 8)
 *
 * Removes the "a person must confirm" gate for pending recoupment claims whose cited page is on a trusted
 * publisher. For each pending row with a recouped claim, fetch the cited URL, run the same classifier the RSS
 * poller uses, and when it says this exact production recouped (high confidence, clean date) stamp the row
 * detectedBy 'pending-claim-verifier'. commercial-pending-daily passes that name to apply-commercial-pending
 * --auto-apply-claims-from, so the existing gate (host, date, production check) publishes it unattended.
 * Rows it cannot verify are left alone and keep waiting for the gate. It never writes commercial.json.
 *
 * Usage: node scripts/verify-pending-recoupment-claims.js [--dry-run] [--limit=N]
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');
const { needsClaimVerification, citedUrlProblem, decideStamp } = require('./lib/pending-claim-verify');

function dataFile(name) {
  const local = path.join(process.cwd(), 'data', name);
  return fs.existsSync(local) ? local : path.join(MAIN_REPO_ROOT, 'data', name);
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const limit = Number((process.argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || 20;
  const pendingPath = dataFile('commercial-pending-review.json');
  if (!fs.existsSync(pendingPath)) { console.log('[verify-pending-claims] no pending file'); return; }
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  const shows = JSON.parse(fs.readFileSync(dataFile('shows.json'), 'utf8')).shows;
  const rows = Object.entries(pending.shows || {}).filter(([, r]) => needsClaimVerification(r));
  console.log(`[verify-pending-claims] ${rows.length} pending recoupment claim(s) to check`);
  if (!rows.length) return;
  if (!process.env.OPENAI_API_KEY) { console.log('[verify-pending-claims] OPENAI_API_KEY not set, nothing verified'); return; }
  const { buildShowKeyIndex, resolveCommercialSlug } = require('./lib/commercial-slug-key');
  const keyIndex = buildShowKeyIndex(shows);
  const { fetchPage, cleanup } = require('./lib/scraper');
  const { classifyArticle } = require('./lib/recoupment-classify');
  const { createRunBudget } = require('./lib/run-budget');
  const budget = createRunBudget(12); // wall-clock cap: leave the rest pending for the next daily run
  const archivePath = dataFile('commercial-pending-archive.json');
  let archive = { shows: {} };
  try { archive = JSON.parse(fs.readFileSync(archivePath, 'utf8')); if (!archive.shows) archive.shows = {}; } catch { /* new archive */ }
  let stamped = 0, held = 0, calls = 0, archivedFigures = 0;
  for (const [key, row] of rows) {
    // Same resolver the apply step uses, so the production verified here is the production written to.
    const { show } = resolveCommercialSlug(key, row, keyIndex);
    if (!show) { console.log(`  hold ${key}: no show record`); held++; continue; }
    const problem = citedUrlProblem(row);
    if (problem) { console.log(`  hold ${key}: ${problem}`); held++; continue; }
    if (budget.exceeded()) { console.log(`  hold ${key}: run budget used, next run continues`); held++; continue; }
    if (calls >= limit) { console.log(`  hold ${key}: per-run cap (${limit}) reached`); held++; continue; }
    let html = '';
    try { const f = await fetchPage(row.recoupedSource, { timeout: 25000 }); html = typeof f === 'string' ? f : (f && f.content) || ''; }
    catch (e) { console.log(`  hold ${key}: fetch failed (${e.message})`); held++; continue; }
    calls++;
    const verdict = await classifyArticle(show.title, row.recoupedSource, html, { show });
    const d = decideStamp(row, verdict);
    if (!d.ok) { console.log(`  hold ${key}: ${d.reason}`); held++; continue; }
    console.log(`  STAMP ${key}: recouped ${d.stamp.recoupedDate} (${d.stamp.sourceHost}) ${row.recoupedSource}`);
    // Keep the set-aside figures durable: the apply step deletes the whole pending row, so archive them with a reason.
    if (!dry && d.stamp.heldFigures) {
      archive.shows[`${key}__held-figures-${d.stamp.claimVerifiedAt.slice(0, 10)}`] = { ...d.stamp.heldFigures, archivedAt: d.stamp.claimVerifiedAt, archiveReason: 'figures not read from the verified recoupment page; claim published alone, figures need their own cited source (BRO-9017)' };
      archivedFigures++;
    }
    for (const f of d.removeFields) delete row[f];
    Object.assign(row, d.stamp);
    stamped++;
  }
  if (!dry && stamped) {
    if (archivedFigures) fs.writeFileSync(archivePath, JSON.stringify(archive, null, 2) + '\n');
    fs.writeFileSync(pendingPath, JSON.stringify(pending, null, 2) + '\n');
  }
  console.log(`[verify-pending-claims] checked ${calls}, stamped ${stamped}, held ${held}${dry ? ' (dry run, nothing written)' : ''}`);
  try { await cleanup(); } catch { /* none */ }
}

main().catch((e) => { console.error(e); process.exit(1); });
