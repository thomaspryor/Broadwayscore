#!/usr/bin/env node
'use strict';
/**
 * settle-unsourced-stars.js (BRO-10359): checks every live review whose stored star has no recorded source against the
 * review's own page, and puts a wrong one right. Why and the rules: scripts/lib/unsourced-star.js. Only the outlet's own
 * star reader decides (no model), and pages are fetched directly (free). Runs in enrich-reviews.yml before the re-score.
 *
 *   node scripts/settle-unsourced-stars.js [--apply] [--show=ID] [--outlet=ID] [--limit=150] [--time-budget-min=N] [--report=FILE]
 *
 * Dry run by default. Prints file names and ratings only, never review text (public CI logs). Exit 1 when a write was refused.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const U = require('./lib/unsourced-star');
const { correctFullRuns } = require('./lib/full-run-star');

const ROOT = path.join(__dirname, '..');
const REVIEW_DIR = path.join(ROOT, 'data', 'review-texts');
const WORKERS = 8;
const PER_HOST = 2;

/**
 * What the outlet's own reader takes off the page: null when it shows no star, undefined when it can't be opened and the
 * stored text doesn't print one either. The reader skips a record that has a star, so it gets this one without.
 */
async function readStar(d, show, filePath, fetchPage = require('./lib/scraper').fetchPage) {
  let html;
  try { html = (await fetchPage(d.url, { directOnly: true, source: 'settle-unsourced-stars' })).content; } catch { return U.starInText(d, show); }
  return require('./lib/published-star-capture').findPublishedStarInPage({ ...d, originalScore: null }, html, { show, filePath });
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 150);
  const { createRunBudget, parseTimeBudgetMin } = require('./lib/run-budget');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { isIncludableForRebuild } = require('./lib/review-guards');
  const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = new Map((Array.isArray(raw) ? raw : raw.shows).map((s) => [s.id, s]));

  const queue = [];
  let scanned = 0;
  let refused = 0;
  for (const dir of fs.readdirSync(REVIEW_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory() || !shows.has(dir.name) || (arg('show') && dir.name !== arg('show'))) continue;
    for (const name of fs.readdirSync(path.join(REVIEW_DIR, dir.name))) {
      if (!name.endsWith('.json') || name.startsWith('_')) continue;
      const filePath = path.join(REVIEW_DIR, dir.name, name);
      let d;
      try { d = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
      scanned++;
      // BRO-10359: "★★★" stored as "3/3 stars" before every save checked for it. The save itself puts it right.
      const runs = correctFullRuns({ ...d });
      if (runs.length && (!arg('outlet') || d.outletId === arg('outlet'))) {
        console.log(`[unsourced-stars] ${dir.name}/${name}: ${runs.map((r) => `${r.field} ${r.from} -> ${r.to}`).join(', ')}`);
        if (APPLY) { const w = safeWriteReview(filePath, d, { force: true }); if (!w || w.wrote === false) { refused++; console.log(`[unsourced-stars] ${dir.name}/${name}: write refused: ${(w && w.skipped) || 'unknown'}`); } continue; }
      }
      if ((arg('outlet') && d.outletId !== arg('outlet')) || !U.isUnsourced(d) || !isIncludableForRebuild(d, shows.get(dir.name), filePath)) continue;
      queue.push({ rel: `${dir.name}/${name}`, filePath, url: d.url, show: shows.get(dir.name), tried: d[U.STAMP] ? Date.parse(d[U.STAMP].at) || 0 : 0 });
    }
  }
  require('./lib/corpus-scan-guard').assertCorpusScanned(scanned, { gate: !arg('show') });
  queue.sort((a, b) => a.tried - b.tried); // never read first
  const todo = queue.slice(0, LIMIT);
  console.log(`[unsourced-stars] ${queue.length} live star(s) with no recorded source, reading ${todo.length}; ${APPLY ? 'APPLY' : 'dry run'}`);

  const tally = {};
  const report = [];
  const busy = {};
  const host = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
  const worker = async () => {
    while (todo.length && !budget.exceeded()) {
      const i = todo.findIndex((f) => (busy[host(f.url)] || 0) < PER_HOST);
      if (i < 0) { await new Promise((r) => setTimeout(r, 200)); continue; }
      const [f] = todo.splice(i, 1);
      const h = host(f.url);
      busy[h] = (busy[h] || 0) + 1;
      try {
        const d = JSON.parse(fs.readFileSync(f.filePath, 'utf8'));
        const v = U.decide(d, await readStar(d, f.show, f.filePath));
        tally[v.result] = (tally[v.result] || 0) + 1;
        if (v.result === 'corrected') console.log(`[unsourced-stars] ${f.rel}: ${d.originalScore} -> ${v.found.originalScore} [${v.found.source}]`);
        if (v.result === 'cleared') console.log(`[unsourced-stars] ${f.rel}: ${d.originalScore ?? d.originalRating} cleared, ${d.outletId} gives no letter grades`);
        report.push({ file: f.rel, outlet: d.outletId, url: d.url, stored: d.originalScore, result: v.result, found: v.found && v.found.originalScore, source: v.found && v.found.source });
        if (!APPLY) continue;
        // Re-read before writing: another job may have changed the star or the link meanwhile.
        const fresh = JSON.parse(fs.readFileSync(f.filePath, 'utf8'));
        if (['url', 'outletId', 'originalScore', 'originalRating', 'originalScoreSource', 'fullText'].some((k) => fresh[k] !== d[k]) || !U.isUnsourced(fresh)) continue;
        const w = safeWriteReview(f.filePath, U.apply(fresh, v), { force: true });
        if (!w || w.wrote === false) { refused++; console.log(`[unsourced-stars] ${f.rel}: write refused: ${(w && w.skipped) || 'unknown'}`); }
      } catch (e) { console.log(`[unsourced-stars] ${f.rel}: ${e.message}`); } finally { busy[h]--; }
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  if (arg('report')) fs.writeFileSync(arg('report'), JSON.stringify(report, null, 1));
  const line = Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing read';
  console.log(`[unsourced-stars] ${line}; ${queue.length - report.length} left for the next run`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Stars with no recorded source, checked on their page (BRO-10359)\n${line}\n`); } catch { /* cosmetic */ }
  }
  if (refused) { console.error(`[unsourced-stars] ${refused} write(s) refused`); process.exitCode = 1; }
}

module.exports = { readStar };

if (require.main === module) {
  main().catch((err) => { console.error(`[unsourced-stars] ${err.stack || err.message}`); process.exitCode = 1; });
}
