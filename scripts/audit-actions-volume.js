#!/usr/bin/env node
'use strict';

/**
 * audit-actions-volume (BRO-8913): how many GitHub Actions runs each workflow
 * made in a window, how many did nothing, and how that compares with the
 * `# runs-budget: N/day` header in the workflow file.
 *
 *   node scripts/audit-actions-volume.js                       # last 24h
 *   node scripts/audit-actions-volume.js --from=2026-12-03T22:00Z --to=2026-12-04T07:00Z
 *   node scripts/audit-actions-volume.js --top=15 --json
 *   node scripts/audit-actions-volume.js --budget-only         # no API: files missing a budget line
 *   node scripts/audit-actions-volume.js --strict              # exit 1 on over-budget / missing (CI stays advisory)
 *
 * API use: runs are listed in 2h slices (created=A..B, per_page=100, paged), about
 * 12 slices x 1-4 pages for 24h. Stops early when the REST headroom is low.
 * Run counts only: a run that ended skipped/cancelled is counted as "no-op".
 */

const fs = require('fs');
const path = require('path');
const { fetchGitHubJSON, hasLowHeadroom } = require('./lib/gh-api-client.js');
const { parseRunsBudget, summarizeRuns, overBudget, missingBudget, perDay } = require('./lib/actions-volume.js');

const ROOT = path.join(__dirname, '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');
const LEGACY_FILE = path.join(ROOT, 'scripts', 'lib', 'actions-budget-legacy.json');
const REPO = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
const SLICE_MS = 2 * 3600 * 1000;

function arg(name, def) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}
const flag = (n) => process.argv.includes(`--${n}`);

function readWorkflowFiles() {
  const files = {};
  for (const f of fs.readdirSync(WF_DIR)) {
    if (/\.ya?ml$/.test(f)) files[f] = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
  }
  return files;
}

function readLegacy() {
  try {
    return JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8')).files || [];
  } catch {
    return [];
  }
}

// Lists runs created in [fromMs, toMs]. GitHub caps a query at ~1000 results, so a
// slice that fills all 10 pages is split in half and re-read (down to 1 minute).
async function fetchSlice(fromMs, toMs, fetchJson) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const runs = [];
  let full = false;
  for (let page = 1; page <= 10; page++) {
    if (hasLowHeadroom && hasLowHeadroom()) throw new Error('REST quota headroom low, stopping (rerun after reset)');
    const url = `https://api.github.com/repos/${REPO}/actions/runs?created=${iso(fromMs)}..${iso(toMs)}&per_page=100&page=${page}`;
    const res = await fetchJson(url, { caller: 'audit-actions-volume' });
    if (!res || !Array.isArray(res.workflow_runs)) throw new Error(`unexpected API response for ${url}`);
    runs.push(...res.workflow_runs);
    if (res.workflow_runs.length < 100) break;
    if (page === 10) full = true;
  }
  if (!full) return runs;
  if (toMs - fromMs <= 60000) throw new Error(`more than 1000 runs in one minute at ${iso(fromMs)}, cannot count exactly`);
  const mid = Math.floor((fromMs + toMs) / 2000) * 1000;
  return [...(await fetchSlice(fromMs, mid - 1000, fetchJson)), ...(await fetchSlice(mid, toMs, fetchJson))];
}

async function fetchRuns(fromMs, toMs, log, fetchJson = fetchGitHubJSON) {
  const runs = [];
  const start = Math.ceil(fromMs / 1000) * 1000;
  const end = Math.floor(toMs / 1000) * 1000;
  for (let t = start; t < end; t += SLICE_MS) {
    runs.push(...(await fetchSlice(t, Math.min(t + SLICE_MS - 1000, end), fetchJson)));
    log(`  ${new Date(t).toISOString().slice(0, 16)}Z  total so far ${runs.length}`);
  }
  return runs;
}

function budgetsFromFiles(files) {
  const out = {};
  for (const [n, t] of Object.entries(files)) out[n] = parseRunsBudget(t);
  return out;
}

async function main() {
  const files = readWorkflowFiles();
  const missing = missingBudget(files, readLegacy());
  const strict = flag('strict');
  if (flag('budget-only')) {
    console.log(missing.length ? `Workflows without a runs-budget line (not grandfathered): ${missing.join(', ')}` : 'Every non-legacy workflow declares a runs-budget.');
    process.exit(strict && missing.length ? 1 : 0);
  }

  const toMs = arg('to') ? Date.parse(arg('to')) : Date.now();
  const fromMs = arg('from') ? Date.parse(arg('from')) : toMs - 24 * 3600 * 1000;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) throw new Error('bad --from/--to');
  const windowHours = (toMs - fromMs) / 3600000;
  const json = flag('json');
  const log = json ? () => {} : (s) => console.error(s);
  const runs = await fetchRuns(fromMs, toMs, log);
  const summary = summarizeRuns(runs);
  const rows = [...summary.values()].sort((a, b) => b.total - a.total);
  const over = overBudget(summary, budgetsFromFiles(files), { windowHours });
  const top = Number(arg('top', 15));

  if (json) {
    console.log(JSON.stringify({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), total: runs.length, rows: rows.slice(0, top), over, missing }, null, 2));
  } else {
    const events = {};
    for (const r of runs) events[r.event] = (events[r.event] || 0) + 1;
    console.log(`Window ${new Date(fromMs).toISOString()} .. ${new Date(toMs).toISOString()} (${windowHours}h)`);
    console.log(`Total runs: ${runs.length} (${Math.round(perDay(runs.length, windowHours))}/day)  by event: ${JSON.stringify(events)}`);
    console.log('runs  noop  fail  min   workflow  [events]');
    for (const s of rows.slice(0, top)) {
      console.log(`${String(s.total).padStart(4)} ${String(s.noop).padStart(5)} ${String(s.failed).padStart(5)} ${String(Math.round(s.runnerMinutes)).padStart(5)}  ${s.name}  ${JSON.stringify(s.byEvent)}`);
    }
    if (over.length) console.log(`\nOver budget by 2x or more: ${over.map((o) => `${o.key} ${o.runsPerDay}/day vs ${o.budget}`).join('; ')}`);
    if (missing.length) console.log(`\nNew workflows without a runs-budget line: ${missing.join(', ')}`);
  }
  process.exit(strict && (over.length || missing.length) ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`audit-actions-volume: ${e.message}`);
    process.exit(2);
  });
}

module.exports = { fetchRuns, fetchSlice };
