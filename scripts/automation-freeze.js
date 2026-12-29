#!/usr/bin/env node
/**
 * Opening-night automation freeze (BRO-934, reworked BRO-8902). Logic: scripts/lib/automation-freeze.js.
 *
 *   node scripts/automation-freeze.js clock    [--dry-run] [--shows=PATH] [--now=ISO]   press-night clock decision
 *   node scripts/automation-freeze.js freeze   [--hours=8] --only=a.yml,b.yml | --all [--dry-run]            manual freeze (extends a live one);
 *                                                                                  needs --only (subset) or --all (every freezable workflow), BRO-9007
 *   node scripts/automation-freeze.js unfreeze [--dry-run]                              re-enable now
 *   node scripts/automation-freeze.js auto     [--dry-run]                              backstop: unfreeze once expired
 *
 * Ledger home: the `automation-freeze-ledger` git branch (scripts/lib/freeze-ledger-store.js); `--ledger=PATH` uses a
 * local file instead (tests, dry runs). Every freeze saves the ledger BEFORE each disable (write-ahead `pending`) and
 * after it, so a killed run never strands a workflow. A freeze while frozen EXTENDS to the later expiry.
 * Every mode first checks the ledger for a stuck freeze (still holding workflows 60 min past expiry) and exits 3.
 *
 * Needs GH_TOKEN with actions:write and GITHUB_REPOSITORY (owner/repo). `--dry-run` (and any run outside Actions)
 * prints the plan and changes nothing: no disable, no enable, no dispatch, no ledger write.
 * Exit codes: 0 ok, 1 an enable/disable failed, 2 usage, 3 stuck freeze.
 * Manual recovery (a ledger that cannot be read, or the workflow itself broken): run
 *   gh api -X PUT repos/<repo>/actions/workflows/<file>/enable     for each file in the ledger's disabled + pending
 * (`git show origin/automation-freeze-ledger:ledger.json` after a fetch lists them), or dispatch this workflow with
 * action=unfreeze.
 */
'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadWorkflows } = require('./lib/workflow-dependency-graph.js');
const lib = require('./lib/automation-freeze.js');
const ledgerStore = require('./lib/freeze-ledger-store.js');
const { expectedFireTimes } = require('./lib/cron-fire-rate.js');
const { hasHelpFlag } = require('./lib/cli-help.js');

const ROOT = path.join(__dirname, '..');
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=') || d;
const flag = (n) => process.argv.includes(`--${n}`);

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function workflowStates(repo) {
  const out = gh(['api', `repos/${repo}/actions/workflows`, '--paginate', '--jq', '.workflows[] | "\\(.path)\\t\\(.state)"']);
  return new Map(out.split('\n').filter(Boolean).map((l) => {
    const [p, st] = l.split('\t');
    return [path.basename(p), st];
  }));
}

function setState(repo, file, verb) {
  gh(['api', '-X', 'PUT', `repos/${repo}/actions/workflows/${file}/${verb}`]);
}

const SAVE_EVERY = 20;
const log = (s) => console.log(s);
const isGone = (e) => /HTTP 404|Not Found/i.test(String((e && (e.stderr || e.message)) || e)); // workflow deleted while frozen
const first = (e) => String((e && e.message) || e).split('\n')[0];

/**
 * Disable `targets` under a durable write-ahead ledger. io = {store, disable(file), now, by, source, showIds, dry}.
 * Returns {ledger, extended, clamped, failed}. A throw from store.write (cannot record) aborts BEFORE any disable.
 */
function applyFreeze({ prev, targets, expiresAtMs, io }) {
  const begun = lib.beginFreeze(prev, { targets, expiresAtMs, now: io.now, by: io.by, source: io.source, showIds: io.showIds });
  let ledger = begun.ledger;
  const toDisable = ledger.pending.slice();
  if (!io.dry) io.store.write(ledger, `freeze: ${toDisable.length} pending, expires ${ledger.expiresAt}`); // write-ahead
  const failed = [];
  let sinceSave = 0;
  for (const f of toDisable) {
    try {
      if (!io.dry) io.disable(f);
      ledger = lib.recordDisabled(ledger, f);
      sinceSave += 1;
      // Batched saves (each is ls-remote + fetch + push, ~3s): write-ahead already lists every target as pending, so a
      // kill between saves still re-enables all of them.
      if (!io.dry && sinceSave >= SAVE_EVERY) { io.store.write(ledger, `disabled ${sinceSave} workflows`); sinceSave = 0; }
      log(`  disable ${f}`);
    } catch (e) {
      failed.push(f);
      // Only a clear HTTP 4xx proves gh refused. A timeout or 5xx may have disabled it anyway, so it stays pending and unfreeze enables it (harmless if it never was disabled).
      if (/HTTP 4\d\d/.test(String((e && (e.stderr || e.message)) || e))) ledger = lib.recordFailedDisable(ledger, f);
      console.error(`  FAILED to disable ${f}: ${first(e)}`);
    }
  }
  if (!io.dry) io.store.write(ledger, `freeze done: ${ledger.disabled.length} disabled, ${failed.length} failed`);
  return { ledger, extended: begun.extended, clamped: begun.clamped, failed };
}

/** Re-enable what the ledger holds. Returns {ledger, enabled, stillDisabled}. */
function applyUnfreeze({ ledger, plan, io }) {
  const enabled = [];
  const stillDisabled = [];
  for (const f of plan.enable) {
    try {
      if (!io.dry) io.enable(f);
      enabled.push(f);
      log(`  enable ${f}`);
    } catch (e) {
      if (isGone(e)) { enabled.push(f); log(`  ${f} no longer exists; dropped from the ledger`); continue; }
      stillDisabled.push(f);
      console.error(`  FAILED to enable ${f}: ${first(e)}`);
    }
  }
  const next = lib.finishUnfreeze(ledger, { stillDisabled, now: io.now });
  if (!io.dry) io.store.write(next, stillDisabled.length ? `unfreeze incomplete: ${stillDisabled.length} still disabled` : 'released');
  return { ledger: next, enabled, stillDisabled };
}

/** West End night began mid-freeze: re-enable only the critical crons it needs and drop exactly those from the ledger. */
function applyPartialRelease({ ledger, files, io }) {
  const enabled = [];
  for (const f of files) {
    try { if (!io.dry) io.enable(f); enabled.push(f); log(`  release ${f} (West End night)`); } catch (e) {
      if (isGone(e)) { enabled.push(f); continue; }
      console.error(`  FAILED to release ${f}: ${first(e)}`);
    }
  }
  const next = lib.releaseSome(ledger, enabled, io.now);
  if (!io.dry && enabled.length) io.store.write(next, `released ${enabled.length} West End critical cron(s)`);
  return next;
}

/** requiredInputs: conservative text check (any `required: true` input makes a bare dispatch unsafe). sendsToPeople: lib.sendsToPeople (catch-up never fires it). */
function withRequiredInputs(workflows, dir) {
  return workflows.map((w) => {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, w.file), 'utf8'); } catch { /* gone */ }
    const info = lib.dispatchInputInfo(text);
    return { ...w, requiredInputs: info.requiredInputs, catchUpInput: info.catchUpInput, sendsToPeople: lib.sendsToPeople(w.file, text) };
  });
}

function cronsOf(dir, file) {
  try { return [...fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/^\s*-?\s*cron:\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]); } catch { return []; }
}

function catchUp({ repo, released, frozenAt, workflows, dry, wfDir, toMs }) {
  const runs = new Map();
  const lastRunMs = new Map(); // opted-in workflows only (BRO-9147): last non-cancelled run's created_at
  const optedIn = new Set(workflows.filter((w) => w.catchUpInput).map((w) => w.file));
  for (const f of released) {
    try {
      const n = gh(['api', `repos/${repo}/actions/workflows/${f}/runs?created=%3E%3D${encodeURIComponent(frozenAt)}&per_page=1`, '--jq', '.total_count']).trim();
      runs.set(f, Number(n) || 0);
    } catch { runs.set(f, 1); } // cannot tell: assume it ran, never double-dispatch on doubt
    if (optedIn.has(f)) {
      try {
        const t = gh(['api', `repos/${repo}/actions/workflows/${f}/runs?per_page=10`, '--jq', '[.workflow_runs[] | select(.conclusion != "cancelled")][0].created_at // ""']).trim();
        const ms = t ? Date.parse(t) : 0;
        lastRunMs.set(f, Number.isFinite(ms) ? ms : 'unknown'); // unparseable: covered, never dispatch on doubt
      } catch { lastRunMs.set(f, 'unknown'); } // covered: never dispatch on doubt
    }
  }
  const cronsByFile = new Map(released.map((f) => [f, cronsOf(wfDir, f)]));
  const { targets, skipped } = lib.catchUpTargets({ released, workflows, runsSinceFrozen: runs, cronsByFile, fromMs: Date.parse(frozenAt), toMs, fires: expectedFireTimes, lastRunMs });
  log(`catch-up: ${targets.length} to dispatch, ${skipped.length} skipped${dry ? ' (DRY RUN)' : ''}`);
  for (const s of skipped) {
    if (s.why === 'over-cap' || (s.why === 'required-inputs' && optedIn.has(s.file))) console.error(`::warning::catch-up skipped ${s.file}: ${s.why}`);
  }
  for (const { file: f, catchUpInput } of targets) {
    try {
      if (!dry) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000); // spread the dispatches
      // Only a workflow that declares catch_up gets the input: GitHub answers 422 to an undeclared one.
      if (!dry) gh(['api', '-X', 'POST', `repos/${repo}/actions/workflows/${f}/dispatches`, '-f', 'ref=main', ...(catchUpInput ? ['-f', 'inputs[catch_up]=true'] : [])]);
      log(`  catch-up ${f}${catchUpInput ? ' (catch_up=true)' : ''}`);
    } catch (e) { console.error(`  catch-up dispatch failed for ${f}: ${first(e)}`); } // fail open: the next cron still runs
  }
  return { targets, skipped };
}

function readShows(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(j) ? j : Array.isArray(j.shows) ? j.shows : null;
  } catch { return null; } // unreadable calendar: planClockFreeze answers 'hold'
}

function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('usage: automation-freeze.js clock|freeze|unfreeze|auto [--hours=N] [--only=a.yml,b.yml|--all] [--dry-run] [--ledger=PATH] [--shows=PATH] [--now=ISO]');
    return;
  }
  const mode = process.argv[2];
  if (!['clock', 'freeze', 'unfreeze', 'auto'].includes(mode)) {
    console.error('usage: automation-freeze.js clock|freeze|unfreeze|auto [--hours=N] [--only=a.yml,b.yml|--all] [--dry-run] [--ledger=PATH] [--shows=PATH] [--now=ISO]');
    process.exit(2);
  }
  const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  const inActions = !!process.env.GITHUB_ACTIONS && !flag('dry-run');
  // Shadow ramp (card ramp + CLAUDE.md rule 19): the clock only STARTS or EXTENDS a freeze when FREEZE_CLOCK_LIVE=true
  // (repo variable); otherwise it logs the plan it would have executed. Releasing (unfreeze/auto) is always live, so a
  // manual freeze still ends on time and a stuck one is still fixed.
  const clockArmed = process.env.FREEZE_CLOCK_LIVE === 'true';
  let live = inActions;
  let dry = !live;
  const nowArg = arg('now', '');
  const nowMs = nowArg ? Date.parse(nowArg) : Date.now();
  if (!Number.isFinite(nowMs)) { console.error(`bad --now=${nowArg}`); process.exit(2); }
  const ledgerPath = arg('ledger', '');
  const store = ledgerPath ? ledgerStore.fileStore(ledgerPath) : ledgerStore.branchStore({ repoDir: ROOT });
  const wfDir = path.join(ROOT, '.github', 'workflows');
  const io = {
    store, dry, now: nowMs, by: process.env.GITHUB_ACTOR || 'cli',
    disable: (f) => setState(repo, f, 'disable'), enable: (f) => setState(repo, f, 'enable'),
    source: mode === 'clock' ? 'clock' : 'manual', showIds: [],
  };

  let prev = null;
  try { prev = store.read(); } catch (e) {
    // An unreadable ledger must never be treated as "not frozen": stop and say so.
    console.error(`::error::freeze ledger unreadable (${first(e)}); refusing to act. Manual recovery: see the header of scripts/automation-freeze.js`);
    process.exit(1);
  }

  const stuck = lib.stuckFreeze(prev, nowMs);
  if (stuck.stuck) {
    console.error(`::error::STUCK FREEZE: ${stuck.files.length} workflow(s) still disabled ${stuck.lateMin} min after the window ended: ${stuck.files.join(', ')}`);
    process.exitCode = 3; // the run still tries to unfreeze below; the exit code makes the Actions failure + notify fire
  }

  let action = mode;
  let expiresAtMs = null;
  let reason = '';
  let clockPlan = null;
  if (mode === 'clock') {
    const shows = readShows(arg('shows', path.join(ROOT, 'data', 'shows.json')));
    clockPlan = lib.planClockFreeze({ shows, ledger: prev, nowMs });
    action = clockPlan.action;
    if (['freeze', 'extend'].includes(action) && inActions && !clockArmed) {
      live = false; dry = true; io.dry = true;
      log('clock: SHADOW mode (FREEZE_CLOCK_LIVE is not true): printing the plan, disabling nothing');
    }
    expiresAtMs = clockPlan.expiresAtMs;
    reason = clockPlan.reason;
    io.showIds = clockPlan.showIds || [];
    log(`clock: ${action} (${reason}); shows=${(clockPlan.showIds || []).join(',') || '-'} westEndActive=${clockPlan.westEndActive}${expiresAtMs ? ` expires=${new Date(expiresAtMs).toISOString()}` : ''}${dry ? ' (DRY RUN)' : ''}`);
    if (clockPlan.releaseCritical.length && prev) prev = applyPartialRelease({ ledger: prev, files: clockPlan.releaseCritical, io });
    if (['noop', 'hold'].includes(action)) {
      if (action === 'hold' && prev && prev.status === 'frozen') log('clock: calendar unknown, live freeze kept until its absolute expiry');
      return;
    }
  }

  const workflows = loadWorkflows(wfDir);

  if (action === 'freeze' || action === 'extend') {
    if (mode === 'freeze') expiresAtMs = nowMs + lib.clampHours(arg('hours', 8)) * 3600e3;
    const critical = lib.parseCriticalCrons(fs.readFileSync(path.join(wfDir, 'check-cron-health.yml'), 'utf8'));
    const states = inActions ? workflowStates(repo) : null;
    const plan = lib.planFreeze(workflows, critical, states, { pressNight: mode === 'clock', westEndActive: !!(clockPlan && clockPlan.westEndActive) });
    const { skipped } = plan;
    let { targets } = plan;
    const onlyRaw = mode === 'freeze' ? arg('only', '') : '';
    const only = onlyRaw ? onlyRaw.split(',') : []; // smoke-test subset, manual freeze only
    // BRO-9007: a manual freeze must say what it freezes. A bare `freeze` (a smoke test, a session token) once disabled 133
    // workflows including the Codex lane. Refuse before any ledger write unless a subset or an explicit --all was given.
    if (mode === 'freeze' && !only.length && !flag('all')) {
      console.error('::error::manual freeze refused: pass --only=a.yml,b.yml (subset) or --all (every freezable workflow). A bare freeze would disable the whole set.');
      process.exit(2);
    }
    if (only.length) {
      if (prev && prev.status === 'frozen') { console.error('::error::--only (smoke test) refused: a freeze is already live; it would merge into and re-own that ledger. Unfreeze first.'); process.exit(2); }
      const r = lib.restrictToOnly(targets, only);
      if (r.rejected.length) { console.error(`::error::--only names workflows that cannot be frozen (never-freeze, critical, not active, or unknown): ${r.rejected.join(', ')}`); process.exit(2); }
      targets = r.targets;
    }
    const note = skipped.reduce((m, s) => { m[s.why] = (m[s.why] || 0) + 1; return m; }, {});
    log(`${action}: ${targets.length} workflows to disable until ${new Date(expiresAtMs).toISOString()}, skipped ${JSON.stringify(note)}${dry ? ' (DRY RUN)' : ''}`);
    const res = applyFreeze({ prev, targets, expiresAtMs, io });
    log(`${res.extended ? 'extended' : 'froze'}: expires ${res.ledger.expiresAt}${res.clamped ? ' (clamped to the 24h maximum)' : ''}; disabled=${res.ledger.disabled.length} failed=${res.failed.length}`);
    if (dry) log(`dry-run ledger would be: ${JSON.stringify({ frozenAt: res.ledger.frozenAt, expiresAt: res.ledger.expiresAt, files: lib.ledgerFiles(res.ledger) })}`);
    if (res.failed.length) process.exitCode = 1;
    return;
  }

  if (action === 'unfreeze' || action === 'auto') {
    const plan = lib.planUnfreeze(prev, { now: nowMs, auto: action === 'auto' });
    log(`${action}: ${plan.enable.length} to re-enable (${plan.reason})${dry ? ' (DRY RUN)' : ''}`);
    if (!plan.enable.length) {
      if (prev && prev.status === 'frozen' && !lib.ledgerFiles(prev).length && (plan.reason === 'expired' || plan.reason === 'manual') && !dry) io.store.write(lib.finishUnfreeze(prev, { stillDisabled: [], now: nowMs }), 'released (empty freeze)');
      return;
    }
    const res = applyUnfreeze({ ledger: prev, plan, io });
    if (res.stillDisabled.length) { process.exitCode = 1; return; }
    if (process.exitCode === 3) process.exitCode = 0; // the stuck freeze was just released
    const missed = catchUp({ repo, released: res.enabled, frozenAt: prev.frozenAt, workflows: withRequiredInputs(workflows, wfDir), dry, wfDir, toMs: nowMs });
    log(`released ${res.enabled.length}; catch-up dispatched ${missed.targets.length}`);
    return;
  }
}

if (require.main === module) main();

module.exports = { applyFreeze, applyUnfreeze, applyPartialRelease, catchUp, withRequiredInputs, readShows };
