#!/usr/bin/env node
'use strict';
/**
 * press-night-watchdog.js (BRO-6858): the old-path press-night watchdog. Started by press-night-clock.yml at the
 * night's kick (embargo -2h) through press-night-watchdog.yml. Sleeps to the embargo, then ticks every 10 min to +3h.
 * Decisions are scripts/lib/press-night-watchdog.js (pure, unit tested); this file gathers state and acts.
 *
 *   node scripts/press-night-watchdog.js --show=ID --night=YYYY-MM-DD [--embargo-at=ISO] [--dry-run]
 *        [--once] [--now=ISO] [--interval-min=10] [--until-min=180] [--tick-log=PATH]
 *
 * Each tick: REFRESH_CMD (the workflow's pull of core data + the show's review texts), the review files
 * (press-night-review-state), core data/reviews.json, the live https://broadwayscorecard.com/data/shows/<id>.json,
 * recent runs of the workflows that move a review (gh run list), the broadcast state, and the full lease-aware lane
 * decision (LANE_ONLY_MARKETS / LANE_STANDDOWN read live, the lane lease branch, stood-down markers on main; BRO-7160).
 * --dry-run decides and logs only: no dispatch, no claim, no alert (off-Broadway nights,
 * which BRO-6687 owns, always run dry). Exit 0 unless the watchdog itself could not run.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const gitGuard = require('./lib/git-proc-guard.js'); // BRO-7458: network git timeouts kill orphaned helpers
const path = require('path');
const { execFileSync, execSync } = require('child_process');
const wd = require('./lib/press-night-watchdog');
const watchPass = require('./lib/opening-night-watch-pass'); // BRO-7152

const argv = process.argv.slice(2);
const arg = (k) => { const h = argv.find((a) => a.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : ''; };
const flag = (k) => argv.includes(`--${k}`);
const ROOT = path.join(__dirname, '..');
const REPO = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
const SITE = process.env.PRESS_NIGHT_SITE || 'https://broadwayscorecard.com';
const MIN = 60000;
const log = (s) => console.log(s);

function loadJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } }
function showsList() { const raw = loadJson(path.join(ROOT, 'data', 'shows.json'), []); return Array.isArray(raw) ? raw : raw.shows || []; }

function gh(args, timeout = 30000) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
}

function recentRuns() {
  const out = [];
  for (const workflow of require('./lib/press-night-runs').WATCHED_WORKFLOWS) { // the same five the record keeps (BRO-6863)
    try {
      const rows = JSON.parse(gh(['run', 'list', `--workflow=${workflow}`, '--limit', '20', '--json', 'status,conclusion,displayTitle,createdAt,updatedAt,databaseId']));
      for (const r of rows) out.push({ workflow, ...r });
    } catch (e) { log(`::warning::could not list ${workflow} runs (${String(e.message).split('\n')[0].slice(0, 100)})`); }
  }
  return out;
}

async function liveRows(showId) {
  try {
    const res = await fetch(`${SITE}/data/shows/${showId}.json?wd=${Date.now()}`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { ok: false, rows: [], why: `HTTP ${res.status}` };
    const j = await res.json();
    return { ok: true, rows: Array.isArray(j.rv) ? j.rv : [] };
  } catch (e) { return { ok: false, rows: [], why: String(e.message).slice(0, 80) }; }
}

function broadcastDone(showId) {
  try {
    const raw = execFileSync('gh', ['api', 'repos/thomaspryor/broadway-scorecard-data/contents/opening-night-sent.json', '--jq', '.content'],
      { encoding: 'utf8', timeout: 30000, env: { ...process.env, GH_TOKEN: process.env.CORE_DATA_TOKEN || process.env.GH_TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] });
    const d = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    const e = d.shows && d.shows[showId];
    return !!(e && (e.completed || e.discardedAt));
  } catch (_) { return false; } // unknown = not done: the orchestrator exits early on its own if it is
}

function readVar(name) {
  try {
    const v = execFileSync('bash', [path.join(ROOT, 'scripts/lib/read-actions-variable.sh'), name],
      { encoding: 'utf8', timeout: 25000, env: { ...process.env, GH_TOKEN: process.env.VARS_TOKEN || process.env.GH_TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, value: v.trim() };
  } catch (_) { return { ok: false }; }
}

/** The lane's stood-down markers as committed on origin/main (the lane-live job pushes them mid-night). null = unreadable. */
function readMainMarkers() {
  const ref = 'refs/press-night-watchdog/main';
  const git = (args) => gitGuard.runGitOrThrow(args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/main:${ref}`]);
    const out = {};
    for (const p of git(['ls-tree', '--name-only', ref, 'data/opening-night/lane-stood-down/']).split('\n').filter((x) => x.endsWith('.json'))) {
      try { out[path.basename(p, '.json')] = JSON.parse(git(['show', `${ref}:${p}`])); } catch (_) { out[path.basename(p, '.json')] = { unreadable: true }; }
    }
    return out;
  } catch (_) { return null; }
}

/** BRO-7160: the full lease-aware lane decision (wd.laneOwnership), gathered live each tick. Any unread input = not owned. */
function laneOwnsNight(show, nowMs) {
  const store = require('./lib/opening-night-lane/lease-store');
  let leaseState = null;
  try { leaseState = store.readRemote({ repoDir: ROOT, remote: 'origin', branch: store.DEFAULT_BRANCH }).state; } catch (_) { leaseState = null; }
  return wd.laneOwnership({ onlyMarkets: readVar('LANE_ONLY_MARKETS'), standdown: readVar('LANE_STANDDOWN'), show, leaseState,
    markers: readMainMarkers(), now: nowMs });
}

/**
 * Once-per-night claim on the lane fallback branch, in the order claim -> dispatch -> mark (BRO-7160). The orchestrator
 * stage shares the lane watchdog's own key.
 */
function claimAndDispatch(showId, night, stage, holder) {
  const store = require('./lib/opening-night-lane/lease-store');
  const af = require('./lib/opening-night-lane/auto-fallback');
  const id = stage === 'orchestrator' ? showId : `${showId}~pnw-${stage}`;
  const cas = (what, fn) => store.casTransition({ repoDir: ROOT, branch: af.FALLBACK_BRANCH, message: `press-night watchdog ${what} ${id}|${night} (BRO-6858)` }, fn);
  const now = () => new Date().toISOString();
  let sinceMs;
  const args = dispatchArgs(stage, showId, night);
  return wd.claimThenDispatch({
    claim: () => cas('claim', (s) => af.claimFallback(s, { show: id, night, holder, now: now() })),
    dispatch: () => { sinceMs = Math.floor(Date.now() / 1000) * 1000; return gh(args, 60000); },
    reconcile: () => wd.reconcileDispatchRun({ gh, workflow: args[2], showId, sinceMs }),
    wait: (ms) => execFileSync('sleep', [String(ms / 1000)]),
    mark: () => cas('dispatched', (s) => af.markFallbackDispatched(s, { show: id, night, holder, now: now() })),
    unclaim: () => cas('unclaim', (s) => wd.releaseClaim(s, { show: id, night, holder })),
  });
}

/** BRO-7779: the orchestrator market for a show (a West End show must not get a Broadway run). */
function marketFor(showId) {
  const s = showsList().find((x) => (x.id || x.slug) === showId);
  return (s && require('./lib/press-night-clock').MARKET_FOR[s.category]) || 'broadway';
}

function dispatchArgs(stage, showId, night) {
  if (stage === 'score') return ['workflow', 'run', 'llm-ensemble-score.yml', '-f', `show_id=${showId}`];
  if (stage === 'rebuild') return ['workflow', 'run', 'rebuild-fast.yml', '-f', `reason=press-night watchdog ${showId} ${night} (BRO-6858)`];
  if (stage === 'deploy') return ['workflow', 'run', 'vercel-deploy.yml', '-f', 'source=press-night-watchdog'];
  if (stage === 'orchestrator') return ['workflow', 'run', 'opening-night-orchestrator.yml', '-f', `show_id=${showId}`, '-f', `market=${marketFor(showId)}`];
  throw new Error(`unknown stage ${stage}`);
}

async function alert(kind, showId, night, reason) {
  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router');
  const conditionKey = `press-night:stuck:${showId}:${night}`;
  if (kind === 'resolve') { resolveCondition(conditionKey, { reason: 'every found review is live' }); return 'resolved'; }
  const runUrl = process.env.GITHUB_RUN_ID ? `https://github.com/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined;
  const res = await routeAlert({
    conditionKey, severity: 'error', disposition: 'human', cooldownHours: 24,
    title: `Press night: ${showId} reviews found but not on the site`,
    description: `${reason}. The press-night watchdog already retried the stuck step once; a worker session or the next poller run picks it up. Watchdog run: ${runUrl || 'local'}`,
    url: runUrl,
  });
  // A 'digest' result (the router downgraded the page) counts as delivered: the owner sees it in the next digest.
  if (res && res.action === 'digest') return 'digest';
  return (res && res.action) || 'sent';
}

async function main() {
  const showId = arg('show');
  const night = arg('night');
  if (!/^[a-z0-9-]+$/.test(showId) || !/^\d{4}-\d{2}-\d{2}$/.test(night)) { console.error('--show=ID --night=YYYY-MM-DD required'); return 2; }
  const dryRun = flag('dry-run');
  const once = flag('once');
  const intervalMin = Number(arg('interval-min')) || 10;
  const untilMin = Number(arg('until-min')) || 180;
  const tickLog = arg('tick-log');
  const holder = `pnw-${process.env.GITHUB_RUN_ID || process.pid}`;
  let show = showsList().find((s) => (s.id || s.slug) === showId);
  if (!show) { console.error(`${showId} is not in data/shows.json`); return 1; }
  const { defaultEmbargoAt, DEFAULT_GATES } = require('./lib/press-night-record'); // lane lib: required, never edited
  if (DEFAULT_GATES && DEFAULT_GATES.nightStartH !== wd.NIGHT_START_H) log(`::warning::nightStartH is ${DEFAULT_GATES.nightStartH}, watchdog uses ${wd.NIGHT_START_H}`);
  const embargoOf = () => Date.parse(arg('embargo-at') || defaultEmbargoAt(show) || '');
  let embargoMs = embargoOf();
  if (!Number.isFinite(embargoMs)) { console.error('no embargo for the show'); return 1; }
  const nowFn = () => (arg('now') ? Date.parse(arg('now')) : Date.now());
  log(`press-night watchdog ${showId} ${night}: embargo ${new Date(embargoMs).toISOString()}, ${dryRun ? 'DRY RUN' : 'live'}, every ${intervalMin} min to +${untilMin} min`);

  // BRO-7779: watch from the lane start (up to 90 min before a guessed embargo), not the embargo, so an early drop with
  // nothing running gets the orchestrator started. Kept as a lead so an --embargo-at override moves it too.
  const leadOf = () => {
    const ws = wd.watchStartMs(show, night);
    const own = Date.parse(defaultEmbargoAt(show) || '');
    return Number.isFinite(ws) && Number.isFinite(own) ? Math.max(0, own - ws) : 0;
  };
  let watchStartMs = embargoMs - leadOf();
  if (!once) {
    const wait = watchStartMs - nowFn();
    if (wait > 0) { log(`sleeping ${Math.round(wait / MIN)} min to the watch start (embargo -${Math.round((embargoMs - watchStartMs) / MIN)} min)`); await new Promise((r) => setTimeout(r, wait)); }
  }
  const { readReviewFileState } = require('./lib/press-night-review-state');
  const { normalizeOutlet } = require('./lib/review-normalization');
  const normOutlet = (o) => (o ? normalizeOutlet(String(o)) || String(o).toLowerCase() : null);
  let state = {};
  // BRO-7152: live runs only. A dry run, a single replay tick or a --now replay records nothing.
  const liveRun = !dryRun && !once && !arg('now');
  const passPosting = liveRun && !!process.env.LINEAR_API_KEY && process.env.LINEAR_ROUTINE_LOG_DIVERT !== '0';
  if (liveRun && !passPosting) log(`::warning::watch passes will not be recorded (${process.env.LINEAR_API_KEY ? 'LINEAR_ROUTINE_LOG_DIVERT=0' : 'no LINEAR_API_KEY'})`);
  let pass = { lastPassMs: NaN, passN: 0 };
  for (;;) {
    if (process.env.REFRESH_CMD) {
      try { execSync(process.env.REFRESH_CMD, { stdio: 'ignore', timeout: 180000, shell: '/bin/bash' }); } catch (e) { log(`::warning::refresh failed (${String(e.message).split('\n')[0].slice(0, 100)}); judging from the last copy`); }
      const fresh = showsList().find((s) => (s.id || s.slug) === showId);
      if (fresh) show = fresh;
      if (!arg('embargo-at')) { const e = embargoOf(); if (Number.isFinite(e) && e !== embargoMs) { log(`embargo moved to ${new Date(e).toISOString()}`); embargoMs = e; } }
      watchStartMs = embargoMs - leadOf();
    }
    const nowMs = nowFn();
    let fileState = readReviewFileState(showId, show);
    // Review texts checked out but no folder for the show yet (no file of the night written): none found, not blind.
    if (!fileState.available && fs.existsSync(path.join(ROOT, 'data', 'review-texts', '.git'))) fileState = { available: true, files: [] };
    const reviews = loadJson(path.join(ROOT, 'data', 'reviews.json'), { reviews: [] });
    const coreRows = (Array.isArray(reviews) ? reviews : reviews.reviews || []).filter((r) => r.showId === showId);
    const live = await liveRows(showId);
    const runs = recentRuns();
    const laneD = laneOwnsNight(show, nowMs);
    const lane = laneD.owns;
    const done = broadcastDone(showId);
    const r = wd.evaluateTick({ showId, embargoMs, nowMs, files: fileState.files, coreRows, liveRows: live.rows, runs,
      broadcastDone: done, laneOwnsNight: lane, state, normOutlet, watchStartMs });
    const prevState = state;
    state = r.state;
    const notes = [];
    if (!fileState.available) notes.push('review texts not checked out');
    if (!live.ok) notes.push(`live JSON unreadable (${live.why})`);
    notes.push(`lane: ${laneD.reason}`);
    const acted = [];
    // A tick that cannot see the site or the files must not dispatch or page from a blind spot.
    const blind = !fileState.available || !live.ok;
    for (const a of r.actions) {
      // A dry run advances state as if sent (it shows the night's decisions); a blind or failed action does not.
      if (dryRun && !blind) { acted.push(`dry-run: would ${a.type}${a.stage ? ' ' + a.stage : ''}`); continue; }
      if (blind) { acted.push(`blind: would ${a.type}${a.stage ? ' ' + a.stage : ''}`); state = wd.undoUnsent(prevState, state, a); continue; }
      if (a.type === 'dispatch' || a.type === 'dispatch-orchestrator') {
        const stage = a.stage || 'orchestrator';
        const c = claimAndDispatch(showId, night, stage, holder);
        acted.push(`${stage}: ${c.reason}`);
        // Only a stage another writer already sent spends the slot; anything else not sent is retried next tick (BRO-7160).
        if (!c.spent) state = wd.undoUnsent(prevState, state, a);
      } else if (a.type === 'page' || a.type === 'resolve') {
        try { acted.push(`${a.type}: ${await alert(a.type, showId, night, a.reason)}`); } catch (e) { acted.push(`${a.type} failed (${String(e.message).slice(0, 80)})`); state = wd.undoUnsent(prevState, state, a); }
      }
    }
    const row = { ...r.summary, notes, actions: acted };
    log(JSON.stringify(row));
    if (tickLog) fs.appendFileSync(tickLog, JSON.stringify(row) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| ${row.at.slice(11, 16)}Z | +${row.sinceEmbargoMin} | ${row.found} | ${row.live} | ${row.pending.join(' ') || '-'} | ${row.pipelineActive ? 'yes' : 'no'} | ${acted.join('; ') || '-'} |\n`);
    }
    const last = once || nowMs - embargoMs >= untilMin * MIN;
    // BRO-7152: the opening-night watch's repeat passes, recorded every 30 min (and once at the end).
    if (watchPass.shouldPost({ posting: passPosting, lastPassMs: pass.lastPassMs, nowMs, last })) {
      const p = { showId, night, n: pass.passN + 1, row: r.summary, actions: acted, notes: blind ? ['BLIND TICK', ...notes] : notes, final: last };
      let outcome = await postPass(p);
      // The final line is the only record that the watch ended: one more try before giving up.
      if (outcome === 'failed' && last) { await new Promise((res) => setTimeout(res, 30000)); outcome = await postPass(p); }
      pass = watchPass.afterPost(pass, outcome, nowMs);
    }
    if (last) break;
    await new Promise((res) => setTimeout(res, intervalMin * MIN));
  }
  return 0;
}

// BRO-7152: one pass line in the routine-log ledger (BRO-6130). Never throws and never holds the
// tick loop for more than 20 s: a failed post costs one ledger line, never a watch tick.
// Returns 'ok', 'timeout' (the request may still land) or 'failed'.
async function postPass(p) {
  try {
    const notes = watchPass.formatPass(p);
    const record = require('./lib/routine-log-ledger').recordRoutineLog({ title: watchPass.ledgerTitle(p.night), notes, source: 'press-night-watchdog' });
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timed out after 20 s')), 20000); });
    record.catch(() => {});
    try { await Promise.race([record, timeout]); } finally { clearTimeout(timer); }
    log(`watch pass ${p.n} recorded on the routine-log ledger`);
    return 'ok';
  } catch (e) {
    const msg = String(e && e.message).split('\n')[0].slice(0, 120);
    log(`::warning::watch pass ${p.n} not recorded (${msg})`);
    return /timed out after 20 s/.test(msg) ? 'timeout' : 'failed';
  }
}

if (require.main === module) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '| tick | +min | found | live | waiting (outlet:stage:age) | pipeline | actions |\n|---|---|---|---|---|---|---|\n');
  main().then((c) => process.exit(c), (e) => { console.log(`::error::press-night watchdog: ${e && e.stack}`); process.exit(1); });
}
