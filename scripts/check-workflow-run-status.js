#!/usr/bin/env node
/**
 * check-workflow-run-status.js — machine-checkable acceptance criteria for
 * cards whose intent is "the last run of workflow X (on branch Y) passed"
 * (BRO-2208).
 *
 * Why this exists instead of a bare `gh run list` SAFE_CHECK_FORM: `gh run
 * list` is a GET that exits 0 whenever it can talk to the API, regardless of
 * what the runs it lists actually say — piping it through `--json`/`--jq`
 * only reshapes its stdout, it never changes gh's own exit code. A card
 * whose "verify" command is a bare `gh run list ...` would pass unattended
 * re-verification unconditionally, which is a worse outcome than being
 * refused outright (a silent rubber stamp, not a stuck card) — exactly the
 * vacuous-check failure mode classifyVacuousCheck() (card-premises-
 * auditor.js) already guards against for `test -f` cards. This wrapper
 * fetches the most recent matching run and asserts its conclusion itself,
 * so the exit code is a real pass/fail signal.
 *
 * Exit codes: 0 conclusion matches --expect · 1 no match / no runs / GitHub
 * says the workflow does not exist · 2 usage error · 3 cannot verify: GitHub
 * could not be read (rate limit, network), which is no verdict on the runs
 * (BRO-10167; runVerify maps 3 to 'unverifiable', the Done gate still refuses)
 *
 * No gh auth (the done-gate's token-free env): falls back to the public REST
 * API, see fetchWorkflowRuns (BRO-5661).
 *
 * Multi-run mode (BRO-3579): `--limit=N` inspects the N most recent runs and
 * `--min-match=K` / `--max-match=K` bound how many of them may conclude
 * `--expect`. "3 consecutive successes" = --limit=3 --expect=success
 * --min-match=3; "at most 1 failure in last 5" = --limit=5 --expect=failure
 * --max-match=1; "none cancelled in last 20" = --limit=20 --expect=cancelled
 * --max-match=0. Without --limit it checks the single most recent FINISHED run
 * (a queued or in-progress run has no conclusion yet and is skipped).
 * `--expect=completed --limit=1` requires a successful completed run.
 *
 * One-job mode (BRO-10054): `--job=NAME` judges the newest run in which that job
 * really ran to an end, even while the rest of the run is still going. vercel-deploy.yml ends green on ticks that only ran its
 * "is there anything to ship" gate, so its run conclusion proves nothing about
 * deploys; `--job=deploy` steps past those runs. None in MAX_JOB_LOOKUPS runs = fail.
 * `--since=<ISO time>` also requires that run to have started after then, for
 * "deploys stopped happening", where the last good run is the stale one.
 *
 * Usage:
 *   node scripts/check-workflow-run-status.js --workflow=<name.yml or "Display Name"> \
 *     --expect=<success|failure|cancelled|...> [--branch=<name>] \
 *     [--job=<job name> [--since=<ISO time>] | --limit=N [--min-match=K] [--max-match=K]]
 */

'use strict';

const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'Usage: node scripts/check-workflow-run-status.js --workflow=<name.yml or "Display Name"> --expect=<conclusion> [--branch=<name>] [--job=<job name> [--since=<ISO time>] | --limit=N [--min-match=K] [--max-match=K]]';

function parseArgs(argv) {
  const out = {};
  for (const a of argv) {
    const eq = a.indexOf('=');
    if (!a.startsWith('--') || eq === -1) continue;
    out[a.slice(2, eq)] = a.slice(eq + 1);
  }
  return out;
}

const MAX_LIMIT = 50;

function parseCount(v, name, min) {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > MAX_LIMIT) {
    throw new Error(`--${name} must be an integer ${min}-${MAX_LIMIT}`);
  }
  return Number(v);
}

const MAX_SKIPPED_CANCELS = 10;    // leading never-ran cancels skipped before it reads as a cancel storm
const MAX_QUEUED_CANCEL_MIN = 360; // a 24h runner-starvation cancel (bad runs-on) still decides
const MAX_JOB_LOOKUPS = 40;        // --job mode: gate-only runs stepped past before giving up (longest seen: 21)
const MAX_CLASSIFY_API_CALLS = 12; // the token-free path shares a 60/hr quota with the done-gate

/** Minutes from creation to last update; null when either timestamp is missing. */
function runMinutes(run) {
  const start = Date.parse(run.createdAt || '');
  const end = Date.parse(run.updatedAt || '');
  return Number.isFinite(start) && Number.isFinite(end) ? (end - start) / 60000 : null;
}

/**
 * PURE. Skippable = a cancel proven to have run no code: no job executed a
 * step (cancelKind 'queued'), on an explicit first attempt (a cancelled
 * re-run could hide its failed first attempt), within MAX_QUEUED_CANCEL_MIN.
 * A cancel where any step ran is never skipped: it may be a hang someone
 * stopped, or a run whose sibling job had already failed (ship-check review).
 */
function isSkippableCancel(r) {
  const min = runMinutes(r);
  return r.conclusion === 'cancelled' && r.cancelKind === 'queued' && Number(r.attempt) === 1
    && min !== null && min < MAX_QUEUED_CANCEL_MIN;
}

/**
 * PURE. Classify a cancelled run from its jobs API body. 'queued' when every
 * job has no executed step (GitHub sets job started_at even for queued jobs,
 * so steps are the evidence, as in main-infra-rerun.js); 'ran' otherwise;
 * 'unknown' for a malformed or truncated body (fail closed).
 */
function cancelKindFrom(body) {
  if (!body || !Array.isArray(body.jobs) || !Number.isFinite(Number(body.total_count))) return 'unknown';
  if (Number(body.total_count) > body.jobs.length) return 'unknown';
  return body.jobs.some(jobRan) ? 'ran' : 'queued';
}

/** PURE. A job ran code if it concluded other than cancelled, has no steps list, or any step started. */
function jobRan(j) {
  if (j.conclusion && j.conclusion !== 'cancelled') return true;
  if (!Array.isArray(j.steps)) return true;
  return j.steps.some((st) => Boolean(st.started_at) || (st.status !== 'queued' && st.status !== 'pending'));
}

/**
 * Sets run.cancelKind on the leading cancelled runs (the only ones that can be
 * skipped), stopping at the first non-cancel, the first non-skippable cancel,
 * or the API budget. api(path) returns parsed JSON; any error leaves the run
 * 'unknown', so it decides (fail closed).
 */
async function classifyCancels(runs, api, { maxCalls = MAX_CLASSIFY_API_CALLS } = {}) {
  let calls = 0;
  for (const run of runs) {
    if (!run.conclusion) continue;
    if (run.conclusion !== 'cancelled' || !run.id) break;
    if (++calls > maxCalls) { run.cancelKind = 'unknown'; break; }
    try {
      run.cancelKind = cancelKindFrom(await api(`/repos/${PUBLIC_REPO}/actions/runs/${run.id}/jobs?per_page=100`));
    } catch (e) {
      run.cancelKind = 'unknown';
      run.classifyUnread = true;
      console.error(`(could not classify cancelled run ${run.id}: ${e.message}; it counts as a cancel)`);
    }
    if (!isSkippableCancel(run)) break;
  }
  return runs;
}

/**
 * --job mode. Verdict from the newest run (still going or not) whose `job` finished
 * (skipped, cancelled or absent says nothing). api errors propagate: not proven.
 */
async function evaluateJob(runs, { expect, job, since }, api) {
  let looked = 0;
  const newestFirst = (runs || []).filter((r) => r.id && r.status !== 'queued').sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  for (const run of newestFirst) {
    if (since && !(Date.parse(run.createdAt) > Date.parse(since))) break;
    if (looked === MAX_JOB_LOOKUPS) break;
    looked++;
    const body = await api(`/repos/${PUBLIC_REPO}/actions/runs/${run.id}/jobs?per_page=100`);
    const hit = ((body && body.jobs) || []).find((j) => j.name === job);
    if (!hit || !hit.conclusion || hit.conclusion === 'skipped') continue;
    // A cancel says nothing: pre-warm deploys cancel themselves mid-job as routine (run 52074777862).
    // Deploys that hang and get cancelled are what --since is for.
    if (hit.conclusion === 'cancelled' && expect !== 'cancelled') continue;
    const ok = hit.conclusion === expect;
    return { ok, message: `${ok ? 'MATCH' : 'MISMATCH'} — job '${job}' last ran with '${hit.conclusion}'${ok ? '' : `, expected '${expect}'`} (${run.url})` };
  }
  return { ok: false, message: `MISMATCH — job '${job}' did not run in the ${looked} most recent run(s)${since ? ` started after ${since}` : ''}` };
}

/**
 * PURE. Exit code for an error raised while reading GitHub. A 404/410 or an
 * unknown workflow is GitHub's answer (1); anything else is no answer (3).
 */
function exitCodeForReadError(err) {
  const text = `${(err && err.stderr) || ''}\n${(err && err.message) || ''}`;
  return /\bHTTP (?:404|410)\b|workflow '.*' not found in |could not find any workflows? named/i.test(text) ? 1 : 3;
}

/**
 * PURE. Exit code for a single-run verdict. A mismatch that rests only on a
 * cancelled run whose jobs could not be read is no verdict (3): it would be a
 * pass if that cancel, and any behind it, had never run a step.
 */
function exitCodeForVerdict(ok, runs, opts) {
  if (ok) return 0;
  const from = runs.findIndex((r) => r.classifyUnread);
  if (from === -1) return 1;
  const best = runs.map((r, i) => (i >= from && r.conclusion === 'cancelled' ? { ...r, cancelKind: 'queued' } : r));
  return evaluate(best, opts).ok ? 3 : 1;
}

/** Pure verdict: runs is gh's newest-first array. Returns { ok, message }. */
function evaluate(runs, { expect, limit, minMatch, maxMatch }) {
  if (!Array.isArray(runs) || runs.length === 0) return { ok: false, message: 'No runs found' };
  if (limit === undefined) {
    // The newest FINISHED run. A queued/in-progress run has no conclusion yet,
    // so counting it made the check flip to MISMATCH every time the workflow
    // started a new run (opening-night-poller.yml: pass,pass,fail,fail,fail
    // back to back, 2026-11-08 flaky simulation).
    // A stuck run is hidden only until GitHub ends it (job timeout 6h, queue
    // 24h); it then concludes 'cancelled' and this check reports it.
    //
    // BRO-8010: a cancel PROVEN to have run no code (isSkippableCancel: a
    // queued dispatch the concurrency group superseded) is skipped too.
    // opening-night-poller.yml had 35 success, 0 failure after its fix and
    // this check still read MISMATCH on such a cancel. Any other cancel (a
    // job timeout also ends 'cancelled', see ci-green-rate.js) still decides,
    // and so does a streak of more than MAX_SKIPPED_CANCELS.
    // Never when the caller is asking about cancels.
    const finished = runs.filter((r) => r.conclusion);
    if (finished.length === 0) return { ok: false, message: 'No finished runs found' };
    const skippable = (r) => expect !== 'cancelled' && isSkippableCancel(r);
    const idx = finished.findIndex((r) => !skippable(r));
    const skipped = idx === -1 ? finished.length : idx;
    if (idx === -1 || skipped > MAX_SKIPPED_CANCELS) {
      return { ok: false, message: `MISMATCH — the ${skipped} most recent finished run(s) were all cancelled (cancel storm; nothing proves '${expect}')` };
    }
    const run = finished[idx];
    const ok = run.conclusion === expect;
    const note = skipped ? ` (skipped ${skipped} newer cancel(s) that never ran a step)` : '';
    return { ok, message: `${ok ? 'MATCH' : 'MISMATCH'} — most recent run concluded '${run.conclusion || run.status}'${ok ? '' : `, expected '${expect}'`} (${run.url})${note}` };
  }
  // Only finished runs count: an in-progress/queued run has no conclusion yet
  // and must not be credited as "not failed". Fewer finished runs than --limit
  // always fails — a young workflow cannot satisfy a "last N" claim.
  const window = runs.filter((r) => r.conclusion).slice(0, limit);
  const matches = window.filter((r) => r.conclusion === expect).length;
  const ok = window.length >= limit
    && (minMatch === undefined || matches >= minMatch)
    && (maxMatch === undefined || matches <= maxMatch);
  return { ok, message: `${ok ? 'MATCH' : 'MISMATCH'} — ${matches}/${window.length} of last ${limit} runs concluded '${expect}' (min ${minMatch ?? '-'}, max ${maxMatch ?? '-'})` };
}

// ── Public-API fallback (BRO-5661) ─────────────────────────────────────────
// linear-done-gate runs VERIFY commands under checksEnv() (autonomous-
// checks.js): fake HOME, no tokens. gh then has no config and no GH_TOKEN, so
// it exits "gh auth login" and every "Auto-fix: <workflow> Failed" card was
// refused even when the workflow was green. The repo is public, so the same
// runs are readable unauthenticated. No token is ever sent from here.
const PUBLIC_REPO = 'thomaspryor/Broadwayscore';
const API = 'https://api.github.com';

/** True when gh failed for lack of auth (or is not installed), the only cases the fallback covers. */
function isGhAuthError(err) {
  if (!err) return false;
  if (err.code === 'ENOENT') return true;
  const text = `${err.stderr || ''}\n${err.message || ''}`;
  return /gh auth login|GH_TOKEN environment variable|not logged in|authentication required/i.test(text);
}

/** REST run → the gh `--json conclusion,status,headBranch,url` shape evaluate() reads. */
function normalizeRestRun(run) {
  const out = { conclusion: run.conclusion || '', status: run.status, headBranch: run.head_branch, url: run.html_url };
  // id/attempt/timestamps feed the BRO-8010 cancel skip; added only when present.
  if (run.id) out.id = run.id;
  if (run.run_attempt) out.attempt = run.run_attempt;
  if (run.created_at) out.createdAt = run.created_at;
  if (run.updated_at) out.updatedAt = run.updated_at;
  return out;
}

/** Workflow id from the list API: match file basename (x.yml) or display name. null when absent. */
function resolveWorkflowId(workflows, name) {
  const hit = (workflows || []).find((w) => (w.path && w.path.split('/').pop() === name) || w.name === name);
  return hit ? hit.id : null;
}

// Node's built-in fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is set
// at startup. Behind a proxy (the cloud container) the direct path shares one
// egress IP whose unauthenticated quota is exhausted, so run the request in a
// child Node that honours the proxy. Without a proxy (Mac, CI): plain fetch.
function proxyAwareFetch(env = process.env) {
  const proxied = (env.HTTPS_PROXY || env.https_proxy) && env.NODE_USE_ENV_PROXY !== '1';
  if (!proxied) return globalThis.fetch;
  return async (url, opts) => {
    const script = 'fetch(process.argv[1], JSON.parse(process.argv[2])).then(async r => process.stdout.write(JSON.stringify({ status: r.status, body: await r.text() }))).catch(e => { process.stderr.write(String(e.cause && e.cause.code || e.message)); process.exit(1); })';
    let out;
    try {
      out = execFileSync(process.execPath, ['--no-warnings', '-e', script, url, JSON.stringify(opts || {})], {
        encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60 * 1000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, NODE_USE_ENV_PROXY: '1' },
      });
    } catch (e) {
      throw new Error(`fetch ${url} failed: ${(e.stderr || e.message || '').toString().trim()}`);
    }
    const { status, body } = JSON.parse(out);
    return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body) };
  };
}

// BRO-8748: `gh run list` picks its repo from the cwd. A VERIFY naming a
// workflow from another repo (eas-build.yml lives in the private app repo)
// passed when the closing worker ran it from that repo's checkout and failed
// forever everywhere else (the recheck, the done-gate). This script now reads
// THIS repo only: gh is pinned with -R, and a workflow FILE name that is not
// in this repo's .github/workflows is refused up front (exit 2) with a reason
// instead of a confusing 404. A display name must match some workflow file's
// top-level `name:`.
const WORKFLOWS_DIR = require('path').join(__dirname, '..', '.github', 'workflows');

/** PURE-ish. null when ok; a reason string when `workflow` is a .yml file absent from this repo. */
function workflowNotInRepo(workflow, { dir = WORKFLOWS_DIR, exists = require('fs').existsSync } = {}) {
  if (!/\.ya?ml$/.test(workflow)) {
    // Display name: some workflow's top-level `name:` must equal it.
    const fs = require('fs');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)); } catch { return null; }
    const names = files.map((f) => {
      const m = /^name:\s*(.+?)\s*$/m.exec(fs.readFileSync(require('path').join(dir, f), 'utf8'));
      return m ? m[1].replace(/^(['"])(.*)\1$/, '$2') : null;
    });
    if (names.includes(workflow)) return null;
    return `no workflow in ${PUBLIC_REPO} has the display name '${workflow}' (no .github/workflows file has that top-level name:). `
      + 'This check only reads this repo; use the workflow file name or a workflow that lives here.';
  }
  if (workflow.includes('/') || workflow.includes('\\')) return `--workflow must be a bare file name (e.g. test.yml), not a path: ${workflow}`;
  if (exists(require('path').join(dir, workflow))) return null;
  return `${workflow} is not a workflow in ${PUBLIC_REPO} (.github/workflows has no such file). `
    + 'This check only reads this repo, token-free; a workflow in another repo (eas-build.yml is in the private app repo) '
    + 'cannot be verified here. Use a check that runs in this repo, or prove it in the other repo.';
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'broadwayscore-check-workflow-run-status' } });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

/**
 * Newest-first runs for `workflow` via the unauthenticated public REST API.
 * A file name (x.yml) is addressed directly; a display name is resolved by
 * paging the workflow list (the repo has ~300 workflows, 100 per page).
 */
async function fetchWorkflowRuns({ workflow, branch, limit = 1, completedOnly = false, repo = PUBLIC_REPO, fetchImpl = proxyAwareFetch() }) {
  let id = /\.ya?ml$/.test(workflow) ? workflow : null;
  for (let page = 1; !id; page++) {
    const body = await getJson(fetchImpl, `${API}/repos/${repo}/actions/workflows?per_page=100&page=${page}`);
    const list = body.workflows || [];
    id = resolveWorkflowId(list, workflow);
    if (!id && (list.length < 100 || page >= 10)) throw new Error(`workflow '${workflow}' not found in ${repo}`);
  }
  const q = new URLSearchParams({ per_page: String(limit) });
  if (branch) q.set('branch', branch);
  if (completedOnly) q.set('status', 'completed');
  const body = await getJson(fetchImpl, `${API}/repos/${repo}/actions/workflows/${encodeURIComponent(id)}/runs?${q}`);
  return (body.workflow_runs || []).map(normalizeRestRun);
}

async function main(argv) {
  argv = argv || [];
  if (hasHelpFlag(argv)) {
    console.log(USAGE);
    return;
  }
  const { workflow, branch, expect: expectRaw, limit: limitRaw, 'min-match': minRaw, 'max-match': maxRaw, job, since } = parseArgs(argv);
  const completedShorthand = expectRaw === 'completed' && limitRaw === '1' && minRaw === undefined && maxRaw === undefined;
  const expect = completedShorthand ? 'success' : expectRaw;
  if (!workflow || !expect) {
    console.error(USAGE);
    process.exit(2);
  }
  let limit, minMatch, maxMatch;
  try {
    limit = parseCount(limitRaw, 'limit', 1);
    minMatch = parseCount(minRaw, 'min-match', 0);
    maxMatch = parseCount(maxRaw, 'max-match', 0);
    if (completedShorthand) minMatch = 1;
    if (job !== undefined && (!job || limit !== undefined || !/\.ya?ml$/.test(workflow))) throw new Error('--job needs a job name and a workflow file name, and cannot be combined with --limit');
    if (since !== undefined && (!job || !Number.isFinite(Date.parse(since)))) throw new Error('--since needs an ISO time and --job');
    if (limit === undefined && (minMatch !== undefined || maxMatch !== undefined)) throw new Error('--min-match/--max-match require --limit');
    if (limit !== undefined && minMatch === undefined && maxMatch === undefined) throw new Error('--limit requires --min-match and/or --max-match');
    // Reject bounds that can never fail (vacuous) or never pass.
    if (minMatch === 0 && maxMatch === undefined) throw new Error('--min-match=0 alone is vacuous');
    if (minMatch > limit) throw new Error('--min-match cannot exceed --limit');
    if (maxMatch >= limit) throw new Error('--max-match must be below --limit (otherwise vacuous)');
    if (minMatch > maxMatch) throw new Error('--min-match cannot exceed --max-match');
  } catch (e) {
    console.error(e.message);
    console.error(USAGE);
    process.exit(2);
  }

  const notHere = workflowNotInRepo(workflow);
  if (notHere) {
    console.error(notHere);
    process.exit(2);
  }

  // Single-run mode reads enough runs to step past skippable cancels (BRO-8010).
  const fetchLimit = limit || (job ? MAX_JOB_LOOKUPS : MAX_SKIPPED_CANCELS + 2);
  const args = ['run', 'list', '-R', PUBLIC_REPO, '--workflow', workflow, '--limit', String(fetchLimit), '--json', 'conclusion,status,headBranch,url,databaseId,attempt,createdAt,updatedAt'];
  args.push('--status', 'completed');
  if (branch) args.push('--branch', branch);

  let stdout;
  let runs;
  let api = async (path) => JSON.parse(execFileSync('gh', ['api', path.replace(/^\//, '')], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  try {
    // `gh run list` can return a stale result set (scripts/lib/gh-runs-query.sh); --job mode reads REST.
    if (job) runs = (await api(`/repos/${PUBLIC_REPO}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=${fetchLimit}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}`)).workflow_runs.map(normalizeRestRun);
    else stdout = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    if (!isGhAuthError(err)) {
      console.error(`gh run list failed: ${err.message}`);
      process.exit(exitCodeForReadError(err));
    }
    try {
      runs = await fetchWorkflowRuns({ workflow, branch, limit: fetchLimit, completedOnly: !job });
      console.error('(gh not authenticated; read runs from the public GitHub API)');
      api = (path) => getJson(proxyAwareFetch(), `${API}${path}`);
    } catch (e) {
      console.error(`gh not authenticated and public API fallback failed: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`);
      process.exit(exitCodeForReadError(e));
    }
  }

  if (runs === undefined) {
    try {
      runs = JSON.parse(stdout).map((r) => ({ ...r, id: r.databaseId }));
    } catch {
      console.error(`gh returned non-JSON output: ${stdout.slice(0, 200)}`);
      process.exit(3);
    }
  }

  if (!job && limit === undefined && expect !== 'cancelled') await classifyCancels(runs, api);
  const opts = { expect, limit, minMatch, maxMatch };
  let verdict;
  if (job) {
    let readError = null;
    const read = async (path) => { try { return await api(path); } catch (e) { readError = e; throw e; } };
    try {
      verdict = await evaluateJob(runs, { expect, job, since }, read);
    } catch (e) {
      if (!readError) throw e;
      console.error(`could not read the jobs of a ${workflow} run: ${e.message}`);
      process.exit(exitCodeForReadError(e));
    }
  } else verdict = evaluate(runs, opts);
  const { ok, message } = verdict;
  const label = `${workflow}${branch ? `@${branch}` : ''}`;
  (ok ? console.log : console.error)(`${label}: ${message}`);
  process.exit(job ? (ok ? 0 : 1) : exitCodeForVerdict(ok, runs, opts));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.stack || e.message); process.exit(1); });
}

module.exports = { exitCodeForReadError, exitCodeForVerdict, workflowNotInRepo, parseArgs, evaluate, evaluateJob, MAX_JOB_LOOKUPS, isSkippableCancel, cancelKindFrom, classifyCancels, MAX_SKIPPED_CANCELS, MAX_QUEUED_CANCEL_MIN, runMinutes, parseCount, isGhAuthError, normalizeRestRun, resolveWorkflowId, fetchWorkflowRuns, proxyAwareFetch, PUBLIC_REPO };
