#!/usr/bin/env node
/**
 * wait-for-land.js — wait for a land/<name> ref to land or be refused (BRO-4671).
 *
 *   node scripts/lib/wait-for-land.js land/<name> [timeout-min] [--prod[=min]]
 *     timeout-min defaults to 60; --prod (default 40 more minutes) also waits
 *     for the landed change to go live on production (BRO-5836).
 *     --prod-handoff (BRO-8582): with --prod, exit 6 the moment it LANDS when
 *     production still has to be watched, printing the command that watches it.
 *     A background Bash only wakes its session when the process EXITS, so plain
 *     --prod left a worker blind for the whole prod window: BRO-8544's land
 *     reached main at 09:35 and its worker did not wake until the 40 min prod
 *     wait ran out at 10:16.
 *
 * Why: CLOUD.md's landing step used to wait on `git ls-remote` alone. The ref
 * disappears when land.yml lands it, but it STAYS when the run is refused (red
 * Checks, rebase gate), so a ref-only loop noticed a refusal only at its ~60
 * min cap. That cost ~1h twice (BRO-4236 on 2026-09-28, BRO-4619 on
 * 2026-10-05). This checks the ref AND the latest land.yml run for it on every
 * poll, including hand dispatches resolved from Checks logs. A completed
 * cancelled attempt also reads its jobs and Land check annotations once, to distinguish
 * an execution deadline from a queue cancellation (BRO-5131).
 *
 * --prod: main deploys on a 5-min cron behind a content gate, so prod lags a
 * landing by 20-30 min, and a session that stopped at LANDED idled NOT SAFE
 * TO EXIT for two days (BRO-5663). With --prod, the first poll that sees the
 * ref also reads the files the branch itself changes (GitHub's compare API,
 * main...ref, one call: fetching an old ref from a shallow clone can take
 * minutes). If
 * none is a deploy-gate path (should-deploy-gate.js SITE_PATHS), nothing
 * deploys and it stops at LANDED. Otherwise it runs `check-prod-deploy.js
 * <verified landed commit>` every ~5 min, falling back to the main tip
 * after landing when the exact revision is uncertain. It judges the branch's own diff, never a
 * range of main, so another landing in between can't hide or fake a change.
 *
 * Exit codes:
 *   0  landed (the ref is gone); with --prod, landed AND live (or no site change)
 *   1  refused (the land run for the ref's current tip completed red)
 *   2  timed out, still waiting
 *   3  usage error, 5 API/git failures in a row, or a ref that is gone
 *      without a landing (missing with no recent green run: a typo; or
 *      deleted after a red run)
 *   4  --prod only: LANDED, but not live on production by the --prod timeout,
 *      or 3 prod checks in a row could not tell, or main's tip could not be
 *      read. The landing stands: do not push the ref again; re-check with the
 *      command it prints.
 *   6  --prod-handoff only: LANDED, production still to be checked; start the
 *      printed check-prod-deploy.js loop as its own background Bash.
 *
 *   5  a skip-marked tip exits immediately, or no land run registered for the ref's tip within 15 min
 *      (WAIT_FOR_LAND_NO_RUN_MS): usually a commit land.yml already refused and was pushed again unchanged.
 *
 * A queue cancellation (Land cancelled before it did any work) is not a refusal:
 * land-retry-cancelled.yml re-runs it after the next Land completes, so this
 * keeps waiting. Since BRO-5112 queued landings wait in the landing mutex
 * instead of being evicted, so this is rare. Hand dispatches list under main;
 * once Checks completes, its log identifies the land branch and checked tip.
 */

'use strict';

const { execFileSync, spawnSync } = require('child_process');
const { performance } = require('node:perf_hooks');
const path = require('path');
const { runGhWithFallback, decideLandRetry, landJobSucceeded, MAX_ATTEMPTS } = require('./land-retry-on-cancel');
const { readLatestLandRun } = require('./land-run-identity');
const { SITE_PATHS } = require('./should-deploy-gate');
const { repoDepthArgs } = require('./shallow-fetch-args');
const { runGitOrThrow } = require('./git-proc-guard');
const { hasSkipCiMarker } = require('./skip-ci-marker');

const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
// BRO-6015: past this, a parked run likely means the sweep itself is down.
const PARKED_STUCK_MS = 3 * 60 * 60 * 1000;
const USAGE = 'usage: node scripts/lib/wait-for-land.js land/<name> [timeout-min] [--prod[=min] [--prod-handoff]]';
const RED_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'stale']);

const RECENT_LANDING_MS = 6 * 3600_000;
const STALE_EVICTION_MS = 30 * 60_000;
const PROD_DEFAULT_MIN = 40;
const PROD_MAX_ERRORS = 3;
const PROD_HANDOFF_EXIT = 6;
/** --prod-handoff: the line printed (and exit 6 returned) the moment the land is on main. */
function handoffLine(sha, why, prodMin = PROD_DEFAULT_MIN) {
  // A shell loop over the one-shot check: unlike `--wait`, it keeps check-prod-deploy.js's GitHub fallback when there is no VERCEL_TOKEN.
  const tries = Math.max(1, Math.ceil(prodMin / 5));
  return `PROD PENDING: ${sha.slice(0, 9)} (${why}). Waking you now. Watch production with a background Bash (timeout 3000000): for i in $(seq ${tries}); do node scripts/check-prod-deploy.js ${sha}; rc=$?; [ $rc -ne 1 ] && break; sleep 300; done; echo prod-check-exit=$rc (0 live, 1 not live yet, 2+ could not tell)`;
}

// Error messages can contain entire API responses: firstLine bounds them
// (shared with check-prod-deploy.js since BRO-6257).
const { firstLine, forEachLine } = require('./log-lines');
const { landedOnMain } = require('./land-check-resources');
const { LANDINGS_REL, parseLandings, landedShaForTip } = require('./landings-ledger');
const { summarizeRun } = require('./land-timing-report');

// check-prod-deploy prints its verdict last. Preserve that line without
// splitting all of stdout/stderr, and bound unusually long verdicts too.
function lastLine(value) {
  const text = String(value || '').trim();
  const start = text.lastIndexOf('\n') + 1;
  return text.slice(start, start + 500);
}

/**
 * Decide what one poll means. refSha is the ref's current tip (null when the
 * ref is gone); lastSha the tip an earlier poll saw (null if none did); run
 * the latest push or resolved hand-dispatched land.yml run for the ref, or
 * null; nowMs the clock. A run whose head_sha is not the current tip belongs to an older push
 * (the new push's run has not registered yet), so it says nothing about it.
 * "Gone" only counts as landed when nothing contradicts it: a ref deleted
 * after a red run was not landed, and a ref missing from the first poll needs
 * a recent green run (a typo'd or never-pushed name may share an old run).
 */
function landVerdict({ refSha, lastSha = null, run, nowMs }) {
  const ageMs = run && run.updated_at ? nowMs - Date.parse(run.updated_at) : Infinity;
  const cancelledFailure = run && run.conclusion === 'cancelled'
    && ['timeout', 'other'].includes(run.cancellation?.kind);
  // BRO-7324: a red run whose jobs could not be read may still have landed
  // (only an advisory job red). Neither "refused" nor "deleted by hand" until
  // a later poll reads them; the overall --timeout bounds the wait.
  const redUnread = run && run.jobsUnread && run.status === 'completed' && RED_CONCLUSIONS.has(run.conclusion)
    && (refSha ? run.head_sha === refSha : run.head_sha === lastSha);
  if (redUnread) return { verdict: 'waiting', why: `run ${run.id} ${run.conclusion} but its jobs could not be read; retrying the lookup next poll` };
  if (!refSha) {
    if (lastSha) {
      if (run && run.head_sha === lastSha && run.status === 'completed' && (RED_CONCLUSIONS.has(run.conclusion) || cancelledFailure)) {
        return { verdict: 'unknown', why: `ref deleted but its run ${run.id} was ${run.conclusion}: deleted by hand, not landed` };
      }
      return { verdict: 'landed' };
    }
    if (run && run.conclusion === 'success' && ageMs < RECENT_LANDING_MS) return { verdict: 'landed', before: true };
    return { verdict: 'unknown', why: 'not on origin and no recent green land run for it (typo, or the push never reached origin?)' };
  }
  if (!run) return { verdict: 'waiting', why: 'no land run identified for this ref yet (hand dispatches become identifiable when Checks logs are available)' };
  if (run.identityPending && run.status !== 'completed') return { verdict: 'waiting', why: `run ${run.id} (hand dispatch) ${run.status}, verified tip not readable yet` };
  if (run.head_sha !== refSha) {
    return { verdict: 'waiting', why: `latest run ${run.id} is for an older tip; the run for ${refSha.slice(0, 9)} has not registered yet` };
  }
  if (run.status !== 'completed') return { verdict: 'waiting', why: `run ${run.id} ${run.status}` };
  if (run.conclusion === 'cancelled') {
    if (cancelledFailure) {
      return { verdict: 'refused', why: `run ${run.id} ${run.cancellation.kind === 'timeout' ? 'timed out' : 'cancelled'}: ${run.cancellation.why}` };
    }
    if (run.cancellation?.kind !== 'eviction') return { verdict: 'waiting', why: `run ${run.id} cancelled; retry eligibility unknown` };
    // BRO-6015: a parked run resumes in order when the queue has room. A new
    // land ref or a hand retry only puts the change at the back of the line.
    if (run.cancellation.why === 'land-parked-behind-deep-queue') {
      if (ageMs > PARKED_STUCK_MS) return { verdict: 'waiting', why: `run ${run.id} parked 3+ h; if the Land retry sweep is not running, resume it with node scripts/land-retry-cancelled.js --run=${run.id} (it waits for queue room). Do not push a new land ref` };
      return { verdict: 'waiting', why: `run ${run.id} parked in the landing line (queue full); the sweep resumes it in order. Keep waiting: do not push a new land ref or retry by hand` };
    }
    const retry = `node scripts/land-retry-cancelled.js --run=${run.id}`;
    // BRO-6031: say which case this is instead of guessing. The sweep stops
    // re-running a run once its attempt count reaches MAX_ATTEMPTS.
    const attempt = run.run_attempt || 1;
    if (attempt >= MAX_ATTEMPTS) return { verdict: 'waiting', why: `run ${run.id} cancelled on attempt ${attempt} of ${MAX_ATTEMPTS}: retries spent, neither the sweep nor a hand retry will re-run it. Push a new commit to the land ref (merge origin/main) to start a fresh run` };
    if (ageMs > STALE_EVICTION_MS) return { verdict: 'waiting', why: `run ${run.id} cancelled 30+ min ago and not re-run yet (attempt ${attempt} of ${MAX_ATTEMPTS}; is the Land retry sweep running?): ${retry}` };
    return { verdict: 'waiting', why: `run ${run.id} cancelled before landing (attempt ${attempt} of ${MAX_ATTEMPTS}); the sweep will re-run it, or: ${retry}` };
  }
  if (RED_CONCLUSIONS.has(run.conclusion)) return { verdict: 'refused', why: `run ${run.id} ${run.conclusion}` };
  return { verdict: 'waiting', why: `run ${run.id} ${run.conclusion}, ref not deleted yet` };
}

/**
 * BRO-7810: the cloud Stop gate [VE:RETROCOV] bounced about half of all landing sessions once at the very end
 * (31 of 68 sessions, 36 blocks, data/audit/session-retro.jsonl). Printing the exact record command at LANDED
 * lets the session do it in the same turn. Only in a cloud session (CLAUDE_CODE_REMOTE=true), where the gate runs.
 * The Stop gate stays as the backstop. Returns '' outside cloud.
 */
function retroPrompt(env = process.env) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return '';
  return 'RETRO: before you close, record this session: node scripts/lib/session-retro.js --record --fixes=BRO-N,<sha> '
    + '(or --no-action="<why no finding needs a fix>"). The Stop gate [VE:RETROCOV] blocks SAFE TO ARCHIVE without it.';
}

/**
 * Decide whether --prod has to watch production at all. mainSha is
 * origin/main's tip after LANDED (null when it could not be read); siteFiles
 * the deploy-gate paths the land branch itself changes, or null when unknown
 * (the ref was never seen, or its diff failed). Unknown waits: a wasted wait
 * beats a false "nothing to deploy".
 */
function prodPlan({ mainSha, siteFiles }) {
  if (!mainSha) return { watch: false, why: 'could not read origin/main after landing' };
  if (!Array.isArray(siteFiles)) return { watch: true, why: "the branch's own changes are unknown" };
  if (siteFiles.length === 0) return { watch: false, nothingToDeploy: true, why: 'the branch changes no deploy-gate path, so nothing deploys' };
  return { watch: true, why: `${siteFiles.length} deploy-gate path(s) changed, e.g. ${siteFiles[0]}` };
}

/**
 * One check-prod-deploy.js poll: exit 0 live, 1 not yet, anything else could
 * not tell. errors counts the can't-tell results in a row, this one included.
 */
function prodVerdict({ checkExit, errors, nowMs, deadlineMs }) {
  if (checkExit === 0) return { verdict: 'live' };
  if (checkExit !== 1 && errors >= PROD_MAX_ERRORS) return { verdict: 'gave-up', why: `${errors} prod checks in a row could not tell (exit ${checkExit})` };
  if (nowMs >= deadlineMs) return { verdict: 'gave-up', why: 'not live by the --prod timeout' };
  return { verdict: 'waiting', why: checkExit === 1 ? 'not live yet' : `prod check could not tell (exit ${checkExit})` };
}

function parseArgs(argv) {
  let prodMin = null;
  let prodHandoff = false;
  const rest = [];
  for (const a of argv) {
    if (a === '--prod-handoff') prodHandoff = true;
    else if (a === '--prod') prodMin = PROD_DEFAULT_MIN;
    else if (a.startsWith('--prod=')) {
      if (!/^[1-9]\d*$/.test(a.slice(7))) return null;
      prodMin = Number(a.slice(7));
    } else rest.push(a);
  }
  const [ref, timeoutArg = '60', extra] = rest;
  if (extra !== undefined) return null;
  if (!ref || !/^land\/[\w./-]+$/.test(ref)) return null;
  if (!/^[1-9]\d*$/.test(timeoutArg)) return null;
  if (prodHandoff && !prodMin) return null;
  return { ref, timeoutMin: Number(timeoutArg), prodMin, ...(prodHandoff ? { prodHandoff } : {}) };
}

function readRefSha(ref) {
  const out = execFileSync('git', ['ls-remote', 'origin', `refs/heads/${ref}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return /^\S+/.exec(out.trim())?.[0] || null;
}

const cancellationCache = new Map();
const readGhJson = (endpoint) => JSON.parse(runGhWithFallback(
  [endpoint], { exec: execFileSync, fallbackToken: process.env.GH_FALLBACK_TOKEN },
));

const readGhText = (endpoint) => runGhWithFallback(
  [endpoint], { exec: execFileSync, fallbackToken: process.env.GH_FALLBACK_TOKEN },
);

function readLatestRun(ref, { read = readGhJson, readText = readGhText, cache = cancellationCache, tipSha = null } = {}) {
  const r = readLatestLandRun(ref, { repo, read, readText, cache, maxUncachedResolves: 25, tipSha });
  if (!r) return null;
  let cancellation;
  let jobsUnread = false;
  let conclusion = r.conclusion;
  if (r.status === 'completed' && r.conclusion !== 'success') {
    const key = `${r.id}:${r.run_attempt}:${r.updated_at}`;
    let entry = cache.get(key);
    if (!entry) {
      // Use this attempt's jobs: a re-run must not inherit a prior timeout.
      let jobs;
      try {
        jobs = read(`repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt}/jobs?per_page=50`).jobs;
        if (!Array.isArray(jobs)) throw new Error(`run ${r.id}: unreadable jobs`);
      } catch (err) {
        // A red run whose jobs cannot be read keeps its own (red) conclusion:
        // never guess "landed". A cancelled run needs the jobs: retry the poll.
        if (r.conclusion === 'cancelled') throw err;
        jobs = null;
      }
      if (!jobs) {
        // BRO-7324: unread jobs means "did Land succeed?" is unknown (an
        // advisory job alone can turn a landed run red): no verdict this poll.
        // Nothing is built or cached: the next poll may read the jobs.
        jobsUnread = true;
      } else if (landJobSucceeded(jobs)) {
        // BRO-7324: Land succeeded; only an advisory job ("Checks (shard 2/2)")
        // made the run red or cancelled. That is a landing, not a refusal.
        entry = { landed: true };
      } else if (r.conclusion === 'cancelled') {
        const land = jobs.find((j) => j.name === 'Land');
        let timedOut = land?.conclusion === 'timed_out';
        if (land?.conclusion === 'cancelled') {
          // GitHub reports a job deadline as "cancelled", even at job level.
          // The runner's annotation is definitive; duration alone is not.
          const annotations = read(`repos/${repo}/check-runs/${land.id}/annotations?per_page=100`);
          if (!Array.isArray(annotations)) throw new Error(`run ${r.id}: unreadable Land annotations`);
          timedOut = annotations.some((a) => /^The job has exceeded the maximum execution time of /.test(a.message || ''));
        }
        const retry = decideLandRetry({ run: r, jobs, branchExists: true, branchTip: r.head_sha });
        entry = {
          cancellation: timedOut
            ? { kind: 'timeout', why: 'Land job exceeded its execution time limit; inspect the run before retrying' }
            : { kind: retry.retry ? 'eviction' : 'other', why: retry.reason },
        };
      } else {
        entry = {};
      }
      if (entry) cache.set(key, entry);
    }
    if (entry?.landed) conclusion = 'success';
    cancellation = entry?.cancellation;
  }
  return { id: r.id, head_sha: r.head_sha, identityPending: r.identityPending, status: r.status, conclusion, runConclusion: r.conclusion, updated_at: r.updated_at, url: r.html_url, run_attempt: r.run_attempt, cancellation, jobsUnread };
}

function remoteSha(ref) {
  try {
    return readRefSha(ref);
  } catch {
    return null;
  }
}

// Fetch main (depth-bounded) so its tip is local: a shallow clone needs the
// object for check-prod-deploy.js's `git rev-parse`.
function fetchMain() {
  try {
    const depthArgs = repoDepthArgs({ repoRoot: process.cwd() });
    // unbounded-fetch-ok: depthArgs IS the bound; the lint can't evaluate a spread.
    // BRO-7458: runGitOrThrow kills the timed-out fetch's orphaned helpers.
    runGitOrThrow(['fetch', '-q', ...depthArgs, 'origin', 'main'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
    return true;
  } catch (err) {
    console.error(`${stamp()} could not fetch origin/main: ${firstLine(err.message || err)}`);
    return false;
  }
}

// The compare API lists at most 300 files; a list that long may be cut.
const COMPARE_FILE_CAP = 300;

/**
 * Which of a branch's changed files are deploy-gate paths, or null when the
 * list may be incomplete. SITE_PATHS entries ending in / are directories,
 * the rest exact files, as git pathspecs read them in should-deploy-gate.js.
 */
function sitePathsIn(files) {
  if (!Array.isArray(files) || files.length >= COMPARE_FILE_CAP) return null;
  return files.filter((f) => SITE_PATHS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
}

// Deploy-gate paths the land branch at refSha changes against main, or null.
function branchSiteFiles(refSha) {
  try {
    const raw = runGhWithFallback([`repos/${repo}/compare/main...${refSha}`], { exec: execFileSync, fallbackToken: process.env.GH_FALLBACK_TOKEN });
    const files = JSON.parse(raw).files;
    return sitePathsIn(Array.isArray(files) ? files.map((f) => f.filename) : null);
  } catch (err) {
    console.error(`${stamp()} could not list the branch's changes: ${firstLine(err.message || err)}`);
    return null;
  }
}

const CHECK_PROD = path.join(__dirname, '..', 'check-prod-deploy.js');

// The line to show for one prod check: its last stdout line, plus, when it
// could not tell (exit 2+), its stderr reason, which said why (BRO-7110).
function prodDetail(res, checkExit) {
  const out = lastLine(res.stdout);
  const err = lastLine(res.stderr);
  if (!out) return err;
  return checkExit !== 0 && checkExit !== 1 && err ? `${out} | ${err}` : out;
}

const fullSha = s => typeof s === 'string' && s.length === 40 && /^[a-f0-9]{40}$/.test(s);

// diff-tree compares tracked object IDs and modes. Any path changed by the
// branch must be identical (including a deletion) on the landed tree. Never
// pass names from Git back as pathspecs or assume names fit on one line.
function changedPaths(local, from, to) {
  const data = local(['diff-tree', '-r', '--no-relative', '--no-commit-id', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--name-only', '-z', from, to]);
  const paths = new Set();
  for (let start = 0; start < data.length;) {
    const end = data.indexOf('\0', start);
    if (end <= start || end - start > 4096 || paths.size >= 10_000) return null;
    const name = data.slice(start, end);
    if (name.includes('\uFFFD') || paths.has(name)) return null;
    paths.add(name);
    start = end + 1;
  }
  return paths;
}

// BRO-9962. The ledger only selects a target for check-prod-deploy. Look
// once in the snapshot already fetched. Never wait for a row, dereference
// a moving branch, or allow Git to fetch missing objects in a partial clone.
function productionTarget({ mainSha, ref, tip, run, now = Date.now() }, git) {
  const fallback = reason => ({ sha: mainSha, exact: false, reason });
  if (!fullSha(mainSha) || !fullSha(tip) || typeof ref !== 'string' || !ref.startsWith('land/') ||
      !run || run.identityPending || run.head_sha !== tip || !Number.isSafeInteger(run.id) || run.id < 1) {
    return fallback('no unique observed tip and run');
  }
  const deadline = performance.now() + 2000;
  const local = git || (args => {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) throw Error('local lookup timed out');
    // GIT_NO_LAZY_FETCH, not --no-lazy-fetch: git before 2.45 (cloud containers) rejects the flag.
    return execFileSync('git', ['--no-replace-objects', ...args], {
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, maxBuffer: 16 << 20,
    });
  });
  let row;
  try {
    const text = local(['cat-file', 'blob', mainSha + ':' + LANDINGS_REL]);
    const invalid = forEachLine(text, (line, index, truncated) => {
      if (index % 1024 === 0 && performance.now() >= deadline) return true;
      if (truncated) return true;
      if (!line.trim()) return;
      const entry = JSON.parse(line);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
      if (entry.tip !== tip) return;
      if (row) return true;
      row = entry;
    });
    if (invalid) return fallback('ambiguous or malformed ledger');
  } catch { return fallback('ledger unavailable or unreadable'); }
  if (!row) return fallback('no record for this tip');
  if (row.branch !== ref || row.runUrl !== `https://github.com/${repo}/actions/runs/${run.id}`) {
    return fallback('branch or run mismatch');
  }
  const at = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN;
  if (!Number.isFinite(at) || new Date(at).toISOString() !== row.ts ||
      !Number.isFinite(now) || at > now || now - at >= RECENT_LANDING_MS) return fallback('invalid or stale record');
  if (!fullSha(row.sha) || !fullSha(row.base) || row.sha === tip || row.sha === row.base) {
    return fallback('invalid landing revision');
  }
  try {
    if (local(['cat-file', '-t', row.sha]).trim() !== 'commit') return fallback('target is not a commit');
    local(['merge-base', '--is-ancestor', row.base, row.sha]);
    local(['merge-base', '--is-ancestor', row.sha, mainSha]);
    const fork = local(['merge-base', '--all', row.base, tip]).trim();
    if (!fullSha(fork)) return fallback('uncertain original branch base');
    const changed = changedPaths(local, fork, tip);
    const different = changedPaths(local, tip, row.sha);
    if (!changed?.size || !different) return fallback('could not compare reviewed files');
    for (const name of changed) if (different.has(name)) return fallback('reviewed files differ');
  } catch { return fallback('could not verify local ancestry'); }
  return { sha: row.sha, exact: true, reason: 'verified landing' };
}

async function waitForProd({ siteFiles, prodMin, prodHandoff = false, ref, tip, run }) {
  // Pin the remote tip before fetching. A concurrent advance must not move
  // the target. Missing objects or a later ledger update leave it unchanged.
  const mainSha = remoteSha('main');
  const plan = prodPlan({ mainSha: fullSha(mainSha) && fetchMain() ? mainSha : null, siteFiles });
  if (!plan.watch) {
    if (plan.nothingToDeploy) {
      console.log(`${stamp()} PROD: nothing to deploy (${plan.why}); done once landed`);
      return 0;
    }
    console.log(`${stamp()} PROD UNCHECKED: ${plan.why}. The landing stands; check by hand: node scripts/check-prod-deploy.js origin/main`);
    return 4;
  }
  const target = productionTarget({ mainSha, ref, tip, run });
  const postSha = target.sha;
  console.log(`${stamp()} PROD TARGET: ${target.exact ? 'pinned' : 'conservative main fallback'} ${postSha} (${target.reason})`);
  const recheck = `node scripts/check-prod-deploy.js ${postSha}`;
  if (prodHandoff) {
    console.log(`${stamp()} ${handoffLine(postSha, plan.why, prodMin)}`);
    return PROD_HANDOFF_EXIT;
  }
  console.log(`${stamp()} PROD: waiting up to ${prodMin} min for ${postSha.slice(0, 9)} to go live (${plan.why})`);
  const deadlineMs = Date.now() + prodMin * 60_000;
  let errors = 0;
  let lastStatusLine = '';
  for (;;) {
    const res = spawnSync(process.execPath, [CHECK_PROD, postSha], { encoding: 'utf8', timeout: 180_000 });
    const checkExit = res.status === null ? -1 : res.status;
    errors = checkExit === 0 || checkExit === 1 ? 0 : errors + 1;
    const v = prodVerdict({ checkExit, errors, nowMs: Date.now(), deadlineMs });
    const detail = prodDetail(res, checkExit);
    if (v.verdict === 'live') {
      console.log(`${stamp()} LIVE: ${detail}`);
      return 0;
    }
    if (v.verdict === 'gave-up') {
      console.log(`${stamp()} LANDED, NOT LIVE YET: ${v.why} (${detail}). The landing stands, do not push the ref again. Re-check: ${recheck}`);
      return 4;
    }
    const line = `prod: ${v.why}: ${detail}`;
    if (line !== lastStatusLine) console.log(`${stamp()} ${line}`);
    lastStatusLine = line;
    // ~5 min apart: each no-token check costs ~25 GitHub REST calls.
    await sleep(Math.min(270_000 + Math.floor(Math.random() * 60_000), Math.max(0, deadlineMs - Date.now())));
  }
}

// BRO-7110: the next step after a refusal, said where the session reads it.
// Rebasing a refused land/ branch makes the re-push non-fast-forward, and the
// cloud git proxy refuses that (and refuses deleting the ref), which stranded
// re-lands under new names. land.yml rebases onto main itself.
function refusedMessage(ref, why, url, { rebaseConflict = false } = {}) {
  const head = `REFUSED: ${ref} ${why}${url ? ` ${url}` : ''}\n`;
  if (rebaseConflict === 'unknown') {
    return head +
      `  next: could not read why Land refused. Read the run's failure annotation. If it says "does not rebase cleanly", merging main in will not help (land replays each commit and drops merges): squash onto fresh origin/main and push a NEW land ref (${nextRef(ref)}). Otherwise fix on top of the refused commit and push the same ref ${ref} (do not rebase, squash or reset).`;
  }
  if (rebaseConflict) {
    // BRO-7755: land.yml replays each commit with a plain rebase and drops
    // merge commits, so merging origin/main into the branch changes nothing
    // when an early commit conflicts. Only one squashed commit on fresh main
    // gets through, and it needs a NEW ref (the old one cannot be rewritten).
    return head +
      `  next: ${ref} does not rebase onto origin/main, and merging main into it will not help (land replays each commit and drops merges). ` +
      `Make a worktree at fresh origin/main, \`git merge --squash\` the branch, resolve, commit once, and push to a NEW land ref (${nextRef(ref)}). ` +
      `The old ref stays on origin (the cloud proxy refuses deleting it); it is not a second landing.`;
  }
  return head +
    `  next: fix on top of the refused commit (do not rebase, squash or reset: land.yml rebases, and a rewritten re-push is refused as non-fast-forward), then push the same ref ${ref}`;
}

// land/x -> land/x-v2, land/x-v2 -> land/x-v3.
function nextRef(ref) {
  const m = /^(.*)-v(\d+)$/.exec(ref);
  return m ? `${m[1]}-v${Number(m[2]) + 1}` : `${ref}-v2`;
}

// Is a failed land run a rebase conflict? Reuses land-timing-report's
// classifier on the failing job's annotations. Best effort: any read error
// returns false and the caller keeps the default advice.
function readRefusalCause(run, { read = readGhJson } = {}) {
  if (!run || run.conclusion !== 'failure') return false;
  try {
    const attempt = run.run_attempt || 1;
    const jobs = read(`repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=50`).jobs;
    if (!Array.isArray(jobs)) return 'unknown';
    const failed = jobs.find((j) => /^(Checks|Land)$/.test(j.name) && j.conclusion === 'failure');
    const annotations = failed ? read(`repos/${repo}/check-runs/${failed.id}/annotations?per_page=100`) : [];
    if (!Array.isArray(annotations)) return 'unknown';
    // land-rebase.sh exit 3 (partial-clone fetch failure) is infrastructure,
    // not a conflict, even though its failing step is "Rebase onto ...".
    if (annotations.some((a) => /NOT a merge conflict/.test(a.message || ''))) return false;
    const rec = summarizeRun({ ...run, status: 'completed' }, jobs, annotations);
    return rec.causes.some((c) => /^rebase conflict/.test(c));
  } catch {
    return 'unknown';
  }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const stamp = () => new Date().toISOString().slice(11, 19) + 'Z';

const COMMIT_URL = 'https://github.com/thomaspryor/Broadwayscore/commit/';

// origin/main's landings.jsonl is over 1 MiB (execFileSync's default buffer).
function mainLandingsRows() {
  const text = execFileSync('git', ['show', `origin/main:${LANDINGS_REL}`], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  return parseLandings(text);
}

// BRO-6638: print the sha the tip became on main. Read-only and never fatal:
// a landing's exit code does not depend on it. The row rides land.yml's
// ledger commit, which follows the ref delete, so the first look often
// misses it; retry 60s apart within budgetMs (default 150s; a wrapper such as
// the Codex runner reserves only minutes for wrap-up), then say where to look.
// io is injectable for tests.
async function reportLandedSha(tip, { budgetMs = 150_000, io = {} } = {}) {
  if (!tip) return null;
  const { pull = fetchMain, rows = mainLandingsRows, wait = sleep, now = Date.now } = io;
  const endMs = now() + budgetMs;
  for (;;) {
    try {
      if (!pull()) break;
      const sha = landedShaForTip(rows(), tip);
      if (sha) {
        console.log(`${stamp()} ON MAIN AS: ${sha} (${COMMIT_URL}${sha}). land.yml rebases, so branch tip ${tip.slice(0, 9)} never becomes an ancestor of main; check ${sha.slice(0, 9)}.`);
        return sha;
      }
    } catch (err) {
      console.error(`${stamp()} could not read ${LANDINGS_REL} on main (${firstLine(err.message || err)}); find the landed sha by "tip":"${tip}" there.`);
      return null;
    }
    if (now() + 60_000 > endMs) break;
    await wait(60_000);
  }
  console.log(`${stamp()} ON MAIN AS: not recorded yet. land.yml rebases, so branch tip ${tip.slice(0, 9)} is never on main; find the landed sha later by "tip":"${tip}" in ${LANDINGS_REL} (train riders get no row).`);
  return null;
}

// BRO-7186: read-only look at origin/main's landings ledger for a ref that is gone.
function findLandedOnMain(ref, run) {
  try {
    if (!fetchMain()) return { landed: false };
    let ledgerRows = [];
    try { ledgerRows = mainLandingsRows(); } catch { /* ledger unreadable: not landed as far as we can tell */ }
    return landedOnMain({ ref, ledgerRows, run, nowMs: Date.now() });
  } catch (err) {
    console.error(`${stamp()} could not check main for ${ref}: ${firstLine(err.message || err)}`);
    return { landed: false };
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 3;
  }
  const deadline = Date.now() + args.timeoutMin * 60_000;
  // BRO-7631: a container restart kills this wait; the resume hook re-arms it from this record.
  const restartWaitId = require('./restart-recovery.js').record(`node scripts/lib/wait-for-land.js ${argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ')}`);
  try { return await waitLoop(args, deadline); } finally { require('./restart-recovery.js').clear(restartWaitId); }
}

const NO_RUN_RE = /^(?:latest run .* older tip|no land run identified)/;

// Use the remote tip SHA, not local HEAD: the branch may have been pushed by
// another checkout. A hand-dispatched run for this tip should keep waiting.
function skipCiNoRun({ refSha, why, read = readGhJson }) {
  if (!refSha || !NO_RUN_RE.test(why)) return false;
  const message = read(`repos/${repo}/commits/${refSha}`)?.commit?.message;
  if (typeof message !== 'string') throw new Error('remote tip commit message unavailable');
  return hasSkipCiMarker(message);
}

/** True when a waiting verdict means "no run for this tip yet" and it has lasted past the limit. */
function noRunTooLong(why, since, now, limit) {
  return Boolean(since) && NO_RUN_RE.test(why) && now - since > limit;
}

const NO_RUN_MS = Number(process.env.WAIT_FOR_LAND_NO_RUN_MS) || 15 * 60 * 1000;
// BRO-8237: a fresh push or hand dispatch takes a moment to be listed, so the
// CI-skip diagnosis waits this long with no run before it gives up.
const SKIP_GRACE_MS = Number(process.env.WAIT_FOR_LAND_SKIP_GRACE_MS ?? 3 * 60 * 1000);

async function waitLoop(args, deadline) {
  let siteFiles = null;
  let errors = 0;
  let lastLine = '';
  let lastSha = null;
  let tipChanged = false;
  let noRunSince = 0;
  let noRunSha = null;
  let checkedSkipSha = null;
  for (;;) {
    let v;
    let run = null;
    try {
      const refSha = readRefSha(args.ref);
      // Remember the tip before the API call: if that call fails and the ref
      // lands before the next good poll, it must still read as landed.
      if (refSha) {
        if (lastSha && lastSha !== refSha) tipChanged = true;
        if (args.prodMin && refSha !== lastSha) siteFiles = branchSiteFiles(refSha);
        lastSha = refSha;
      }
      run = readLatestRun(args.ref, { tipSha: refSha });
      v = landVerdict({ refSha, lastSha, run, nowMs: Date.now() });
      errors = 0;
    } catch (err) {
      errors += 1;
      console.error(`${stamp()} poll failed (${errors}/5): ${firstLine(err.message || err)}`);
      if (errors >= 5) return 3;
    }
    if (v) {
      if (v.verdict === 'landed') {
        const before = v.before ? ` before this wait started; its last land run ${run.id} ${run.conclusion}` : '';
        console.log(`${stamp()} LANDED: ${args.ref} is gone from origin${before} (land.yml deletes it after the fast-forward)`);
        const tip = v.before ? (run && run.head_sha) || null : lastSha;
        const retro = retroPrompt();
        if (retro) console.log(`${stamp()} ${retro}`);
        if (!args.prodMin) {
          await reportLandedSha(tip);
          return 0;
        }
        // After the prod wait the ledger row has usually landed, so the
        // first look (after a fresh fetch) tends to hit.
        const code = await waitForProd({
          siteFiles: v.before ? null : siteFiles, prodMin: args.prodMin, prodHandoff: args.prodHandoff,
          ref: args.ref, tip: tipChanged ? null : lastSha, run,
        });
        // --prod-handoff exists to wake the session now; the ledger lookup can block minutes.
        if (code !== PROD_HANDOFF_EXIT) await reportLandedSha(tip);
        return code;
      }
      if (v.verdict === 'unknown' && !lastSha) {
        // BRO-7186: land.yml may have landed and deleted the ref with no run found by name.
        const found = findLandedOnMain(args.ref, run);
        if (found.landed) {
          console.log(`${stamp()} LANDED: ${args.ref} is gone from origin and ${found.sha} is on main (${found.via}) (${COMMIT_URL}${found.sha})`);
          const retro = retroPrompt();
          if (retro) console.log(`${stamp()} ${retro}`);
          if (args.prodMin) return waitForProd({ siteFiles: null, prodMin: args.prodMin, prodHandoff: args.prodHandoff });
          return 0;
        }
      }
      if (v.verdict === 'unknown') {
        console.error(`${stamp()} UNKNOWN: ${args.ref} ${v.why}`);
        return 3;
      }
      if (v.verdict === 'refused') {
        console.log(`${stamp()} ${refusedMessage(args.ref, v.why, run && run.url, { rebaseConflict: readRefusalCause(run) })}`);
        return 1;
      }
      // No run ever registered for this tip: land.yml starts none for a ref pushed unchanged (the commit it already refused).
      if (lastSha !== noRunSha) { noRunSha = lastSha; noRunSince = 0; }
      if (NO_RUN_RE.test(v.why)) {
        noRunSince = noRunSince || Date.now();
        if (lastSha && checkedSkipSha !== lastSha && Date.now() - noRunSince >= SKIP_GRACE_MS) {
          try {
            const skipped = skipCiNoRun({ refSha: lastSha, why: v.why });
            checkedSkipSha = lastSha;
            if (skipped) {
              console.error(`${stamp()} NO RUN: ${args.ref} tip ${lastSha.slice(0, 9)} has a CI-skip marker in its commit message. In a checkout whose HEAD is that commit, run git commit --allow-empty -m "chore(land): trigger land.yml", then push the same ref ${args.ref} (do not amend or rebase), or dispatch land.yml by hand.`);
              return 5;
            }
          } catch (err) {
            console.error(`${stamp()} could not check the remote tip message: ${firstLine(err.message || err)}`);
          }
        }
        if (noRunTooLong(v.why, noRunSince, Date.now(), NO_RUN_MS)) {
          console.log(`${stamp()} NO RUN: ${args.ref} tip ${(lastSha || '').slice(0, 9)} has had no land.yml run for ${Math.round((Date.now() - noRunSince) / 60000)} min (${v.why}). It is probably a commit land.yml already refused: push a new commit.`);
          return 5;
        }
      } else noRunSince = 0;
      const line = `waiting: ${v.why}`;
      if (line !== lastLine) console.log(`${stamp()} ${line}`);
      lastLine = line;
    }
    if (Date.now() >= deadline) {
      console.log(`${stamp()} TIMEOUT after ${args.timeoutMin} min: ${args.ref} still on origin (${lastLine || 'no successful poll'})`);
      return 2;
    }
    await sleep(60_000 + Math.floor(Math.random() * 30_000));
  }
}

if (require.main === module) {
  // Exit 1 means "refused", so an unexpected crash must not reuse it.
  main(process.argv.slice(2)).then(
    (code) => require('./exit-flushed.js').exitFlushed(code),
    (err) => {
      console.error(`wait-for-land crashed: ${err && err.stack ? err.stack : err}`);
      process.exit(3);
    },
  );
}

module.exports = { PROD_HANDOFF_EXIT, handoffLine, noRunTooLong, skipCiNoRun, retroPrompt, refusedMessage, nextRef, readRefusalCause, prodDetail, reportLandedSha, landVerdict, readLatestRun, waitForProd, productionTarget, prodPlan, prodVerdict, parseArgs, sitePathsIn, firstLine, lastLine, RED_CONCLUSIONS };
