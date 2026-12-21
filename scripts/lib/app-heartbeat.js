'use strict';
/**
 * app-heartbeat.js (BRO-9649): is the Mac accepting app simulator builds? Read
 * from the app repo's mac-runner-heartbeat.yml: a skipped "Disk ready for a
 * build" step means e2e-gate.js there refuses every run on this Mac.
 * Used by low-disk-card.js and check-mac-disk-free.js --app-tests.
 */
const { execFileSync } = require('child_process');

const APP_REPO = 'thomaspryor/BroadwayScorecard-app';
const READY_STEP = 'Disk ready for a build';
const BLOCKED_MS = 60 * 60e3;
const FRESH_MS = 45 * 60e3; // newest heartbeat older than this says nothing about now
const MAX_RUNS = 15; // a beat every 10 min plus extra dispatched ones (11 in 60 min on 2026-12-19)

/** Pure: runs newest first, {at, ready: true|false|null} (null = unreadable).
 *  Blocked only on an unbroken run of skipped steps spanning BLOCKED_MS. */
function blockedStreak(runs, nowMs) {
  const streak = [];
  for (const r of runs || []) {
    if (r.ready !== false || !Number.isFinite(Date.parse(r.at))) break;
    streak.push(Date.parse(r.at));
  }
  if (!streak.length || nowMs - streak[0] > FRESH_MS) return { blocked: false, since: null };
  const since = streak[streak.length - 1];
  return { blocked: streak[0] - since >= BLOCKED_MS, since: new Date(since).toISOString() };
}

/** Pure: did this run's jobs reach the ready step? null when the step is absent. */
function readyFromJobs(jobs) {
  const step = (jobs || []).flatMap((j) => j.steps || []).find((x) => x.name === READY_STEP);
  if (!step) return null;
  return step.conclusion === 'success' ? true : step.conclusion === 'skipped' ? false : null;
}

/** I/O: newest successful heartbeats (so never a cancelled or offline one); stops
 *  at the first that was not blocked. The caller holds the GC lock, so the whole
 *  read has one deadline: past it, gh throws and the trigger says "unreadable". */
function readHeartbeats(budgetMs = 45000) {
  const end = Date.now() + budgetMs;
  const gh = (p) => JSON.parse(execFileSync('gh', ['api', `repos/${APP_REPO}/actions/${p}`],
    { encoding: 'utf8', timeout: Math.max(1, Math.min(10000, end - Date.now())), maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'pipe'] }));
  const list = gh(`workflows/mac-runner-heartbeat.yml/runs?branch=main&status=success&per_page=${MAX_RUNS}`).workflow_runs;
  const out = [];
  for (const r of list) {
    const ready = readyFromJobs(gh(`runs/${r.id}/jobs`).jobs);
    out.push({ at: r.created_at, ready });
    if (ready !== false) break;
  }
  return out;
}

module.exports = { APP_REPO, READY_STEP, BLOCKED_MS, blockedStreak, readyFromJobs, readHeartbeats };
