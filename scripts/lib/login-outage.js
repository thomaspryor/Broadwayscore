'use strict';

/**
 * login-outage — a worker that died because `claude` could not log in says
 * nothing about its card (BRO-9199).
 *
 * On 2026-12-25 the Claude token was revoked for about 6 hours. Seven workers
 * died ~5s after spawn ("OAuth token revoked", $0), each written as a plain
 * job-failed: a strike on the card, a held dispatch claim that made the retry
 * refuse, a watchdog park (4 cards) and a "background jobs ended without
 * landing" digest row. Disk and memory trouble never did that, because
 * bsc-runner refuses those before spawning.
 *
 * Now: the first such death is stamped failureClass 'auth' and costs its card
 * nothing, and while the newest worker end is one, checkLoginAdmission() pings
 * the login before the next spawn and refuses if it is still broken. A healthy
 * fleet never pays for a ping. claude-auth-health.js pages about the login.
 */

const { AUTH_ERROR_RE } = require('./autonomous-run-core.js');

const LOGIN_FAILURE_CLASS = 'auth';
const LOGIN_REFUSAL_STAGE = 'auth-rejected';

// bsc-runner's job-abandoned reasons that are about this machine, not the card.
const MACHINE_REFUSAL_RE = /^(?:disk-pressure|memory-pressure|auth-rejected):/;
const isMachineRefusal = (reason) => MACHINE_REFUSAL_RE.test(String(reason || ''));

// The CLI's logged-out answer can also arrive as a clean exit whose whole result is this sentence.
const LOGGED_OUT_RESULT_RE = /^\s*(?:not logged in|failed to authenticate)\b/i;

/**
 * From runClaudeCli's result: 'auth' when the run cost exactly $0 (an unknown
 * cost proves nothing) and the CLI reported a login error, else null.
 */
function classifyRunFailure(res) {
  if (!res || res.costUSD !== 0 || res.memoryCap) return null;
  if (res.ok) return LOGGED_OUT_RESULT_RE.test(res.resultText || '') ? LOGIN_FAILURE_CLASS : null;
  if (res.stage !== 'implementer-error') return null;
  // Prefer the CLI's own sentence; the raw tail can hold another service's 401.
  return AUTH_ERROR_RE.test(res.errorResultText || res.errorDetail || '') ? LOGIN_FAILURE_CLASS : null;
}

/** Ledger row: a worker that never did any work because login failed. Rows from before the stamp match on detail. */
function isLoginFailure(row) {
  if (!row || row.event !== 'job-failed' || row.costUSD !== 0) return false;
  if (row.failureClass) return row.failureClass === LOGIN_FAILURE_CLASS;
  return classifyRunFailure({ stage: row.stage, costUSD: row.costUSD, errorDetail: row.detail }) !== null;
}

/** jobIds whose worker died at login. Readers that judge a chain of attempts skip these legs. */
const loginDeadJobIds = (rows) => new Set((rows || []).filter(isLoginFailure).map((r) => r.jobId));

// Ends that prove a worker got past login. A failed/orphaned one proves it only if it spent money.
const RAN_EVENTS = new Set(['job-done', 'job-blocked', 'job-stopped-short', 'job-stranded']);
const provesLogin = (r) => RAN_EVENTS.has(r.event) || ((r.event === 'job-failed' || r.event === 'job-orphaned') && r.costUSD > 0);

/** True when no worker has got past login since the newest login failure. */
function lastWorkerFailedLogin(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (!list[i]) continue;
    if (isLoginFailure(list[i])) return true;
    if (provesLogin(list[i])) return false;
  }
  return false;
}

/**
 * May a worker be spawned now? Fails open: only a ping the CLI rejected with a
 * login error refuses (authPing also says 'auth-rejected' for unknown exits).
 * @returns {{ok: boolean, detail?: string}}
 */
function checkLoginAdmission({ readEntries, ping } = {}) {
  try {
    const entries = (readEntries || require('./dispatch-ledger.js').readEntries)();
    if (!lastWorkerFailedLogin(entries)) return { ok: true };
    const r = (ping || (() => require('./claude-cli.js').authPing({})))();
    if (r.ok || r.reason !== 'auth-rejected' || !AUTH_ERROR_RE.test(r.resultText || r.detail || '')) return { ok: true };
    return { ok: false, detail: `the last worker could not log in and Claude login still fails (${String(r.detail || '').slice(0, 160)})` };
  } catch (e) {
    console.error(`[login-outage] admission check failed, allowing the launch: ${e.message}`);
    return { ok: true };
  }
}

/** Sessions a login-dead worker was resuming: their job-retried row led to no work. */
const loginDeadResumedSessions = (rows, dead = loginDeadJobIds(rows)) => new Set((rows || [])
  .filter((r) => r && r.event === 'job-spawned' && r.resumeOfSession && dead.has(r.jobId)).map((r) => r.resumeOfSession));

module.exports = {
  LOGIN_FAILURE_CLASS, LOGIN_REFUSAL_STAGE, isMachineRefusal,
  classifyRunFailure, isLoginFailure, loginDeadJobIds, loginDeadResumedSessions, lastWorkerFailedLogin, checkLoginAdmission,
};
