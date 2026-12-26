#!/usr/bin/env node
'use strict';

/**
 * Run test.yml's live-site Playwright steps at most once an hour on main
 * pushes (BRO-9750, owner choice 2026-12-22).
 *
 * The suite loads the production site on every qualifying push (~70-90 a day)
 * and made ~62% of all Vercel requests in a 12h sample. Unit tests in the same
 * job still run on every push, and vercel-deploy.yml still smoke-tests every
 * real deploy.
 *
 * Decision (pure, exported for the test), from recent main runs' E2E jobs:
 *   - the last finished live run FAILED → run. A fix is confirmed on its own
 *     push, and a skipped-but-green job never stands in for a passing one.
 *   - a live run passed, or claimed the slot, inside the window → skip.
 *     "Claimed" includes a job still waiting for its deploy to go live (up to
 *     27 min), or a burst of pushes would all decide to run.
 *   - otherwise → run.
 *
 * Fail-open: any error means the tests run. Schedule and manual runs never
 * come here. Kill switch: repo variable E2E_LIVE_THROTTLE_DISABLED=true.
 *
 * Env: GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_RUN_ID, GITHUB_OUTPUT.
 */

const fs = require('fs');

const JOB_NAME = 'E2E Tests';
const LIVE_STEP = 'Run E2E tests';
const WAIT_STEP = 'Wait for undeployed site code to go live';
const WINDOW_MIN = 60;
// A live step can start up to ~55 min (the job cap) after its run is created.
const LOOKBACK_MIN = WINDOW_MIN + 90;

// One E2E job → { startedAt, state } if it used (or holds) a live slot, else null.
function liveUse(job) {
  if (!job || job.name !== JOB_NAME) return null;
  const step = (name) => (job.steps || []).find((s) => s.name === name);
  const live = step(LIVE_STEP);
  if (live && live.started_at && (live.conclusion === 'success' || live.conclusion === 'failure')) {
    return { startedAt: live.started_at, state: live.conclusion };
  }
  if (job.status === 'completed') return null; // throttled, cancelled, or never got there
  if (live && live.status === 'in_progress') return { startedAt: live.started_at, state: 'pending' };
  if (live && live.status === 'completed') return null; // live step cancelled, job still wrapping up
  const wait = step(WAIT_STEP);
  if (wait && wait.started_at && wait.conclusion !== 'skipped') return { startedAt: wait.started_at, state: 'pending' };
  return null;
}

function decide(jobs, now = Date.now()) {
  const uses = (jobs || []).map(liveUse).filter((u) => u && u.startedAt)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const lastFinished = uses.find((u) => u.state !== 'pending');
  if (lastFinished && lastFinished.state === 'failure') return { run: true, reason: `last live run (${lastFinished.startedAt}) failed` };
  const recent = uses.find((u) => now - Date.parse(u.startedAt) < WINDOW_MIN * 60000);
  if (recent) return { run: false, reason: `live run ${recent.state} at ${recent.startedAt}, under ${WINDOW_MIN} min ago` };
  return { run: true, reason: `no live run in the last ${WINDOW_MIN} min` };
}

async function api(path, token, retries = 1) {
  try {
    return await apiOnce(path, token);
  } catch (e) {
    if (!retries) throw e;
    await new Promise((r) => setTimeout(r, 2000));
    return api(path, token, retries - 1);
  }
}

async function apiOnce(path, token) {
  const res = await fetch(`https://api.github.com/repos/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`${path.split('?')[0]} → HTTP ${res.status}`);
  return res.json();
}

async function recentJobs(repo, token, ownRunId, now = Date.now()) {
  const since = new Date(now - LOOKBACK_MIN * 60000).toISOString().slice(0, 19) + 'Z';
  const { workflow_runs: runs } = await api(
    `${repo}/actions/workflows/test.yml/runs?branch=main&per_page=50&created=${encodeURIComponent('>=' + since)}`, token);
  // Queued runs have no steps yet, so they cannot hold a slot.
  const others = runs.filter((r) => String(r.id) !== String(ownRunId) && r.status !== 'queued');
  const pages = await Promise.all(others.map((r) => api(`${repo}/actions/runs/${r.id}/jobs?per_page=100`, token)));
  return pages.flatMap((p) => p.jobs || []);
}

async function main() {
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, GITHUB_RUN_ID: runId, GITHUB_OUTPUT: out } = process.env;
  let verdict;
  try {
    if (!repo || !token) throw new Error('GITHUB_REPOSITORY/GITHUB_TOKEN missing');
    verdict = decide(await recentJobs(repo, token, runId));
  } catch (e) {
    verdict = { run: true, reason: `check failed (${e.message}), running to be safe` };
  }
  console.log(`[e2e-live-throttle] ${verdict.run ? 'RUN' : 'SKIP'} live-site tests: ${verdict.reason}`);
  if (out) fs.appendFileSync(out, `run=${verdict.run}\n`);
}

module.exports = { decide, liveUse, JOB_NAME, LIVE_STEP, WAIT_STEP, WINDOW_MIN };

if (require.main === module) main();
