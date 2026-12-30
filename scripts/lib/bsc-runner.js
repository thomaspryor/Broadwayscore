/**
 * bsc-runner — headless job execution for auto-dispatched Claude sessions.
 * Autopilot v5 R2 (task #459). Replaces cmux tabs for BOT work only; owner
 * tabs are untouched. Named bsc-* so the Tier-3 dispatcher-integrity guard
 * (autonomous-eligibility.js prefix exclusions) covers it with no list edit.
 *
 * Responsibilities (deliberately small — the spawn itself lives in
 * scripts/lib/claude-cli.js, shared with every other headless caller):
 *   1. LEASE  — one live job per task, cross-dispatcher, via atomic mkdir.
 *   2. LEDGER — every lifecycle transition appended to dispatch-ledger.jsonl
 *      (job-spawned BEFORE the spawn, terminal state written by us — never
 *      inferred from tab titles or scraped process tables).
 *   3. ISOLATION — optional per-job git worktree (kept if dirty, removed if
 *      clean), same contract as notion-action-poll's provisionActionWorktree.
 *
 * Kill switch: BSC_RUNNER_DISABLED=1 refuses all spawns (callers fall back
 * to their pre-headless behavior).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runClaudeCli } = require('./claude-cli.js');
const ledger = require('./dispatch-ledger.js');
const { shouldRefuseDispatch, isLeaseLive, parseEtime } = require('./worktree-gc-reclaim.js');
const { classifyHeadlessJobResult } = require('./headless-wrapup-block.js');
const { detectJobLanding } = require('./headless-unlanded-detection.js');
const { killedTasksLedgerFields } = require('./headless-background-task-guard.js');
const { acquireStorage } = require('./mac-storage-budget.js');
const { isSlimTree, treeModeArgs } = require('./codex-runner.js');
const jobMemCap = require('./job-memory-cap.js'); // BRO-8167
const loginOutage = require('./login-outage.js'); // BRO-9199

// Hardcoded for the same reason as dispatch-ledger.js: callers routinely run
// from inside worktrees, and leases/logs must be one canonical set.
const { MAIN_REPO_ROOT: REPO } = require('./repo-root');
const { jobToWaitFor } = require('./mac-job-limit.js');
const LEASE_ROOT = process.env.BSC_JOB_LEASE_ROOT || path.join(REPO, 'data', 'audit', 'job-leases'); // same override the lease readers take
const LOG_ROOT = path.join(os.homedir(), 'Library', 'Logs', 'bsc-jobs');

function leaseDir(taskId) { return path.join(LEASE_ROOT, String(taskId)); }
function leaseFile(taskId) { return path.join(leaseDir(taskId), 'lease.json'); }

function readLease(taskId) {
  try { return JSON.parse(fs.readFileSync(leaseFile(taskId), 'utf8')); }
  catch { return null; }
}

function pidLooksLikeClaude(pid) {
  if (!pid) return false;
  try {
    const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    // argv rejects recycled non-Claude processes. Lease callers also need
    // pidStartedNear below to reject a different Claude process at this pid.
    return /(^|\/)claude(\s|$)/.test(cmd);
  } catch { return false; }
}

// BRO-2465: ps elapsed time has second precision. Allow bounded timestamp
// skew and legacy acquisition-to-spawn delay, never an arbitrary newer pid.
const PID_START_TOLERANCE_MS = 2 * 60 * 1000;
function pidStartedNear(pid, acquiredAt, nowMs = Date.now(), execFileSyncFn = execFileSync) {
  const acquiredMs = Date.parse(acquiredAt || '');
  if (!pid || !Number.isFinite(acquiredMs)) return false;
  try {
    const elapsed = execFileSyncFn('ps', ['-o', 'etime=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const seconds = parseEtime(elapsed);
    return seconds != null && Math.abs(nowMs - seconds * 1000 - acquiredMs) <= PID_START_TOLERANCE_MS;
  } catch { return false; }
}

// BRO-2954: the one place the lease-liveness decision lives for read-only
// callers. A lease with pid:null is a job still in its first seconds of
// startup (pid not recorded yet), which reads as LIVE, never as dead
// (BRO-2414). A bare pidLooksLikeClaude(lease.pid) treats null as dead.
// BRO-5261 retro-review: only for PID_NULL_GRACE_MS after acquiredAt, the
// same window bsc-reconcile's orphan sweeps use (they share the constant).
// A lease stuck at pid:null past it (runner crashed before spawn, or its
// best-effort pid write failed) reads dead here too, instead of "live
// forever" at these sites while the reconciler calls it dead. Deliberately
// NOT acquireLease's steal rule (isLeaseLive: pid:null is never stolen;
// bsc-reconcile reclaims it).
const PID_NULL_GRACE_MS = 2 * 60 * 1000;
function leaseLooksLive(lease, isAliveFn = pidLooksLikeClaude, nowMs = Date.now(), startedNearFn = pidStartedNear) {
  if (!lease) return false;
  if (lease.pid == null) {
    const acquired = Date.parse(lease.acquiredAt || '');
    return Number.isFinite(acquired) && nowMs - acquired < PID_NULL_GRACE_MS;
  }
  // acquiredAt is the fallback for old leases. Legacy provisioning exceeding
  // the tolerance cannot establish identity; new leases record spawn time.
  return isAliveFn(lease.pid) && startedNearFn(lease.pid, lease.pidStartedAt ?? lease.acquiredAt, nowMs);
}

/**
 * Acquire the per-task lease. Returns {ok:true} or {ok:false, reason, holder}.
 * A holder whose recorded PID is dead (or not a claude process) is stale and
 * gets stolen; a live holder wins. Liveness is decided by the shared
 * isLeaseLive() (worktree-gc-reclaim.js) so this can't drift from GC's
 * computeLiveLeaseCwds again (BRO-2414/BRO-2319): a holder with pid:null
 * (lease claimed but its subprocess hasn't spawned yet — see runJob's
 * initial acquireLease call, which always writes pid:null) is treated as
 * live and never stolen — pid:null means "still provisioning", not
 * "confirmed dead". A lease that gets stuck at pid:null because its holder
 * crashed before ever spawning is reclaimed by bsc-reconcile.js's periodic
 * sweep (GRACE_MS-based), not by this function.
 *
 * `isAliveFn` (test-only seam, defaults to the real pidLooksLikeClaude):
 * faking a genuinely-alive holder process to test the "lease already held"
 * branch is unsafe to do via real subprocesses (card #1454's own test tried
 * spawning a process literally named `claude` and it either got killed by
 * this environment's own process monitoring or raced into looking dead
 * exactly when runJob's real check ran, which once let a stolen "stale"
 * lease fall through to a REAL claude-cli spawn). Threading the liveness
 * predicate through as a parameter — same idiom as this file's own `nowMs`
 * threading elsewhere in the dispatch subsystem — lets a test drive the real
 * acquireLease()/runJob() control flow deterministically with zero risk of
 * an actual process spawn.
 */
function acquireLease(taskId, meta, { isAliveFn = pidLooksLikeClaude } = {}) {
  fs.mkdirSync(LEASE_ROOT, { recursive: true }); // parent first; the LEAF mkdir is the atomic claim
  try {
    fs.mkdirSync(leaseDir(taskId)); // atomic: EEXIST means someone holds it
  } catch (e) {
    if (e.code !== 'EEXIST') return { ok: false, reason: `lease mkdir failed: ${e.message}`, holder: null };
    const holder = readLease(taskId);
    if (isLeaseLive(holder, isAliveFn)) {
      return { ok: false, reason: 'task already has a live job', holder };
    }
    // Stale lease (crashed holder / dead pid): steal.
    try { fs.rmSync(leaseDir(taskId), { recursive: true, force: true }); fs.mkdirSync(leaseDir(taskId)); }
    catch (e2) { return { ok: false, reason: `stale-lease steal failed: ${e2.message}`, holder }; }
  }
  fs.writeFileSync(leaseFile(taskId), JSON.stringify({ ...meta, acquiredAt: new Date().toISOString() }, null, 2));
  return { ok: true };
}

function updateLease(taskId, patch) {
  const cur = readLease(taskId) || {};
  try { fs.writeFileSync(leaseFile(taskId), JSON.stringify({ ...cur, ...patch }, null, 2)); }
  catch { /* lease updates are best-effort; ledger is the source of truth */ }
}

// Ownership-checked release: pass the jobId you own and the lease is only
// removed if it still belongs to that job — a stale runner/reconciler can
// never delete a REPLACEMENT job's live lease (ship-check Codex blocker).
// Omit jobId only for stale-sweep paths that have already verified the pid
// is dead.
function releaseLease(taskId, jobId = null) {
  if (jobId) {
    const cur = readLease(taskId);
    if (cur && cur.jobId && cur.jobId !== jobId) return false;
  }
  try { fs.rmSync(leaseDir(taskId), { recursive: true, force: true }); return true; }
  catch { return false; /* reconciler sweeps stragglers */ }
}

// Per-job worktree: deterministic path, branch from origin/main, kept if dirty.
// jobId is sanitized for the git ref and path: namespaced task ids like
// `linear:BRO-284` (linear-next.js's ledgerTaskId) contain a colon, which git
// rejects in ref names — the 2026-08-12 canary died at `worktree add -b
// job/linear:BRO-284-…` with worktree-error. Ledger identity keeps the colon;
// only the ref/path component is renamed.
function gitSafeJobId(jobId) {
  return String(jobId).replace(/[^A-Za-z0-9._-]/g, '-');
}
// Pure path formula, factored out of provisionJobWorktree so runJob can
// record the lease's `cwd` BEFORE the worktree exists (BRO-2319 adversarial
// review finding): a lease with no `cwd` yet is invisible to
// worktree-live-lease-check.js, and a freshly-provisioned worktree is
// trivially "merged" (zero commits, forked straight off origin/main) — the
// single highest-risk moment for GC to race this job. Recording the
// (not-yet-created) expected path at lease-acquire time, before
// `git worktree add` even runs, closes that window instead of narrowing it.
function jobWorktreePath(jobId, repo = REPO) {
  return path.join(repo, '.claude', 'worktrees', `job-${gitSafeJobId(jobId)}`);
}
function provisionJobWorktree(jobId, mode = 'full', repo = REPO) {
  const safe = gitSafeJobId(jobId);
  const wtPath = jobWorktreePath(jobId, repo);
  const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  const slim = mode === 'slim';
  git(repo, ['worktree', 'add', ...(slim ? ['--no-checkout'] : []), wtPath, '-b', `job/${safe}`, 'origin/main']);
  if (slim) {
    try {
      const sparseArgs = treeModeArgs(mode);
      // A concurrent first sparse checkout can briefly hold the shared Git config lock.
      try { git(wtPath, sparseArgs); } catch { git(wtPath, sparseArgs); }
      git(wtPath, ['checkout', '--force', 'HEAD']);
    } catch (error) {
      // This tree was just registered under our lease, and the worker hasn't started.
      try { git(repo, ['worktree', 'remove', '--force', wtPath]); }
      catch (cleanupError) {
        throw new Error(`Could not provision ${wtPath} or remove the partial checkout: ${cleanupError.message}`, { cause: error });
      }
      throw error;
    }
  } else {
    // BRO-9654: a full checkout repeats ~1.8 GiB of public/ + data/ that the
    // main checkout already holds; swap identical files for APFS clones before
    // the worker starts. Best effort and time-boxed; the hourly GC finishes it.
    // 45 s keeps worktree add + this well inside PID_NULL_GRACE_MS (the lease
    // has pid:null until the worker spawns). A full pass measured 61 s.
    require('./worktree-clone-dedupe.js').dedupeFreshWorktree(wtPath, repo, {
      budgetMs: Number(process.env.BSC_CLONE_DEDUPE_BUDGET_MS) || 45000,
      log: (line) => console.error(`[bsc-runner] ${line}`),
    });
  }
  return wtPath;
}

function teardownJobWorktree(wtPath, jobId) {
  try {
    const dirty = execFileSync('git', ['-C', wtPath, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    const ahead = execFileSync('git', ['-C', wtPath, 'rev-list', '--count', 'origin/main..HEAD'], { encoding: 'utf8' }).trim();
    if (dirty || ahead !== '0') return false; // work present — keep for review/merge
    execFileSync('git', ['-C', REPO, 'worktree', 'remove', '--force', wtPath], { stdio: 'pipe' });
    try { execFileSync('git', ['-C', REPO, 'branch', '-D', `job/${gitSafeJobId(jobId)}`], { stdio: 'pipe' }); } catch { /* branch may be gone */ }
    return true;
  } catch { return false; }
}

// Dispatch disk-pressure floor (BRO-2319): worktrees hit 84GB/99 dirs and
// disk free hit 4.7Gi with GC unable to reclaim (all 82 unmerged) — under
// that condition dispatch didn't fail loudly, it failed INVISIBLY (lease
// mkdir / worktree checkout / ledger append can all silently no-op or throw
// under ENOSPC, and the caller's own pre-runJob ledger "launch" write in
// bsc-next.js/linear-next.js already wraps its own failure in a non-fatal
// console.error). This is the one shared choke point both dispatchers call
// through, so the check lives here rather than duplicated in each caller.
// BRO-8827: parsed in a require-free leaf so light callers don't trace this module's graph.
const { DEFAULT_DISPATCH_DISK_FLOOR_GB, parseDispatchFloorGB } = require('./dispatch-disk-floor');

// BRO-8167: kernel memory-pressure admission. Pure decision + thin I/O.
function shouldRefuseForMemory(verdict, env = process.env) {
  if (String(env.BSC_DISPATCH_MEM_GUARD || '').trim() === '0') return false;
  // Critical only: 'warning' is this Mac's routine state under load (see
  // swap-pressure.js header); refusing on it would stall the queue for hours.
  return Boolean(verdict) && verdict.critical === true;
}
function currentMemoryVerdict() {
  try { return require('./swap-pressure.js').currentVmPressure(); } catch { return null; }
}

const GC_SCRIPT = path.join(REPO, 'scripts', 'gc-merged-worktrees.sh');

// Same `df -Pk` parse as scripts/lib/disk-floor-check.sh's ensure_disk_floor,
// reimplemented in JS because that helper is bash-sourced (push-with-retry.sh/
// merge-worktree-to-main.sh) and this call site is Node. Fails to null (never
// throws) so a missing/broken `df` never blocks dispatch on its own — same
// fail-open contract as ensure_disk_floor.
function freeDiskGB(repoPath) {
  try {
    const out = execFileSync('df', ['-Pk', repoPath], { encoding: 'utf8', timeout: 10000 });
    const cols = (out.trim().split('\n')[1] || '').trim().split(/\s+/);
    const availableKb = Number(cols[3]);
    return Number.isFinite(availableKb) ? availableKb / 1024 / 1024 : null;
  } catch { return null; }
}

// Try the same self-heal ensure_disk_floor already performs for push/merge
// BEFORE refusing dispatch — a transient low-disk moment the GC can clear in
// seconds (stripping node_modules/.next from stale worktrees, reclaiming
// already-merged ones) must not page the owner for nothing. Best-effort:
// any failure here (lock held by a concurrent run, script missing) falls
// through to the refusal check below with freeGB re-measured regardless.
// Allow ten minutes for the shared GC to fetch, check merges and strip
// artifacts across both web and iOS repos, including an initial backlog
// (BRO-2553). Keep the wait bounded so dispatch can still refuse safely.
function selfHealDiskPressure() {
  // BRO-9627: a dispatch waits on this run, so skip its end-of-run GitHub lookup.
  // BRO-9654: and its clone dedupe, which can take minutes before the removals
  // and cache cleanups this wait needs.
  const env = { ...process.env, WORKTREE_GC_ASK_GITHUB: '0', WORKTREE_GC_CLONE_DEDUPE: '0' };
  try { execFileSync('bash', [GC_SCRIPT], { env, stdio: 'ignore', timeout: 10 * 60 * 1000 }); } catch { /* best-effort */ }
}

// Cooldown so a fleet-wide low-disk window pages the owner once per
// condition, not once per refused dispatch attempt (adversarial review
// finding: many concurrent dispatchers can each independently measure
// still-low disk and each fire a critical email — sendAlert itself has no
// dedupe). File-mtime based, not in-memory: each dispatch is typically a
// separate process, so an in-process timestamp wouldn't be shared across
// dispatchers anyway.
const DISK_PRESSURE_ALERT_MARKER = path.join(REPO, 'data', 'audit', 'disk-pressure-alert-last-sent.json');
const DISK_PRESSURE_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
function diskPressureAlertDue() {
  try {
    const stat = fs.statSync(DISK_PRESSURE_ALERT_MARKER);
    if (Date.now() - stat.mtimeMs < DISK_PRESSURE_ALERT_COOLDOWN_MS) return false;
  } catch { /* no marker yet — due */ }
  try {
    fs.mkdirSync(path.dirname(DISK_PRESSURE_ALERT_MARKER), { recursive: true });
    fs.writeFileSync(DISK_PRESSURE_ALERT_MARKER, JSON.stringify({ ts: new Date().toISOString() }));
  } catch (e) { console.error(`[bsc-runner] disk-pressure alert marker write failed (non-fatal, will re-alert next attempt): ${e.message}`); }
  return true;
}

// BRO-6430: shared by runJob()'s preflight and dispatch-watchdog's disk
// hold — the watchdog now holds BEFORE the runner is reached, and health-
// check's 'Infra: disk space' row runs on the GitHub runner (measures ITS
// disk, not this Mac's), so this digest alert is the only Mac-side signal.
//
// Fire-and-forget: dispatch must not block on alert delivery. Routed
// through owner-alert-router.js's routeAlert() (disposition 'digest')
// rather than a direct sendAlert(email:true) — disk pressure is not on
// page-worthy-alerts.js's allowlist (owner mandate 2026-07-28, card
// #611: no sender emails the owner directly outside that list), and
// the runner's self-heal GC already ran (or the hourly GC owns it), so this is a digest-tier "the owner
// should know" condition, not an immediate page. Locally cooldown-gated
// (adversarial review finding): a fleet-wide low-disk moment means MANY
// dispatch attempts refuse near-simultaneously — without this, one
// disk-pressure window would fire routeAlert once per refused task
// instead of once per condition (routeAlert's own ledger cooldown
// defaults to 7 days, too coarse for this fast-moving local signal).
function routeDiskPressureAlert(detail) {
  if (diskPressureAlertDue()) {
    try {
      require('./owner-alert-router.js').routeAlert({
        conditionKey: 'bsc-runner:disk-pressure',
        title: 'Dispatch refused — disk pressure',
        description: detail,
        severity: 'critical',
        disposition: 'digest',
        cooldownHours: 1,
      }).catch((e) => console.error(`[bsc-runner] disk-pressure alert send failed: ${e.message}`));
    } catch (e) { console.error(`[bsc-runner] disk-pressure alert require failed: ${e.message}`); }
  } else {
    console.error(`[bsc-runner] disk-pressure alert suppressed (within cooldown): ${detail}`);
  }
}

/**
 * Run a task as a headless job. Resolves when the session finishes.
 * @param {object} opts
 * @param {string|number} opts.taskId    required — lease + ledger key
 * @param {string} opts.subject          short human label for ledger/status
 * @param {string} opts.prompt           seed prompt
 * @param {string} [opts.model]          e.g. 'sonnet'/'opus' (fable refused by claude-cli)
 * @param {string} [opts.cwd]            working dir; ignored when isolate=true
 * @param {boolean} [opts.isolate=true]  run in a fresh per-job worktree
 * @param {number} [opts.timeoutMs]      default 120 min (owner decision 2026-08-10, task #1184)
 * @param {string} [opts.resumeSessionId] reconciler/owner-driven resume
 * @returns {Promise<{ok, jobId, stage, sessionId, resultText, logFile, cwd, keptWorktree}>}
 */

// 30 min killed every non-trivial fix session with its work unrecoverable
// (digest-autofix ledger 8/5-8/9: timeout was the top failure stage; the
// sessions were SIGKILLed mid-work with no session id captured). Owner
// approved 120 min on 2026-08-10 ("A, but with 120 min sessions").
const DEFAULT_JOB_TIMEOUT_MS = 120 * 60 * 1000;

// Told to the session up front so it can plan for the wall: commit early,
// commit often, leave a resumable trail. This is a REQUEST to the model, not
// a guarantee — resume-on-timeout (bsc-reconcile) is the actual backstop.
function buildBudgetPreamble(timeoutMs) {
  const min = Math.round(timeoutMs / 60000);
  return `[UNATTENDED TIME BUDGET] This headless session is hard-killed after ${min} minutes of wall-clock time. `
    + `Commit work-in-progress to your worktree branch after each meaningful step (never leave >15 min of work uncommitted). `
    + `By minute ${Math.max(5, min - 10)}, stop starting new work: commit everything and write a short STATE.md at the repo root `
    + `(what is done, what remains, exact next command) so a resumed session can continue without re-deriving context.\n`
    // BRO-2741: two dispatches of the same issue, a day apart, each launched a
    // long batch with run_in_background, ended the turn intending to resume it,
    // and had the task killed at teardown while still reporting success.
    //
    // The failure is ENDING THE TURN on it, not backgrounding as such. An
    // earlier draft said "do not use run_in_background for work whose result
    // you need", which a review pointed out would push workers to run
    // scripts/lib/wait-for-run.sh in the FOREGROUND -- CLAUDE.md's mandated CI
    // wait, and the single most common backgrounded command in the job corpus
    // (59 of the 65 logs carrying a killed-task row). Blocking the whole
    // session on a CI wall-clock wait would burn the budget this preamble
    // exists to protect. Kept short and free of task-specific numbers: it is
    // prepended to EVERY headless prompt, whatever the task.
    + `Background work does not survive the end of your turn: anything still running when you stop is killed, `
    + `so never finish a turn planning to "pick it back up when it completes". Either stay in the turn until it `
    + `finishes, or split it into turn-sized batches and commit after each.\n\n`
    // BRO-7664: 14 of the 23 stopped-short runs in the 14d window ended on the
    // interactive "Keep this tab open" closing (CLAUDE.md's owner-facing
    // template), typically right after pushing land/<name> with the Land run
    // still going. A headless run has no tab and nothing ever resumes it, so
    // that closing scores the run as a failure and drags the success rate
    // under its 80% floor. The preamble never said how a headless run ends.
    + `[HEADLESS ENDING] No tab exists and nothing resumes this session, so never end on "Keep this tab open", `
    + `"THIS SESSION: KEEP OPEN" or any "waiting on" / "still running" closing. If a Land run or CI run you started is `
    + `pending, wait for it in the foreground (scripts/lib/wait-for-run.sh <id>) before your final message. If it truly `
    + `cannot finish inside your budget, make sure ALL work is pushed (land/<name> or main), report --status=in-review with `
    + `what is left, and only then end with "Nothing is running here; keep this tab only if you want to continue <topic>." / `
    + `THIS SESSION: IDLE. Never use that closing with unpushed or uncommitted work. Only a genuine owner decision ends on `
    + `THIS SESSION: CLOSE ME — BLOCKED: <reason>.\n\n`
    // Owner rule 2026-09-24 (fix it, find its cousins, fix the cause):
    // interactive sessions are held to it by finish-line Gate 6, which is
    // headless-exempt, so the record would otherwise be missing from every
    // job's final block (BRO-4134).
    // BRO-7132: the close check (root-cause-close.js) also needs ROOT-CAUSE and
    // RED-THEN-GREEN; PREVENTION alone read as missing on every worker close.
    + `When you fix a defect, look for the same bug elsewhere and fix what causes it, then include in your final `
    + `status block and in the card's close comment, one per line: ROOT-CAUSE: <why the defect was possible> / `
    + `PREVENTION: <path of the test/lint/gate/guard in your diff that now catches this class> ; cousins: <where you `
    + `looked, what you found> / RED-THEN-GREEN: <the guard failed with the fix reverted and passed with it> `
    + `(or NO-ROOT-CAUSE: <reason> for a fix with no possible guard, NO-PREVENTION: <reason> for a feature, docs or revert). `
    // BRO-7138: the close check also wants proof the fix had its effect.
    + `Every fix close also needs EFFECT: <what you measured on real data after landing, before and after, with numbers; `
    + `for a new check, gate or rule, its dry run over real past inputs and hit rate> (or NO-EFFECT-CHECK: <reason>).\n\n`;
}

// BRO-8969: BSC_JOB_TIMEOUT_MIN shortens the wall clock of a job launched from
// a shell that sets it, so the timeout -> automatic continuation path can be
// proven on a real job in minutes instead of 2h. Only the default changes (an
// explicit opts.timeoutMs wins), and bsc-reconcile's continuation runs under
// launchd without it, so the continuation gets the full budget.
function envJobTimeoutMs(env = process.env) {
  const min = Number(env.BSC_JOB_TIMEOUT_MIN);
  return Number.isFinite(min) && min >= 1 ? Math.round(min * 60000) : null;
}

async function runJob(opts) {
  const { taskId, subject = '', prompt, model, isolate = true, timeoutMs = envJobTimeoutMs() || DEFAULT_JOB_TIMEOUT_MS, graceMs, resumeSessionId, killSwitchEnv = 'BSC_RUNNER_DISABLED', isAliveFn } = opts;
  // Each DISPATCHER is governed by its own kill switch at the runner level
  // (BRO-286): bsc-next-path callers keep the default; linear-next.js passes
  // killSwitchEnv:'LINEAR_NEXT_DISABLED'. Without this, the morning-digest
  // plist's BSC_RUNNER_DISABLED=1 (set only to keep the retired Notion-side
  // auto-fix loop off, task #1311) leaks into child spawns and would
  // silently kill the NEW Linear dispatch path too.
  if (process.env[killSwitchEnv] === '1') {
    return { ok: false, jobId: null, stage: 'runner-disabled', sessionId: null, resultText: '', logFile: null, cwd: null, keptWorktree: false };
  }
  if (!taskId || !prompt) throw new Error('runJob requires taskId and prompt');

  const jobId = `${taskId}-${Date.now().toString(36)}`;
  const logFile = path.join(LOG_ROOT, `${jobId}.log`);

  // Disk-pressure preflight (BRO-2319), before any lease/worktree I/O that
  // could fail silently under ENOSPC. freeGB === null (df unavailable/erred)
  // never refuses — same fail-open contract as ensure_disk_floor. Validate
  // the env override: a typo (e.g. a non-numeric or negative value) must not
  // silently disable the guard, and Infinity/NaN must not refuse every
  // dispatch (adversarial review finding) — fall back to the default and say
  // so once, rather than trusting an unparseable value either direction.
  const dispatchFloorGB = parseDispatchFloorGB(process.env.BSC_DISPATCH_DISK_FLOOR_GB);
  let freeGB = freeDiskGB(REPO);
  if (freeGB !== null && shouldRefuseDispatch({ freeGB, floorGB: dispatchFloorGB })) {
    selfHealDiskPressure();
    freeGB = freeDiskGB(REPO);
  }
  if (freeGB !== null && shouldRefuseDispatch({ freeGB, floorGB: dispatchFloorGB })) {
    return deferForDisk(`disk free ${freeGB.toFixed(1)}GB < floor ${dispatchFloorGB}GB after self-heal GC`);
  }

  function deferForDisk(detail, alert = true) {
    console.error(`[bsc-runner] REFUSING dispatch: ${detail}`);
    // ABANDONED, not FAILED: disk pressure is infra, not a defect in this
    // task — JOB_EVENTS.FAILED counts toward a task's dead-attempt strikes
    // (isDeadlikeEvent in dispatch-ledger.js), and a transient fleet-wide
    // disk condition must not permanently park an otherwise-healthy task.
    // Same "task is fine, this attempt just didn't run" semantics as the
    // lease-held case below.
    try { ledger.appendEntry({ event: ledger.JOB_EVENTS.ABANDONED, taskId, jobId, subject, reason: `disk-pressure: ${detail}` }); } catch (e) { console.error(`[bsc-runner] ledger write failed (non-fatal): ${e.message}`); }
    if (alert) routeDiskPressureAlert(detail);
    return { ok: false, jobId, stage: 'disk-pressure', detail, sessionId: null, resultText: '', logFile: null, cwd: null, keptWorktree: false };
  }

  // BRO-8167: memory admission. The kernel's own pressure verdict (never raw
  // free pages, see swap-pressure.js header) must be normal before a new
  // worker is stacked on the machine. ABANDONED, not FAILED, for the same
  // reason as disk-pressure above. Fail-open: no verdict (non-macOS/sysctl
  // error) never refuses. BSC_DISPATCH_MEM_GUARD=0 turns it off.
  const memVerdict = opts.memoryPressureFn ? opts.memoryPressureFn() : currentMemoryVerdict();
  if (shouldRefuseForMemory(memVerdict)) {
    const detail = `kernel memory pressure is ${memVerdict.level} — refusing dispatch for task ${taskId}`;
    console.error(`[bsc-runner] REFUSING dispatch: ${detail}`);
    try { ledger.appendEntry({ event: ledger.JOB_EVENTS.ABANDONED, taskId, jobId, subject, reason: `memory-pressure: ${detail}` }); } catch (e) { console.error(`[bsc-runner] ledger write failed (non-fatal): ${e.message}`); }
    return { ok: false, jobId, stage: 'memory-pressure', sessionId: null, resultText: '', logFile: null, cwd: null, keptWorktree: false };
  }

  // BRO-9331: a fail-open measurement or disabled guard is not evidence of
  // recovery. Only the Mac that raised these alerts can clear them.
  const resolveRecovered = (key) => {
    if (process.platform !== 'darwin') return;
    try { require('./owner-alert-router.js').resolveCondition(key, { reason: 'Mac admission measurement recovered' }); }
    catch (error) { console.error(`[bsc-runner] Could not resolve ${key}: ${error.message}`); }
  };
  if (String(process.env.BSC_DISPATCH_MEM_GUARD || '').trim() !== '0' && memVerdict?.level === 'normal' && memVerdict.critical === false) {
    resolveRecovered('dispatch-memory-pressure');
  }

  // BRO-9199: after a worker died on a login error, prove the login works before
  // spending the next card on it. ABANDONED for the same reason as disk-pressure.
  const login = (opts.loginAdmissionFn || loginOutage.checkLoginAdmission)();
  if (!login.ok) {
    console.error(`[bsc-runner] REFUSING dispatch: ${login.detail}`);
    try { ledger.appendEntry({ event: ledger.JOB_EVENTS.ABANDONED, taskId, jobId, subject, reason: `${loginOutage.LOGIN_REFUSAL_STAGE}: ${login.detail}` }); } catch (e) { console.error(`[bsc-runner] ledger write failed (non-fatal): ${e.message}`); }
    return { ok: false, jobId, stage: loginOutage.LOGIN_REFUSAL_STAGE, detail: login.detail, sessionId: null, resultText: '', logFile: null, cwd: null, keptWorktree: false };
  }

  // Card #1454: acquireLease() (mkdirSync-based) can throw (e.g. LEASE_ROOT
  // unwritable) before ever returning ok/not-ok — without this catch, that
  // exception propagated straight to the caller's own .catch(), which only
  // console.errors. The launch's ledger row would then have no jobId-bearing
  // event at all, forever (same invisibility JOB_EVENTS.ABANDONED exists to
  // close for the lease-held case below).
  // Recorded from the FIRST lease write, before any worktree exists (see
  // jobWorktreePath's own comment) — computeLiveLeaseCwds treats a lease
  // with pid:null as live specifically so this window is protected too.
  const initialCwd = (isolate && !resumeSessionId) ? jobWorktreePath(jobId) : (opts.cwd || REPO);
  let lease;
  try {
    lease = acquireLease(taskId, { jobId, subject, pid: null, cwd: initialCwd }, isAliveFn ? { isAliveFn } : undefined);
  } catch (e) {
    ledger.appendEntry({ event: ledger.JOB_EVENTS.ABANDONED, taskId, jobId, subject, reason: `acquireLease threw: ${String(e.message).slice(0, 200)}` });
    throw e;
  }
  if (!lease.ok) {
    // A DIFFERENT job is already running this task (lease.reason ===
    // 'task already has a live job') — this attempt did no work, but its own
    // `launch` ledger row still needs a terminal event or it sits open
    // forever (card #1454). Not deadlike (see JOB_EVENTS.ABANDONED's own
    // comment): the task itself is fine, just doubly-dispatched.
    ledger.appendEntry({ event: ledger.JOB_EVENTS.ABANDONED, taskId, jobId, subject, reason: `${lease.reason}${lease.holder && lease.holder.jobId ? ` (held by ${lease.holder.jobId})` : ''}` });
    return { ok: false, jobId, stage: 'lease-held', sessionId: null, resultText: '', logFile: null, cwd: null, keptWorktree: false, holder: lease.holder, reason: lease.reason };
  }

  let cwd = opts.cwd || REPO;
  let wtPath = null;
  let releaseStorage = () => {};
  let out = null; // returned object; finally patches keptWorktree onto it
  try {
    // BRO-9649: one web job at a time while the owner is away. Checked with our
    // own lease already claimed, so two simultaneous starts give one winner.
    const ahead = (opts.jobToWaitForFn || jobToWaitFor)(taskId);
    if (ahead) return deferForDisk(`Mac job limit: ${ahead.jobId || ahead.taskId} is already running (scripts/lib/mac-job-limit.js)`, false);
    try {
      releaseStorage = acquireStorage({
        directory: cwd,
        sizeGiB: opts.worktreeMode === 'slim' ? 3 : 4,
        floorGiB: dispatchFloorGB,
      });
    } catch (error) {
      return deferForDisk(error.message, false);
    }
    // Only after the space reservation succeeds: free space just above the floor
    // can still be refused here, and that refusal does not raise the alert again.
    if (dispatchFloorGB > 0 && Number.isFinite(freeGB) && freeGB >= dispatchFloorGB) {
      resolveRecovered('bsc-runner:disk-pressure');
    }
    if (isolate && !resumeSessionId) {
      try {
        wtPath = provisionJobWorktree(jobId, opts.worktreeMode);
        cwd = wtPath;
      } catch (e) {
        // Provisioning failure must leave a ledger trace — an invisible throw
        // here is exactly the F2 class this module exists to kill.
        ledger.appendEntry({ event: ledger.JOB_EVENTS.FAILED, taskId, jobId, stage: 'worktree-error', detail: String(e.message).slice(0, 300) });
        out = { ok: false, jobId, stage: 'worktree-error', sessionId: null, resultText: '', logFile, cwd: null, keptWorktree: false };
        return out;
      }
    } else if (resumeSessionId && opts.cwd) {
      cwd = opts.cwd; // resume is cwd-scoped: caller must pass the original cwd
    }

    // Ledger record BEFORE spawn: a crash between here and the spawn leaves a
    // visible open job for the reconciler, never an invisible failure (F2).
    // resumeOfSession makes retry-chain attribution CAUSAL (dispatch-ledger.
    // followRetryChain matches it against the RETRIED entry's sessionId) — a
    // manual headless job spawned in the gap can never be credited as the resume.
    ledger.appendEntry({ event: ledger.JOB_EVENTS.SPAWNED, taskId, jobId, subject, cwd, logFile, model: model || null, resumed: Boolean(resumeSessionId), resumeOfSession: resumeSessionId || null });

    const usesSparseCheckout = wtPath ? opts.worktreeMode === 'slim' : Boolean(resumeSessionId && opts.cwd && isSlimTree(cwd));
    const sparseNotice = usesSparseCheckout
      ? 'This job uses a sparse checkout that omits bulk images and archives. If your task needs those files, run `git sparse-checkout disable` in this checkout before inspecting, editing, building, or validating them.\n\n'
      : '';
    const res = await runClaudeCli({
      // Budget preamble on every job, resume included: the resumed session
      // has a fresh clock and needs the same commit-early contract.
      prompt: buildBudgetPreamble(timeoutMs) + sparseNotice + prompt,
      cwd, model, resumeSessionId, timeoutMs, graceMs, logFile,
      // BRO-8167: dispatched jobs opt in to the process-tree memory cap.
      memoryCapGB: jobMemCap.capDisabled() ? null : jobMemCap.parseCapGB(process.env.BSC_JOB_MEMORY_CAP_GB),
      // BRO-3442: every bsc-runner spawn IS a headless `claude -p` job, resume
      // included — this is the fix for Gate H's cwd-sniffing heuristic
      // (exit-status-gate.sh: cwd under .claude/worktrees/job-*) missing the
      // resume path and any isolate:false caller, both of which run from
      // opts.cwd/REPO rather than a fresh job-* worktree. Passing it directly
      // makes Gate H's detection independent of cwd entirely for every job
      // this module spawns.
      env: { ESG_HEADLESS: '1' },
      onSpawn: (pid) => {
        updateLease(taskId, { pid, cwd, pidStartedAt: new Date().toISOString() });
        if (process.platform !== 'darwin') return;
        // BRO-9331: a real spawn proves admission recovered. The earlier
        // journal row, retry window and a cloud worker do not prove Mac recovery.
        try {
          require('./owner-alert-router.js').resolveCondition('dispatch-launch-refusals', {
            reason: `Worker spawned after admission: ${jobId}`,
          });
        } catch (error) {
          console.error(`[bsc-runner] Could not resolve launch refusal alert: ${error.message}`);
        }
      },
      // Persisted the moment the stream's first event lands (~1s in), so a
      // later kill — timeout, crash, power loss — leaves a resumable session
      // id on the lease AND lets bsc-reconcile resume instead of restarting.
      onSessionId: (sessionId) => updateLease(taskId, { sessionId }),
    });

    if (res.sessionId) updateLease(taskId, { sessionId: res.sessionId });
    // Ledger truth and the runner's own return value must agree (ship-check
    // catch): a caller reading `out.ok`/`out.stage` alone used to see a
    // plain success even when the ledger recorded BLOCKED/STOPPED_SHORT/
    // STRANDED — this rides the classified outcome on `out` too (see below).
    let headlessOutcome = null;
    let endReason = null; // BRO-6092: why the session ended short, for the card-side fallback report
    // BRO-2741: teardown-killed background tasks ride the terminal ledger rows
    // so a job-done hiding one is auditable. Record-only: see the guard module
    // header for why this must not change the outcome.
    const killedFields = killedTasksLedgerFields(res.killedTasks);
    const failureClass = loginOutage.classifyRunFailure(res); // BRO-9199
    const ranOk = res.ok && !failureClass; // a logged-out CLI can exit 0
    if (ranOk) {
      // BRO-3442: an exit-0 job is not automatically job-done — classify what
      // the session's own final text actually said before trusting it.
      // BRO-4064: prefer the session's own recorded wrapup-block (still
      // canonical THIS SESSION: syntax) over its now-plain-English
      // resultText when one exists — see headless-wrapup-block.js header.
      const classified = classifyHeadlessJobResult({ resultText: res.resultText, sessionId: res.sessionId, cwd });
      if (classified.outcome === 'blocked') {
        headlessOutcome = 'blocked';
        endReason = classified.reason;
        ledger.appendEntry({ event: ledger.JOB_EVENTS.BLOCKED, taskId, jobId, sessionId: res.sessionId, costUSD: res.costUSD, reason: classified.reason, ...killedFields });
      } else if (classified.outcome === 'stopped-short') {
        headlessOutcome = 'stopped-short';
        endReason = classified.reason;
        ledger.appendEntry({ event: ledger.JOB_EVENTS.STOPPED_SHORT, taskId, jobId, sessionId: res.sessionId, costUSD: res.costUSD, reason: classified.reason, ...killedFields });
      } else {
        // 'clean' — a THIS SESSION: CLOSE ME|IDLE with no BLOCKED reason.
        // Still not automatically DONE: reuse the same SHA-ancestry check
        // BRO-3424's report-only watchdog sweep already trusts
        // (headless-unlanded-detection.js's detectJobLanding) to catch a
        // session that declared itself finished but left real, uncommitted-
        // or unmerged work sitting in its own worktree. NEVER run this
        // against the shared REPO checkout itself (headless-unlanded-
        // detection.js's own header: "must never turn into live git ancestry
        // checks against the machine's shared checkout") — only isolate:true
        // fresh worktrees and isolate:false callers that pass their OWN
        // per-job cwd reach this branch with a real, job-specific `cwd`.
        const landing = (cwd && cwd !== REPO) ? detectJobLanding({ cwd }) : { status: 'unknown' };
        if (landing.status === 'unlanded') {
          headlessOutcome = 'stranded';
          ledger.appendEntry({ event: ledger.JOB_EVENTS.STRANDED, taskId, jobId, sessionId: res.sessionId, costUSD: res.costUSD, sha: landing.sha, dirty: landing.dirty === true, ...killedFields });
        } else {
          headlessOutcome = 'done';
          ledger.appendEntry({ event: ledger.JOB_EVENTS.DONE, taskId, jobId, sessionId: res.sessionId, costUSD: res.costUSD, ...killedFields });
        }
      }
    } else {
      // sessionId + cwd + cost ride the FAILED entry (task #1184 S1): the
      // resume path keys off exactly these fields, and the spend breaker
      // stops reading killed sessions as $0 (costEstimated marks the ones
      // computed from streamed usage rather than the CLI's own total).
      // BRO-3053: exitSignal rides the FAILED row too. This projection is an
      // ALLOWLIST, so capturing the signal in claude-cli.js alone left it
      // stranded at the primitive — only direct callers and tests could see
      // it, and the ledger (the thing anyone actually audits after a job dies)
      // still could not distinguish an OS kill from any other abrupt exit.
      // Adversarial review caught that; without this line the whole change is
      // cosmetic for its own use case. `undefined` on a normal failure so the
      // row shape is unchanged for everything except a signalled death.
      // BRO-8167: the watchdog's memory-cap backstop may already have written this
      // job's terminal row; a second one would count as two dead attempts.
      let capRow = null;
      try { capRow = ledger.readEntries().find(e => e.jobId === jobId && e.event === ledger.JOB_EVENTS.FAILED && e.killedBy === 'watchdog-memory-cap') || null; } catch { /* fail open: write the row */ }
      if (capRow) endReason = capRow.reason || null; // BRO-10063: the card note says why, not just "killed by SIGTERM"
      if (!capRow) ledger.appendEntry({
        event: ledger.JOB_EVENTS.FAILED, taskId, jobId, stage: res.stage || 'implementer-error',
        failureClass: failureClass || undefined,
        sessionId: res.sessionId, cwd, model: model || null,
        costUSD: res.costUSD, costEstimated: res.costEstimated || undefined,
        exitSignal: res.exitSignal || undefined,
        // BRO-8167: memory-cap kill rides as fields (stage stays 'error').
        reason: res.memoryCap ? res.memoryCap.reason : undefined,
        memoryCapGB: res.memoryCap ? res.memoryCap.capGB : undefined,
        rssGB: res.memoryCap ? res.memoryCap.rssGB : undefined,
        detail: (res.errorResultText || res.errorDetail || res.resultText || '').slice(0, 300),
      });
    }
    out = { ok: ranOk, jobId, stage: res.stage || (ranOk ? null : 'implementer-error'), failureClass, headlessOutcome, endReason: endReason || (res.ok ? null : (res.errorDetail || '').slice(0, 300) || null), exitSignal: res.exitSignal || null, killedBackgroundTasks: killedFields.killedBackgroundTasks || [], sessionId: res.sessionId, resultText: res.resultText, logFile, cwd, keptWorktree: false };
    return out;
  } finally {
    // finally runs after the return expression is evaluated but before the
    // value is delivered — patching the SAME object keeps the field truthful.
    // A timed-out job keeps its worktree even when clean: resume is
    // cwd-scoped, so tearing it down here would make the recorded sessionId
    // unresumable (Codex plan-review finding — the original resume design
    // "would start in a deleted workspace").
    const timedOutJob = out && out.stage === 'timeout';
    const kept = wtPath ? (timedOutJob || !teardownJobWorktree(wtPath, jobId)) : false;
    if (out) out.keptWorktree = kept;
    try { releaseLease(taskId, jobId); } finally { releaseStorage(); }
  }
}

module.exports = {
  gitSafeJobId, provisionJobWorktree,
  runJob, shouldRefuseForMemory, currentMemoryVerdict, acquireLease, releaseLease, readLease, updateLease, pidLooksLikeClaude, pidStartedNear, leaseLooksLive, PID_NULL_GRACE_MS,
  LEASE_ROOT, LOG_ROOT, REPO, leaseDir, leaseFile,
  DEFAULT_JOB_TIMEOUT_MS, envJobTimeoutMs, buildBudgetPreamble, parseDispatchFloorGB, freeDiskGB, routeDiskPressureAlert,
};
