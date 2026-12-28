#!/usr/bin/env node
'use strict';

require('./lib/cli-help').exitOnHelp(module);

/**
 * recover-expected-critics.js (BRO-7312): search for every missing
 * expected-critic review before the owner ever hears about it.
 *
 *   node scripts/recover-expected-critics.js                  # due cells, real searches, saves state
 *   node scripts/recover-expected-critics.js --dry-run        # plan + SERP, no files, no state change
 *   node scripts/recover-expected-critics.js --plan-only      # print the plan, no network
 *   node scripts/recover-expected-critics.js --max-searches=3 --cells=show::outlet,show::outlet
 *
 * Per due cell (scripts/lib/expected-critics-recovery.js has the schedule) it
 * runs scripts/collect-outlet-reviews.js for exactly that show and outlet,
 * reads the per-cell result rows back (--result-json), and records the
 * attempt in data/audit/expected-critics-recovery.json. Written review files
 * go live through the normal rebuild; three empty searches over 14+ days
 * auto-ack the cell with the evidence; anything else ends as a plain-English
 * owner item in the health check.
 *
 * Exit 0 unless the state file could not be written (advisory, BRO-2123).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findExpectedCriticGaps } = require('./lib/expected-critics');
const { loadAcks } = require('./lib/t1-scoreboard');
const R = require('./lib/expected-critics-recovery');

const ROOT = path.join(__dirname, '..');
const arg = (name) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : undefined;
};
const flag = (name) => process.argv.includes(`--${name}`);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** Current gaps with the auto-acks applied, so acked cells read as not-reviewed. */
function currentGaps(state, nowMs) {
  return findExpectedCriticGaps({
    shows: readJson('data/shows.json').shows,
    reviews: readJson('data/reviews.json').reviews,
    outlets: readJson('data/outlet-registry.json').outlets,
    acks: R.mergedAcks(loadAcks(), state),
    nowMs,
  });
}

function runCollector(plan, { dryRun }) {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ecr-')), 'result.json');
  const args = [path.join(__dirname, 'collect-outlet-reviews.js'), ...R.collectorArgs(plan, { resultJson: tmp, dryRun })];
  console.log(`\n$ node scripts/collect-outlet-reviews.js ${args.slice(1).join(' ')}`);
  const res = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', timeout: 5 * 60 * 1000 });
  if (res.status !== 0) console.warn(`collector exited ${res.status}${res.error ? ` (${res.error.message})` : ''}`);
  try {
    return JSON.parse(fs.readFileSync(tmp, 'utf8')).results || [];
  } catch {
    return []; // every planned cell records non_evidence
  }
}

/**
 * Review records for one show from data/review-texts/<showId>/, each tagged
 * with its filename (__file). null when the directory is not here (a sparse
 * checkout, a worktree without the private repo): reclassifyFileFinds then
 * changes nothing for that show.
 */
function makeFilesForShow(dir = path.join(ROOT, 'data', 'review-texts')) {
  const cache = new Map();
  return (showId) => {
    if (cache.has(showId)) return cache.get(showId);
    const showDir = path.join(dir, showId);
    let out = null;
    if (/^[a-z0-9-]+$/.test(showId) && fs.existsSync(showDir)) {
      out = [];
      for (const f of fs.readdirSync(showDir)) {
        if (!f.endsWith('.json') || f.startsWith('_')) continue;
        const fp = path.join(showDir, f);
        try { out.push({ ...JSON.parse(fs.readFileSync(fp, 'utf8')), __file: f, __path: fp }); } catch { /* unreadable: skip */ }
      }
    }
    cache.set(showId, out);
    return out;
  };
}

/** Single writer (BRO-7312). Called after every show so a crash mid-run never re-buys searches already made. */
function saveState(state) {
  fs.mkdirSync(path.dirname(R.STATE_PATH), { recursive: true });
  fs.writeFileSync(R.STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

function main() {
  const nowMs = Date.now();
  const dryRun = flag('dry-run');
  const planOnly = flag('plan-only');
  const maxSearches = Number(arg('max-searches') || R.MAX_SEARCHES_PER_RUN);
  // Stop starting new shows before the workflow's 30-minute timeout can kill
  // the job mid-run (state is also saved after every show): ~4 min of setup,
  // this budget, one last collector (5 min cap) and the pushes must all fit.
  const budgetMs = Number(arg('budget-minutes') || 15) * 60 * 1000;
  const only = arg('cells') ? new Set(arg('cells').split(',').filter(Boolean)) : null;

  const loaded = R.loadRecoveryState();
  let state = R.syncState(loaded, currentGaps(loaded, nowMs), nowMs);
  // Re-judge stored "already on file" refusals after the sync, so a corrected
  // opening date is the one judged; settled cells get their autoAck here.
  const showsById = new Map(readJson('data/shows.json').shows.map((s) => [s.id, s]));
  const re = R.reclassifyFileFinds(state, makeFilesForShow(), nowMs, { showById: (id) => showsById.get(id) || null });
  if (re.changed) console.log(`Re-judged stored file refusals on ${re.changed} cell(s)`);
  state = re.state;
  const scoped = only
    ? { ...state, cells: Object.fromEntries(Object.entries(state.cells).filter(([k]) => only.has(k))) }
    : state;
  const plans = R.planRecovery(scoped, nowMs, { maxSearches });
  const tracked = Object.keys(state.cells).length;
  console.log(`Expected-critics recovery: ${tracked} tracked cells, ${plans.reduce((n, p) => n + p.outletIds.length, 0)} due now (cap ${maxSearches})`);
  for (const p of plans) console.log(`  ${p.showId}: ${p.outletIds.join(', ')}`);
  if (planOnly) return;

  for (const plan of plans) {
    if (Date.now() - nowMs > budgetMs) { console.log(`Time budget reached; ${plan.showId} waits for the next run`); break; }
    const rows = runCollector(plan, { dryRun });
    for (const r of rows) console.log(`  result ${r.showId}::${r.outletId} ${r.outcome}${r.reason ? ` (${r.reason})` : ''}${r.url ? ` ${r.url}` : ''}`);
    state = R.applyResults(state, { plan, rows, nowMs: Date.now(), dryRun });
    if (!dryRun) saveState(state);
  }
  if (dryRun) { console.log('\n--dry-run: state not saved'); return; }

  saveState(state); // also records the sync when nothing was due
  const phases = {};
  for (const cell of Object.values(state.cells)) {
    const p = R.cellPhase(cell, Date.now()).phase;
    phases[p] = (phases[p] || 0) + 1;
  }
  console.log(`\nSaved ${path.relative(ROOT, R.STATE_PATH)}: ${Object.entries(phases).map(([k, v]) => `${k} ${v}`).join(', ') || 'empty'}`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(e.stack || e.message); process.exit(1); }
}

module.exports = { currentGaps, makeFilesForShow };
