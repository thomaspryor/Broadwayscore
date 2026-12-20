'use strict';
/**
 * How many headless web jobs may run on the owner's Mac at once (BRO-9649).
 *
 * Owner, 2026-12-20: "One at a time." Every job reserves 3-4 GiB of disk, and
 * the app's simulator tests need that room. The limit covers the weeks the
 * owner is away and ends by itself on MAC_JOB_LIMIT_UNTIL.
 *
 * runJob (bsc-runner.js) enforces it. Starters also read freeJobSlots() first,
 * so a job that would only be refused does not use up a retry, a cooldown or
 * a daily slot.
 *
 * Undo: BSC_MAC_MAX_JOBS=0 (no limit) or another number, or change the date.
 */
const fs = require('fs');
const path = require('path');
const { isTestRun } = require('./test-run-guard');

const MAC_JOB_LIMIT = 1;
const MAC_JOB_LIMIT_UNTIL = Date.parse('2027-01-13T00:00:00Z');
// A job has no pid until its worktree is ready, which can outlast the 2 min
// grace leaseLooksLive allows. bsc-reconcile clears leases stuck this way.
const STARTING_GRACE_MS = 15 * 60 * 1000;
// Between the lease mkdir and the lease.json write.
const UNWRITTEN_GRACE_MS = 2 * 60 * 1000;

/** PURE. Infinity means no limit. */
function macJobLimit({ platform = process.platform, env = process.env, nowMs = Date.now(), testRun = isTestRun() } = {}) {
  const raw = String(env.BSC_MAC_MAX_JOBS ?? '').trim();
  if (/^\d+$/.test(raw)) return Number(raw) === 0 ? Infinity : Number(raw);
  if (platform !== 'darwin' || testRun || nowMs >= MAC_JOB_LIMIT_UNTIL) return Infinity;
  return MAC_JOB_LIMIT;
}

/**
 * Live jobs, oldest first: [{taskId, jobId, bornNs}]. Ordered by when the lease
 * folder was created: the mkdir is the claim, so every starter sees the same
 * order even while a lease.json is still being written.
 */
function occupiedJobs({ root, isLive, nowMs = Date.now() } = {}) {
  const runner = root && isLive ? null : require('./bsc-runner.js');
  const dir = root || runner.LEASE_ROOT;
  const live = isLive || runner.leaseLooksLive;
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const jobs = [];
  for (const taskId of names) {
    let st;
    try { st = fs.statSync(path.join(dir, taskId), { bigint: true }); } catch { continue; /* released meanwhile */ }
    if (!st.isDirectory()) continue;
    let lease = null;
    try { lease = JSON.parse(fs.readFileSync(path.join(dir, taskId, 'lease.json'), 'utf8')); } catch { /* not written yet */ }
    const bornNs = st.birthtimeNs;
    const ageMs = nowMs - Number(bornNs / 1000000n);
    const occupied = !lease ? ageMs < UNWRITTEN_GRACE_MS
      : live(lease) || (lease.pid == null && nowMs - Date.parse(lease.acquiredAt || '') < STARTING_GRACE_MS);
    if (occupied) jobs.push({ taskId, jobId: lease ? lease.jobId || null : null, bornNs });
  }
  return jobs.sort((a, b) => (a.bornNs === b.bornNs ? (a.taskId < b.taskId ? -1 : 1) : a.bornNs < b.bornNs ? -1 : 1));
}

/** Slots a starter may still fill. Infinity when there is no limit. */
function freeJobSlots({ limit = macJobLimit(), ...deps } = {}) {
  return limit === Infinity ? Infinity : Math.max(0, limit - occupiedJobs(deps).length);
}

/**
 * Called by runJob once its own lease is written. Returns the job to wait for,
 * or null to go ahead. Only jobs AHEAD of ours count, so two simultaneous
 * starts give one winner instead of refusing each other.
 */
function jobToWaitFor(taskId, { limit = macJobLimit(), ...deps } = {}) {
  if (limit === Infinity) return null;
  const jobs = occupiedJobs(deps);
  const own = jobs.findIndex((j) => j.taskId === String(taskId));
  const ahead = own === -1 ? jobs : jobs.slice(0, own);
  return ahead.length >= limit ? ahead[0] : null;
}

module.exports = { macJobLimit, occupiedJobs, freeJobSlots, jobToWaitFor, MAC_JOB_LIMIT, MAC_JOB_LIMIT_UNTIL, STARTING_GRACE_MS, UNWRITTEN_GRACE_MS };
