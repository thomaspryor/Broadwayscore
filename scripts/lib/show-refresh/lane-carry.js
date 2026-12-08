#!/usr/bin/env node
'use strict';
/**
 * BRO-9013: a lane write that GitHub replaced is carried by the next run, so it is never lost.
 *
 * publish-show-refresh.yml keeps one pending run in the shared group show-refresh-publish (cancel-in-progress false):
 * a newer pending run (a lane write for another show, a post-deploy workflow_run, the 10-minute backstop) cancels the
 * pending one before it starts. A cancelled lane write's show then waited for the lane's 15-minute watchdog, which
 * defeats the under-5-minute goal on a two-show night.
 *
 * Every lane write run is named `Publish Show Refresh lane write <shows>` (the workflow's run-name), so a replaced one
 * stays visible in the Actions API with conclusion cancelled. Each writing run in the shared group asks for those of the
 * last WINDOW_MS and publishes their shows too, with the same --rebuild-step --only scope the lane write would have used:
 *   lane write run    its own shows plus the carried ones, in its one publish call
 *   any other writer  its usual publish, then one more call scoped to the carried shows
 * Re-publishing a show already live is a no-op (its slice plans as unchanged), so a carried show is harmless when some
 * other run already published it. Read-only and fail-open: an API error carries nothing (the old behavior, the watchdog
 * and the full deploy still ship the reviews) and says so with a warning.
 *
 * CLI (the workflow's Publish step): prints `lane=<csv>` and `carry=<csv>`. Env: EVENT, SOURCE, WRITE, REDISPATCHED,
 * SHOWS (the run's inputs), DATA_AT (when this run checked out core data), GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN.
 */
const LANE_SOURCE = 'lane-press-night';
const RUN_TITLE_PREFIX = 'Publish Show Refresh lane write ';
const WORKFLOW_FILE = 'publish-show-refresh.yml';
// A replaced run is carried by the next run that starts in the group: at most one running run (timeout-minutes 15) plus
// one backstop tick (10 min) later. 30 minutes covers that with margin. A run cancelled for another reason (by hand) is
// carried too, by each writer for up to 30 minutes: one extra CLI call of about 12s of slice work each, a no-op once the
// show is live (its slice plans unchanged), so it never threatens the job's 15-minute timeout.
const WINDOW_MS = 30 * 60 * 1000;
const SHOW_RE = /^[a-z0-9][a-z0-9-]*$/;

/** csv -> valid, unique show ids (an invalid id is dropped, never passed to --only). */
function parseShows(csv) {
  return [...new Set(String(csv || '').split(',').map((s) => s.trim()).filter((s) => SHOW_RE.test(s)))];
}

/** The shows a lane write run was dispatched for, from its display title; null when it is not a lane write run. */
function showsOfTitle(title) {
  const t = String(title || '');
  return t.startsWith(RUN_TITLE_PREFIX) ? parseShows(t.slice(RUN_TITLE_PREFIX.length)) : null;
}

/**
 * Pure. The shows of lane write runs that were cancelled (replaced) inside the window, other than this run.
 * @param {{runs:Array<{id:number|string, display_title?:string, conclusion?:string|null, created_at?:string, updated_at?:string}>, selfRunId?:string|number, now:number, windowMs?:number, dataAt?:string|null}} a
 */
function carriedShows({ runs, selfRunId = null, now, windowMs = WINDOW_MS, dataAt = null }) {
  const out = new Set();
  const cutoff = Date.parse(dataAt || '');
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r || String(r.id) === String(selfRunId)) continue;
    if (r.conclusion !== 'cancelled') continue;
    const created = Date.parse(r.created_at || '');
    // A lane write dispatched after this run checked out core data may carry data this run does not have: leave it to
    // the next run (or the watchdog), which checks out later.
    if (Number.isFinite(cutoff) && Number.isFinite(created) && created > cutoff) continue;
    // The window runs from the cancel (updated_at), so a long queue before the replacement still carries.
    const at = Date.parse(r.updated_at || r.created_at || '');
    if (!Number.isFinite(at) || now - at > windowMs || at - now > 60 * 1000) continue;
    for (const s of showsOfTitle(r.display_title) || []) out.add(s);
  }
  return [...out].sort();
}

/**
 * Pure. What this run publishes: `lane` is the --only list of a lane run's one publish call (empty for other runs),
 * `carry` the --only list of the extra call another writer makes. Nothing is carried by a run that does not write.
 * @param {{event:string, source?:string, write:string|boolean, redispatched?:string, shows?:string, carried?:string[]}} a
 */
function planCarry({ event, source = '', write, redispatched = '', shows = '', carried = [] }) {
  const isLane = event === 'workflow_dispatch' && source === LANE_SOURCE && redispatched !== 'true';
  const own = isLane ? parseShows(shows) : [];
  const writes = write === true || write === 'true';
  const extra = writes ? parseShows((carried || []).join(',')) : [];
  if (isLane) return { lane: [...new Set([...own, ...extra])], carry: [] };
  return { lane: [], carry: extra };
}

/** Cancelled lane write runs of the workflow since `since` (ISO), via gh api. Throws on an API error. */
function listCancelledRuns({ repo, since, exec }) {
  const out = exec('gh', ['api', '-X', 'GET', `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs`,
    '-f', 'event=workflow_dispatch', '-f', 'status=cancelled', '-f', `created=>=${since}`, '-f', 'per_page=100',
    '--jq', '[.workflow_runs[] | {id, display_title, conclusion, created_at, updated_at}]']);
  const runs = JSON.parse(String(out || '[]'));
  if (!Array.isArray(runs)) throw new Error('unexpected API answer');
  return runs;
}

function main({ env = process.env, exec, now = Date.now(), log = (m) => console.log(m) } = {}) {
  const run = exec || ((cmd, args) => require('child_process').execFileSync(cmd, args, { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }));
  const base = { event: env.EVENT || '', source: env.SOURCE || '', write: env.WRITE || '', redispatched: env.REDISPATCHED || '', shows: env.SHOWS || '' };
  let carried = [];
  if ((base.write === 'true') && env.GITHUB_REPOSITORY) {
    try {
      // created>= is a coarse API filter; a run created a little earlier but cancelled inside the window is kept by
      // listing one extra window back and filtering on updated_at below.
      const since = new Date(now - 2 * WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
      carried = carriedShows({ runs: listCancelledRuns({ repo: env.GITHUB_REPOSITORY, since, exec: run }), selfRunId: env.GITHUB_RUN_ID, now, dataAt: env.DATA_AT || null });
    } catch (e) {
      log(`::warning::show-refresh lane carry: could not list replaced lane writes (${String((e && e.message) || e).split('\n')[0].slice(0, 160)}); carrying none, the lane watchdog and the deploy still ship them`);
    }
  }
  const plan = planCarry({ ...base, carried });
  if (carried.length) log(`::notice::show-refresh lane carry: replaced lane write(s) for ${carried.join(',')} carried by this run`);
  log(`lane=${plan.lane.join(',')}`);
  log(`carry=${plan.carry.join(',')}`);
  return plan;
}

if (require.main === module) main();

module.exports = { LANE_SOURCE, RUN_TITLE_PREFIX, WORKFLOW_FILE, WINDOW_MS, parseShows, showsOfTitle, carriedShows, planCarry, listCancelledRuns, main };
