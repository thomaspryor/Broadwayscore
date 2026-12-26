'use strict';

/**
 * job-continuation — which ended headless jobs the runner must continue on its
 * own (BRO-8969). bsc-reconcile.js writes the ledger and report; the digest
 * and live probe share the reader below.
 *
 * Measured 2026-11-24..12-08 (audit-headless-outcome-rate.js): 250 resolved
 * headless launches, 31 stranded, 11 failed, 13 timed out, and nothing resumed
 * most of them. The old resume path (bsc-reconcile collectTimeoutResumeCandidates,
 * task #1184) had four holes, each pinned by a test in job-continuation.test.mjs:
 *   R1 job-retried was written BEFORE the detached resume ran; when that resume
 *      was then refused for low disk (job-abandoned on a NEW jobId, BRO-8455)
 *      the old jobId already carried job-retried, and "one resume per job" meant
 *      it was never offered again.
 *   R2 a missing worktree or a held lease skipped the job with no report row
 *      (BRO-7298, BRO-8810 timeouts: candidates on replay, never resumed).
 *   R3 only stage=timeout was ever continued: job-stranded (ended clean, work
 *      never reached origin/main) and job-stopped-short had no path at all.
 *   R4 cap reached or window passed: dropped without a word.
 *
 * Decisions are per TASK, from its latest attempt, so a fresh run that already
 * finished (or is running) always wins over an older failure:
 *   pending     a job for the task is open, or a continuation was handed out
 *               less than START_GRACE_MS ago and has not spawned yet
 *   continue    resume the job's session in its worktree (kind says why)
 *   landed      stranded, but its branch is on origin/main under rebased shas
 *   unresumable no session id, or neither the worktree nor its job/ branch exists
 *   exhausted   MAX_CONTINUATIONS_PER_TASK continuations already ran
 *   expired     the failure is older than LOOKBACK_MS and was never continued
 * Tasks whose latest attempt ended done/blocked (or a kind this module does not
 * own: orphaned = bsc-reconcile's orphan path, non-timeout failures) are omitted.
 */

const { JOB_EVENTS, TERMINAL_JOB_EVENTS, LANDED_ACK_EVENTS } = require('./dispatch-ledger.js');
const { isLoginFailure } = require('./login-outage.js');

// Same 24h window as before: stalled-session-sweep.js LOCAL_LEDGER_QUIET_MS
// (26h) is sized against it, so a card is never requeued to a second worker
// while this module may still continue it.
const LOOKBACK_MS = 24 * 3600 * 1000;
// Jobs that ended longer ago than this are history: no decision, no report,
// no card note (one window past the lookback, so an expiry is still reported once).
const REPORT_WINDOW_MS = 72 * 3600 * 1000;
const MAX_REHANDS_PER_JOB = 3;
// A continuation that passed runJob's disk/memory/lease checks writes
// job-spawned within seconds; 15 min without one means it never started.
const START_GRACE_MS = 15 * 60 * 1000;
// Continuations that actually ran (a job-spawned linked by resumeOfSession).
// Refused attempts do not count: low disk must not use up a task's turns.
const MAX_CONTINUATIONS_PER_TASK = 3;
// The cap counts continuations over a week, so a card that keeps timing out
// stops after 3 extra runs instead of resetting every day.
const CAP_WINDOW_MS = 7 * 24 * 3600 * 1000;

const KIND_BY_EVENT = {
  [JOB_EVENTS.STRANDED]: 'stranded',
  [JOB_EVENTS.STOPPED_SHORT]: 'stopped-short',
};

const ms = (e) => Date.parse((e && e.ts) || '') || 0;

/** Why a job ended, ignoring the job-retried row(s) appended after it. */
function endCause(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.event === JOB_EVENTS.RETRIED) continue;
    if (TERMINAL_JOB_EVENTS.has(r.event)) return r;
  }
  return null;
}

function kindOf(cause) {
  if (!cause) return null;
  if (cause.event === JOB_EVENTS.FAILED) return cause.stage === 'timeout' ? 'timeout' : null;
  return KIND_BY_EVENT[cause.event] || null;
}

/**
 * @param {object[]} entries dispatch-ledger rows (any order)
 * @param {object} o
 * @param {number} o.nowMs
 * @param {(job:object)=>boolean} [o.isBranchLanded] stranded job's work is on origin/main
 * @param {(job:object)=>boolean} [o.isWorkspaceRecoverable] worktree exists or job/ branch can restore it
 * @returns {object[]} one decision per task that needs one
 */
function planContinuations(entries, {
  nowMs, isBranchLanded = () => false, isWorkspaceRecoverable = () => true,
  lookbackMs = LOOKBACK_MS, startGraceMs = START_GRACE_MS, maxPerTask = MAX_CONTINUATIONS_PER_TASK,
  reportWindowMs = REPORT_WINDOW_MS,
} = {}) {
  if (!Number.isFinite(nowMs)) throw new Error('planContinuations requires nowMs');
  const byTask = new Map();
  // ack-landed.js and the landing reconcilers write landed-acked (and its
  // siblings) once a job's work is verified on origin/main: resolved, never
  // continued (BRO-8862 was acked on 2026-12-07 and still read as stranded).
  const ackedAt = new Map();
  for (const e of entries || []) {
    if (e && e.taskId && LANDED_ACK_EVENTS.has(e.event)) {
      const k = String(e.taskId);
      ackedAt.set(k, Math.max(ackedAt.get(k) || 0, ms(e)));
    }
  }
  for (const e of entries || []) {
    if (!e || !e.taskId || !e.jobId || !String(e.event || '').startsWith('job-')) continue;
    const k = String(e.taskId);
    if (!byTask.has(k)) byTask.set(k, []);
    byTask.get(k).push(e);
  }
  const out = [];
  for (const [taskId, rowsUnsorted] of byTask) {
    const rows = rowsUnsorted.slice().sort((a, b) => ms(a) - ms(b));
    const jobs = new Map();
    for (const r of rows) {
      if (!jobs.has(r.jobId)) jobs.set(r.jobId, []);
      jobs.get(r.jobId).push(r);
    }
    // Only jobs that actually ran are attempts; an abandoned-before-spawn job did nothing.
    // Nor is one that could not log in (BRO-9199): it did no work, so the older
    // attempt it was resuming is still the one to continue.
    const attempts = [];
    const loginDead = new Set(rows.filter(isLoginFailure).map((r) => r.jobId));
    for (const [jobId, jr] of jobs) {
      const spawned = jr.find((r) => r.event === JOB_EVENTS.SPAWNED);
      if (!spawned || loginDead.has(jobId)) continue;
      const last = jr[jr.length - 1];
      const folded = Object.assign({}, ...jr);
      attempts.push({ jobId, rows: jr, spawned, last, folded, open: !TERMINAL_JOB_EVENTS.has(last.event) });
    }
    if (!attempts.length) continue;
    if (attempts.some((a) => a.open)) continue; // running now: nothing to decide

    const latest = attempts.reduce((a, b) => (ms(a.last) >= ms(b.last) ? a : b));
    const cause = endCause(latest.rows);
    const kind = kindOf(cause);
    if (!kind) continue; // done, blocked, orphaned (orphan path), other failures

    // Continuations of this task that really started (job-spawned with resumeOfSession).
    const ran = rows.filter((r) => r.event === JOB_EVENTS.SPAWNED && r.resumeOfSession && !loginDead.has(r.jobId) && nowMs - ms(r) <= CAP_WINDOW_MS).length;
    const sessionId = latest.folded.sessionId || null;
    const base = {
      taskId, jobId: latest.jobId, kind, sessionId,
      cwd: latest.spawned.cwd || latest.folded.cwd || null,
      model: latest.spawned.model || latest.folded.model || null,
      endedAt: cause.ts || null, continuationsRan: ran,
    };

    // A continuation was handed out for this exact job: has it started?
    const retried = latest.rows.filter((r) => r.event === JOB_EVENTS.RETRIED);
    const lastRetry = retried[retried.length - 1];
    if (lastRetry && nowMs - ms(lastRetry) < startGraceMs) {
      out.push({ ...base, action: 'pending', reason: `continuation handed out ${Math.round((nowMs - ms(lastRetry)) / 60000)} min ago, waiting for it to start` });
      continue;
    }

    // Window first (cheap): history past the report window is not a decision
    // at all, so a tick never re-walks (git checks, card reads) old ledger rows.
    const age = nowMs - ms(cause);
    if ((ackedAt.get(taskId) || 0) >= ms(cause)) continue;
    if (age > reportWindowMs) continue;
    // Hand-outs that died on a broken login do not count either (BRO-9199).
    const loginDeadHandouts = rows.filter((r) => r.event === JOB_EVENTS.SPAWNED && loginDead.has(r.jobId)
      && sessionId && r.resumeOfSession === sessionId).length;
    // A continuation handed out this many times that never started (refused
    // at disk/lease/memory each time) stops spending the shared retry budget.
    if (retried.length - loginDeadHandouts >= MAX_REHANDS_PER_JOB) {
      out.push({ ...base, action: 'exhausted', reason: `continuation handed out ${retried.length} times and never started` });
      continue;
    }
    if (kind === 'stranded' && isBranchLanded(base)) {
      out.push({ ...base, action: 'landed', reason: 'branch work is already on origin/main (rebased shas)' });
      continue;
    }
    if (ran >= maxPerTask) {
      out.push({ ...base, action: 'exhausted', reason: `${ran} continuation(s) already ran without finishing (cap ${maxPerTask})` });
      continue;
    }
    if (age > lookbackMs) {
      out.push({ ...base, action: 'expired', reason: `ended ${Math.round(age / 3600000)}h ago, outside the ${Math.round(lookbackMs / 3600000)}h continuation window` });
      continue;
    }
    if (!sessionId || !base.cwd) {
      out.push({ ...base, action: 'unresumable', reason: `no ${!sessionId ? 'session id' : 'worktree path'} on the ledger` });
      continue;
    }
    if (!isWorkspaceRecoverable(base)) {
      out.push({ ...base, action: 'unresumable', reason: 'worktree and its job/ branch are both gone' });
      continue;
    }
    out.push({
      ...base, action: 'continue',
      reason: lastRetry ? 'earlier continuation never started (refused before spawn); handing it out again' : `job ended ${kind}`,
    });
  }
  return out.sort((a, b) => String(a.endedAt).localeCompare(String(b.endedAt)));
}

// What the continued session is told, per kind. resume-headless-job.js owns
// the text; kept here so the planner's kinds and the prompts cannot drift.
const CONTINUATION_PROMPTS = {
  timeout: 'Your previous headless run on this task hit its wall-clock budget and was terminated. '
    + 'Its work is committed (or sitting uncommitted) in this worktree: check `git status`, `git log`, and STATE.md if present. '
    + 'Continue exactly where it left off and finish the task, including the merge/verify/complete steps the original card requires.',
  stranded: 'Your previous headless run on this task ended as if finished, but its work never reached origin/main '
    + '(commits or changes are still only in this worktree). Check `git status` and `git log origin/main..HEAD`. '
    + 'Land the work through the normal landing path, verify it is on origin/main, run the card\'s acceptance check, and report the outcome on the card.',
  'stopped-short': 'Your previous headless run on this task stopped before reaching a verdict (no THIS SESSION line, or KEEP OPEN). '
    + 'Check `git status`, `git log`, and STATE.md if present, continue the task to the end, land it, verify, and report on the card.',
};

const GAVE_UP_KINDS = new Set(['continuation-exhausted', 'continuation-unresumable', 'continuation-expired']);
const UNLANDED_DIGEST_NAME = 'Dispatch: background jobs that ended without landing (24h)';

/**
 * BRO-8969: the daily digest row. `rate` is dispatch-health's
 * computeJobLaneOutcomeRate over the last day (late landings already rescued);
 * `reportRows` are bsc-reconcile's report rows. A job the runner gave up on
 * (cap reached, too old, or nothing to resume into) is the owner's to look at,
 * so that is an error; jobs that only ended badly and are being continued are
 * a warn (counted, no action).
 * @returns {{name: string, status: 'ok'|'warn'|'error', message: string, hint?: string, counts: object}}
 */
function summarizeUnlandedJobs({ rate, reportRows = [], nowMs, windowMs = 24 * 3600 * 1000, closedTaskIds = null }) {
  if (!Number.isFinite(nowMs)) throw new Error('summarizeUnlandedJobs requires nowMs');
  const since = nowMs - windowMs;
  const recent = (reportRows || []).filter((r) => r && Date.parse(r.ts) >= since && Date.parse(r.ts) <= nowMs);
  const continued = new Set(recent.filter((r) => /-resume$/.test(String(r.kind)) && r.jobId).map((r) => r.jobId)).size;
  const gaveUp = new Map();
  for (const r of recent) if (GAVE_UP_KINDS.has(r.kind) && r.taskId) gaveUp.set(String(r.taskId), r.kind.replace('continuation-', ''));
  // BRO-9199: a card that is already Done/Canceled needs nobody to re-dispatch it (a late landing
  // or a hand finish closed it), so the runner giving up on it is not the owner's to look at.
  const gaveUpTaskIds = [...gaveUp.keys()];
  const closed = new Set([...(closedTaskIds || [])].map((t) => String(t).replace(/^linear:/, '')));
  let closedGaveUp = 0;
  for (const t of gaveUpTaskIds) if (closed.has(String(t).replace(/^linear:/, ''))) { gaveUp.delete(t); closedGaveUp += 1; }
  const failed = (rate && rate.failed) || 0;
  const stranded = (rate && rate.stranded) || 0;
  const stoppedShort = (rate && rate.stoppedShort) || 0;
  const ended = failed + stranded + stoppedShort;
  const counts = { failed, stranded, stoppedShort, ended, continued, gaveUp: gaveUp.size, ...(closedGaveUp ? { closedGaveUp } : {}) };
  const ids = [['failedTaskIds', 'failed'], ['strandedTaskIds', 'stranded'], ['stoppedShortTaskIds', 'stopped short']]
    .flatMap(([key, label]) => ((rate && rate[key]) || []).map((id) => `${String(id).replace(/^linear:/, '')} (${label})`))
    .slice(0, 8);
  const base = `${ended} ended without landing (${failed} failed or timed out, ${stranded} stranded, ${stoppedShort} stopped short)${ids.length ? `: ${ids.join(', ')}` : ''}; ${continued} continued automatically${closedGaveUp ? `; ${closedGaveUp} the runner gave up on already closed` : ''}`;
  if (gaveUp.size) {
    const list = [...gaveUp].slice(0, 8).map(([t, why]) => `${String(t).replace(/^linear:/, '')} (${why})`).join(', ');
    return { name: UNLANDED_DIGEST_NAME, status: 'error', counts, gaveUpTaskIds: [...gaveUp.keys()],
      message: `${base}; the runner gave up on ${gaveUp.size}: ${list}`,
      hint: 'Each of those cards has a comment saying why. Re-dispatch it (linear-next.js --id BRO-N) or finish it by hand.' };
  }
  return { name: UNLANDED_DIGEST_NAME, status: ended ? 'warn' : 'ok', counts, message: base };
}

function readUnlandedJobsDigest({ root, nowMs, isStrandedShaLanded, closedTaskIds = null }) {
  const fs = require('fs');
  const path = require('path');
  const audit = path.join(root, 'data', 'audit');
  const entries = require('./dispatch-ledger.js').readEntries(path.join(audit, 'dispatch-ledger.jsonl'));
  let reportRows = [];
  try {
    reportRows = fs.readFileSync(path.join(audit, 'reconcile-report.jsonl'), 'utf8')
      .split('\n').slice(-20000).filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
  } catch { /* No report yet: counts still come from the ledger. */ }
  const rate = require('./dispatch-health.js').computeJobLaneOutcomeRate(entries, { nowMs, windowDays: 1, isStrandedShaLanded });
  return summarizeUnlandedJobs({ rate, reportRows, nowMs, closedTaskIds });
}

// BRO-9199: the digest and the health-row probe must agree, so both call this. A gave-up card that is
// already Done/Canceled is not the owner's to look at; an unreadable card state counts as open.
async function readUnlandedJobsDigestResolved(opts, { getIssue, timeoutMs = 15000 } = {}) {
  let row = readUnlandedJobsDigest(opts);
  if (!row.gaveUpTaskIds || !row.gaveUpTaskIds.length) return row;
  const lookup = getIssue || require('./linear-client.js').getIssue;
  const ids = row.gaveUpTaskIds.slice(0, 40); // the row lists 8, but every gave-up card is resolved so a 9th closed card cannot hold it at error
  const states = await Promise.all(ids.map(async (t) => {
    let timer;
    try {
      const issue = await Promise.race([lookup(String(t).replace(/^linear:/, '')), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); })]);
      return issue && issue.state && require('./linear-state-types.js').isTerminalStateType(issue.state.type) ? t : null;
    } catch { return null; } finally { clearTimeout(timer); }
  }));
  const closedTaskIds = new Set(states.filter(Boolean));
  if (closedTaskIds.size) row = readUnlandedJobsDigest({ ...opts, closedTaskIds });
  return row;
}

module.exports = {
  readUnlandedJobsDigestResolved,
  REPORT_WINDOW_MS, MAX_REHANDS_PER_JOB,
  planContinuations, CONTINUATION_PROMPTS, summarizeUnlandedJobs, readUnlandedJobsDigest, GAVE_UP_KINDS, UNLANDED_DIGEST_NAME,
  LOOKBACK_MS, START_GRACE_MS, MAX_CONTINUATIONS_PER_TASK, CAP_WINDOW_MS,
};
