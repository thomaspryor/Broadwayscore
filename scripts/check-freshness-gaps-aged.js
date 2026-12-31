#!/usr/bin/env node
/**
 * check-freshness-gaps-aged.js — acceptance check for "Data freshness: shows
 * missing poster/synopsis/tickets" (BRO-7976, rewritten by BRO-8789).
 *
 * WHY NOT check-health-row-absent.js. That health row warns while ANY open
 * show has a high-severity gap, including a show discovered yesterday. The
 * regional discovery lanes (cityfinder-*, bww-local-reviews, theatreinla,
 * theatreinchicago) add shows every day, and the capped enrich pipelines in
 * update-show-status.yml fill tickets/synopsis/posters a few per run, so the
 * row measures inflow, not whether anything is stuck: it fell 118 -> 76 -> 71
 * -> 44 between 2026-11-21 and 2026-12-05 and still never reached zero.
 *
 * WHAT THIS CHECKS. The real defect is a show the pipelines have had time to
 * fill and did not. Exit 1 iff some open show in data/freshness-report.json
 * has a high-severity gap AND has been known to us longer than --max-days
 * (default 14). "Known since" is discoveredAt when the show has one, else the
 * later of previewsStartDate/openingDate (shows without discoveredAt predate
 * that field). A show with no usable date counts as aged: we cannot prove it
 * is new, and a silent pass would hide it.
 *
 * Read-only. Exit codes: 0 no aged gap · 1 aged gaps listed · 2 usage error ·
 * 3 report or shows.json unreadable/stale (cannot verify, never a pass).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_DAYS = 14;
const MAX_REPORT_AGE_H = 36; // same staleness bar as readFreshnessReport()

function parseDay(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** When this show became known to us, epoch ms, or null if no usable date. */
function knownSince(show, now) {
  if (!show) return null;
  const discovered = parseDay(show.discoveredAt);
  if (discovered !== null && discovered <= now) return discovered;
  const dates = [parseDay(show.previewsStartDate), parseDay(show.openingDate)]
    .filter((t) => t !== null && t <= now);
  return dates.length ? Math.max(...dates) : null;
}

/**
 * Pure. Returns every high-severity gap older than maxDays, oldest first.
 * @param {{dataQuality:{hasIssues:Array}}} report freshness-report.json
 * @param {Array<object>} shows shows.json entries
 */
function findAgedGaps(report, shows, { now, maxDays = DEFAULT_MAX_DAYS }) {
  const byId = new Map((shows || []).filter((s) => s && s.id).map((s) => [s.id, s]));
  const aged = [];
  let total = 0;
  for (const entry of (report && report.dataQuality && report.dataQuality.hasIssues) || []) {
    if (!entry || !entry.id) continue;
    const high = (Array.isArray(entry.issues) ? entry.issues : [])
      .filter((i) => i && i.severity === 'high')
      .map((i) => String(i.type || '').replace(/^missing_/, ''));
    if (!high.length) continue;
    total++;
    const since = knownSince(byId.get(entry.id), now);
    const ageDays = since === null ? null : Math.floor((now - since) / DAY_MS);
    if (ageDays === null || ageDays > maxDays) {
      aged.push({ id: entry.id, gaps: high, ageDays });
    }
  }
  aged.sort((a, b) => (b.ageDays === null ? Infinity : b.ageDays) - (a.ageDays === null ? Infinity : a.ageDays));
  return { total, aged };
}

function loadShows(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(raw) ? raw : (raw.shows || Object.values(raw));
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/check-freshness-gaps-aged.js [--max-days=N]');
    console.log('Exit 0 iff no open show has had a poster/synopsis/tickets gap for more than N days (default 14).');
    return 2; // help is never a pass
  }
  let maxDays = DEFAULT_MAX_DAYS;
  for (const a of args) {
    const m = a.match(/^--max-days=(\d{1,3})$/);
    if (m) maxDays = Number(m[1]);
    else { console.error(`[check-freshness-gaps-aged] unknown argument: ${a}`); return 2; }
  }
  const dataDir = path.join(__dirname, '..', 'data');
  const now = Date.now();
  let report;
  let shows;
  try {
    report = require('./check-show-freshness.js').readCurrentFreshness({ dataDir, now }).snapshot || {};
    shows = loadShows(path.join(dataDir, 'shows.json'));
  } catch (err) {
    console.error(`[check-freshness-gaps-aged] CANNOT VERIFY: ${err.message}`);
    return 3;
  }
  const ageH = (now - Date.parse(report.generatedAt || 0)) / 36e5;
  if (!Number.isFinite(ageH) || ageH > MAX_REPORT_AGE_H) {
    console.error(`[check-freshness-gaps-aged] CANNOT VERIFY: freshness-report.json is stale (${Number.isFinite(ageH) ? ageH.toFixed(1) + 'h' : 'no generatedAt'} > ${MAX_REPORT_AGE_H}h)`);
    return 3;
  }
  if (!report.dataQuality || !Array.isArray(report.dataQuality.hasIssues)) {
    console.error('[check-freshness-gaps-aged] CANNOT VERIFY: report has no dataQuality.hasIssues array');
    return 3;
  }
  const { total, aged } = findAgedGaps(report, shows, { now, maxDays });
  if (!aged.length) {
    console.log(`[check-freshness-gaps-aged] PASS: ${total} open show(s) with a gap, none older than ${maxDays}d (report ${report.generatedAt})`);
    return 0;
  }
  console.error(`[check-freshness-gaps-aged] FAIL: ${aged.length} of ${total} gap show(s) older than ${maxDays}d:`);
  for (const a of aged) console.error(`  ${a.id} — ${a.gaps.join(', ')} (${a.ageDays === null ? 'no usable date' : a.ageDays + 'd'})`);
  return 1;
}

module.exports = { findAgedGaps, knownSince, DEFAULT_MAX_DAYS };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv);
  } catch (e) {
    // A crash is "cannot verify" (3), never the same exit code as a real aged-gap failure (1).
    console.error(`[check-freshness-gaps-aged] CANNOT VERIFY: ${e.message}`);
    process.exitCode = 3;
  }
}
