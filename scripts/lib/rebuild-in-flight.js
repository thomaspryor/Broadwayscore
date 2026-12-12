#!/usr/bin/env node
/**
 * rebuild-in-flight: how many runs of the given workflows are in progress,
 * queued, or pending right now, in 3 GitHub API calls total.
 *
 * WHY (BRO-4654): the opening-night crons (completeness every 15 min, drift
 * every 30 min) asked this with four `gh run list --workflow=X --status=Y`
 * calls. Each of those is 2 REST calls (workflow lookup, then runs), so 8
 * calls per tick on the shared 1,000/hour GITHUB_TOKEN quota. Listing the
 * repo's runs by status once and filtering by workflow path answers the same
 * question for any number of workflows in 3 calls.
 * BRO-5973: concurrency-held runs also appear under status=pending, confirmed
 * by opening-night-poller run 39842953879 in the repo-wide pending endpoint.
 *
 * CLI: node scripts/lib/rebuild-in-flight.js rebuild-reviews.yml rebuild-fast.yml
 *   prints the count (an integer) on stdout and exits 0. If a status page is
 *   full (100+ active runs), it asks the per-workflow endpoint for an exact
 *   count instead (3 calls per workflow, one per status). On any API error it
 *   prints 0, matching the `|| echo "0"` fallback the workflows used before.
 *   Token from GH_TOKEN or GITHUB_TOKEN; repo from GITHUB_REPOSITORY.
 *
 * BRO-8967 ghost filter: GitHub sometimes leaves a run "queued" with zero jobs
 * forever (updated_at == created_at). A run is never dropped while the workflow has an in_progress run (it may be held by a concurrency group). Counting it as live blocks every
 * "already active, skip" check. A run is a ghost only when it is older than
 * --max-age-min AND the jobs endpoint reports total_count 0; age alone would
 * drop a legitimately concurrency-held run and cause duplicate dispatches.
 *
 * CLI (workflow mode): node scripts/lib/rebuild-in-flight.js \
 *     --workflow=collect-review-texts.yml --statuses=queued,waiting --max-age-min=180 \
 *     [--list=databaseId|displayTitle|json]
 *   prints the count of non-ghost runs (or, with --list, the ids / titles one per
 *   line / the JSON array). Any API error prints 0 (or nothing), like the gh calls it replaces.
 *   The repo-wide mode above also drops ghosts when --max-age-min is given.
 */
'use strict';

const PER_PAGE = 100;
const STATUSES = ['in_progress', 'queued', 'pending'];
// One cutoff for every call site (BRO-8967): a queued run with zero jobs older than this is a GitHub ghost.
const DEFAULT_GHOST_AGE_MIN = 180;

/**
 * Pure: count runs (across the per-status payloads) whose workflow file is in
 * `files`. A full page means more runs may exist past it; then at least 1 is
 * reported so the caller skips rather than racing a rebuild it couldn't see.
 */
function countActiveRuns(payloads, files, perPage = PER_PAGE) {
  const wanted = new Set(files.map((f) => f.replace(/^.*\//, '')));
  let count = 0;
  let saturated = false;
  for (const p of payloads) {
    const runs = (p && Array.isArray(p.workflow_runs)) ? p.workflow_runs : [];
    if (Math.max(runs.length, (p && p._fullPage) || 0) >= perPage) saturated = true;
    for (const r of runs) {
      const file = String((r && r.path) || '').replace(/@.*$/, '').replace(/^.*\//, '');
      if (wanted.has(file)) count++;
    }
  }
  return saturated ? Math.max(count, 1) : count;
}

async function fetchActiveRuns({ repo, token, fetchImpl = globalThis.fetch }) {
  const payloads = [];
  for (const status of STATUSES) {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs?status=${status}&per_page=${PER_PAGE}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'broadwayscore-rebuild-in-flight' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} listing ${status} runs`);
    payloads.push(await res.json());
  }
  return payloads;
}

/** Pure: did any status page come back full (more runs may exist past it)? */
function isSaturated(payloads, perPage = PER_PAGE) {
  return payloads.some((p) => p && Array.isArray(p.workflow_runs) && Math.max(p.workflow_runs.length, p._fullPage || 0) >= perPage);
}

/**
 * Exact count when the repo-wide pages are full: the per-workflow endpoint
 * takes the file name directly (no lookup call) and reports total_count, so
 * this is 1 call per workflow per status. Only used on saturation, which is
 * rare; the 3-call path covers the normal case.
 */
async function fetchExactCount({ repo, token, files, fetchImpl = globalThis.fetch }) {
  let total = 0;
  for (const file of files) {
    const base = file.replace(/^.*\//, '');
    for (const status of STATUSES) {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(base)}/runs?status=${status}&per_page=1`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'broadwayscore-rebuild-in-flight' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} counting ${status} runs of ${base}`);
      const body = await res.json();
      total += Number(body && body.total_count) || 0;
    }
  }
  return total;
}

/** Pure: is this run old enough to be a ghost candidate? Missing/bad dates are never candidates. */
function isOlderThan(run, maxAgeMin, now = Date.now()) {
  const t = Date.parse((run && (run.created_at || run.createdAt)) || '');
  return Number.isFinite(t) && now - t > maxAgeMin * 60000;
}

/**
 * Pure: split runs into live and ghost, given a map of runId -> job count for the
 * old runs (undefined = unknown, which stays live so an API hiccup never hides a real run).
 */
function filterGhostRuns(runs, jobCounts, maxAgeMin, now = Date.now()) {
  const live = [];
  const ghosts = [];
  for (const r of runs) {
    const id = r.id || r.databaseId;
    if (isOlderThan(r, maxAgeMin, now) && jobCounts && jobCounts[id] === 0) ghosts.push(r);
    else live.push(r);
  }
  return { live, ghosts };
}

/** Pure: old queued/pending/waiting runs of `files` in repo-wide payloads (the only runs that can be ghosts). */
function ghostCandidates(payloads, files, maxAgeMin, now = Date.now()) {
  const wanted = new Set(files.map((f) => f.replace(/^.*\//, '')));
  const fileOf = (r) => String((r && r.path) || '').replace(/@.*$/, '').replace(/^.*\//, '');
  // A queued run can be legitimately held by a concurrency group behind an in_progress run of the same
  // workflow. With nothing in progress there is nothing to hold it, so an old zero-job run is a ghost.
  const busy = new Set();
  for (const p of payloads) for (const r of (p && Array.isArray(p.workflow_runs)) ? p.workflow_runs : []) if (r.status === 'in_progress') busy.add(fileOf(r));
  const out = [];
  for (const p of payloads) {
    for (const r of (p && Array.isArray(p.workflow_runs)) ? p.workflow_runs : []) {
      const file = fileOf(r);
      if (wanted.has(file) && !busy.has(file) && r.status !== 'in_progress' && isOlderThan(r, maxAgeMin, now)) out.push(r);
    }
  }
  return out;
}

/** Pure: payloads with the runs whose id has jobCounts[id] === 0 removed. A page that was full stays full-sized (saturation unchanged). */
function dropGhostsFromPayloads(payloads, jobCounts) {
  return payloads.map((p) => {
    if (!p || !Array.isArray(p.workflow_runs)) return p;
    const kept = p.workflow_runs.filter((r) => !(jobCounts && jobCounts[r.id] === 0));
    // Keep the full-page signal: dropping ghosts must not make a saturated page look unsaturated.
    return { ...p, workflow_runs: kept, _fullPage: p.workflow_runs.length };
  });
}

function ghHeaders(token) {
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'broadwayscore-rebuild-in-flight' };
}

/** Job count for each run in `runs` that is old enough to be a ghost candidate. */
async function fetchJobCounts({ repo, token, runs, maxAgeMin, now = Date.now(), fetchImpl = globalThis.fetch }) {
  const counts = {};
  for (const r of runs) {
    if (!isOlderThan(r, maxAgeMin, now)) continue;
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs/${r.id}/jobs?per_page=1`, {
        headers: ghHeaders(token), signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) continue;
      const body = await res.json();
      if (body && typeof body.total_count === 'number') counts[r.id] = body.total_count;
    } catch (_) { /* unknown: stays live */ }
  }
  return counts;
}

/** Live (non-ghost) runs of one workflow in the given statuses. Throws if a status list call fails. */
async function fetchLiveWorkflowRuns({ repo, token, workflow, statuses, maxAgeMin, now = Date.now(), fetchImpl = globalThis.fetch }) {
  const base = workflow.replace(/^.*\//, '');
  const runs = [];
  for (const status of statuses) {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(base)}/runs?status=${status}&per_page=${PER_PAGE}`, {
      headers: ghHeaders(token), signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} listing ${status} runs of ${base}`);
    const body = await res.json();
    for (const r of (body && body.workflow_runs) || []) runs.push(r);
  }
  let counts = {};
  if (maxAgeMin > 0 && runs.some((r) => isOlderThan(r, maxAgeMin, now))) {
    // Same rule as ghostCandidates: an in_progress run of this workflow may be holding the queue, so nothing is dropped.
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(base)}/runs?status=in_progress&per_page=1`, {
      headers: ghHeaders(token), signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} listing in_progress runs of ${base}`);
    const body = await res.json();
    if (!(Number(body && body.total_count) > 0) && !((body && body.workflow_runs) || []).length) counts = await fetchJobCounts({ repo, token, runs, maxAgeMin, now, fetchImpl });
  }
  const { live } = filterGhostRuns(runs, counts, maxAgeMin > 0 ? maxAgeMin : Infinity, now);
  return live;
}

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (const a of argv) {
    const m = /^--([a-z-]+)=(.*)$/.exec(a);
    if (m) flags[m[1]] = m[2]; else rest.push(a);
  }
  return { flags, rest };
}

module.exports = { countActiveRuns, fetchActiveRuns, isSaturated, fetchExactCount, PER_PAGE, DEFAULT_GHOST_AGE_MIN, isOlderThan, ghostCandidates, dropGhostsFromPayloads, filterGhostRuns, fetchJobCounts, fetchLiveWorkflowRuns, parseFlags };

if (require.main === module) {
  (async () => {
    const { flags, rest: files } = parseFlags(process.argv.slice(2));
    const maxAgeMin = Number(flags['max-age-min'] || (flags.workflow ? DEFAULT_GHOST_AGE_MIN : 0));
    const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (flags.workflow) {
      // Workflow mode (BRO-8967): live runs of ONE workflow in the given statuses.
      const statuses = (flags.statuses || 'queued,waiting').split(',').filter(Boolean);
      const list = flags.list || '';
      try {
        if (!token) throw new Error('no GH_TOKEN/GITHUB_TOKEN');
        const live = await fetchLiveWorkflowRuns({ repo, token, workflow: flags.workflow, statuses, maxAgeMin });
        if (list === 'databaseId') live.forEach((r) => console.log(r.id));
        else if (list === 'displayTitle') live.forEach((r) => console.log(r.display_title || ''));
        else if (list === 'json') console.log(JSON.stringify(live.map((r) => ({ databaseId: r.id, displayTitle: r.display_title || '', createdAt: r.created_at, status: r.status }))));
        else console.log(live.length);
      } catch (e) {
        if (flags['fail-closed'] === 'true') { console.error(`[rebuild-in-flight] ${e.message}; fail-closed, exiting 1`); process.exit(1); }
        console.error(`[rebuild-in-flight] ${e.message}; reporting ${list === 'json' ? '[]' : list ? 'nothing' : 0}`);
        if (list === 'json') console.log('[]'); else if (!list) console.log(0);
      }
      return;
    }
    if (files.length === 0) {
      console.error('usage: rebuild-in-flight.js <workflow.yml> [...] | --workflow=X.yml [--statuses=queued,waiting] [--max-age-min=N] [--list=databaseId|displayTitle|json]');
      process.exit(2);
    }
    try {
      if (!token) throw new Error('no GH_TOKEN/GITHUB_TOKEN');
      let payloads = await fetchActiveRuns({ repo, token });
      // BRO-8967: drop ghosts (old, zero jobs) before counting; default cutoff, 0 disables.
      const age = flags['max-age-min'] === undefined ? DEFAULT_GHOST_AGE_MIN : maxAgeMin;
      if (age > 0) {
        const counts = await fetchJobCounts({ repo, token, runs: ghostCandidates(payloads, files, age), maxAgeMin: age });
        payloads = dropGhostsFromPayloads(payloads, counts);
      }
      let count = countActiveRuns(payloads, files);
      if (isSaturated(payloads)) {
        // countActiveRuns already reports >= 1 here (skip-safe); replace that
        // guess with an exact answer if the per-workflow calls succeed.
        try { count = await fetchExactCount({ repo, token, files }); } catch (e) {
          console.error(`[rebuild-in-flight] exact count failed (${e.message}); keeping skip-safe ${count}`);
        }
      }
      console.log(count);
    } catch (e) {
      console.error(`[rebuild-in-flight] ${e.message}; reporting 0`);
      console.log(0);
    }
  })();
}
