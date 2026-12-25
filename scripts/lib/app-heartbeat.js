'use strict';
/**
 * app-heartbeat.js (BRO-9649): is the Mac accepting app simulator builds? Read
 * from the app repo's mac-runner-heartbeat.yml: a skipped "Disk ready for a
 * build" step means e2e-gate.js there refuses every run on this Mac.
 * Used by low-disk-card.js and check-mac-disk-free.js --app-tests.
 */
const fs = require('fs');
const path = require('path');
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

/**
 * BRO-9661: the Done gate and the nightly recheck run a card's VERIFY with no
 * GitHub login, in a sandbox that refuses `gh`, and the app repo is private. So
 * `--app-tests` exited 3 there every time and no card of this alarm could close:
 * a fixed one was reclaimed and dispatched again. The hourly GC run, which does
 * have the login, records its newest reading in the main checkout's .git (shared
 * by every worktree, the gate's checkout included); the check reads that.
 */
const RECORD_NAME = 'mac-app-heartbeat.json';
const RECORD_MAX_MS = 2 * 60 * 60e3; // the hourly GC, plus one missed run

/** I/O: the record's path for a checkout or worktree at `repo`. */
function recordPath(repo) {
  const dir = execFileSync('git', ['-C', repo, 'rev-parse', '--git-common-dir'],
    { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return path.join(path.resolve(repo, dir), RECORD_NAME);
}

/** I/O: save the newest readable reading. Never throws; an old record just expires. */
function recordHeartbeat(repo, beat) {
  if (!beat || typeof beat.ready !== 'boolean') return false;
  try {
    const file = recordPath(repo);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ at: beat.at, ready: beat.ready })}\n`);
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/** Pure: is this reading readable, and recent enough to speak for now? */
function usableBeat(beat, nowMs, maxMs) {
  const age = beat ? nowMs - Date.parse(beat.at) : NaN;
  return Boolean(beat) && typeof beat.ready === 'boolean' && age <= maxMs && age >= -5 * 60e3;
}

/** I/O: the recorded reading, or null when absent, malformed or too old. */
function readRecordedHeartbeat(repo, nowMs = Date.now()) {
  try {
    const beat = JSON.parse(fs.readFileSync(recordPath(repo), 'utf8'));
    return usableBeat(beat, nowMs, RECORD_MAX_MS) ? beat : null;
  } catch { return null; }
}

module.exports = {
  APP_REPO, READY_STEP, BLOCKED_MS, FRESH_MS, RECORD_MAX_MS, blockedStreak, readyFromJobs, readHeartbeats,
  usableBeat, recordPath, recordHeartbeat, readRecordedHeartbeat,
};
