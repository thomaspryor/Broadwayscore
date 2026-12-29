'use strict';
/**
 * board-worker-wake.js (BRO-6715, BRO-10179): ask for a board worker before its next 2-hourly firing.
 * GitHub cannot start one itself without a key that dies whenever the owner's sign-ins are reset, so a
 * run of board-worker-wake.yml is only the request. The hourly cloud task reads the newest request
 * (newestWakeRequest) and starts the worker with its own access: docs/cloud-routines/worker-wake.md.
 */

const WINDOW_HOURS = 3;
const SKEW_MS = 60000; // GitHub's clock may run a little ahead of this one
const runsPath = (nowMs, hours = WINDOW_HOURS) => `actions/workflows/board-worker-wake.yml/runs?per_page=30&created=%3E%3D${encodeURIComponent(new Date(nowMs - hours * 3600000).toISOString())}`;

/** The newest request in the window, as an ISO time, or null. Every run counts, whatever its result:
 *  a cancelled or failed run is still somebody asking. Throws on an answer that is not a run list. PURE. */
function newestWakeRequest(json, { now = Date.now(), hours = WINDOW_HOURS } = {}) {
  if (!json || !Array.isArray(json.workflow_runs)) throw new Error('no run list in the answer');
  const times = json.workflow_runs.map((r) => Date.parse(r && r.created_at)).filter((t) => t <= now + SKEW_MS && now - t <= hours * 3600000);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

/**
 * Record a request by dispatching the wake workflow. Only inside GitHub Actions and only when the
 * workflow opts in with BOARD_WORKER_WAKE_ENABLED=true (so no test, in CI or locally, ever starts a
 * real run); fail-soft: the 2-hourly schedule still takes the card.
 */
async function requestWake({ env = process.env, fetchImpl = globalThis.fetch, reason = '' } = {}) {
  if (env.BOARD_WORKER_WAKE_ENABLED !== 'true' || env.GITHUB_ACTIONS !== 'true' || !env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) return { requested: false, why: 'not-in-actions' };
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/board-worker-wake.yml/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: env.GITHUB_REF_NAME || 'main', inputs: { reason: String(reason).slice(0, 60) } }),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok ? { requested: true } : { requested: false, why: `http-${res.status}` };
  } catch (e) { return { requested: false, why: `error: ${String(e && e.message).slice(0, 60)}` }; }
}

module.exports = { newestWakeRequest, runsPath, requestWake, WINDOW_HOURS };
