#!/usr/bin/env node
'use strict';

/**
 * check-cron-fire-rate.js — expected vs actual scheduled fires, plus a sweep of
 * cancelled scheduled runs (BRO-7934).
 *
 *   node scripts/check-cron-fire-rate.js [--days=14] [--workflows=a.yml,b.yml]
 *        [--min-ratio=0.75] [--dry-run] [--json]
 *
 * Scope: every discovery workflow (scripts/lib/discovery-workflows.js) plus every
 * check-cron-health.yml CRITICAL_CRONS entry. Expected fires come from the cron
 * expressions in the workflow file; actual fires are `event=schedule` runs GitHub
 * created (total_count only, one API call per workflow per query). A shortfall
 * routes a digest alert (`cron-fire-rate:<wf>`); cancelled scheduled runs route
 * `cron-cancelled:<wf>` (notify-failure never runs for them: `if: always()` does
 * not fire on cancel). Healthy workflows resolve their condition. The alert is
 * the output channel; exit 0 whenever the check ran, 2 when the API was unusable.
 */

const fs = require('fs');
const { exitFlushed } = require('./lib/exit-flushed');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { extractCrons } = require('./lib/cron-coverage');
const { expectedFireTimes, fireRateVerdict, recoveringWindow } = require('./lib/cron-fire-rate');
const { DISCOVERY_WORKFLOWS } = require('./lib/discovery-workflows');
const { parseCriticalCronEntries, acceptsRedispatch, redispatchBandHours } = require('./lib/re-dispatcher');

const REPO_ROOT = path.join(__dirname, '..');
const WF_DIR = path.join(REPO_ROOT, '.github', 'workflows');
const REPO = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';

function parseArgs(argv) {
  const o = { days: 14, workflows: null, minRatio: 0.75, dryRun: false, json: false, now: Date.now() };
  for (const a of argv) {
    let m;
    if ((m = a.match(/^--days=(\d+)$/))) o.days = Number(m[1]);
    else if ((m = a.match(/^--workflows=(.+)$/))) o.workflows = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    else if ((m = a.match(/^--min-ratio=([\d.]+)$/))) o.minRatio = Number(m[1]);
    else if ((m = a.match(/^--now=(.+)$/))) o.now = Date.parse(m[1]);
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
  }
  return o;
}

function criticalEntries() {
  try {
    return parseCriticalCronEntries(fs.readFileSync(path.join(WF_DIR, 'check-cron-health.yml'), 'utf8'));
  } catch { return []; /* registry unreadable: discovery list alone */ }
}

function scopeWorkflows() {
  return [...new Set([...DISCOVERY_WORKFLOWS, ...criticalEntries().map((e) => e.workflow)])].sort();
}

/**
 * What a workflow's fire count is judged against (BRO-8547).
 *
 * GitHub throttles this repo's sub-hourly schedules to a few runs a day (send-welcome-emails' every-15-min cron
 * gets ~3 a day, process-feedback's every-10-min one the same). Judging those against the literal cron (1,344 fires
 * in 14 days) files "running 3% of the time it should" every day, and no change to the workflow can fix
 * it. A CRITICAL_CRONS entry declares the gap the workflow can actually tolerate (its band), and
 * check-cron-health pages on that band, so for a listed workflow the honest floor is one run per band:
 *   - opted into cron-redispatch: any-event runs count (the redispatches are the guarantee), ratio <= 0.5
 *   - listed but not opted in, cron hourly or denser: scheduled runs only (manual runs cannot mask a
 *     dead schedule), floor never below MIN_JUDGED_FIRES
 * Unlisted workflows firing 3+ times a day are judged on one run a day (basis daily-floor, BRO-8364); sparser ones keep
 * the literal cron expectation. Blind spot: such a cron passes at 11 of 14 days.
 */
// Below this many fires fireRateVerdict will not judge; the band floor never pushes a workflow under it.
const MIN_JUDGED_FIRES = 4;
// Crons firing at least this often per day are judged on their CRITICAL_CRONS band, not the literal cron (BRO-8612).
const MIN_FIRES_PER_DAY_FOR_BAND = 3;
// Trailing window that proves a redispatched workflow is already healthy while the 14-day count catches up (BRO-9755).
const RECENT_DAYS = 3;

function judgeBasis({ cronExpected, days, entry, yml, minRatio }) {
  const literal = { expected: cronExpected, anyEvent: false, minRatio, basis: 'cron' };
  if (!entry) {
    // Unlisted workflows with 3+ fires a day are throttled the same way (BRO-8364: evidence-review-catchup every 2h
    // landed 19%, audit-reverse-discovery 46%, enrich-reviews 48%), and nobody can fix that from the workflow.
    // Judge them on one run a day: a cron that stops firing still alerts, a throttled one stops filing daily cards.
    if (cronExpected < days * MIN_FIRES_PER_DAY_FOR_BAND) return literal;
    return { expected: Math.min(cronExpected, Math.max(days, MIN_JUDGED_FIRES)), anyEvent: false, minRatio, basis: 'daily-floor' };
  }
  const band = redispatchBandHours(yml, entry.maxHours);
  const floor = Math.floor((days * 24) / band);
  if (acceptsRedispatch(yml)) return { expected: Math.min(cronExpected, floor), anyEvent: true, minRatio: Math.min(minRatio, 0.5), basis: `redispatch-band:${band}h` };
  // Schedules of 3+ fires a day are throttled (2026-11-30 sweep: */10, */15 and hourly crons all landed 37-44
  // runs in 14 days; mirror-to-gitlab's 6-hourly cron landed 59-66%, BRO-8371/8373/8558/8590, BRO-8612). Daily
  // and twice-daily ones land 100%. Sparser than 3/day keeps the literal cron, the tighter check, so a
  // twice-daily schedule losing most fires still alerts.
  if (cronExpected < days * MIN_FIRES_PER_DAY_FOR_BAND) return literal;
  const expected = Math.min(cronExpected, Math.max(floor, MIN_JUDGED_FIRES));
  return { expected, anyEvent: false, minRatio, basis: `critical-band:${band}h` };
}

/** total_count of scheduled runs created in [from, to) with an optional status filter; null = API failed. */
function countRuns(workflow, fromIso, toIso, status, anyEvent = false) {
  const args = ['api', '-X', 'GET', `repos/${REPO}/actions/workflows/${workflow}/runs`,
    ...(anyEvent ? [] : ['-f', 'event=schedule']), '-f', `created=${fromIso}..${toIso}`, '-f', 'per_page=1'];
  if (status) args.push('-f', `status=${status}`);
  try {
    const out = execFileSync('gh', [...args, '--jq', '.total_count'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
    const n = Number(out.trim());
    return Number.isFinite(n) ? n : null;
  } catch (e) {
    console.warn(`  ! gh api failed for ${workflow}: ${(e.message || '').split('\n')[0]}`);
    return null;
  }
}

/** PURE. Open rows of this check whose workflow no longer exists: it is never judged again, so nothing else clears them (BRO-10308). */
function deletedWorkflowKeys(conditions, exists) {
  return Object.entries(conditions || {}).filter(([key, c]) => {
    const m = /^cron-(?:fire-rate|cancelled):(.+)$/.exec(key);
    return m && c && c.status === 'open' && !exists(m[1]);
  }).map(([key]) => key);
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log('usage: node scripts/check-cron-fire-rate.js [--days=14] [--workflows=a.yml,b.yml] [--min-ratio=0.75] [--dry-run] [--json]');
    return 0;
  }
  const args = parseArgs(argv);
  const to = Math.floor(args.now / 60000) * 60000;
  const from = to - args.days * 86400000;
  const fromIso = new Date(from).toISOString().replace(/\.\d+Z$/, 'Z');
  const toIso = new Date(to).toISOString().replace(/\.\d+Z$/, 'Z');
  const files = args.workflows || scopeWorkflows();
  const critical = criticalEntries();

  const rows = [];
  let apiFailures = 0;
  for (const wf of files) {
    const p = path.join(WF_DIR, wf);
    if (!fs.existsSync(p)) { rows.push({ workflow: wf, status: 'workflow-file-missing' }); continue; }
    let crons;
    try { crons = extractCrons(fs.readFileSync(p, 'utf8')); } catch { crons = []; }
    if (!crons.length) { rows.push({ workflow: wf, status: 'not-scheduled' }); continue; }
    let expected;
    try { expected = expectedFireTimes(crons, from, to).length; } catch (e) { rows.push({ workflow: wf, status: `unparseable-cron: ${e.message}` }); continue; }
    const entry = critical.find((e) => e.workflow === wf);
    const basis = judgeBasis({ cronExpected: expected, days: args.days, entry, yml: fs.readFileSync(p, 'utf8'), minRatio: args.minRatio });
    const actual = countRuns(wf, fromIso, toIso, null, basis.anyEvent);
    if (actual === null) { apiFailures++; rows.push({ workflow: wf, status: 'api-unavailable' }); continue; }
    // Same event filter as `actual`, so the cancelled share compares like with like.
    const cancelled = countRuns(wf, fromIso, toIso, 'cancelled', basis.anyEvent);
    const verdict = fireRateVerdict({ workflow: wf, expected: basis.expected, actual, cancelled: cancelled ?? 0, minRatio: basis.minRatio, minExpected: MIN_JUDGED_FIRES });
    // BRO-9755: a redispatch-covered row whose last 3 days already meet the band is the 14-day window catching up.
    let recovering = false;
    // Only bands short enough that 3 days hold several expected runs (a 72h band could legitimately show none).
    if (verdict.shortfall && basis.anyEvent && basis.expected / args.days * RECENT_DAYS >= 6) {
      const rFrom = new Date(to - RECENT_DAYS * 86400000).toISOString().replace(/\.\d+Z$/, 'Z');
      const dFrom = new Date(to - 86400000).toISOString().replace(/\.\d+Z$/, 'Z');
      const recentActual = countRuns(wf, rFrom, toIso, null, true);
      const lastDayActual = countRuns(wf, dFrom, toIso, null, true);
      if (recentActual === null || lastDayActual === null) apiFailures++;
      recovering = recoveringWindow({ days: args.days, expectedPerDay: basis.expected / args.days, recentActual, lastDayActual, recentDays: RECENT_DAYS, minRatio: basis.minRatio });
      if (recovering) { verdict.shortfall = false; verdict.status = 'recovering-window'; }
    }
    rows.push({ ...verdict, crons, basis: basis.basis, redispatchCovered: basis.anyEvent, recovering });
  }

  const judged = rows.filter((r) => r.expected !== undefined);
  const short = judged.filter((r) => r.shortfall);
  const canc = judged.filter((r) => r.cancelAlert);
  if (args.json) console.log(JSON.stringify({ from: fromIso, to: toIso, rows }, null, 2));
  else {
    console.log(`Cron fire rate ${fromIso} .. ${toIso} (${args.days}d), ${judged.length} scheduled workflows judged`);
    for (const r of judged.sort((a, b) => (a.ratio ?? 9) - (b.ratio ?? 9))) {
      const pct = r.ratio === null ? 'n/a' : `${Math.round(r.ratio * 100)}%`;
      console.log(`  ${r.shortfall ? 'SHORT ' : r.cancelAlert ? 'CANCEL' : r.recovering ? 'CATCHUP' : 'ok    '} ${r.workflow.padEnd(44)} fired ${String(r.actual).padStart(5)} / expected ${String(r.expected).padStart(5)} (${pct})  cancelled ${r.cancelled}${r.basis && r.basis !== 'cron' ? `  [${r.basis}]` : ''}`);
    }
    for (const r of rows.filter((x) => x.expected === undefined)) console.log(`  skip   ${r.workflow}: ${r.status}`);
    console.log(`${short.length} shortfall(s), ${canc.length} cancelled-run alert(s), ${apiFailures} API failure(s)`);
  }
  if (args.dryRun) return apiFailures && !judged.length ? 2 : 0;

  const { routeAlert, resolveCondition, loadLedger } = require('./lib/owner-alert-router');
  for (const key of deletedWorkflowKeys(loadLedger().conditions, (f) => fs.existsSync(path.join(WF_DIR, f)))) {
    if (resolveCondition(key, { reason: 'workflow no longer exists' })) console.log(`resolved ${key}: workflow no longer exists`);
  }
  for (const r of judged) {
    const pct = r.ratio === null ? 0 : Math.round(r.ratio * 100);
    const fKey = `cron-fire-rate:${r.workflow}`;
    const cKey = `cron-cancelled:${r.workflow}`;
    if (r.shortfall) {
      await routeAlert({
        conditionKey: fKey, disposition: 'digest', severity: 'error', cooldownHours: 24,
        title: `${r.workflow} is running ${pct}% of the time it should`,
        description: r.basis && r.basis !== 'cron'
          ? `In the last ${args.days} days GitHub started ${r.actual} ${r.redispatchCovered ? 'runs (scheduled or redispatched)' : 'scheduled runs'} of ${r.workflow}. Its cron (${r.crons.join(', ')}) is throttled by GitHub, so it is judged ${r.basis === 'daily-floor' ? 'on one run a day' : `against its declared CRITICAL_CRONS band instead (${r.basis})`}, which needs at least ${r.expected} runs. Below that, work it does arrives late or not at all.`
          : `In the last ${args.days} days GitHub started ${r.actual} scheduled runs of ${r.workflow} where its cron (${r.crons.join(', ')}) calls for ${r.expected}. Reviews this workflow collects arrive late or not at all while it is skipped, and its success-age check still passes because a few runs land.`,
        hint: `Dropped schedules are a GitHub platform behavior (memory feedback_github_cron_delays.md). Fix: opt the workflow into scripts/cron-redispatch.js (a \`redispatched\` workflow_dispatch input plus a check-cron-health.yml CRITICAL_CRONS entry) or add a launchd backup trigger. Re-measure: node scripts/check-cron-fire-rate.js --workflows=${r.workflow} --dry-run`,
        fields: [{ name: 'Fired / expected', value: `${r.actual} / ${r.expected} (${pct}%)` }],
      });
    } else if (r.recovering) {
      // BRO-9755: leave any open condition as it is while the long window catches up (no resolve/reopen flapping).
    } else resolveCondition(fKey, { reason: `fire rate ${pct}%` });
    if (r.cancelAlert) {
      await routeAlert({
        conditionKey: cKey, disposition: 'digest', severity: 'error', cooldownHours: 24,
        title: `${r.workflow}: ${r.cancelled} of its ${r.actual} ${r.redispatchCovered ? 'runs' : 'scheduled runs'} were cancelled`,
        description: `Cancelled runs skip failure notification (\`if: always()\` does not run on cancel), so a workflow killed at its timeout cap or by a concurrency group is silent. ${r.cancelled} of ${r.actual} ${r.redispatchCovered ? "runs" : "scheduled runs"} in the last ${args.days} days were cancelled.`,
        hint: `gh run list --workflow=${r.workflow} --event=schedule --status=cancelled --limit 10. Check timeout-minutes against real duration and the concurrency group's cancel-in-progress.`,
        fields: [{ name: 'Cancelled / scheduled runs', value: `${r.cancelled} / ${r.actual}` }],
      });
    } else resolveCondition(cKey, { reason: 'cancelled share back under threshold' });
  }
  return 0;
}

if (require.main === module) main().then((c) => exitFlushed(c), (e) => { console.error(e); exitFlushed(2); });
module.exports = { parseArgs, deletedWorkflowKeys, scopeWorkflows, judgeBasis, criticalEntries, MIN_JUDGED_FIRES, MIN_FIRES_PER_DAY_FOR_BAND, RECENT_DAYS };
