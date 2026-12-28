#!/usr/bin/env node
// person-hold-ok-file needs-a-human-text: Claude worker/board session tooling, not a data or site pipeline (BRO-9550)
/**
 * bsc-reconcile — the "expected running vs actually running" tick for headless
 * jobs (Autopilot v5 R3, task #459). Runs every 5 min from its OWN launchd job
 * (com.broadwayscore.bsc-reconcile) — deliberately NOT the action-dispatcher
 * tick, whose 35-min card lock would delay orphan detection exactly when jobs
 * are running (plan-review Codex + design findings).
 *
 * What it does, in order:
 *   1. Fold dispatch-ledger job events → open (non-terminal) jobs.
 *   2. For each open job: lease PID alive and still a claude process? If not,
 *      append job-orphaned (PID-liveness with argv match is the PRIMARY signal —
 *      never heartbeat staleness; a busy job is not a dead job).
 *   3. Optional resume-retry of orphans — OFF by default (BSC_RECONCILE_RETRY=1
 *      to enable) and hard-capped at 2/tick, 6/24h. Detection ships a week
 *      before automation: the pre-mortem's spawn-storm scenario dies here.
 *   4. Sweep lease dirs whose task has no open job (crash stragglers).
 *   5. Report: orphans/retries append one line each to the Mac-local morning
 *      digest queue (data/audit/reconcile-report.jsonl, gitignored) — NEVER the
 *      git-tracked alert-ledger (a Mac-local writer there hits last-writer-wins
 *      clobber against CI pushes).
 *
 * Detection quality note: "PID alive" alone is not enough — PIDs recycle — so
 * liveness = kill-style existence AND ps argv contains `claude`
 * (bsc-runner.pidLooksLikeClaude).
 *
 * Task #883 (owner pain 2026-08-03, "so painful when cmux hangs"): the above
 * only ever covered headless (lease-based) jobs. The overwhelming majority of
 * dispatches are cmux TABS, which had no equivalent self-heal — after a cmux
 * freeze/restart a tab's claude process can die silently and nothing
 * notices (task #853 was found dead only by a manual 35-workspace audit).
 * reconcileTaskSessions() below extends this SAME 5-min tick to sweep the
 * shared task list's in_progress tasks, checks each dispatcher-tracked
 * workspace with the session-shaped two-signal liveness check (#578) after
 * waking cmux once first (the #849 lazy-exec-tab fix — a backgrounded app
 * can leave an existing tab's surface dormant the same way it defers a
 * brand-new launch), and re-dispatches dead ones through bsc-next.js's
 * normal --id path — inheriting every existing guard (duplicate-dispatch,
 * dead-attempt limit, the #883 park-guard fix) instead of reimplementing any
 * of them. Deliberately reuses this file's own report()/REPORT_PATH
 * (append-only, gitignored, Mac-local) rather than a second events file.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execFileSync } = require('child_process');
const USAGE = `Usage: node scripts/bsc-reconcile.js [--dry-run]
Marks headless jobs whose process died as orphaned, sweeps stale leases,
re-dispatches in_progress tasks whose cmux tab died, re-dispatches stalled
in_progress tasks whose last job/tab terminated without completing them,
queues digest lines. Retry of orphaned headless jobs requires BSC_RECONCILE_RETRY=1.`;

// --help before ANY side effect (house rule: --help fall-through incidents).
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

const ledger = require('./lib/dispatch-ledger.js');
const cardDrift = require('./lib/dispatch-card-drift.js');
const cmuxws = require('./lib/cmux-workspaces.js');
const { hasAutoDispatchMarker } = require('./lib/prune-closeable.js');
const { setAppFocus, osActivateCmuxApp, makeSeedProcessProbe } = require('./lib/cmux-launch.js');
const reviveSessionLib = require('./lib/revive-session.js');
const bscNext = require('./bsc-next.js');
const { readLease, releaseLease, pidLooksLikeClaude, pidStartedNear, leaseLooksLive, PID_NULL_GRACE_MS, runJob, LEASE_ROOT, REPO } = require('./lib/bsc-runner.js');
const { RECHECK_AFTER_RE } = require('./lib/recheck-stamp.js');
const { summarizeCmuxFailures } = require('./lib/cmux-socket-auth.js');
// BRO-4054: red-main signature cards are dispatched by THIS tick (the most
// frequent Linear-capable loop on the Mac) — see runRedFirstPassBounded().
const redFirst = require('./lib/red-first-dispatch.js');
// BRO-3925 (backlog-drain R4): Linear-'started' zombie sweep. Pure decision
// logic lives in the lib module (CLAUDE.md rule 15); this file only wires
// I/O (Linear fetch, fs/git worktree checks, ledger writes) around it.
const linearZombie = require('./lib/linear-started-zombie-sweep.js');
const { hasLiveLease } = require('./lib/worktree-live-lease-check.js');
const { hasLiveProcessInDir } = require('./lib/gc-worktree-liveness.js');

const REPORT_PATH = path.join(REPO, 'data', 'audit', 'reconcile-report.jsonl');
const DRY = process.argv.includes('--dry-run');
const MAX_RETRIES_PER_TICK = 2;
const MAX_RETRIES_PER_DAY = 6;
const GRACE_MS = PID_NULL_GRACE_MS; // startup window before pid:null counts as dead (shared with leaseLooksLive)
// Same per-tick throttle shape as MAX_RETRIES_PER_TICK above (task #883,
// ship-check catch): a first-ever run against a backlog with several
// genuinely-dead sessions would otherwise re-dispatch all of them in one
// tick — the owner's own soft cap is "more than ~3 auto-dispatches in one
// session, pause and confirm." Spreading a burst over several 5-min ticks
// costs nothing (these are corpses, not urgent), and keeps the reconciler
// itself from being the thing that manufactures a dispatch storm.
const MAX_REDISPATCH_PER_TICK = 2;
// Bounds the child bsc-next --id call (task #883, ship-check catch): the
// cmux hang this whole feature exists to route around is exactly the
// condition that can also wedge the `cmux` CLI calls bsc-next itself makes
// on the launch path. Without a cap here, one hung dispatch attempt blocks
// this entire 5-min launchd tick indefinitely — including the headless-job
// orphan detection above it in main() — silently disabling the self-heal.
// 10 min gives clear headroom above bsc-next's own documented worst-case
// synchronous wait (verifyTimeoutSec 90s + slowBootCapSec 360s +
// lateAdoptSec 60s ≈ 8.5 min — see cmux-launch.js's launchCmux() call).
const DISPATCH_TIMEOUT_MS = 10 * 60 * 1000;
// Task #985: same per-tick throttle shape as MAX_REDISPATCH_PER_TICK — a
// revive respawns a live pane in place (not a fresh dispatch), but capping it
// keeps a first-ever run against several flagless tabs from hammering cmux
// (and the owner's screen, if any of them wake it) in one tick.
const MAX_REVIVE_PER_TICK = 3;
// BRO-4054: hard bound on the red-first pass so a slow Linear/API call can
// never eat this tick's 300s StartInterval (launchd skips overlapping runs).
const RED_FIRST_TIMEOUT_MS = 90 * 1000;

// Every cmux failure this tick, collected so main() can escalate ONCE at the
// end rather than paging per sweep (BRO-2959). Routing through report() means
// all three sweep sites are covered by construction — including any added
// later — instead of each remembering to escalate for itself.
//
// Named explicitly rather than matched by an '-error' suffix. The suffix was
// safe only while an unclassifiable failure stayed quiet; once 'unknown'
// became page-worthy, ANY future '-error' kind whose detail did not match the
// cmux taxonomy would have paged as a cmux socket incident. A comment
// asserting the old safety property survived the change that falsified it,
// which is precisely how a stale invariant becomes a bug — so the set is now
// the thing enforced, not the prose.
const CMUX_SWEEP_ERROR_KINDS = new Set([
  'task-sweep-error', 'flagless-sweep-error', 'untracked-sweep-error',
]);
const cmuxFailuresThisTick = [];

function report(line) {
  const entry = { ts: new Date().toISOString(), ...line };
  console.log(`[bsc-reconcile] ${entry.kind}: ${entry.detail}`);
  if (CMUX_SWEEP_ERROR_KINDS.has(entry.kind) && entry.detail) {
    cmuxFailuresThisTick.push(entry.detail);
  }
  if (DRY) return;
  try {
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.appendFileSync(REPORT_PATH, JSON.stringify(entry) + '\n');
  } catch (e) { console.error(`[bsc-reconcile] report write failed: ${e.message}`); }
}

function retriesInLast24h(entries) {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  return entries.filter(e => e.event === ledger.JOB_EVENTS.RETRIED && Date.parse(e.ts) > cutoff).length;
}

// ── Continue ended headless jobs (task #1184 S1, BRO-8969) ─────────────────
// Which jobs to continue is decided in scripts/lib/job-continuation.js (pure,
// tests/unit/job-continuation.test.mjs). This tick does the I/O: disk check,
// card-closed check, the job-retried row, the detached resume, report rows.
// Before BRO-8969 only timeouts were resumed, a resume refused for low disk
// was never retried, and every skip was silent; 31 stranded, 11 failed and 13
// timed-out jobs in two weeks were left for the owner to discover.
const jobContinuation = require('./lib/job-continuation.js');
const { freeJobSlots } = require('./lib/mac-job-limit.js');
const { saveUnlandedWork, jobsToSave } = require('./lib/unlanded-backup.js');
const { MARKER: HEADLESS_END_MARKER } = require('./lib/headless-end-report.js');
const CONTINUATION_NOTES_PATH = path.join(REPO, 'data', 'audit', 'job-continuation-notes.json');
const CONTINUATION_NOTE_EVERY_MS = 6 * 3600 * 1000;

// Same two admission checks runJob applies (bsc-runner.js disk floor, then the
// machine-wide storage budget), so a continuation is only handed out when the
// resume child would actually be admitted. Refused here = no job-retried row,
// so nothing is used up and the next tick tries again.
const { checkLoginAdmission } = require('./lib/login-outage.js');
function diskAdmitsContinuation() {
  const runner = require('./lib/bsc-runner.js');
  const { shouldRefuseDispatch } = require('./lib/worktree-gc-reclaim.js');
  const floorGB = runner.parseDispatchFloorGB(process.env.BSC_DISPATCH_DISK_FLOOR_GB);
  const freeGB = runner.freeDiskGB(REPO);
  if (freeGB !== null && shouldRefuseDispatch({ freeGB, floorGB })) return { ok: false, detail: `disk free ${freeGB.toFixed(1)}GB < floor ${floorGB}GB` };
  try {
    const release = require('./lib/mac-storage-budget.js').acquireStorage({ directory: REPO, sizeGiB: 4, floorGiB: floorGB });
    release();
  } catch (e) { return { ok: false, detail: String(e.message).split('\n')[0] }; }
  return { ok: true };
}

// A stranded job's branch is on origin/main under rebased shas, and its
// worktree (if still there) holds no meaningful uncommitted change.
function strandedBranchLanded(job) {
  const hud = require('./lib/headless-unlanded-detection.js');
  const retired = hud.retiredJobBranchCheckout(job.cwd);
  if (!retired) return false;
  try {
    if (fs.existsSync(job.cwd)) {
      const porcelain = spawnSync('git', ['-C', job.cwd, 'status', '--porcelain'], { encoding: 'utf8', timeout: 20000 });
      if (porcelain.status !== 0 || hud.hasMeaningfulDirt(porcelain.stdout)) return false;
    }
    return hud.branchLandedDespiteRebase({ repo: retired.repo, branch: retired.branch, tips: hud.recentLandingTips(retired.repo) }).landed;
  } catch { return false; }
}

function workspaceRecoverable(job) {
  return fs.existsSync(job.cwd) || !!require('./lib/headless-unlanded-detection.js').retiredJobBranchCheckout(job.cwd);
}

// Linear card closed (Done/Canceled/Duplicate)? null = could not tell; the
// caller then skips (never continue a card whose state is unknown).
async function linearCardClosed(taskId) {
  const m = /^linear:(BRO-\d+)$/.exec(String(taskId));
  if (!m) return false; // local task ids have no Linear card
  try {
    const { graphql } = require('./lib/linear-client.js');
    const { issue } = await graphql('query($id:String!){issue(id:$id){state{type}}}', { id: m[1] }, { timeoutMs: 10000, maxAttempts: 1 });
    const type = issue && issue.state && issue.state.type;
    return ['completed', 'canceled', 'duplicate'].includes(type);
  } catch { return null; }
}

// true only when the comment was posted (the caller marks it sent only then).
async function postCardComment(taskId, body) {
  const m = /^linear:(BRO-\d+)$/.exec(String(taskId));
  if (!m) return false;
  try {
    const c = require('./lib/linear-client.js');
    const issue = await c.getIssue(m[1]);
    if (!issue || !issue.id) return false;
    await c.createComment(issue.id, body);
    return true;
  } catch (e) { console.error(`[bsc-reconcile] card comment failed for ${taskId}: ${e.message}`); return false; }
}

function readNotes(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } }
function writeNotes(p, notes) {
  try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(notes)); } catch (e) { console.error(`[bsc-reconcile] notes write failed: ${e.message}`); }
}

/**
 * BRO-7464: push the commits of one ended job that never landed, and name the branch on its card. One job per
 * tick, retried hourly, so a slow or missing network cannot hold the sweep.
 */
async function saveEndedWork({ deps = {}, nowMs = Date.now() } = {}) {
  const {
    readEntriesFn = ledger.readEntries, saveWorkFn = saveUnlandedWork, commentFn = postCardComment, cardClosedFn = linearCardClosed,
    readLeaseFn = readLease, leaseLiveFn = leaseLooksLive, notesPath = CONTINUATION_NOTES_PATH,
  } = deps;
  const notes = readNotes(notesPath);
  for (const job of jobsToSave([...ledger.foldJobs(readEntriesFn()).values()], notes, nowMs)) {
    if (leaseLiveFn(readLeaseFn(job.taskId))) continue; // resumed: its next ending is handled
    const key = `${job.jobId}|save-work`;
    const r = saveWorkFn(job.cwd);
    let done = r.saved || !r.note; // saved, or nothing to save
    if (r.saved && !r.already && await cardClosedFn(job.taskId) === false) {
      done = await commentFn(job.taskId, `${HEADLESS_END_MARKER} (work saved later).\nJob: ${job.jobId}\n${r.note}`) !== false;
    }
    notes[key] = done ? 'done' : nowMs;
    writeNotes(notesPath, notes);
    if (r.note) return { jobId: job.jobId, ...r };
  }
  return null;
}

/**
 * One pass: plan, then act on each decision. Deps injectable for tests.
 * Draws from the SAME 24h retry budget as the orphan path in main().
 */
async function continueEndedJobs({ deps = {}, nowMs = Date.now() } = {}) {
  const {
    readEntriesFn = ledger.readEntries,
    appendEntryFn = (e) => ledger.appendEntry(e),
    spawnResumeFn = spawnDetachedResume,
    reportFn = report,
    diskAdmitsFn = diskAdmitsContinuation,
    loginAdmitsFn = checkLoginAdmission,
    freeJobSlotsFn = freeJobSlots,
    cardClosedFn = linearCardClosed,
    commentFn = postCardComment,
    readLeaseFn = readLease,
    leaseLiveFn = leaseLooksLive,
    isBranchLandedFn = strandedBranchLanded,
    isWorkspaceRecoverableFn = workspaceRecoverable,
    notesPath = CONTINUATION_NOTES_PATH,
  } = deps;
  const entries = readEntriesFn();
  const decisions = jobContinuation.planContinuations(entries, {
    nowMs, isBranchLanded: isBranchLandedFn, isWorkspaceRecoverable: isWorkspaceRecoverableFn,
  });
  const notes = readNotes(notesPath);
  // Each (job, outcome) is reported at most once per 6h; the card note for a
  // job the runner gives up on goes out once, ever.
  const noteOnce = (key, everyMs, fn) => {
    const last = notes[key] || 0;
    if (everyMs === Infinity ? last : nowMs - last < everyMs) return false;
    notes[key] = nowMs; fn(); return true;
  };
  let budget = Math.min(MAX_RETRIES_PER_TICK, MAX_RETRIES_PER_DAY - retriesInLast24h(entries));
  let disk = null;
  let login = null;
  let jobSlots = freeJobSlotsFn(); // BRO-9649: Mac-wide job limit
  const acted = [];
  for (const d of decisions) {
    const say = (kind, detail) => noteOnce(`${d.jobId}|${kind}`, CONTINUATION_NOTE_EVERY_MS,
      () => reportFn({ kind, taskId: d.taskId, jobId: d.jobId, detail }));
    if (d.action === 'pending') continue;
    if (d.action !== 'continue') {
      say(`continuation-${d.action}`, `${d.kind} job for task #${d.taskId} not continued: ${d.reason}`);
      const noteKey = `${d.jobId}|card-note`;
      if (d.action !== 'landed' && !notes[noteKey] && await cardClosedFn(d.taskId) === false) {
        const body = `Headless job ${d.jobId} ended ${d.kind} and the runner will not continue it: ${d.reason}. `
          + `Worktree: ${d.cwd || 'none'}. Session: ${d.sessionId || 'none'}. Check the branch for unlanded work before redoing it. (BRO-8969)`;
        if (await commentFn(d.taskId, body) !== false) notes[noteKey] = nowMs;
      }
      acted.push(d);
      continue;
    }
    if (budget <= 0) { say('continuation-deferred-budget', `retry budget used (tick ${MAX_RETRIES_PER_TICK}, day ${MAX_RETRIES_PER_DAY}); ${d.kind} job for task #${d.taskId} waits`); continue; }
    const lease = readLeaseFn(d.taskId);
    if (leaseLiveFn(lease)) { say('continuation-deferred-lease', `task #${d.taskId} has a live lease (${(lease && lease.jobId) || 'unknown job'}); continuing later`); continue; }
    const closed = await cardClosedFn(d.taskId);
    if (closed === true) { say('continuation-skipped-closed', `card for task #${d.taskId} is closed; ${d.kind} job not continued`); continue; }
    if (closed === null) { say('continuation-deferred-linear', `could not read the card for task #${d.taskId}; continuing later`); continue; }
    if (jobSlots <= 0) { say('continuation-deferred-slot', `Mac job limit reached; ${d.kind} job for task #${d.taskId} waits for the running job to end`); continue; }
    if (!disk) disk = diskAdmitsFn();
    if (!disk.ok) { say('continuation-deferred-disk', `${disk.detail}; ${d.kind} job for task #${d.taskId} waits for disk to free`); continue; }
    // BRO-9199: checked before job-retried is written, so a login outage uses up no continuation.
    if (!login) login = loginAdmitsFn();
    if (!login.ok) { say('continuation-deferred-login', `${login.detail}; ${d.kind} job for task #${d.taskId} waits for the login`); continue; }
    budget--;
    jobSlots--;
    // job-retried BEFORE spawn (terminal for the old jobId): a concurrent sweep
    // between the append and the spawn must see the old job as handed out. If
    // the child is then refused, job-continuation re-arms it after START_GRACE_MS.
    appendEntryFn({ event: ledger.JOB_EVENTS.RETRIED, taskId: d.taskId, jobId: d.jobId, sessionId: d.sessionId, kind: d.kind });
    let logPath;
    try { logPath = spawnResumeFn(d); } catch (e) {
      // The RETRIED row stays; the planner re-arms it after the start grace.
      reportFn({ kind: 'continuation-spawn-error', taskId: d.taskId, jobId: d.jobId, detail: `spawn failed: ${e.message}` });
      continue;
    }
    reportFn({ kind: `${d.kind}-resume`, taskId: d.taskId, jobId: d.jobId, detail: `continuing ${d.kind} session ${d.sessionId} for task #${d.taskId} in ${d.cwd} (${d.reason}; detached; log: ${logPath})` });
    acted.push(d);
  }
  writeNotes(notesPath, notes);
  return { decisions, acted };
}

// Detached on purpose — a resume runs on the full job budget (2h), and this
// tick fires every 5 min under launchd, which skips overlapping runs: an
// inline await here would silently disable orphan detection for the duration
// (same reasoning as digest-autofix.js's dispatchDetached). The resume child
// re-acquires the task lease itself (runJob), so a duplicate spawn against a
// task whose resume is already running is refused at the lease, not here.
function spawnDetachedResume(job) {
  const { LOG_ROOT } = require('./lib/bsc-runner.js');
  const logPath = path.join(LOG_ROOT, `resume-${job.taskId}-${Date.now()}.log`);
  const logFd = fs.openSync(logPath, 'a');
  const args = [path.join(REPO, 'scripts', 'resume-headless-job.js'),
    '--task', String(job.taskId), '--session', String(job.sessionId), '--cwd', String(job.cwd),
    '--kind', String(job.kind || 'timeout')];
  if (job.model) args.push('--model', String(job.model));
  const child = require('child_process').spawn('node', args,
    { cwd: REPO, detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  fs.closeSync(logFd);
  return logPath;
}

function sleepMs(ms) { spawnSync('sleep', [String(ms / 1000)]); }

// Pure argv builder for the redispatch child process (extracted so the
// --force requirement — see the header comment on dispatchFn's default
// below — is directly testable without invoking a real spawnSync).
function redispatchArgv(taskId) {
  return [path.join(REPO, 'scripts', 'bsc-next.js'), '--id', String(taskId), '--force'];
}

// Stalled-task redispatch deliberately does NOT carry --force: unlike the
// dead-tab case above there is no live-looking workspace for the
// duplicate-dispatch guard to false-match on (the whole trigger is that the
// ledger shows nothing open), so every bsc-next guard — parked, dead-attempt,
// duplicate — should stay armed and be the honest reason a redispatch is
// refused.
function stallRedispatchArgv(taskId) {
  return [path.join(REPO, 'scripts', 'bsc-next.js'), '--id', String(taskId)];
}

// ── In-progress task session reconciler (task #883) ────────────────────────
// See the file header comment for the "why". Deps are injectable so this is
// unit-testable without a live cmux socket or task-list directory, matching
// bsc-prune.js's mainLocked/sweepVanished pattern.
function reconcileTaskSessions({ dryRun = false, deps = {} } = {}) {
  const {
    loadTasksFn = bscNext.loadTasks,
    tasksDir = bscNext.TASKS_DIR,
    listWorkspacesFn = cmuxws.listWorkspaces,
    isDoneTitleFn = cmuxws.isDoneTitle,
    claudeAliveInFn = cmuxws.claudeAliveIn,
    surfaceAliveInFn = cmuxws.terminalSurfaceAliveIn,
    // BRO-2575 test seam — the OS-process third signal. Same default and same
    // lazy `ps` sampling as bsc-prune's.
    makeWrapperAliveProbe: makeWrapperAliveProbeFn = makeSeedProcessProbe,
    readLedgerEntriesFn = ledger.readEntries,
    wakeFn = () => { osActivateCmuxApp(); return setAppFocus('active'); },
    clearWakeFn = () => setAppFocus('clear'),
    sleepFn = sleepMs,
    // --force is REQUIRED here, not a shortcut (self-review catch,
    // 2026-08-03): bsc-next's duplicate-dispatch guard (findLiveWorkspaceForTask)
    // matches on listing+title only, never liveness — the dead-but-still-open
    // tab this function just confirmed dead via TWO independent checkLiveness
    // calls (initial + post-wake) is exactly what that guard would otherwise
    // match and refuse as "a live workspace already matches task #N," even
    // though it is not live. Without --force, every redispatch attempt for
    // the literal scenario this reconciler exists for (#853: tab open,
    // claude dead inside) would be refused forever and nothing would heal.
    // Safe to force specifically because this function has ALREADY done more
    // verification than a human running --force blind, and already re-checks
    // everything else --force would otherwise skip at the call site: the
    // dead-attempt-limit (checked just below, mirroring deadDispatchGuard)
    // and parkedGuard/completedLaunchGuard (moot — this function never acts
    // on a missing ref or a non-in_progress task in the first place).
    dispatchFn = (taskId) => spawnSync('node', redispatchArgv(taskId), { encoding: 'utf8', cwd: REPO, timeout: DISPATCH_TIMEOUT_MS }),
    reportFn = report,
  } = deps;

  const tasks = loadTasksFn(tasksDir).filter(t => t.status === 'in_progress');
  if (!tasks.length) return { checked: 0, dead: [], redispatched: [] };

  const entries = readLedgerEntriesFn();
  // Latest workspace-shaped, non-terminal launch per task — what the ledger
  // currently believes is a live cmux session. Tasks with no such launch
  // were never dispatcher-managed (an interactively-opened session, or a
  // task claimed by hand) — nothing here to reconcile them against.
  const openLaunches = ledger.openTaskWorkspaceLaunches(entries);

  let workspaces;
  try { workspaces = listWorkspacesFn(); } catch (e) {
    reportFn({ kind: 'task-sweep-error', taskId: 'sweep', detail: `cmux listing failed: ${e.message}` });
    return { checked: tasks.length, dead: [], redispatched: [], error: e.message };
  }
  let byRef = new Map(workspaces.map(w => [w.ref, w]));

  const candidates = [];
  for (const task of tasks) {
    const launch = openLaunches.get(String(task.id));
    if (!launch) continue;
    const ws = byRef.get(launch.workspaceRef);
    // A ref MISSING from the listing (ship-check P1 fix, 2026-08-03) is
    // deliberately NOT this reconciler's call — it is ambiguous between a
    // cmux-restart renumber and the owner closing the tab, and bsc-prune's
    // sweepVanished() ALREADY owns that exact disambiguation (title-match
    // remap, then a bounded restart-hold before parking). Racing ahead of
    // it here — which an earlier version of this function did — could
    // re-dispatch a task the owner just closed, before bsc-prune's
    // 'vanished'/park write ever lands to make bsc-next's parkedGuard
    // refuse it: the exact regression #578's park guard exists to prevent.
    // Only act when the workspace IS still listed but its claude process is
    // confirmed gone — that is the literal "in_progress task with a dead
    // session" this card names (the #853 "found dead manually" shape).
    if (!ws) continue;
    if (isDoneTitleFn(ws.title)) continue; // finished — bsc-prune closes it
    if (!cmuxws.checkLiveness(ws.ref, claudeAliveInFn, surfaceAliveInFn).dead) continue;
    candidates.push({ task, launch });
  }
  if (!candidates.length) return { checked: tasks.length, dead: [], redispatched: [] };

  // BRO-2575: checkLiveness's two signals are both cmux reads over one socket,
  // so a daemon blackout reports the whole fleet dead — and THIS reconciler
  // responds by re-dispatching with --force, which is a duplicate worker on
  // live work, not just a bogus ledger row. The wake+recheck below only asks
  // cmux again, so it cannot see through a blackout either. Drop any candidate
  // whose launch wrapper is still in the OS process table — the one signal not
  // read through cmux. Same fail directions as bsc-prune: no marker (a launch
  // predating this field) or an unbuildable probe leaves the verdict exactly as
  // it was. See dispatch-ledger.deadBreadcrumbs' header for the mechanism.
  let isWrapperAlive = null;
  try { isWrapperAlive = makeWrapperAliveProbeFn(); }
  // Its own kind, NOT task-sweep-error: this is an OS process-table probe, not
  // a cmux socket call, and task-sweep-error is in CMUX_SWEEP_ERROR_KINDS — so
  // filing it there fed a non-cmux failure to the cmux classifier, where it
  // read as 'unknown' and escalated "cmux is unreachable" while cmux was
  // perfectly healthy (review finding).
  catch (e) { reportFn({ kind: 'wrapper-probe-error', taskId: 'sweep', detail: `wrapper-process probe unavailable (${e.message}) — cmux-only liveness this tick` }); }
  const confirmedDead = candidates.filter(({ task, launch }) => {
    if (!ledger.wrapperVouchesAlive(launch, isWrapperAlive)) return true;
    reportFn({
      kind: 'task-session-wrapper-alive', taskId: task.id,
      detail: `cmux reported ${launch.workspaceRef} dead but its launch wrapper ${launch.marker} is still running — NOT re-dispatching in_progress task #${task.id} "${task.subject}"`,
    });
    return false;
  });
  if (!confirmedDead.length) return { checked: tasks.length, dead: [], redispatched: [] };

  // Wake cmux once before trusting a "dead" verdict (#849 lazy-exec fix): a
  // backgrounded app can leave an EXISTING tab's surface dormant the same
  // way it defers a brand-new launch's typed command. Re-list and re-check
  // after a short nudge before concluding the session is actually gone.
  wakeFn();
  sleepFn(3000);
  try { workspaces = listWorkspacesFn(); byRef = new Map(workspaces.map(w => [w.ref, w])); }
  catch { /* keep the pre-wake snapshot — a failed re-list must not block the sweep */ }
  clearWakeFn();

  const dead = confirmedDead.filter(({ launch }) => {
    const ws = byRef.get(launch.workspaceRef);
    if (!ws) return false; // vanished between the two listings — bsc-prune's call now, not ours
    return cmuxws.checkLiveness(ws.ref, claudeAliveInFn, surfaceAliveInFn).dead;
  });

  const redispatched = [];
  let dispatchBudget = MAX_REDISPATCH_PER_TICK;
  for (const { task, launch } of dead) {
    reportFn({ kind: 'task-session-dead', taskId: task.id, detail: `in_progress task #${task.id} "${task.subject}" — dispatched workspace ${launch.workspaceRef} has no live claude process` });
    if (dryRun) continue;
    // Refuse to keep re-shelling a task bsc-next has already given up on
    // (ship-check P2 fix): once DEAD_ATTEMPT_LIMIT deaths are recorded,
    // EVERY future bsc-next --id call for it fails the same way forever —
    // without this check the reconciler would hammer it every 5 minutes,
    // stealing cmux focus (wakeFn) and spamming the digest for no gain. It
    // genuinely needs a human (or --force) now; surface that once per tick,
    // not retry it.
    {
      // Card #1233: count only SUBSTANTIVE deaths toward the recurrence cap
      // — a task whose only failures are cmux's terminal surface never
      // rendering isn't the thing that needs investigating.
      const cap = ledger.dispatchCapDecision(task.id, entries);
      if (cap.blocked) {
        const detail = cap.reason === 'infra'
          ? `#${task.id}'s cmux launch has failed to start ${cap.infra.length}x in a row (cmux itself looks wedged) — needs investigation or --force, not another automatic retry`
          : `#${task.id} has already died ${cap.substantive.length}x — needs investigation or --force, not another automatic retry`;
        reportFn({ kind: 'task-redispatch-blocked', taskId: task.id, detail });
        continue;
      }
    }
    if (dispatchBudget <= 0) {
      reportFn({ kind: 'task-redispatch-throttled', taskId: task.id, detail: `#${task.id} deferred — this tick's redispatch budget (${MAX_REDISPATCH_PER_TICK}) is spent; will retry next tick` });
      continue;
    }
    dispatchBudget--;
    let r;
    try { r = dispatchFn(task.id); } catch (e) { r = { status: 1, stderr: e.message }; }
    const ok = r.status === 0;
    reportFn({
      kind: ok ? 'task-redispatched' : 'task-redispatch-refused',
      taskId: task.id,
      detail: ok
        ? `re-dispatched #${task.id} via bsc-next --id`
        : `bsc-next refused #${task.id}: ${String(r.stderr || r.stdout || 'unknown error').trim().split('\n').slice(-1)[0]}`,
    });
    if (ok) redispatched.push(task.id);
  }

  return { checked: tasks.length, dead: dead.map(d => d.task.id), redispatched };
}

// ── Stalled-task sweep (owner mandate 2026-08-03: "close the loop") ────────
// The 2026-08-03 digest claimed four issues were "being fixed by a session
// right now" (#733/#807/#808/#935); in reality every one had been dispatched
// as a headless job that TERMINATED hours earlier (job-failed for two,
// job-done without the task ever being completed for the other two) while the
// task sat in_progress. That state was invisible to both sweeps above: the
// orphan sweep only watches OPEN jobs, and reconcileTaskSessions only watches
// open WORKSPACE launches. This sweep owns the leftover shape: an in_progress
// task whose ledger holds SOME dispatch history but nothing open — no live
// tab, no live job. It redispatches once per stall through bsc-next's normal
// guarded path (no --force — see stallRedispatchArgv), and stamps a
// stall-sweep marker either way so a refused/parked task is surfaced once,
// not re-attempted every 5-minute tick. Tasks with NO ledger history at all
// are skipped on purpose — same rationale as reconcileTaskSessions: a
// hand-claimed interactive session is invisible to us and not ours to declare
// dead.
const STALL_EVENT = 'stall-sweep-attempted';
const STALL_COOLDOWN_MS = 30 * 60 * 1000; // let a just-finished session's task-status writes land first
// Codex pre-ship catch: deadAttemptsForTask counts only failures/orphans, so a
// job that keeps ending job-DONE without ever completing its task would re-arm
// the sweep every cooldown — one task could burn ~48 sessions/day forever.
// Total stall redispatches per task are therefore capped by counting the
// task's own stall markers: past the cap it gets ONE task-stall-exhausted
// report per re-arm (which lands in the digest's stuck bucket) and no more
// sessions until a human intervenes.
const MAX_STALL_ATTEMPTS_PER_TASK = 2;

function reconcileStalledTasks({ dryRun = false, deps = {} } = {}) {
  const {
    loadTasksFn = bscNext.loadTasks,
    tasksDir = bscNext.TASKS_DIR,
    readLedgerEntriesFn = ledger.readEntries,
    appendLedgerFn = ledger.appendEntry,
    dispatchFn = (taskId) => spawnSync('node', stallRedispatchArgv(taskId), { encoding: 'utf8', cwd: REPO, timeout: DISPATCH_TIMEOUT_MS }),
    reportFn = report,
    nowFn = Date.now,
  } = deps;

  const tasks = loadTasksFn(tasksDir).filter(t => t.status === 'in_progress');
  if (!tasks.length) return { checked: 0, stalled: [], redispatched: [] };

  const entries = readLedgerEntriesFn();
  const openLaunches = ledger.openTaskWorkspaceLaunches(entries);
  const openJobTasks = new Set(ledger.openJobs(entries).map(j => String(j.taskId)));

  const stalled = [];
  const redispatched = [];
  let dispatchBudget = MAX_REDISPATCH_PER_TICK;

  for (const task of tasks) {
    const id = String(task.id);
    if (openLaunches.has(id) || openJobTasks.has(id)) continue; // something is (believed) live — other sweeps own it
    const taskEntries = entries.filter(e => String(e.taskId) === id);
    if (!taskEntries.length) continue; // never dispatcher-managed — invisible on purpose

    const tsOf = (e) => Date.parse(e.ts || '') || 0;
    const lastActivity = Math.max(...taskEntries.filter(e => e.event !== STALL_EVENT).map(tsOf));
    if (!lastActivity || nowFn() - lastActivity < STALL_COOLDOWN_MS) continue; // still settling
    const markers = taskEntries.filter(e => e.event === STALL_EVENT);
    const lastMarker = Math.max(0, ...markers.map(tsOf));
    if (lastMarker >= lastActivity) continue; // this stall already attempted/surfaced — new activity re-arms

    // Classify how the last dispatch ended, purely for the report line.
    const jobs = [...ledger.foldJobs(taskEntries).values()].sort((a, b) => tsOf(a) - tsOf(b));
    const lastJob = jobs[jobs.length - 1];
    const how = lastJob
      ? (lastJob.event === ledger.JOB_EVENTS.DONE ? 'last job reported done but the task was never completed' : `last job ended ${lastJob.event}`)
      : 'last workspace launch is terminal';

    stalled.push(id);
    reportFn({ kind: 'task-stalled', taskId: id, detail: `in_progress task #${id} "${task.subject}" has no live session or job (${how}) — nothing is actually working on it` });
    if (dryRun) continue;

    if (markers.length >= MAX_STALL_ATTEMPTS_PER_TASK) {
      appendLedgerFn({ event: STALL_EVENT, taskId: id });
      reportFn({ kind: 'task-stall-exhausted', taskId: id, detail: `#${id} has already been stall-redispatched ${markers.length}x and is stalled AGAIN — a session keeps ending without completing it; needs a human look, no further automatic sessions` });
      continue;
    }
    {
      // Card #1233: same substantive-only cap as the redispatch guard above.
      const cap = ledger.dispatchCapDecision(id, entries);
      if (cap.blocked) {
        // Marker stamped: this verdict is stable, so surface it once per
        // stall, not every 5-minute tick.
        appendLedgerFn({ event: STALL_EVENT, taskId: id });
        const detail = cap.reason === 'infra'
          ? `#${id}'s cmux launch has failed to start ${cap.infra.length}x in a row (cmux itself looks wedged) — needs a human look, not another automatic retry`
          : `#${id} already died ${cap.substantive.length}+ times — needs a human look, not another automatic retry`;
        reportFn({ kind: 'task-stall-blocked', taskId: id, detail });
        continue;
      }
    }
    if (dispatchBudget <= 0) {
      // NO marker on throttle: the budget is per-tick, so the next tick must
      // pick this task up again — a backlog drains at MAX_REDISPATCH_PER_TICK
      // per tick instead of stalling forever behind a spent budget.
      reportFn({ kind: 'task-stall-throttled', taskId: id, detail: `#${id} deferred — this tick's stall budget (${MAX_REDISPATCH_PER_TICK}) is spent` });
      continue;
    }
    // Marker stamped before the attempt: whether bsc-next accepts or refuses
    // (parked card, card-gate rejection), the outcome is recorded once and the
    // report line is the surface — a refusal must not re-fire every tick.
    appendLedgerFn({ event: STALL_EVENT, taskId: id });
    dispatchBudget--;
    let r;
    try { r = dispatchFn(id); } catch (e) { r = { status: 1, stderr: e.message }; }
    const ok = r && r.status === 0;
    reportFn({
      kind: ok ? 'task-stall-redispatched' : 'task-stall-refused',
      taskId: id,
      detail: ok
        ? `re-dispatched stalled #${id} via bsc-next --id`
        : `bsc-next refused stalled #${id}: ${String((r && (r.stderr || r.stdout)) || 'unknown error').trim().split('\n').slice(-1)[0]}`,
    });
    if (ok) redispatched.push(id);
  }

  return { checked: tasks.length, stalled, redispatched };
}

// ── Untracked in_progress zombie sweep (task #1184 S2) ──────────────────────
// reconcileStalledTasks above deliberately skips in_progress tasks with NO
// ledger history ("a hand-claimed interactive session is invisible to us and
// not ours to declare dead"). That left a permanent blind spot the health
// check reports daily as "Stuck work: orphaned in-progress cards" (72 on
// 2026-08-09): a card claimed by an interactive session whose tab is long
// gone stays in_progress forever — and digest-autofix's planAutofix reads
// its health row as "being fixed right now" and never dispatches a fix.
// This sweep owns exactly that complementary shape. It does NOT dispatch:
// it flips the task back to pending (every bsc-next guard still decides
// dispatchability later), corrects the mirrored Notion card, and leaves a
// note the next owner/session sees. Guards, in order, are in the loop below.
const UNTRACKED_SWEEP_STATE_PATH = path.join(REPO, 'data', 'audit', 'untracked-sweep-state.json');
const UNTRACKED_SWEEP_INTERVAL_MS = 6 * 3600 * 1000;   // Notion fetches cost quota — no need for 5-min cadence on 48h-stale cards
const UNTRACKED_IDLE_MS = 48 * 3600 * 1000;            // same bar as the health check's "orphaned in-progress" row
const MAX_UNTRACKED_FLIPS_PER_SWEEP = 10;              // 72-at-once reads as a board wipe (plan-review user-impact finding)
const UNTRACKED_MARKER = '[zombie-sweep ';
// Distinct from UNTRACKED_MARKER (task #1272, ship-check Codex finding): the
// outcome-park branch below never flips local status, so without its own
// idempotency stamp the sweep would re-fetch, re-park, and re-report the
// SAME card every idle window forever — an ever-growing Outcome history and
// a recurring digest nag, not a one-time correction.
const OUTCOME_PARK_MARKER = '[outcome-park ';

// Ship-check finding (task #1796, gpt-5.4-mini): stripOwnParkNote() used to
// hardcode this prefix/signature as a second literal copy of the note text
// built at the correctCardFn call site below — a future prose edit to one
// without the other would silently break idempotency detection. One shared
// pair, used at both sites, makes that structurally impossible.
const AUTO_PARK_NOTE_PREFIX = 'Auto-parked ';
const AUTO_PARK_NOTE_SIGNATURE = 'by bsc-reconcile zombie sweep:';

// Card #1796: strips exactly one leading auto-park note from a Notion
// outcome string, if present, to recover the "core" (human-authored)
// content for idempotency hashing. Mirrors notion-brain.js's own prepend
// separator (`outcomeText + '\n\n---\n\n' + existingOutcome`,
// scripts/notion-brain.js:957-983) rather than guessing a format — only the
// FIRST segment is ever checked/stripped, since a correctly-idempotent sweep
// never lets its own note stack twice on the same underlying content (see
// the park branch's coreOutcomeHash guard).
function stripOwnParkNote(outcome) {
  let s = String(outcome || '');
  // Ship-check finding (task #1796): notion-brain.js's --outcome writer runs
  // hoistRecheckAfterStamp() on the FULL combined text after prepending our
  // note (scripts/notion-brain.js:972,979) — if the existing outcome
  // mentions RECHECK-AFTER anywhere, that hoist pushes a canonical
  // `RECHECK-AFTER: <date>\n\n` stamp in front of EVERYTHING, including our
  // own note, breaking the "our note is always the literal head" assumption
  // below. Strip that optional leading stamp first so it can't mask our own
  // note (and, symmetrically, so a genuinely new dispute hiding under a
  // stamp isn't mistaken for our own note either).
  //
  // Card #794: hoistRecheckAfterStamp re-copies its stamp on EVERY write
  // without removing the original occurrence deeper in the text, so a card
  // that has been auto-parked more than once accumulates ONE MORE stacked
  // "RECHECK-AFTER...\n\nAuto-parked...\n\n---\n\n" segment per round. A
  // single strip only ever peeled the newest one, so the "core" content kept
  // changing round to round, the idempotency hash never stabilized, and
  // task #914 got re-parked (and re-fired zombie-outcome-needs-review into
  // the health-check "Stuck pipeline items" row) every ~2 days for a month
  // straight instead of converging to a no-op after the first park. Loop
  // until the front of the text is no longer one of our own notes — each
  // iteration strictly shrinks `s`, so this always terminates.
  for (;;) {
    const stampMatch = new RegExp(`^${RECHECK_AFTER_RE.source}\\n\\n`, 'i').exec(s);
    const stripped = stampMatch ? s.slice(stampMatch[0].length) : s;
    const sep = '\n\n---\n\n';
    const idx = stripped.indexOf(sep);
    if (idx === -1) return stripped;
    const head = stripped.slice(0, idx);
    if (!(head.startsWith(AUTO_PARK_NOTE_PREFIX) && head.includes(AUTO_PARK_NOTE_SIGNATURE))) {
      return stripped;
    }
    s = stripped.slice(idx + sep.length);
  }
}

function notionIdOfTask(task) {
  if (task && task.metadata && task.metadata.notionCard) return String(task.metadata.notionCard);
  const m = /\[notion:([0-9a-f-]{16,})\]/i.exec(String((task && task.description) || ''));
  return m ? m[1] : null;
}

function sweepUntrackedInProgress({ dryRun = false, deps = {} } = {}) {
  const {
    loadTasksFn = bscNext.loadTasks,
    tasksDir = bscNext.TASKS_DIR,
    readLedgerEntriesFn = ledger.readEntries,
    listWorkspacesFn = cmuxws.listWorkspaces,
    readLeaseFn = readLease,
    pidLooksLikeClaudeFn = pidLooksLikeClaude,
    pidStartedNearFn = pidStartedNear,
    fetchCardFn = (notionId) => {
      const r = spawnSync('node', [path.join(REPO, 'scripts', 'notion-brain.js'), 'get', notionId], { encoding: 'utf8', timeout: 60_000 });
      if (r.status !== 0) return null;
      try { return JSON.parse(r.stdout); } catch { return null; }
    },
    flipFn = (task, note, eventTs = null) => {
      const file = path.join(tasksDir, `${task.id}.json`);
      const t = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Check-then-act guard (ship-check Codex finding): a session can claim
      // or complete this task between the sweep's snapshot and this write —
      // the re-read is the last word, never the stale snapshot.
      if (t.status !== 'in_progress') return;
      t.status = 'pending';
      t.owner = null;
      t.lastSweptForEventTs = eventTs; // card #1796: keys idempotency to THIS event, not marker presence
      t.description = note + (t.description || '');
      fs.writeFileSync(file, JSON.stringify(t, null, 2));
    },
    // Stamps OUTCOME_PARK_MARKER without touching status/owner — the park
    // only ever changes the NOTION side, so this exists purely to make the
    // sweep idempotent (same check-then-act shape as flipFn above).
    markOutcomeParkedFn = (task, note, outcomeHash = null) => {
      const file = path.join(tasksDir, `${task.id}.json`);
      const t = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (t.status !== 'in_progress') return;
      t.lastParkedOutcomeHash = outcomeHash; // card #1796: keys idempotency to THIS outcome's content, not marker presence
      t.description = note + (t.description || '');
      fs.writeFileSync(file, JSON.stringify(t, null, 2));
    },
    correctCardFn = (notionId, note, status = 'Not started') => {
      const r = spawnSync('node', [path.join(REPO, 'scripts', 'notion-brain.js'), 'update', notionId,
        '--status', status, '--outcome', note], { encoding: 'utf8', timeout: 60_000 });
      return r.status === 0;
    },
    reportFn = report,
    nowFn = Date.now,
    statePath = UNTRACKED_SWEEP_STATE_PATH,
  } = deps;

  // Cadence gate: at most one sweep per interval (state survives dry-runs
  // being skipped — dry-run never stamps).
  let state = null;
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  if (state && Number.isFinite(Date.parse(state.lastRunTs)) && nowFn() - Date.parse(state.lastRunTs) < UNTRACKED_SWEEP_INTERVAL_MS) {
    return { ran: false, checked: 0, flipped: [], skipped: [] };
  }

  const tasks = loadTasksFn(tasksDir).filter(t => t.status === 'in_progress');
  const entries = readLedgerEntriesFn();
  const trackedIds = new Set(entries.filter(e => e.taskId != null).map(e => String(e.taskId)));
  let workspaces = [];
  // BRO-2993: a failed listing must NOT read the same as "cmux confirmed
  // zero workspaces" — the two are opposite evidence for the liveTab guard
  // below. `cmuxUnavailable` (set only when the listing fails) makes the distinction
  // explicit so the guard can fail closed instead of silently becoming a
  // no-op on an empty array. The failure still has to be SEEN either way:
  // this was the third blind spot in BRO-2959, where an auth rejection here
  // produced literally no output at all.
  let cmuxUnavailable = null;
  {
    const r = cmuxws.resolveLiveWorkspaces(listWorkspacesFn);
    workspaces = r.workspaces;
    cmuxUnavailable = r.unavailable;
    if (r.error) reportFn({ kind: 'untracked-sweep-error', detail: `cmux listing failed: ${r.error.message}` });
  }

  const flipped = [];
  const skipped = [];
  let checked = 0;
  for (const task of tasks) {
    if (flipped.length >= MAX_UNTRACKED_FLIPS_PER_SWEEP) break;
    const id = String(task.id);
    if (trackedIds.has(id)) continue;                       // ledger-tracked — the other sweeps own it
    if (task.metadata && task.metadata.recheckAfter) continue; // RECHECK-AFTER parked by process rule, not stuck
    // Card #1796 (the #1795 class): a bare marker-substring check can't tell
    // "this SAME zombie-sweep/outcome-park event already handled this task"
    // from "a task handled once for an EARLIER event has genuinely hit the
    // same condition again and needs handling a second time" — flipFn/
    // markOutcomeParkedFn PREPEND their note and never clear it, so the old
    // any-marker check blocked every future event forever once stamped once.
    // Fix (same shape as #1795's lastReopenedForEventTs, adapted since these
    // tasks are by definition ledger-less): key idempotency to a structured
    // field per branch, each comparable across occurrences without needing
    // to re-derive history from ever-growing prose:
    //   - lastSweptForEventTs (flip branch) = the Notion card's own
    //     lastEditedAt at detection time. Safe here specifically because a
    //     flip sets local status to 'pending' (line below), which drops the
    //     task out of the in_progress candidate pool at the top of this
    //     function — this sweep never re-evaluates it until something
    //     external reclaims it back to in_progress, at which point being a
    //     candidate again is itself evidence of a new occurrence.
    //   - lastParkedOutcomeHash (park branch) = a hash of the human-authored
    //     "core" outcome content (our own prior park note stripped first —
    //     see stripOwnParkNote above and the park branch below). The park
    //     branch deliberately never flips local status (comment above), so
    //     it stays a candidate on every future sweep tick forever —
    //     lastEditedAt would self-invalidate here (our own correction write
    //     moves it past whatever we stamped), so identity has to be keyed on
    //     content we control, not on Notion's own edit-tracking metadata.
    // A task carrying the OLD marker text but neither structured field yet
    // (pre-fix data) falls back to the original any-marker skip below —
    // conservative, matches pre-fix behavior, and avoids spending a Notion
    // fetch a legacy task can't be compared against anyway.
    const hasSweptField = Object.prototype.hasOwnProperty.call(task, 'lastSweptForEventTs');
    const hasParkedField = Object.prototype.hasOwnProperty.call(task, 'lastParkedOutcomeHash');
    if (!hasSweptField && String(task.description || '').includes(UNTRACKED_MARKER)) continue;
    if (!hasParkedField && String(task.description || '').includes(OUTCOME_PARK_MARKER)) continue;
    const lease = readLeaseFn(id);
    if (leaseLooksLive(lease, pidLooksLikeClaudeFn, nowFn(), pidStartedNearFn)) { skipped.push({ id, why: 'live-lease' }); continue; }
    // BRO-2993: cmux couldn't be asked this tick — uncertainty must not
    // authorize action, so treat every remaining candidate as if its tab
    // were live rather than falling through with an unverified empty list.
    const liveTab = cmuxUnavailable
      ? { ref: `cmux-unavailable:${cmuxUnavailable}` }
      : workspaces.find(w => ledger.titleMatchesSubject(w.title, task.subject));
    if (liveTab) { skipped.push({ id, why: `live-tab ${liveTab.ref}` }); continue; }
    const notionId = notionIdOfTask(task);
    if (!notionId) { skipped.push({ id, why: 'no-notion-id' }); continue; } // no timestamp source — too blind to flip
    checked++;
    const card = fetchCardFn(notionId);
    if (!card || !card.lastEditedAt) { skipped.push({ id, why: 'card-fetch-failed' }); continue; }
    const idleMs = nowFn() - Date.parse(card.lastEditedAt);
    if (!Number.isFinite(idleMs) || idleMs < UNTRACKED_IDLE_MS) continue;   // recently touched — someone may be on it

    const days = Math.round(idleMs / 86400e3);

    // Outcome already filled (task #1272, the #383 class): this card records
    // COMPLETED work, so flipping it to Not started makes it re-eligible for
    // dispatch and just redoes finished work (card #383: reopened by this
    // exact branch on 2026-07-24, redispatched 2026-08-11). Park it in
    // Notion instead (status Paused, same convention as bsc-prune's
    // tab-close park) for a human yes/no. The LOCAL task is deliberately
    // left in_progress — it keeps surfacing in the daily "stuck work:
    // orphaned in-progress cards" digest row (#801) instead of silently
    // re-entering the auto-dispatch pool; bsc-next.js's staleOutcomeGuard is
    // the actual dispatch-time backstop regardless of local status.
    if (String(card.outcome || '').trim()) {
      // Card #1796: identity for THIS branch can't be card.lastEditedAt —
      // this branch deliberately never flips local status (comment above),
      // so the task stays a sweep candidate on every future tick forever,
      // and correctCardFn's OWN write below would move lastEditedAt past
      // whatever we stamped, self-invalidating the guard into an infinite
      // re-park loop (the exact failure OUTCOME_PARK_MARKER was built to
      // stop). Instead, key off the CONTENT of the human-authored outcome,
      // with our own prior park note (if any) stripped first so our own
      // write never looks like "new" content: notion-brain.js's --outcome
      // update always prepends as `note + '\n\n---\n\n' + existingOutcome`
      // (scripts/notion-brain.js:957-983) — a fixed, date-independent
      // separator — so stripping one leading `Auto-parked ... by
      // bsc-reconcile zombie sweep:` note (if present) reliably recovers
      // the same "core" text across repeated no-op runs of the SAME event,
      // while any genuinely new content prepended by a human (or a second
      // real dispute) changes the hash and correctly re-fires.
      const coreOutcome = stripOwnParkNote(card.outcome);
      const coreOutcomeHash = crypto.createHash('sha256').update(coreOutcome).digest('hex');
      if (hasParkedField && task.lastParkedOutcomeHash === coreOutcomeHash) {
        skipped.push({ id, why: 'already-parked-this-outcome' });
        continue;
      }
      skipped.push({ id, why: 'has-completed-outcome' });
      reportFn({ kind: 'zombie-outcome-needs-review', taskId: id, detail: `in_progress task #${id} "${task.subject}" sat In progress ${days}d with no live session, but its Notion card already has a filled Outcome — parking for human review instead of auto-reopening (task #1272, the #383 class).` });
      if (dryRun) continue;
      let parked = false;
      try {
        parked = correctCardFn(notionId, `${AUTO_PARK_NOTE_PREFIX}${new Date().toISOString().slice(0, 10)} ${AUTO_PARK_NOTE_SIGNATURE} card sat In progress ${days}d with no live session, but already has a completed Outcome — needs a human yes/no, not an automatic reopen (task #1272). Resume dispatch with \`node scripts/bsc-next.js --id ${id} --force\` once reviewed.`, 'Paused');
      } catch (e) {
        reportFn({ kind: 'zombie-outcome-park-failed', taskId: id, detail: `card correction threw for #${id}: ${e.message}` });
        continue;
      }
      // ship-check Codex finding: correctCardFn returning false (a failed
      // Notion write) was previously indistinguishable from success — the
      // digest said "parked" while the card stayed In progress. Only stamp
      // the local idempotency marker on a CONFIRMED write, so a failed park
      // is retried on the next sweep instead of being silently abandoned.
      if (!parked) {
        reportFn({ kind: 'zombie-outcome-park-failed', taskId: id, detail: `Notion update to Paused failed for #${id} — card status unchanged, will retry next sweep` });
        continue;
      }
      const parkNote = `${OUTCOME_PARK_MARKER}${new Date().toISOString().slice(0, 10)}] parked — Notion card set to Paused, needs a human yes/no on the recorded Outcome (task #1272).\n\n`;
      try { markOutcomeParkedFn(task, parkNote, coreOutcomeHash); } catch (e) { reportFn({ kind: 'zombie-outcome-park-marker-failed', taskId: id, detail: `local marker write failed: ${e.message}` }); }
      continue;
    }

    // Card #1796: the flip branch DOES exit the candidate pool (status →
    // 'pending' below), so card.lastEditedAt is a safe identity here — no
    // self-invalidation risk, since this task won't be re-evaluated by this
    // sweep until something external reclaims it back to in_progress, at
    // which point being a candidate again already signals a new occurrence.
    if (hasSweptField && task.lastSweptForEventTs === card.lastEditedAt) {
      skipped.push({ id, why: 'already-swept-this-event' });
      continue;
    }
    reportFn({ kind: 'zombie-flip', taskId: id, detail: `in_progress task #${id} "${task.subject}" — no ledger history, no live lease/tab, card idle ${days}d → flipped back to pending` });
    if (dryRun) { flipped.push(id); continue; }
    const note = `${UNTRACKED_MARKER}${new Date().toISOString().slice(0, 10)}] reopened — sat In progress ${days}d with no live session, workspace, or dispatch record (owning session likely died; task #1184 S2). Re-eligible for dispatch.\n\n`;
    try { flipFn(task, note, card.lastEditedAt); } catch (e) { reportFn({ kind: 'zombie-flip-failed', taskId: id, detail: `local flip failed: ${e.message}` }); continue; }
    flipped.push(id);
    try {
      if (card.status === 'In progress') correctCardFn(notionId, `Auto-corrected ${new Date().toISOString().slice(0, 10)} by bsc-reconcile zombie sweep: card sat In progress ${days}d with no live session (task #1184 S2) — back to Not started, re-eligible for dispatch.`);
    } catch { /* card correction is best-effort; local flip is authoritative */ }
  }

  // BRO-2994: a sweep that ran blind (cmux listing failed) must not stamp the
  // cadence gate, or the outage suppresses the retry for the full 6h interval.
  if (!dryRun && !cmuxUnavailable) {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ lastRunTs: new Date(nowFn()).toISOString(), flipped, skipped: skipped.length }, null, 2));
    } catch { /* state write must never fail the sweep */ }
  }
  return { ran: true, checked, flipped, skipped };
}

// ── Linear-'started' zombie sweep (BRO-3925, backlog-drain R4) ─────────────
// The Linear-side sibling of sweepUntrackedInProgress above, for a DIFFERENT
// shape of stuck work: a Linear issue whose LATEST dispatch attempt's
// dispatch-ledger job actually finished (JOB_EVENTS.DONE — the session
// exited cleanly and its work landed on origin/main) but never called
// `linear-session.js report` before ending, leaving the issue stuck in a
// 'started' state (linear-watchdog-source.js's ineligibleReason refuses to
// ever re-dispatch a started-type issue) with no write-back and no
// visibility. See scripts/lib/linear-started-zombie-sweep.js's header for
// the mechanism and why "worktree already gone" is the EXPECTED case.
//
// BRO-4510: decided from the card's own VERIFY command, not "reset to
// Backlog" (linear-started-zombie-sweep-verify.js has the rules). Default ON;
// kill switch LINEAR_ZOMBIE_SWEEP_DISABLED=1 (same convention as
// DEPLOY_GATE_DISABLED). Every tick is bounded: at most
// LINEAR_ZOMBIE_MAX_VERIFIES_PER_TICK commands run, inside a wall-clock
// budget, and the rest carry to the next tick — this runs inside the 5-minute
// reconcile tick, which must never stall orphan detection behind it.
// Gitignored (BRO-8857): while tracked, every `reset --hard origin/main` of the
// main checkout put back the 2026-10-22 copy, so the 6h clock never advanced.
const LINEAR_ZOMBIE_SWEEP_STATE_PATH = path.join(REPO, 'data', 'audit', 'linear-zombie-sweep-state.json');
const LINEAR_ZOMBIE_LEDGER_PATH = path.join(REPO, 'data', 'audit', 'bsc-reconcile-linear-zombie-ledger.jsonl');
const LINEAR_ZOMBIE_SWEEP_INTERVAL_MS = 6 * 3600 * 1000; // Linear fetches cost quota — no need for 5-min cadence
const LINEAR_ZOMBIE_MAX_RESETS_PER_DAY = 10; // Todo moves (each one buys a paid re-dispatch)
const LINEAR_ZOMBIE_MAX_DONES_PER_DAY = 30;
const LINEAR_ZOMBIE_MAX_VERIFIES_PER_TICK = 6;
const LINEAR_ZOMBIE_TICK_BUDGET_MS = 4 * 60 * 1000;
const LINEAR_ZOMBIE_VERIFY_TIMEOUT_MS = 90 * 1000;

// Exact-duplicate lines are dropped, and that is load-bearing rather than
// tidiness — same fix, same reason, as scripts/linear-drain-parked.js's own
// readLedger() (see .gitattributes' entry for this file): this ledger
// carries merge=union so concurrent appends union instead of conflicting,
// and a union can leave the SAME row twice (e.g. sync-audit-checkout.sh's
// recovery stage re-appending locally-saved rows on top of origin's
// committed ones). attempt-memory.js's checkPark() counts every 'card-fail'
// row in the newest-to-oldest streak with no dedupe of its own, and
// DEFAULT_MAX_FAILURES is 2 — one duplicated fail row is enough to turn a
// single real refusal into a false park. Every row carries a millisecond ISO
// `ts` stamped at append time (appendLinearZombieLedger below), so two
// genuinely distinct entries never serialise identically.
function readLinearZombieLedger(ledgerPath = LINEAR_ZOMBIE_LEDGER_PATH) {
  let raw;
  try { raw = fs.readFileSync(ledgerPath, 'utf8'); } catch { return []; }
  const out = [];
  const seen = new Set();
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    try { out.push(JSON.parse(t)); } catch { /* skip corrupt line */ }
  }
  return out;
}

// ts is stamped on EVERY row here, never left to the caller (ship-check
// finding on the plan review): attempt-memory.js's attemptOutcomesForCard
// silently drops any entry with an unparseable ts, which would silently
// defeat the 2-strike park this ledger exists to drive.
function appendLinearZombieLedger(entry, ledgerPath = LINEAR_ZOMBIE_LEDGER_PATH) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.appendFileSync(ledgerPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

function readLinearZombieDayCounts(statePath, today) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return state && state.resetDay === today
      ? { todo: state.resetCount || 0, done: state.doneCount || 0 }
      : { todo: 0, done: 0 };
  } catch { return { todo: 0, done: 0 }; }
}

const ZOMBIE_BUDGET_EXHAUSTED = Symbol('zombie-verify-budget-exhausted');

// Lazy like every other linear-client use in this file (BRO-7276).
function isIssueMissingOnRead(err) {
  return require('./lib/linear-client.js').isIssueMissingOnRead(err);
}

async function sweepLinearStartedZombies({ dryRun = false, deps = {} } = {}) {
  const verifyLib = require('./lib/linear-started-zombie-sweep-verify.js');
  const {
    readLedgerEntriesFn = ledger.readEntries,
    getIssueFn = (identifier) => require('./lib/linear-client.js').getIssue(identifier),
    // BRO-8857: ONE paginated read of the team's 'started' issues gates the
    // per-card getIssue below. Candidates come from every job-done ledger row
    // ever written (1,250 on 2026-12-06), almost all long since Done; reading
    // each one individually was 1,300 requests per sweep and, with the state
    // file below being reverted by checkout resets, a sweep every ~40 min:
    // the whole 2,500/h Linear allowance for an evening.
    listStartedIdentifiersFn = async () => new Set(
      (await require('./lib/linear-client.js').listOpenIssuesWithDescriptions(undefined, { onlyStateTypes: ['started'] }))
        .map((i) => i.identifier)),
    // Shared fresh origin/main checkout, created lazily on the first command
    // that actually needs to run and removed in `finally`.
    makeCheckoutFn = () => require('./lib/acceptance-check-core.js').makeFreshCheckout({ repo: REPO, prefix: 'zombie-verify-' }),
    removeCheckoutFn = (co) => require('./lib/acceptance-check-core.js').removeCheckout(co),
    runVerifyFn = (co, cmd) => require('./lib/acceptance-check-core.js').runVerify(co.wt, cmd, {
      attempts: 1, timeoutMs: LINEAR_ZOMBIE_VERIFY_TIMEOUT_MS, prepared: co.prepared, unpreparedReason: co.unpreparedReason,
    }),
    // A command can write files; reset the shared checkout between cards.
    cleanCheckoutFn = (co) => {
      try {
        execFileSync('git', ['-C', co.wt, 'reset', '--hard', '-q'], { stdio: 'ignore' });
        execFileSync('git', ['-C', co.wt, 'clean', '-fdq'], { stdio: 'ignore' });
      } catch { /* best effort */ }
    },
    commitOnMainFn = (co, identifier) => {
      try {
        const out = execFileSync('git', ['-C', co.standalone ? co.wt : REPO, 'log', co.sha || 'origin/main', '-1', '--format=%h', '-P', `--grep=${verifyLib.commitGrepPattern(identifier)}`], { encoding: 'utf8' });
        return out.trim() !== '';
      } catch { return false; }
    },
    applyFn = (args) => verifyLib.applyZombieAction(args, { cwd: REPO }),
    gitStatusFn = (cwd) => {
      try { return execFileSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8' }).trim(); }
      catch { return null; } // null = "could not verify" -> caller treats as unsafe, never as clean
    },
    gitAheadCountFn = (cwd) => {
      try {
        const out = execFileSync('git', ['-C', cwd, 'rev-list', '--count', 'origin/main..HEAD'], { encoding: 'utf8' }).trim();
        const n = Number(out);
        return Number.isFinite(n) ? n : null;
      } catch { return null; }
    },
    existsFn = fs.existsSync,
    hasLiveLeaseFn = hasLiveLease,
    hasLiveProcessFn = hasLiveProcessInDir,
    reportFn = report,
    nowFn = Date.now,
    statePath = LINEAR_ZOMBIE_SWEEP_STATE_PATH,
    ledgerPath = LINEAR_ZOMBIE_LEDGER_PATH,
    maxResetsPerDay = LINEAR_ZOMBIE_MAX_RESETS_PER_DAY,
    maxDonesPerDay = LINEAR_ZOMBIE_MAX_DONES_PER_DAY,
    maxVerifiesPerTick = LINEAR_ZOMBIE_MAX_VERIFIES_PER_TICK,
    tickBudgetMs = LINEAR_ZOMBIE_TICK_BUDGET_MS,
    disabled = process.env.LINEAR_ZOMBIE_SWEEP_DISABLED === '1',
  } = deps;

  const result = { ran: false, checked: 0, done: [], todo: [], left: [], refused: [], carried: 0 };
  if (disabled) return result;

  let state = null;
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  if (!dryRun && state && Number.isFinite(Date.parse(state.lastRunTs))
    && nowFn() - Date.parse(state.lastRunTs) < LINEAR_ZOMBIE_SWEEP_INTERVAL_MS) {
    return result;
  }
  result.ran = true;

  const entries = readLedgerEntriesFn();
  const candidates = linearZombie.findJobDoneLinearCandidates(entries);
  const zombieLedgerEntries = readLinearZombieLedger(ledgerPath);
  const today = linearZombie.zombieLocalDay(nowFn());
  const counts = dryRun ? { todo: 0, done: 0 } : readLinearZombieDayCounts(statePath, today);
  const startedAt = nowFn();
  let verifies = 0;
  let checkout = null;
  let carried = false;
  // Cards already decided earlier in a budget-carried cycle: a carried tick
  // must resume after them, not re-run the same head of the list forever.
  const cycleDone = new Set((state && Array.isArray(state.cycleDone)) ? state.cycleDone : []);

  // A failed listing ends the tick without touching state, so the next tick
  // retries with one request rather than falling back to a read per card.
  let startedIds;
  try { startedIds = await listStartedIdentifiersFn(); } catch (e) {
    reportFn({ kind: 'linear-zombie-fetch-error', identifier: null, detail: `started-issue listing failed: ${e.message}` });
    return result;
  }

  try {
    for (const cand of candidates) {
      if (!dryRun && cycleDone.has(cand.identifier)) continue;
      if (!startedIds.has(cand.identifier)) { cycleDone.add(cand.identifier); continue; } // not started (or gone): resolved, no read
      let issue;
      try { issue = await getIssueFn(cand.identifier); } catch (e) {
        if (isIssueMissingOnRead(e)) { // BRO-7276: deleted/never-existed issue is resolved, not an error
          cycleDone.add(cand.identifier);
          reportFn({ kind: 'linear-zombie-issue-missing', identifier: cand.identifier, detail: e.message });
          continue;
        }
        reportFn({ kind: 'linear-zombie-fetch-error', identifier: cand.identifier, detail: e.message });
        continue;
      }
      if (!issue || !issue.state || issue.state.type !== 'started') { cycleDone.add(cand.identifier); continue; } // stale — already resolved
      result.checked++;

      let worktree = { exists: false };
      let live = false;
      if (existsFn(cand.cwd)) {
        const status = gitStatusFn(cand.cwd);
        const aheadCount = gitAheadCountFn(cand.cwd);
        worktree = { exists: true, dirty: status !== '', error: status === null || aheadCount === null, aheadCount };
        live = Boolean(hasLiveLeaseFn(cand.cwd) || hasLiveProcessFn(cand.cwd));
      }

      // The verify result is memoised per card so the post-verify re-check
      // below re-runs the WHOLE decision on a fresh issue read without
      // re-running the (minutes-long) command.
      let verifyMemo = null;
      let verifyMemoCmd = null;
      const runVerifyOnce = (cmd) => {
        if (verifyMemo && verifyMemoCmd === cmd) return verifyMemo;
        if (!dryRun && (verifies >= maxVerifiesPerTick || nowFn() - startedAt > tickBudgetMs)) throw ZOMBIE_BUDGET_EXHAUSTED;
        if (!checkout) checkout = makeCheckoutFn();
        else cleanCheckoutFn(checkout);
        verifies++;
        verifyMemoCmd = cmd;
        verifyMemo = runVerifyFn(checkout, cmd) || { status: 'unverifiable' };
        return verifyMemo;
      };
      const decide = (iss) => verifyLib.decideZombieAction({
        issue: iss,
        spawnedTs: cand.spawnedTs,
        worktree,
        live,
        nowMs: nowFn(),
        runVerifyFn: runVerifyOnce,
        commitOnMainFn: () => commitOnMainFn(checkout, cand.identifier),
        priorTodoResets: verifyLib.countPriorTodoResets(zombieLedgerEntries, cand.identifier),
        priorVerifyFails: verifyLib.countVerifyFails(zombieLedgerEntries, cand.identifier, cand.jobId, nowFn()),
      });

      let decision;
      try { decision = decide(issue); } catch (e) {
        if (e === ZOMBIE_BUDGET_EXHAUSTED) { carried = true; result.carried++; continue; } // next tick
        reportFn({ kind: 'linear-zombie-verify-error', identifier: cand.identifier, detail: String(e && e.message).slice(0, 200) });
        continue;
      }
      cycleDone.add(cand.identifier);
      if (decision.action === 'skip') continue;

      const contentHash = linearZombie.computeZombieContentHash({ title: issue.title, jobId: cand.jobId });
      const row = { cardId: cand.identifier, jobId: cand.jobId, contentHash };

      if (decision.action === 'done' || decision.action === 'todo') {
        const bucket = decision.action === 'done' ? result.done : result.todo;
        bucket.push({ identifier: cand.identifier, jobId: cand.jobId, reason: decision.reason, cmd: decision.cmd });
        if (dryRun) continue;
        const cap = decision.action === 'done' ? maxDonesPerDay : maxResetsPerDay;
        if (counts[decision.action] >= cap) {
          reportFn({ kind: 'linear-zombie-reset-capped', identifier: cand.identifier, detail: `daily ${decision.action} cap (${cap}) reached` });
          continue;
        }
        // Re-check AFTER the command ran: it can take minutes, so a person
        // acting on the card in that window must still win. Same decision on a
        // fresh read (verify result memoised); only a still-identical action
        // is written.
        let freshIssue;
        try { freshIssue = await getIssueFn(cand.identifier); } catch (e) {
          reportFn({ kind: isIssueMissingOnRead(e) ? 'linear-zombie-issue-missing' : 'linear-zombie-fetch-error', identifier: cand.identifier, detail: e.message });
          continue;
        }
        const fresh = decide(freshIssue);
        if (fresh.action !== decision.action || fresh.cmd !== decision.cmd) {
          reportFn({ kind: 'linear-zombie-reset-stale', identifier: cand.identifier, detail: `re-check before write found "${fresh.action}: ${fresh.reason}" — something changed since the first read, refusing this tick` });
          continue;
        }
        const comment = verifyLib.buildZombieActionComment({ action: decision.action, identifier: cand.identifier, jobId: cand.jobId, cmd: decision.cmd, sha: checkout && checkout.sha, threadComments: require('./lib/linear-started-zombie-sweep.js').sortedComments(freshIssue).map((c) => String((c && c.body) || '')) });
        const applied = applyFn({ action: decision.action, identifier: cand.identifier, comment });
        if (!applied.ok) {
          appendLinearZombieLedger({ event: 'card-fail', ...row, reason: `apply-failed:${decision.action}`, detail: applied.stderr }, ledgerPath);
          reportFn({ kind: 'linear-zombie-reset-failed', identifier: cand.identifier, detail: `${decision.action} refused/failed (exit ${applied.status}): ${applied.stderr}` });
          continue;
        }
        appendLinearZombieLedger({ event: 'card-pass', action: decision.action, ...row }, ledgerPath);
        counts[decision.action]++;
        reportFn({ kind: decision.action === 'done' ? 'linear-zombie-done' : 'linear-zombie-reset', identifier: cand.identifier, jobId: cand.jobId, reason: decision.reason, detail: `${cand.identifier} ${decision.action === 'done' ? 'closed Done' : 'moved to Todo'} — job ${cand.jobId} finished with no write-back (${decision.reason})` });
        continue;
      }

      if (decision.action === 'leave') {
        result.left.push({ identifier: cand.identifier, reason: decision.reason });
        if (dryRun) continue;
        // 'card-leave' feeds the queue-health digest line (no safe VERIFY ->
        // a person has to look); 'verify-fail' is the first strike toward Todo.
        appendLinearZombieLedger({ event: decision.reason === 'verify-failed-first-strike' ? 'verify-fail' : 'card-leave', ...row, reason: decision.reason }, ledgerPath);
        continue;
      }

      // action === 'refuse'
      result.refused.push({ identifier: cand.identifier, reason: decision.reason });
      if (dryRun) continue;
      const wasParked = linearZombie.isZombieResetParked(cand.identifier, { ledgerEntries: zombieLedgerEntries, contentHash }).parked;
      appendLinearZombieLedger({ event: 'card-fail', ...row, reason: decision.reason }, ledgerPath);
      // Suppress the repeated digest line once already parked (2 unchanged
      // refusals in a row) — still refuses, still ledgers, just stops nagging
      // the same permanently-stuck card every 6h tick forever.
      if (!wasParked) reportFn({ kind: 'linear-zombie-refused', identifier: cand.identifier, reason: decision.reason, detail: `${cand.identifier} stuck 'started' with a finished job and no write-back — refused: ${decision.reason}` });
    }
  } finally {
    if (checkout) { try { removeCheckoutFn(checkout); } catch { /* temp dir cleanup only */ } }
  }

  // A budget-limited tick must not start the 6h cadence clock: the carried
  // cards get the next 5-minute tick.
  if (!dryRun) {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({
        lastRunTs: carried ? (state && state.lastRunTs) || null : new Date(nowFn()).toISOString(),
        cycleDone: carried ? [...cycleDone] : [],
        resetDay: today, resetCount: counts.todo, doneCount: counts.done,
      }, null, 2));
    } catch { /* state write must never fail the sweep */ }
  }

  return result;
}

// ── Orphaned in-flight Linear sweep (BRO-2989) ──────────────────────────────
// A started card whose owning session died without finishing is re-owned
// (moved to Todo for the watchdog) or, for owner/crown cards and cards the
// machine cannot re-own, surfaced to the owner via the digest-visible report.
// Decisions are linear-orphaned-inflight.js's; this function only does I/O.
// Trusts ledger rows only: sweepOrphanedJobs runs earlier in the same tick and
// owns the debounced pid check. Kill switch LINEAR_ORPHANED_SWEEP_DISABLED=1.
// Gitignored for the same reason as LINEAR_ZOMBIE_SWEEP_STATE_PATH (BRO-8857).
const LINEAR_ORPHANED_STATE_PATH = path.join(REPO, 'data', 'audit', 'linear-orphaned-inflight-state.json');
const LINEAR_ORPHANED_INTERVAL_MS = 3600 * 1000; // Linear fetches cost quota
const LINEAR_ORPHANED_MAX_FETCH_PER_TICK = 25;

async function sweepOrphanedLinearInFlight({ dryRun = false, deps = {} } = {}) {
  const orphaned = require('./lib/linear-orphaned-inflight.js');
  const {
    readLedgerEntriesFn = ledger.readEntries,
    getIssueFn = (identifier) => require('./lib/linear-client.js').getIssue(identifier),
    applyFn = (args) => require('./lib/linear-started-zombie-sweep-verify.js').applyZombieAction(args, { cwd: REPO }),
    reportFn = report,
    hasLiveLeaseFn = hasLiveLease,
    nowFn = Date.now,
    statePath = LINEAR_ORPHANED_STATE_PATH,
    disabled = process.env.LINEAR_ORPHANED_SWEEP_DISABLED === '1',
  } = deps;
  const result = { ran: false, checked: 0, redispatched: [], notified: [], skipped: [] };
  if (disabled) return result;

  let state = null;
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  if (!dryRun && state && Number.isFinite(Date.parse(state.lastRunTs))
    && nowFn() - Date.parse(state.lastRunTs) < LINEAR_ORPHANED_INTERVAL_MS) return result;
  result.ran = true;

  const entries = readLedgerEntriesFn();
  const handled = new Set((state && Array.isArray(state.handled)) ? state.handled : []);
  const candidates = orphaned.selectOrphanCandidates(entries, { handled, limit: LINEAR_ORPHANED_MAX_FETCH_PER_TICK });

  const issues = [];
  for (const c of candidates) {
    try { const iss = await getIssueFn(c.identifier); if (iss) issues.push(iss); } catch (e) {
      if (isIssueMissingOnRead(e)) { // BRO-7276: a deleted issue is not stuck. Not persisted to
        // `handled`: a key that loses access would read "not found" too, and must not be silenced forever.
        reportFn({ kind: 'linear-orphaned-issue-missing', identifier: c.identifier, detail: `${c.identifier}: ${e.message}` });
        continue;
      }
      reportFn({ kind: 'linear-orphaned-fetch-error', identifier: c.identifier, detail: `${c.identifier}: ${e.message}` });
    }
  }
  result.checked = issues.length;
  // A live worktree lease on the dead attempt's cwd means something still owns the card.
  const liveTaskIds = new Set();
  for (const c of candidates) {
    const cwd = (ledger.foldJobs(entries).get(c.dead.jobId) || {}).cwd;
    if (cwd && hasLiveLeaseFn(cwd)) liveTaskIds.add(c.taskId);
  }
  const { decisions, skipped } = orphaned.classifyOrphanedInFlight({ issues, ledgerEntries: entries, nowMs: nowFn(), handled, liveTaskIds });
  result.skipped = skipped;

  for (const d of decisions) {
    const row = { identifier: d.identifier, reason: d.reason, deadEvent: d.deadEvent, deadTs: d.deadTs };
    if (d.kind === orphaned.KINDS.REDISPATCH) {
      result.redispatched.push(row);
      if (dryRun) continue;
      const applied = applyFn({ action: 'todo', identifier: d.identifier, comment: orphaned.buildReownComment(d) });
      if (!applied.ok) {
        reportFn({ kind: 'linear-orphaned-reown-failed', identifier: d.identifier, detail: `${d.identifier} orphaned (${d.deadEvent}) but the move to Todo failed (exit ${applied.status}): ${applied.stderr}` });
        continue; // not marked handled: retried next tick
      }
      handled.add(d.key);
      reportFn({ kind: 'linear-orphaned-redispatched', identifier: d.identifier, detail: `${d.identifier} moved to Todo: its session died (${d.deadEvent}) without reporting back` });
    } else {
      result.notified.push(row);
      if (dryRun) continue;
      handled.add(d.key);
      reportFn({ kind: 'linear-orphaned-owner-alert', identifier: d.identifier, reason: d.reason, detail: `${d.identifier} lost its session and was NOT auto-restarted (${d.reason}): ${String((d.issue && d.issue.title) || '').slice(0, 80)}` });
    }
  }

  if (!dryRun) {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({
        lastRunTs: new Date(nowFn()).toISOString(),
        handled: [...handled].slice(-500),
      }, null, 2));
    } catch { /* state write must never fail the sweep */ }
  }
  return result;
}

// ── Flagless-resume sweep (task #985) ───────────────────────────────────────
// cmux's OWN restart-recovery path (triggered reviving a dead pane — #886)
// can resume a session with a bare `claude --worktree X --resume <id>`
// command that never carries --dangerously-skip-permissions, so a 🤖
// auto-dispatched tab silently degrades to manual permission mode and stalls
// on the next tool-call approval — invisible to every OTHER sweep in this
// file, which only checks whether a claude process exists, not what flags it
// was started with. Every 🤖 workspace with a LIVE claude process is checked
// each tick; a flagless one is respawned in place (same pane, flag restored)
// via revive-session.js rather than closed/redispatched, so the owner's tab
// and its conversation stay put.
function reconcileFlaglessSessions({ dryRun = false, deps = {} } = {}) {
  const {
    listWorkspacesFn = cmuxws.listWorkspaces,
    claudeAliveInFn = cmuxws.claudeAliveIn,
    claudeMidTurnInFn = cmuxws.claudeMidTurnIn,
    readLedgerEntriesFn = ledger.readEntries,
    detectFn = reviveSessionLib.detectFlaglessSession,
    reviveFn = reviveSessionLib.reviveSession,
    reportFn = report,
  } = deps;

  let workspaces;
  try { workspaces = listWorkspacesFn(); } catch (e) {
    reportFn({ kind: 'flagless-sweep-error', taskId: 'sweep', detail: `cmux listing failed: ${e.message}` });
    return { checked: 0, flagless: [], revived: [] };
  }

  let entries = [];
  try { entries = readLedgerEntriesFn(); } catch { /* isLedgerAutoDispatched below falls back to title-only */ }

  const autoDispatched = workspaces.filter(w =>
    hasAutoDispatchMarker(w.title) || ledger.isLedgerAutoDispatched(w.ref, w.title, entries));

  const flagless = [];
  const revived = [];
  let budget = MAX_REVIVE_PER_TICK;
  for (const ws of autoDispatched) {
    // Never yank a tab the owner is looking at right now (same rule as
    // pruneDone's close-path guard, card #971) — a flagless session stalled
    // at a permission prompt is often exactly the tab the owner has open to
    // go approve it by hand; respawning under them is disruptive, and the
    // next tick catches it if they haven't.
    if (ws.selected) continue;

    // Only a LIVE process can be flagless in a meaningful sense — a dead
    // workspace is reconcileTaskSessions'/bsc-prune's territory, not this
    // sweep's; checking it here would just duplicate their work.
    let alive = true;
    try { alive = claudeAliveInFn(ws.ref); } catch { alive = true; } // fail-safe: uncertain → skip, don't revive
    if (!alive) continue;

    const detection = detectFn(ws.ref, deps);
    if (!detection.flagless) continue;

    flagless.push(ws.ref);
    reportFn({ kind: 'flagless-session', taskId: 'sweep', detail: `🤖 workspace ${ws.ref} "${ws.title}" is running claude WITHOUT --dangerously-skip-permissions (pid ${detection.pid}) — stalls on the next permission prompt` });
    if (dryRun) continue;

    // Mid-turn safety (ship-check adversarial finding): a flagless session
    // that hasn't hit its first permission-gated tool call yet is still
    // ACTIVELY WORKING, not stalled — `cmux respawn-pane` kills the running
    // process outright. Same idle-vs-mid-turn distinction bsc-prune.js
    // already applies before any destructive action on a live claude
    // process (hasLiveClaude && !hasRunningClaude). Only revive when idle —
    // i.e. actually stalled — and defer a busy one to the next tick, when it
    // will either have finished naturally or hit the permission wall and
    // gone idle.
    let running = false;
    try { running = claudeMidTurnInFn(ws.ref); } catch { running = true; } // fail-safe: uncertain → treat as busy, don't kill it
    if (running) {
      reportFn({ kind: 'flagless-revive-deferred-busy', taskId: 'sweep', detail: `${ws.ref} is flagless but still mid-turn (actively running) — deferring revive to next tick rather than killing in-progress work` });
      continue;
    }

    if (budget <= 0) {
      reportFn({ kind: 'flagless-revive-throttled', taskId: 'sweep', detail: `${ws.ref} deferred — this tick's revive budget (${MAX_REVIVE_PER_TICK}) is spent; will retry next tick` });
      continue;
    }
    budget--;
    let result;
    try { result = reviveFn(ws.ref, { deps }); } catch (e) { result = { revived: false, reason: e.message }; }
    reportFn({
      kind: result.revived ? 'flagless-revived' : 'flagless-revive-failed',
      taskId: 'sweep',
      detail: result.revived
        ? `respawned ${ws.ref} with --dangerously-skip-permissions restored`
        : `failed to revive ${ws.ref}: ${result.reason || 'unknown error'}`,
    });
    if (result.revived) revived.push(ws.ref);
  }

  return { checked: autoDispatched.length, flagless, revived };
}

// Card #1009: is any in-flight session executing a card that has since been
// CORRECTED? bsc-next seeds the card once, at launch; an edit afterwards
// changes Notion and nothing else, so the session keeps working the original
// text while everyone reading the card believes otherwise (task #1002,
// 2026-08-04 — caught only because a human happened to run `cmux send`).
//
// Rides this tick rather than its own launchd job (the ledger, cmux and the
// Notion CLI all live here already), but throttled to DRIFT_PASS_INTERVAL_MS:
// each pass costs one Notion read per in-flight session and the tick fires
// every 5 min. Deliveries are hash-proven drift only, capped per tick — see
// selectDriftDeliveries. Weak (timestamp-only) drift is reported, never typed
// into a live session.
function reconcileCardDrift({ dryRun = false, deps = {} } = {}) {
  const {
    readLedgerEntriesFn = ledger.readEntries,
    readReportFn = readReportEntries,
    fetchCardFn = fetchCardForDrift,
    amendFn = amendViaBscNext,
    reportFn = report,
    now = Date.now(),
  } = deps;

  if (!cardDrift.shouldRunDriftPass(readReportFn(), { now })) return { skipped: true, checked: 0, drifted: [], delivered: [] };

  const entries = readLedgerEntriesFn();
  // 24h, not the lib's 3-day default: a correction that reaches a day-old
  // session is still useful; one that reaches a 3-day-old zombie is not worth
  // a Notion read every half hour, forever.
  const launches = cardDrift.inFlightLaunches(entries, { now, maxAgeMs: 24 * 3600 * 1000 });

  // Stamp the pass BEFORE the (slow, Notion-costing) fetch loop, not after
  // (ship-check P1, GPT pass): a manual run overlapping the launchd tick would
  // otherwise both read "window open", both fetch, and both deliver the same
  // correction twice. Stamping first makes the loser of that race a no-op.
  // The cost of stamping early is one skipped pass if this run then crashes —
  // 30 minutes of delay on a correction, versus double-typing into a live
  // session.
  reportFn({ kind: cardDrift.DRIFT_PASS_EVENT, taskId: 'sweep', detail: `starting drift pass over ${launches.length} in-flight session(s)` });

  const cards = {};
  for (const l of launches) {
    if (l.notionId) cards[String(l.taskId)] = fetchCardFn(l.notionId);
  }
  const rows = launches.map(launch =>
    cardDrift.detectDrift({ launch, card: cards[String(launch.taskId)] || null, amendments: entries })
  );
  const { deliver, deferred, reportOnly } = cardDrift.selectDriftDeliveries(rows);
  reportFn({ kind: 'card-drift-summary', taskId: 'sweep', detail: `checked ${rows.length} in-flight session(s): ${deliver.length + deferred.length} proven drift, ${reportOnly.length} suspected` });

  for (const r of reportOnly) {
    reportFn({ kind: 'card-drift-suspected', taskId: String(r.taskId), detail: `${r.workspaceRef}: ${r.reason} — not auto-delivered (timestamp-only signal); check with: node scripts/bsc-next.js --id ${r.taskId} --amend` });
  }
  for (const r of deferred) {
    reportFn({ kind: 'card-drift-throttled', taskId: String(r.taskId), detail: `${r.workspaceRef} deferred — this tick's delivery budget (${cardDrift.MAX_DELIVERIES_PER_TICK}) is spent; will retry next pass` });
  }

  const delivered = [];
  for (const r of deliver) {
    if (dryRun) { reportFn({ kind: 'card-drift-would-deliver', taskId: String(r.taskId), detail: `${r.workspaceRef}: ${r.reason}` }); continue; }
    const res = amendFn(r.taskId);
    reportFn({
      kind: res.ok ? 'card-drift-delivered' : 'card-drift-delivery-failed',
      taskId: String(r.taskId),
      detail: res.ok
        ? `re-delivered the corrected card into ${r.workspaceRef} (${r.dispatchHash} → ${r.currentHash})`
        : `could NOT reach ${r.workspaceRef} — it is still running the ORIGINAL instructions: ${res.detail}`,
    });
    if (res.ok) delivered.push(String(r.taskId));
  }

  return { skipped: false, checked: rows.length, drifted: [...deliver, ...deferred, ...reportOnly], delivered };
}

function readReportEntries(reportPath = REPORT_PATH) {
  let raw;
  try { raw = fs.readFileSync(reportPath, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* skip corrupt line */ }
  }
  return out;
}

function fetchCardForDrift(pageId) {
  try {
    const raw = execFileSync('node', [path.join(REPO, 'scripts', 'notion-brain.js'), 'get', pageId],
      { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(raw);
  } catch { return null; }
}

function amendViaBscNext(taskId) {
  try {
    const out = execFileSync('node', [path.join(REPO, 'scripts', 'bsc-next.js'), '--id', String(taskId), '--amend'],
      { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, detail: String(out).trim().split('\n')[0] || '' };
  } catch (e) {
    return { ok: false, detail: `${e.stderr || e.stdout || e.message}`.trim().split('\n')[0] };
  }
}

// ── Orphan sweep (BRO-3052) ─────────────────────────────────────────────────
// Extracted from main()'s old inline loop so it can be require()d and driven
// with injected deps in tests — same DI shape as sweepUntrackedInProgress/
// reconcileTaskSessions above (CLAUDE.md rule 15: this is exactly the kind of
// decision logic that must not live untested inside main()).
//
// A single negative liveness glance no longer writes the terminal
// job-orphaned row directly — see dispatch-ledger.js's orphanConfirmed for
// why (live 2026-09-08: linear:BRO-2565 was marked orphaned while its
// process was still running 15+ minutes later, and releasing its lease is
// exactly what let a second worker dispatch onto the same card). The first
// negative glance writes a non-terminal ORPHAN_SUSPECT row instead; only a
// LATER tick that still finds the job dead (orphanConfirmed) promotes it to
// the real ORPHANED row and releases the lease.
function sweepOrphanedJobs(entries, { dryRun = false, deps = {} } = {}) {
  const {
    readLeaseFn = readLease,
    pidLooksLikeClaudeFn = pidLooksLikeClaude,
    appendEntryFn = (entry) => ledger.appendEntry(entry),
    releaseLeaseFn = releaseLease,
    readLedgerEntriesFn = ledger.readEntries,
    reportFn = report,
    nowFn = Date.now,
  } = deps;

  const open = ledger.openJobs(entries);
  const orphans = [];

  // TOCTOU close (Codex adversarial ship-check catch, mirrors reconcile-
  // landed-but-open.js's own re-check before trusting a stale verdict):
  // `entries` is this tick's snapshot from the top of main(). The job's OWN
  // process can legitimately finish and append job-done in the gap between
  // that snapshot and any write this loop makes — appendEntryFn always
  // appends to the CURRENT end of the ledger regardless of what we read
  // earlier, so ANY non-terminal row we write (ORPHANED, or the non-terminal
  // ORPHAN_CLEARED) could land after a real job-done in file order, and
  // foldJobs' last-wins fold would silently show the job as orphaned/still-
  // open instead of done. Shared by both write sites below so neither can
  // drift from the other's protection.
  // NARROWS the race, does not eliminate it (Codex adversarial review, 2nd
  // pass — noted explicitly rather than left implicit): a plain append has no
  // compare-and-swap, so job-done could in principle still land in the few
  // milliseconds between this read and the write below. Same accepted,
  // narrowed-not-closed shape as reconcile-landed-but-open.js's own gate-2
  // re-check (see its header: "must be re-checked... immediately before
  // reporting a verdict, not only once up front") — closing it fully would
  // need real locking around ledger writes, which nothing in this
  // append-only-by-design file has ever done. This shrinks the window from
  // "the whole 5-min tick" to "one read-to-write gap", which is the same
  // order of magnitude improvement that re-check already accepts as good enough.
  const isAlreadyTerminal = (jobId) => {
    const freshJob = ledger.foldJobs(readLedgerEntriesFn()).get(jobId);
    return Boolean(freshJob && ledger.TERMINAL_JOB_EVENTS.has(freshJob.event));
  };

  for (const job of open) {
    const lease = readLeaseFn(job.taskId);
    const now = nowFn();
    // STARTUP GRACE (ship-check Codex blocker): a freshly-acquired lease has
    // pid:null until claude-cli's onSpawn lands. Treating that window as dead
    // would orphan a healthy job at t+0 and let a duplicate dispatch in.
    // Anything younger than the grace window is presumed starting.
    const leaseAgeMs = lease && lease.acquiredAt ? now - Date.parse(lease.acquiredAt) : Infinity;
    const starting = lease && lease.jobId === job.jobId && leaseAgeMs < GRACE_MS;
    // Identity is cross-checked by jobId here; keep the separate startup grace.
    // pid-null-grace-ok: pid:null is judged by the GRACE_MS `starting` check above; a lease stuck at pid:null past grace must read dead so it is orphaned.
    const alive = lease && lease.jobId === job.jobId && pidLooksLikeClaudeFn(lease.pid);
    if (alive || starting) {
      // Clear a pending suspicion the moment the job is observed alive again
      // (Codex adversarial ship-check catch): without this, a one-off `ps`
      // blip's suspect row sits in the ledger unrefuted, and a LATER,
      // unrelated death within ORPHAN_SUSPECT_MAX_AGE_MS would wrongly read
      // that old blip as its second confirming observation. Only write when
      // there's an actual suspicion to clear — alive jobs are the overwhelming
      // common case and must not get a ledger row every tick.
      //
      // TOCTOU-checked (2nd Codex catch): the job can finish for real (append
      // job-done) in the gap between this alive glance and the clear write.
      // ORPHAN_CLEARED is non-terminal — appending it AFTER a real job-done
      // would fold to "still open", silently reopening a completed job.
      if (!dryRun && ledger.lastOrphanSuspect(job.jobId, entries) && !isAlreadyTerminal(job.jobId)) {
        appendEntryFn(ledger.orphanClearedEntry(job.taskId, job.jobId));
      }
      continue;
    }

    if (ledger.orphanConfirmed(job.jobId, entries, now)) {
      if (isAlreadyTerminal(job.jobId)) {
        reportFn({ kind: 'orphan-resolved', taskId: job.taskId, jobId: job.jobId, detail: `job ${job.jobId} already reached a terminal state since this tick's snapshot — not orphaning` });
        continue;
      }
      orphans.push({ job, lease });
      if (!dryRun) {
        appendEntryFn({ event: ledger.JOB_EVENTS.ORPHANED, taskId: job.taskId, jobId: job.jobId, subject: job.subject || '', hadLease: Boolean(lease) });
        releaseLeaseFn(job.taskId, job.jobId); // ownership-checked: never removes a replacement job's lease
      }
      reportFn({ kind: 'orphan', taskId: job.taskId, jobId: job.jobId, detail: `job ${job.jobId} (task #${job.taskId} ${job.subject || ''}) has no live claude process` });
    } else {
      if (!dryRun && ledger.orphanSuspectIsStale(job.jobId, entries, now)) {
        appendEntryFn(ledger.orphanSuspectEntry(job.taskId, job.jobId));
      }
      reportFn({ kind: 'orphan-suspect', taskId: job.taskId, jobId: job.jobId, detail: `job ${job.jobId} (task #${job.taskId} ${job.subject || ''}) has no live claude process — awaiting confirmation next tick` });
    }
  }

  return { orphans };
}

// BRO-4054 "red-first": main's red-signature cards are the one class of work
// that blocks every other session (every push lands on a red trunk), so they
// are dispatched BEFORE any orphan/tab sweep in this tick. Bounded and
// non-fatal: a crash or a slow Linear call degrades to "try again in 5 min",
// never to a skipped reconcile tick.
async function runRedFirstPassBounded() {
  let timer = null;
  try {
    const summary = await Promise.race([
      redFirst.runRedFirstPass({ dryRun: DRY, log: (m) => console.log(m) }),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), RED_FIRST_TIMEOUT_MS); }),
    ]);
    if (summary && summary.timedOut) {
      report({ kind: 'red-first-timeout', detail: `red-first pass exceeded ${RED_FIRST_TIMEOUT_MS / 1000}s — abandoned this tick (any spawn already made is detached and unaffected)` });
    } else if (summary && !summary.disabled) {
      console.log(`[bsc-reconcile] red-first dispatched=${summary.dispatched.length} skipped=${summary.skipped.length} followUps=${summary.followUps.length}${DRY ? ' (dry-run)' : ''}`);
    }
  } catch (e) {
    console.error(`[bsc-reconcile] red-first pass crashed (non-fatal): ${e.message}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function main() {
  await runRedFirstPassBounded();
  const entries = ledger.readEntries();
  const open = ledger.openJobs(entries);
  const { orphans } = sweepOrphanedJobs(entries, { dryRun: DRY });

  // Optional, capped resume-retry (default OFF — detection first, automation later).
  if (process.env.BSC_RECONCILE_RETRY === '1' && !DRY && orphans.length) {
    const dayCount = retriesInLast24h(entries);
    let budget = Math.min(MAX_RETRIES_PER_TICK, MAX_RETRIES_PER_DAY - dayCount);
    for (const { job, lease } of orphans) {
      if (budget <= 0) {
        report({ kind: 'retry-cap', taskId: job.taskId, detail: `retry cap reached (tick ${MAX_RETRIES_PER_TICK}, day ${MAX_RETRIES_PER_DAY}) — remaining orphans left for the digest` });
        break;
      }
      const alreadyRetried = entries.some(e => e.event === ledger.JOB_EVENTS.RETRIED && e.jobId === job.jobId);
      const sessionId = (lease && lease.sessionId) || job.sessionId;
      // Resume is cwd-scoped: no session, no cwd, or a torn-down worktree ⇒
      // resuming is impossible — leave it orphaned for the digest instead of
      // logging a doomed "resuming" line (ship-check Codex finding).
      if (alreadyRetried || !sessionId || !job.cwd || !fs.existsSync(job.cwd)) continue;
      if (freeJobSlots() <= 0) break; // BRO-9649: next tick, without using up a retry
      if (!checkLoginAdmission().ok) break; // BRO-9199: same
      budget--;
      ledger.appendEntry({ event: ledger.JOB_EVENTS.RETRIED, taskId: job.taskId, jobId: job.jobId, sessionId });
      report({ kind: 'retry', taskId: job.taskId, jobId: job.jobId, detail: `resuming session ${sessionId} for task #${job.taskId}` });
      // Sequential on purpose: one resumed job at a time per tick keeps the
      // blast radius of a bad retry to a single session.
      await runJob({
        taskId: job.taskId, subject: job.subject || '', isolate: false, cwd: job.cwd,
        resumeSessionId: sessionId,
        prompt: 'Your previous headless run was interrupted (process died). Continue exactly where you left off and finish the task.',
        model: job.model || undefined,
        // Short leash: a retry blocking this tick for the full job default
        // would stall orphan detection (launchd skips overlapping runs).
        timeoutMs: 10 * 60 * 1000,
      });
    }
  }

  // Continue ended headless jobs (task #1184 S1, BRO-8969): timeouts, stranded
  // and stopped-short jobs. Same env gate and 24h retry budget as the orphan
  // path above, spawned DETACHED (a resume runs on the full job budget;
  // awaiting it here would block this 5-min tick for hours).
  if (process.env.BSC_RECONCILE_RETRY === '1' && !DRY) {
    try {
      const { acted } = await continueEndedJobs();
      if (acted.length) console.log(`[bsc-reconcile] continuation decisions acted on: ${acted.length}`);
    } catch (e) { console.error(`[bsc-reconcile] continuation pass crashed (non-fatal): ${e.message}`); }
  }

  if (!DRY) {
    try {
      const r = await saveEndedWork();
      if (r) console.log(`[bsc-reconcile] ${r.jobId}: ${r.note}`);
    } catch (e) { console.error(`[bsc-reconcile] saving ended work crashed (non-fatal): ${e.message}`); }
  }

  // Sweep stale lease dirs (task has no open job → nothing should hold it).
  let sweptLeases = 0;
  const openTasks = new Set(ledger.openJobs(ledger.readEntries()).map(j => String(j.taskId)));
  let leaseDirs = [];
  try { leaseDirs = fs.readdirSync(LEASE_ROOT); } catch { /* none yet */ }
  for (const dir of leaseDirs) {
    if (openTasks.has(dir)) continue;
    const lease = readLease(dir);
    if (leaseLooksLive(lease)) continue; // matching process or lease inside startup grace
    // Same startup grace as the orphan loop (Opus ship-check P0): runJob
    // acquires the lease BEFORE provisioning the worktree and appending
    // job-spawned, so a young pid:null lease with no open job is a healthy
    // job mid-startup, not a straggler.
    const ageMs = lease && lease.acquiredAt ? Date.now() - Date.parse(lease.acquiredAt) : Infinity;
    if (ageMs < GRACE_MS) continue;
    sweptLeases++;
    if (!DRY) releaseLease(dir);
  }

  console.log(`[bsc-reconcile] open=${open.length} orphaned=${orphans.length} sweptLeases=${sweptLeases}${DRY ? ' (dry-run)' : ''}`);

  // Task #883: cmux-tab session reconciler, same tick. Failure here must
  // never take down the headless-job detection above it — this whole step
  // is best-effort.
  try {
    const taskSweep = reconcileTaskSessions({ dryRun: DRY });
    console.log(`[bsc-reconcile] tasks checked=${taskSweep.checked} dead=${taskSweep.dead.length} redispatched=${taskSweep.redispatched.length}${DRY ? ' (dry-run)' : ''}`);
  } catch (e) {
    console.error(`[bsc-reconcile] task-session sweep crashed (non-fatal): ${e.message}`);
  }

  // Task #1184 S2: untracked-zombie sweep, same best-effort isolation — a
  // crash here must never take down the stalled-task sweep below (or vice
  // versa), so each gets its own try.
  try {
    const zombieSweep = sweepUntrackedInProgress({ dryRun: DRY });
    if (zombieSweep.ran) console.log(`[bsc-reconcile] zombies checked=${zombieSweep.checked} flipped=${zombieSweep.flipped.length} skipped=${zombieSweep.skipped.length}${DRY ? ' (dry-run)' : ''}`);
  } catch (e) {
    console.error(`[bsc-reconcile] zombie sweep crashed (non-fatal): ${e.message}`);
  }

  // BRO-3925: Linear-'started' zombie sweep, same best-effort isolation.
  try {
    const linearZombieSweep = await sweepLinearStartedZombies({ dryRun: DRY });
    if (linearZombieSweep.ran) console.log(`[bsc-reconcile] linear-zombies checked=${linearZombieSweep.checked} done=${linearZombieSweep.done.length} todo=${linearZombieSweep.todo.length} left=${linearZombieSweep.left.length} refused=${linearZombieSweep.refused.length} carried=${linearZombieSweep.carried}${DRY ? ' (dry-run)' : ''}`);
  } catch (e) {
    console.error(`[bsc-reconcile] linear-zombie sweep crashed (non-fatal): ${e.message}`);
  }

  // BRO-2989: re-own started Linear cards whose session died unfinished.
  try {
    const orphanedSweep = await sweepOrphanedLinearInFlight({ dryRun: DRY });
    if (orphanedSweep.ran) console.log(`[bsc-reconcile] linear-orphaned checked=${orphanedSweep.checked} redispatched=${orphanedSweep.redispatched.length} notified=${orphanedSweep.notified.length}${DRY ? ' (dry-run)' : ''}`);
  } catch (e) {
    console.error(`[bsc-reconcile] linear-orphaned sweep crashed (non-fatal): ${e.message}`);
  }

  // Owner mandate 2026-08-03: stalled-task sweep, same best-effort isolation.
  try {
    const stallSweep = reconcileStalledTasks({ dryRun: DRY });
    console.log(`[bsc-reconcile] stalled checked=${stallSweep.checked} stalled=${stallSweep.stalled.length} redispatched=${stallSweep.redispatched.length}${DRY ? ' (dry-run)' : ''}`);
  } catch (e) {
    console.error(`[bsc-reconcile] stalled-task sweep crashed (non-fatal): ${e.message}`);
  }

  // Task #985: flagless-resume sweep, same best-effort isolation.
  try {
    const flaglessSweep = reconcileFlaglessSessions({ dryRun: DRY });
    console.log(`[bsc-reconcile] flagless checked=${flaglessSweep.checked} flagless=${flaglessSweep.flagless.length} revived=${flaglessSweep.revived.length}${DRY ? ' (dry-run)' : ''}`);
  } catch (e) {
    console.error(`[bsc-reconcile] flagless-session sweep crashed (non-fatal): ${e.message}`);
  }

  // Card #1009: instruction-drift pass, same best-effort isolation (throttled
  // internally to every DRIFT_PASS_INTERVAL_MS).
  try {
    const driftSweep = reconcileCardDrift({ dryRun: DRY });
    if (!driftSweep.skipped) {
      console.log(`[bsc-reconcile] card-drift checked=${driftSweep.checked} drifted=${driftSweep.drifted.length} delivered=${driftSweep.delivered.length}${DRY ? ' (dry-run)' : ''}`);
    }
  } catch (e) {
    console.error(`[bsc-reconcile] card-drift sweep crashed (non-fatal): ${e.message}`);
  }

  // BRO-9725: the daily autofix canary waits for a free Mac job slot instead
  // of being refused by the one-job limit (BRO-9649). Last on purpose: real
  // work above claims a freed slot first. One ledger read when nothing waits.
  // Lazy require: autofix-canary pulls in digest-autofix.
  if (!DRY) {
    try {
      const { retryWaitingCanary } = require('./lib/autofix-canary.js');
      const r = retryWaitingCanary({ log: (m) => console.log(m) });
      if (r.acted) console.log(`[bsc-reconcile] autofix canary ${r.redispatch ? 're-dispatched after a job-limit refusal' : `filed${r.dispatched ? ' + dispatched' : ''}`} (${r.taskId || 'no id'})`);
    } catch (e) {
      console.error(`[bsc-reconcile] canary slot-retry crashed (non-fatal): ${e.message}`);
    }
  }

  await escalateCmuxAuthFailures();
}

// BRO-2959: a cmux socket AUTH rejection disables every sweep above at once
// and never clears on its own, so it has to page immediately. The other
// failure kinds (daemon down, timeout) are genuinely transient and already
// have correct degraded-mode handling — they stay silent here on purpose,
// which is what keeps this from becoming one more line of noise in a report
// file that already logs thousands of them.
const ESCALATION_TIMEOUT_MS = 20 * 1000;

async function escalateCmuxAuthFailures() {
  const summary = summarizeCmuxFailures(cmuxFailuresThisTick);
  if (!summary.escalate || DRY) return;
  try {
    const { routeAlert } = require('./lib/owner-alert-router.js');
    // Hard time bound. routeAlert's 'auto' path makes three Linear GraphQL
    // calls, each 30s per attempt with up to 5 retries and no outer timeout
    // of its own — worst case several minutes against this job's 300s
    // StartInterval, which would make launchd skip the NEXT reconcile tick.
    // An alert that is late is a nuisance; a self-heal tick that never runs
    // because the alert about it hung is the failure this card is about.
    await Promise.race([
      routeAlert({
      // Stable key: one open incident for the whole outage, not one per tick.
      // ONE key for both shapes on purpose. The cooldown is per-key, so
      // splitting auth-denied and unclassified would let a single ongoing
      // outage page twice if the classification flapped tick to tick
      // (ship-check finding). It is one incident — "the sweeps cannot reach
      // cmux" — and the title/description below carry the distinction.
      conditionKey: 'cmux-socket:unreachable',
      title: summary.authDenied > 0
        ? 'cmux socket is rejecting automation — every self-heal sweep is down'
        : 'cmux is failing in a way this code does not recognise — self-heal may be down',
      description:
        (summary.authDenied > 0
          ? `bsc-reconcile could not reach the cmux control socket on ${summary.authDenied} sweep(s) this tick because cmux REFUSED the connection.\n\n`
          : `bsc-reconcile could not reach the cmux control socket on ${summary.unknown} sweep(s) this tick, and the failure matched NONE of the known shapes (auth, daemon-down, timeout, missing binary).\n\n`
            + 'The likeliest cause is that cmux changed its error wording: the classifier recognises rejections by their English text, so a reworded message stops being detected as auth and would otherwise fail silently. Check the raw error below and update classifyCmuxError in scripts/lib/cmux-socket-auth.js.\n\n') +
        'This is a configuration state, not a blip: it does not clear on its own. While it holds, the cmux tab-lane self-heal, bsc-prune and dispatch-watchdog are all disabled simultaneously — dead workspaces stop being recovered and nothing else notices.\n\n' +
        'Cause seen on 2026-09-07: a cmux upgrade set automation.socketControlMode="cmuxOnly" in ~/.config/cmux/cmux.json, which admits only processes started inside cmux. Everything launchd runs is therefore denied.\n\n' +
        // Both shapes are stated unconditionally. The title above reflects
        // whichever shape opened the incident, and one conditionKey means a
        // later tick of the OTHER shape re-fires under that original wording
        // (ship-check finding). Naming both counts here keeps the body honest
        // whichever way round it happened.
        `This tick: ${summary.authDenied} rejected outright, ${summary.unknown} unclassifiable. Full breakdown in the fields below.`,
      hint:
        'Check `automation.socketControlMode` in ~/.config/cmux/cmux.json. For launchd callers it must be "password" with a matching `automation.socketPassword` (scripts/lib/cmux-socket-auth.js reads it and injects CMUX_SOCKET_PASSWORD). Verify with: node -e "require(\'./scripts/lib/cmux-workspaces.js\').listWorkspaces()".',
        severity: 'error',
        disposition: 'auto',
        fields: Object.entries(summary.counts).map(([name, value]) => ({ name, value: String(value) })),
      }),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error(`escalation timed out after ${ESCALATION_TIMEOUT_MS}ms`)),
        ESCALATION_TIMEOUT_MS,
      ).unref()),
    ]);
    console.error('[bsc-reconcile] cmux auth failure escalated to the owner alert router');
  } catch (e) {
    console.error(`[bsc-reconcile] cmux auth escalation failed: ${e.message}`);
  }
}

if (require.main === module) {
  main().catch(err => { console.error('bsc-reconcile crashed:', err); process.exit(1); });
}

module.exports = { strandedBranchLanded, workspaceRecoverable, main, runRedFirstPassBounded, RED_FIRST_TIMEOUT_MS, retriesInLast24h, reconcileTaskSessions, reconcileStalledTasks, reconcileFlaglessSessions, reconcileCardDrift, redispatchArgv, stallRedispatchArgv, STALL_EVENT, STALL_COOLDOWN_MS, MAX_STALL_ATTEMPTS_PER_TASK, USAGE, REPORT_PATH, MAX_RETRIES_PER_TICK, MAX_RETRIES_PER_DAY, MAX_REDISPATCH_PER_TICK, MAX_REVIVE_PER_TICK, continueEndedJobs, saveEndedWork, sweepUntrackedInProgress, UNTRACKED_SWEEP_STATE_PATH, stripOwnParkNote, UNTRACKED_MARKER, OUTCOME_PARK_MARKER, sweepOrphanedJobs, GRACE_MS, sweepLinearStartedZombies, sweepOrphanedLinearInFlight, LINEAR_ZOMBIE_SWEEP_STATE_PATH, LINEAR_ZOMBIE_LEDGER_PATH, LINEAR_ZOMBIE_MAX_RESETS_PER_DAY, LINEAR_ZOMBIE_MAX_DONES_PER_DAY, readLinearZombieLedger };
