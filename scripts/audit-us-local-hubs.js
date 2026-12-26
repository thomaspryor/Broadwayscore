#!/usr/bin/env node
'use strict';
/**
 * BRO-8455: audit the US city hubs' live data (checks in scripts/lib/us-local-hub-audit.js).
 *
 *   node scripts/audit-us-local-hubs.js [--today=YYYY-MM-DD] [--review-texts=<dir>] [--require-review-texts] [--json]
 *
 * Exit 1 when any check fails; warnings print but do not fail. The roundup-excerpt check reads
 * data/review-texts (private repo); when it is absent the check is skipped and says so, or fails with
 * --require-review-texts (use that form as an acceptance check).
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const A = require('./lib/us-local-hub-audit');
const { isReviewTextFile } = require('./lib/review-text-sidecars');

const ROOT = path.join(__dirname, '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const today = arg('today', new Date().toISOString().slice(0, 10));

const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
const shows = Array.isArray(raw) ? raw : raw.shows;
const showById = Object.fromEntries(shows.map((s) => [s.id, s]));

const results = {};
const rtDir = arg('review-texts', path.join(ROOT, 'data', 'review-texts'));
if (fs.existsSync(rtDir)) {
  const files = [];
  for (const s of shows) {
    if (!(s.localOnly === true || ['regional', 'tour'].includes(s.category) || ['regional', 'tour'].includes(s.market))) continue;
    const d = path.join(rtDir, s.id);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (!isReviewTextFile(f)) continue;
      try { files.push({ showId: s.id, file: f, filePath: path.join(d, f), data: JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')) }); } catch { /* unreadable file: other audits own it */ }
    }
  }
  results.roundupExcerpts = A.roundupExcerpts(files, showById);
  results.roundupExcerpts.scanned = files.length;
} else if (process.argv.includes('--require-review-texts')) {
  results.roundupExcerpts = { fail: [`no review-texts at ${rtDir} (--require-review-texts)`], warn: [] };
} else {
  results.roundupExcerpts = { fail: [], warn: [`SKIPPED: no review-texts at ${rtDir}`] };
}
results.openRuns = A.openRuns(shows, today);
results.nonPro = A.nonPro(shows);
results.musicalTyping = A.musicalTyping(shows);
const reports = [];
for (const f of fs.readdirSync(path.join(ROOT, 'data', 'audit')).filter((x) => /^city-season-.+\.json$/.test(x))) {
  try { reports.push(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'audit', f), 'utf8'))); } catch (e) { reports.push({ city: f, today: '?', unreadable: String(e.message).slice(0, 80) }); }
}
results.deadSeasonPages = A.deadSeasonPages(reports, { today });

let failed = 0;
if (process.argv.includes('--json')) console.log(JSON.stringify(results, null, 1));
else {
  for (const [k, r] of Object.entries(results)) {
    console.log(`${r.fail.length ? 'FAIL' : 'ok  '} ${k}: ${r.fail.length} fail, ${r.warn.length} warn${r.scanned !== undefined ? ` (${r.scanned} files scanned)` : ''}`);
    for (const x of r.fail) console.log(`  FAIL ${x}`);
    for (const x of r.warn) console.log(`  warn ${x}`);
  }
}
for (const r of Object.values(results)) failed += r.fail.length;
process.exitCode = failed ? 1 : 0;
