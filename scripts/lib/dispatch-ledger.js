/**
 * dispatch-ledger — append-only record of cmux auto-dispatch attempts, so
 * bsc-next / bsc-prune can tell "this task has already died here" from "this
 * is a fresh dispatch" instead of blind re-dispatching forever.
 *
 * Task #334 (2026-07-22): task #297 accumulated THREE dead cmux workspaces
 * (workspace:227/229/234, "Terminal surface not found") because nothing
 * recorded that all three launches were onto the same task, and a session
 * killed at the #289 >30min timeout never runs the Stop hook's ✅ self-mark
 * (that mark only exists on the SUCCESS path — see #154). bsc-next.js
 * appends a 'launch' entry on every verified dispatch; bsc-prune.js appends
 * a 'dead' entry the first time its idle-unmarked sweep finds a launched
 * workspace with no live claude process and no ✅ (the missing failure
 * breadcrumb). bsc-next.js then refuses a further blind dispatch once a
 * task has DEAD_ATTEMPT_LIMIT dead entries, instead of opening a 3rd/4th/5th
 * dead shell on the same task.
 *
 * Ledger: data/audit/dispatch-ledger.jsonl (gitignored, Mac-local — same
 * append-only-jsonl pattern as autonomous-ledger.jsonl). Never rewritten.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { isTestRun } = require('./test-run-guard');
const { foldAttempts, PAIR_WINDOW_MS } = require('./dispatch-attempts.js');

// The MAIN checkout (repo-root.js), not path.join(__dirname, '..', '..'), on purpose: both callers
// of this module (bsc-next.js, bsc-prune.js) are interactive tools an owner
// routinely runs from inside a worktree (this session included) — a
// __dirname-relative REPO would resolve to that worktree's own
// scripts/lib/, splitting the ledger into a worktree-local copy instead of
// the single canonical file every dispatch/sweep needs to share. Same fix
// bsc-next.js already applies to its own REPO/QUEUE_PATH, with the same
// rationale in its header comment. (autonomous-ledger.js gets away with the
// relative pattern because autonomous-run.js only ever runs from the
// canonical checkout via launchd — never from a worktree.) BRO-2681: was a
// bare literal; repo-root.js also resolves the main checkout off the Mac.
const { MAIN_REPO_ROOT: REPO } = require('./repo-root');
const LEDGER_PATH = path.join(REPO, 'data', 'audit', 'dispatch-ledger.jsonl');

// Default for appendEntry/readEntries, resolved at CALL time so a test can set
// DISPATCH_LEDGER_PATH after require. A test process never defaults to the real
// ledger (BRO-5261 retro-review of BRO-2664: a crown-launch test wrote a fake
// 'Crown v45' launch row there). Callers that pass a path, or read LEDGER_PATH
// directly, are unchanged.
let _testLedgerCleanup = false;
function defaultLedgerPath() {
  // DISPATCH_LEDGER_PATH also redirects a production process: nothing sets it
  // today except audit-false-dead-ledger-rows.js's own reader.
  if (process.env.DISPATCH_LEDGER_PATH) return process.env.DISPATCH_LEDGER_PATH;
  // Older tests redirect by assigning module.exports.LEDGER_PATH; honour it.
  if (module.exports.LEDGER_PATH && module.exports.LEDGER_PATH !== LEDGER_PATH) return module.exports.LEDGER_PATH;
  if (isTestRun()) {
    const p = path.join(require('os').tmpdir(), `dispatch-ledger.test-${process.pid}.jsonl`);
    if (!_testLedgerCleanup) {
      _testLedgerCleanup = true;
      process.once('exit', () => { try { fs.unlinkSync(p); } catch (_) { /* never written */ } });
    }
    return p;
  }
  return LEDGER_PATH;
}
const { stripAutoPrefix } = require('./workspace-naming.js');

// A task with this many recorded 'dead' entries blocks further blind
// dispatch (bsc-next's deadDispatchGuard) until the owner investigates or
// passes --force. 2 = the 3rd dispatch attempt is the one that gets refused,
// matching the real incident (2 dead shells already existed when the 3rd
// was opened).
const DEAD_ATTEMPT_LIMIT = 2;

// BRO-395: `{ ts: new Date().toISOString(), ...entry }` below means an entry
// that carries its OWN `ts` field silently overrides the safe self-stamped
// default — no current caller does this (every appendEntry() call site in
// scripts/ was grepped), but nothing stopped it, and a single bad row is
// enough to poison every `now - t < window` freshness check downstream
// forever (a future ts makes `now - t` negative, which is always < any
// positive window). 5 minutes matches the CLOCK_SKEW_TOLERANCE_MS /
// STATUS_CLOCK_SKEW_TOLERANCE_MS convention already used elsewhere in this
// codebase (cmux-terminal-capacity.js, pr-supervisor-core.js) for "how much
// clock skew is plausible, versus corrupt input."
const FUTURE_TS_GRACE_MS = 5 * 60 * 1000;

function appendEntry(entry, ledgerPath = defaultLedgerPath()) {
  if (!entry || typeof entry.event !== 'string' || !entry.event || !entry.taskId) {
    throw new Error('dispatch-ledger entry requires an event string and a taskId');
  }
  const line = { ts: new Date().toISOString(), ...entry };
  const lineTs = Date.parse(line.ts);
  if (Number.isFinite(lineTs) && lineTs - Date.now() > FUTURE_TS_GRACE_MS) {
    throw new Error(`dispatch-ledger entry has a future ts (${line.ts}) — refusing to write corrupt input`);
  }
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.appendFileSync(ledgerPath, JSON.stringify(line) + '\n');
  return line;
}

// Corrupt lines (partial write from a crash) are skipped, never fatal — the
// ledger must stay readable after any crash, same invariant as
// autonomous-ledger.js's readEntries.
function readEntries(ledgerPath = defaultLedgerPath()) {
  let raw;
  try { raw = fs.readFileSync(ledgerPath, 'utf8'); }
  catch { return []; }
  const entries = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { entries.push(JSON.parse(t)); } catch { /* skip corrupt line */ }
  }
  return entries;
}

// Session-system overhaul S3 (card #856): context-limit succession chains a
// task through multiple relaunches without ever finishing it — a session at
// 80% context checkpoints and self-dispatches a successor onto the SAME
// task via `bsc-next.js --id N --succession`. Runaway guard from the S3
// pre-mortem (P0): a task that never actually makes progress could chain
// successors forever, burning a launch every few minutes. Depth is derived
// from the ledger itself (never trusted from a CLI arg the caller could get
// wrong or spoof): count 'launch' entries for this task, walking forward in
// time, resetting to 1 on any launch that is NOT a succession (a fresh
// dispatch — --force redispatch, or the task's original launch — starts a
// new chain) and incrementing on every launch that IS (successionOf set).
// The returned value is the depth of the LAST launch already in the ledger;
// the succession about to be dispatched would be depth+1.
const SUCCESSION_DEPTH_CAP = 5;

function successionDepthForTask(taskId, entries) {
  const launches = entries
    .filter(e => e.event === 'launch' && String(e.taskId) === String(taskId))
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  let depth = 0;
  for (const e of launches) depth = e.successionOf || e.succession ? depth + 1 : 1;
  return depth;
}

// Shared "did this one event, by itself, fail to do the work" predicate —
// deadAttemptsForTask, isLatestDispatchDead (card #1144) and anything else
// this ledger grows must all agree on what DEAD means, or a task can pass one
// check and fail the other for the same underlying state. JOB_EVENTS is
// declared later in this file (below), but that's fine — this function body
// only reads JOB_EVENTS.* when CALLED, by which point the whole module has
// finished loading (same lazy-reference shape the original inline Set here
// already relied on).
function isDeadlikeEvent(event) {
  // BRO-3442: STOPPED_SHORT/STRANDED join FAILED/ORPHANED — both are real
  // dispatch defects (a silently abandoned turn, or real commits that never
  // landed). BLOCKED deliberately does NOT join (see its own JOB_EVENTS
  // comment) — it is the job correctly recognizing an owner-only stop
  // condition, not a defect this counter should punish.
  return event === 'dead' || event === JOB_EVENTS.FAILED || event === JOB_EVENTS.ORPHANED
    || event === JOB_EVENTS.STOPPED_SHORT || event === JOB_EVENTS.STRANDED;
}

function deadAttemptsForTask(taskId, entries) {
  // Failed/orphaned headless jobs count as dead attempts too — this is the
  // "one ledger, one guard" promise: a task cannot burn unlimited headless
  // jobs just because its deaths use the job-* vocabulary (Opus ship-check P1).
  // BRO-9199: a worker that could not log in is no evidence about the card.
  const { isLoginFailure } = require('./login-outage.js');
  return entries.filter(e => isDeadlikeEvent(e.event) && String(e.taskId) === String(taskId) && !isLoginFailure(e));
}

// ── INFRA vs SUBSTANTIVE dead attempts (card #1233) ─────────────────────────
// deadAttemptsForTask above (and DEAD_ATTEMPT_LIMIT below) treat every dead
// attempt as equal evidence about the TASK. dispatch-health.js's own
// measurement (card #1199) put the true cmux dead-launch rate at ~21% —
// almost entirely "the terminal surface never rendered, so the injected
// command never ran" (INFRA, nothing about the task) rather than "the
// session booted and then died" (SUBSTANTIVE, a real signal). At a 21%
// per-attempt infra rate, a perfectly healthy task draws two infra deaths in
// a row ~4.5% of the time and was getting permanently parked by
// deadDispatchGuard with advice ("shrink the scope") that has nothing to do
// with why it died.
//
// dispatch-attempts.js's foldAttempts (moved out of dispatch-health.js for
// exactly this — see that file's header) already computes the INFRA/
// SUBSTANTIVE split per launch attempt: a folded attempt with dead:true and
// unverified:true is the shape-1 pair (dead row + its own unverified launch
// row, written ~1-2ms apart — the wrapper process never appeared); dead:true
// with unverified:false is a shape-2 breadcrumb (a verified launch, found
// dead later by a sweep — the session ran before dying/going idle).
// classifyDeadAttemptsForTask reuses THAT classification rather than
// re-deriving the pairing window itself, matching this file's own
// "isDeadlikeEvent ... must all agree on what DEAD means" doctrine above.
//
// Grouped by (taskId, workspaceRef) rather than matched by raw dead-row
// timestamp: foldAttempts already does the hard part (claiming each dead row
// against exactly one attempt, handling recycled-ref ambiguity with its own
// last-match-at-or-before rule and excluding remap-superseded attempts) —
// re-deriving that matching a second time here previously risked
// mismatching a dead row against an unrelated attempt on a reused ref
// (caught in this card's own plan review). Scoping candidates to this task's
// own workspaceRef collapses that ambiguity to "exactly one candidate" in
// every real case; if a ref is somehow reused twice for the SAME task with
// two different outcomes (candidates.length !== 1), or the dead row can't be
// matched to any folded attempt at all (e.g. a rotated/truncated ledger),
// this fails CLOSED to SUBSTANTIVE — never silently drops a death, and never
// risks misreading an unclassifiable one as a free infra retry.
//
// ── Contradicted dead rows (BRO-2599) ───────────────────────────────────────
// opts.contradictedDeadKeys is a Set of `${workspaceRef}|${ts}` strings for
// 'dead' rows PROVEN false by an independent source outside this ledger: the
// buried worker's own later Linear session-report comment landing on the same
// issue with no re-dispatch in between (audit-false-dead-ledger-rows.js, added
// by BRO-2575, is what derives this set — a worker cannot report back after
// dying before it reported). A matching row is dropped from BOTH buckets
// entirely, never reclassified as 'infra' — this is the one deliberate
// exception to this function's own fail-closed doctrine two paragraphs up.
// That doctrine exists for UNCERTAIN rows ("can't tell, so assume the worse
// case"); a contradicted row isn't uncertain, it's disproven, so counting it
// toward EITHER limit (including INFRA_DEAD_ATTEMPT_LIMIT) would still be
// penalizing a task for a journal entry that never should have existed.
// Filtering happens on the DERIVED workspaceDeaths list below, never by
// stripping `entries` itself before foldAttempts(entries) runs a few lines
// down — foldAttempts must see the ledger's true, unmodified shape (including
// the contradicted row) or a sibling dead row sharing the same recycled
// workspaceRef would silently see a different `matches.length` and flip to
// fail-closed-substantive for the wrong reason (plan review catch).
// Default empty Set: every existing caller (bsc-prune.js, bsc-reconcile.js,
// dispatch-guards.js's deadDispatchGuard, dispatch-watchdog-core.js,
// dispatch-attempts.js) keeps calling this with 2 args and gets identical
// behavior to before this change.
function classifyDeadAttemptsForTask(taskId, entries, opts = {}) {
  const contradictedDeadKeys = opts.contradictedDeadKeys || null;
  const all = deadAttemptsForTask(taskId, entries);
  if (!all.length) return { substantive: [], infra: [] };
  // job-*-class deaths (job-failed/job-orphaned) have no workspaceRef and
  // only ever fire after job-spawned already ran — the wrapper unambiguously
  // executed, so these are always substantive.
  const jobDeaths = all.filter(e => e.event !== 'dead');
  let workspaceDeaths = all.filter(e => e.event === 'dead');
  if (contradictedDeadKeys && contradictedDeadKeys.size) {
    workspaceDeaths = workspaceDeaths.filter(e => !contradictedDeadKeys.has(`${e.workspaceRef}|${e.ts}`));
  }
  if (!workspaceDeaths.length) return { substantive: jobDeaths, infra: [] };

  const { attempts } = foldAttempts(entries);
  const candidatesByRef = new Map();
  for (const a of attempts) {
    if (!a.dead || !a.workspaceRef || String(a.taskId) !== String(taskId)) continue;
    if (!candidatesByRef.has(a.workspaceRef)) candidatesByRef.set(a.workspaceRef, []);
    candidatesByRef.get(a.workspaceRef).push(a);
  }

  const substantive = [...jobDeaths];
  const infra = [];
  for (const e of workspaceDeaths) {
    const matches = candidatesByRef.get(e.workspaceRef) || [];
    if (matches.length !== 1) { substantive.push(e); continue; } // fail closed
    const match = matches[0];
    // unverified:true alone is not sufficient: foldAttempts also marks a
    // shape-3 launch (#705 slow-boot — wrapper was STILL RUNNING at write
    // time, so unverified but no immediate dead pair) as dead+unverified if
    // an UNRELATED sweep later finds it idle and attaches a breadcrumb via
    // its shape-2 last-match-at-or-before fallback — that breadcrumb can
    // land minutes, hours, or days later. That is not "the terminal surface
    // never rendered"; the wrapper was observed running, so it belongs in
    // SUBSTANTIVE. Verified against the real ledger (2026-08-11): 2 of 56
    // dead+unverified attempts have a >PAIR_WINDOW_MS gap to their dead row
    // (up to ~9 days) — without this second check those wrongly read as free
    // infra retries. Require the SAME proximity foldAttempts itself uses to
    // call something a genuine shape-1 pair.
    const deadTs = Date.parse(e.ts || '');
    const isInfra = match.unverified && Number.isFinite(deadTs) && Math.abs(match.ts - deadTs) <= PAIR_WINDOW_MS;
    (isInfra ? infra : substantive).push(e);
  }
  return { substantive, infra };
}

function substantiveDeadAttemptsForTask(taskId, entries) {
  return classifyDeadAttemptsForTask(taskId, entries).substantive;
}

// A genuinely wedged host (cmux itself broken, not any one task) must still
// stop retrying eventually instead of hammering a dead launcher forever, even
// though infra deaths no longer count toward DEAD_ATTEMPT_LIMIT. At the
// measured ~21% true infra rate, INFRA_DEAD_ATTEMPT_LIMIT consecutive infra
// deaths with zero successes in between is astronomically unlikely
// (0.21^10 ≈ 1.7e-7) for a task that isn't actually wedged — this is a
// circuit breaker, not a normal-operation ceiling.
const INFRA_DEAD_ATTEMPT_LIMIT = 10;

// The single decision every DEAD_ATTEMPT_LIMIT enforcement site in this
// codebase should compute from, so the substantive/infra split (and the
// infra ceiling) can't drift between bsc-next.js, bsc-prune.js,
// bsc-reconcile.js and dispatch-watchdog-core.js. Callers own their own
// message wording; this owns only the counts and the blocked/reason verdict.
function dispatchCapDecision(taskId, entries, opts = {}) {
  const { substantive, infra } = classifyDeadAttemptsForTask(taskId, entries, opts);
  if (substantive.length >= DEAD_ATTEMPT_LIMIT) return { blocked: true, reason: 'substantive', substantive, infra };
  if (infra.length >= INFRA_DEAD_ATTEMPT_LIMIT) return { blocked: true, reason: 'infra', substantive, infra };
  return { blocked: false, reason: null, substantive, infra };
}

// Events that represent one dispatch ATTEMPT for a task, across both the
// cmux-tab path (bsc-next.js's 'launch'/'dead') and the --headless path
// (bsc-runner.js's job-* vocabulary). Other ledger events ('prune',
// 'vanish-epoch', 'vanished', 'prune-closed', 'remapped', 'restart-hold')
// describe what happened to a WORKSPACE/CARD after a launch, not a fresh
// attempt, and are deliberately excluded from this set.
function isAttemptEvent(event) {
  return event === 'launch' || isDeadlikeEvent(event)
    || event === JOB_EVENTS.SPAWNED || event === JOB_EVENTS.DONE || event === JOB_EVENTS.RETRIED
    // ABANDONED is deliberately excluded from isDeadlikeEvent (see its own
    // comment — a lease-held abandon must not burn a DEAD_ATTEMPT_LIMIT
    // strike), but it is still very much an ATTEMPT: without this,
    // latestAttemptForTask skips straight past it to the ORIGINAL launch row,
    // so isLatestDispatchDead below never sees that the most recent attempt
    // never actually ran (card #1454 ship-check finding).
    || event === JOB_EVENTS.ABANDONED;
  // BRO-4075: LANDED_ACKED/LANDED_BEFORE_DISPATCH are deliberately NOT added
  // here, even though they are what a first version of this fix added, and
  // even though they're the direct cause of the false-reopen bug this card
  // is about (see resolveDeadAttempt's landedAckOverridesDeath below, which
  // IS the fix). Two independent adversarial reviews (Codex + a QA subagent)
  // caught that this file has FOUR callers of latestAttemptForTask, not one,
  // and blanket-widening "attempt" broke two of them:
  //   1. linear-dispatch.js's hasLiveLedgerEntry() has a JOB_EVENTS.DONE
  //      carve-out for "finished, not live" but none for these two — with
  //      them as attempt events, a task whose latest row is landed-acked
  //      (no workspaceRef, so terminalForLaunch can't rescue it) read as
  //      "live" forever, making linear-next.js refuse a legitimate future
  //      re-dispatch on an already-finished task with a factually wrong
  //      "live" refusal. NOT hypothetical: the real ledger carries 28
  //      landed-acked rows in exactly this shape.
  //   2. `ack-landed --job-id` deliberately supports acking an OLDER job's
  //      landing even after a NEWER, independent dispatch attempt exists on
  //      the same taskId (ack-landed-core.js's rowsForJobId). Because
  //      latestAttemptForTask matches by taskId only, an old job's ack could
  //      win the "latest attempt" comparison outright and hide a genuinely
  //      failed, unrelated LATER attempt from dead-completion detection.
  // The scoped override below fixes the exact BRO-4065 shape without either
  // side effect: it never changes what latestAttemptForTask/isAttemptEvent
  // return for ANY caller, so hasLiveLedgerEntry, linear-started-zombie-
  // sweep.js, and linear-next.js's log line are all untouched by this fix.
}

// BRO-4075: does an ack-family row (LANDED_ACK_EVENTS) mean deadAttempt (the
// task's true latest dispatch attempt, dead-shaped) no longer drives a
// reopen/redispatch? For LANDED_ACKED it proves the attempt was not really
// dead; for LANDED_OUTSIDE_DISPATCH (BRO-4662) the attempt DID fail, but the
// card's work landed by another route, so nothing is left to redispatch. Scoped to deadAttempt's OWN jobId, not "any ack for this
// taskId" — see isAttemptEvent's comment above for why a taskId-only match
// would be wrong. ack-landed.js always writes a row's jobId from the
// ledger's own newest/launch row at ack time (ack-landed-core.js's
// decideAck/decideAlreadyLanded), so a normal (non --job-id-scoped) ack of
// the current dead attempt naturally matches here. Must be written STRICTLY
// AFTER the dead attempt — an ack can only certify work that already
// happened.
function landedAckOverridesDeath(taskId, deadAttempt, entries) {
  if (!deadAttempt || !deadAttempt.jobId) return false;
  const deadTs = Date.parse(deadAttempt.ts || '');
  for (const e of entries || []) {
    if (!e || typeof e !== 'object') continue;
    if (String(e.taskId) !== String(taskId)) continue;
    if (!LANDED_ACK_EVENTS.has(e.event)) continue;
    if (e.jobId !== deadAttempt.jobId) continue;
    const ts = Date.parse(e.ts || '');
    if (Number.isFinite(deadTs) && Number.isFinite(ts) && ts <= deadTs) continue;
    return true;
  }
  return false;
}

// The most recent dispatch-attempt entry for a task, or null if it was never
// dispatched through bsc-next/bsc-runner (manual/owner-typed work this has no
// opinion on). Walks entries in FILE ORDER and lets the last match win —
// appendEntry always appends, so the ledger is already chronological — rather
// than re-sorting by `ts` the way a first draft of this did: readEntries()
// already tolerates corrupt/partial lines, and a ts-sort trusts a field that
// can be missing or malformed on exactly those lines. Matches this file's own
// lastByRef/foldJobs/openTaskWorkspaceLaunches convention (last-in-array
// wins), not a new one (Opus second-opinion review, card #1144).
//
// opts.beforeTs (card #1770/task #1701 incident): optional ISO cutoff — an
// attempt entry whose own `ts` is strictly after it is skipped, so "latest"
// means "latest AS OF that moment" rather than "latest ever". Without this,
// a task that completed via an earlier healthy attempt and was later
// mistakenly re-dispatched (a redispatch that then died) reads as if its
// completion itself never ran — see isLatestDispatchDead below. Absent or
// unparseable beforeTs is a no-op: identical to today's unfiltered behavior.
function latestAttemptForTask(taskId, entries, opts = {}) {
  const cutoffTs = opts.beforeTs ? Date.parse(opts.beforeTs) : NaN;
  const hasCutoff = Number.isFinite(cutoffTs);
  let latest = null;
  for (const e of entries || []) {
    if (!e || typeof e !== 'object') continue;
    if (String(e.taskId) !== String(taskId)) continue;
    if (!isAttemptEvent(e.event)) continue;
    if (hasCutoff) {
      const ts = Date.parse(e.ts || '');
      if (Number.isFinite(ts) && ts > cutoffTs) continue;
    }
    latest = e;
  }
  return latest;
}

function isDeadShapedAttempt(e) {
  return isDeadlikeEvent(e.event)
    || (e.event === 'launch' && e.unverified === true)
    // An abandoned attempt (lease-held / pre-spawn exception) never actually
    // ran, same as a dead cmux launch — a caller checking "did the LATEST
    // attempt run" (dispatch-dead-launch-guard.js's completion guard) must
    // not trust a task marked completed off the back of one.
    || e.event === JOB_EVENTS.ABANDONED;
}

// True when the task's MOST RECENT dispatch attempt never actually ran.
// Card #1144: bsc-next's failedLaunchEntries() writes a 'dead' entry
// immediately followed by an unverified:true 'launch' entry for the SAME
// failed attempt (see that function's header) — the 'launch' entry lands
// last in file order, so it (not 'dead') is what latestAttemptForTask
// returns; the unverified:true check below is what still recognizes it as
// dead. A plain verified 'launch' (no unverified flag), or a live/finished
// job event (job-spawned/job-done/job-retried), as the latest attempt is NOT
// dead — a later successful redispatch always supersedes earlier deaths, so
// a task that died once and was then legitimately redispatched is never
// blocked forever. No attempt recorded at all → NOT dead.
//
// opts.beforeTs (card #1770/task #1701 incident): deliberately NOT passed
// straight to latestAttemptForTask — the true latest-ever attempt is always
// checked FIRST. Cmux workspace remaps (see remapEntries()) can rewrite a
// perfectly healthy, still-running attempt's 'launch' timestamp to a moment
// AFTER the task's own completion (a remap is bookkeeping on the SAME
// attempt, not a new one) — a raw ts>beforeTs filter would wrongly discard
// that healthy attempt and fall back to an earlier dead one, manufacturing a
// false dead-completion where none exists (caught live against production
// ledger data: tasks #1115/#1709 both false-flagged this way before this
// two-phase check was added). The cutoff is only consulted as a FALLBACK,
// and only when the real latest-ever attempt is itself dead-shaped AND its
// own ts is after the cutoff — i.e. only for a stale re-dispatch of already-
// finished work (the #1701 shape), never for an in-progress/remapped one.
// Returns the actual dead-shaped attempt ENTRY that isLatestDispatchDead's
// decision is based on (or null if the latest attempt isn't dead) — same
// two-phase beforeTs/cutoff logic as that function, factored out so a
// caller that needs to know WHICH ledger event was dead (not just true/
// false) can key off its own `ts` (card #1795: reconcile-dead-completions.js's
// REOPEN_MARKER idempotency needs to distinguish "this exact dead-dispatch
// event was already handled" from "a NEW dead completion happened since").
function resolveDeadAttempt(taskId, entries, opts = {}) {
  const latest = latestAttemptForTask(taskId, entries);
  if (!latest) return null;
  if (!isDeadShapedAttempt(latest)) return null;
  // BRO-4075: an ack-landed row for THIS SPECIFIC dead-shaped attempt (same
  // jobId, written after it) proves it did land — see landedAckOverridesDeath.
  if (landedAckOverridesDeath(taskId, latest, entries)) return null;

  if (opts.beforeTs) {
    const cutoffTs = Date.parse(opts.beforeTs);
    const latestTs = Date.parse(latest.ts || '');
    if (Number.isFinite(cutoffTs) && Number.isFinite(latestTs) && latestTs > cutoffTs) {
      const atCutoff = latestAttemptForTask(taskId, entries, opts);
      if (!atCutoff || !isDeadShapedAttempt(atCutoff)) return null;
      if (landedAckOverridesDeath(taskId, atCutoff, entries)) return null;
      return atCutoff;
    }
  }
  return latest;
}

function isLatestDispatchDead(taskId, entries, opts = {}) {
  return Boolean(resolveDeadAttempt(taskId, entries, opts));
}

// The single newest ledger row for a task, of ANY event type — unlike
// latestAttemptForTask (isAttemptEvent-filtered, so it never returns a
// landed-acked/landed-before-dispatch row; see those events' own docstrings:
// "not a job- event", deliberately outside isAttemptEvent). BRO-4076: the
// p01-backlog watchdog needs to know a card's true newest outcome, including
// those two events, to stop re-selecting a card ack-landed.js already marked
// landed-acked while the Linear issue itself is still open (ack-landed.js
// only posts a comment; it never flips Linear state).
//
// Exact taskId string equality — FILE ORDER, last match wins, same
// convention as launchByRef/latestAttemptForTask/ledgerPrecondition's
// `newest` (ack-landed-core.js:130). Deliberately NOT ack-landed-core.js's
// rowsForRef ref-suffix matching (`tid === want || tid.endsWith(':' + want)`)
// — that exists to accept a bare CLI ref like "BRO-N" against a full
// "linear:BRO-N" taskId. Every caller here already has the full taskId
// string (dispatch-watchdog-core.js's `open`/`ownerParked`/`wdParked`/
// `claimPending` maps are all keyed the same way), so a suffix match would
// only risk a false positive on a numeric Notion-mirror id that happens to
// end in another task's Linear number.
function newestRowForTask(taskId, entries) {
  const want = String(taskId);
  let latest = null;
  for (const e of entries || []) {
    if (!e || typeof e !== 'object') continue;
    if (String(e.taskId) !== want) continue;
    latest = e;
  }
  return latest;
}

// LAST-MATCH, not first (card #960: cmux recycles workspaceRef across
// restarts/renumberings — a ref last launched onto task A months ago can be
// re-issued onto task B today. First-match would attribute every consumer
// (deadBreadcrumbs, pruneClosedEntry, bsc-status display, the no-payload
// reaper, sweepVanished's remap) to the wrong, long-dead task, most
// damagingly poisoning deadAttemptsForTask counts: a healthy task inherits a
// stranger's death count while the actually-dying task's count stays clean.
function launchByRef(workspaceRef, entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.event === 'launch' && e.workspaceRef === workspaceRef) return e;
  }
  return null;
}

// Cross-reference bsc-prune's idle (no live claude, un-✅-marked) workspaces
// against the ledger's launch records, and return the NEW 'dead' breadcrumbs
// to append — one per idle workspace that (a) was actually launched by
// bsc-next.js and (b) doesn't already have a recorded death. Idempotent
// across repeated bsc-prune runs: a workspace only ever contributes one dead
// breadcrumb, however many times the sweep re-scans it.
//
// Idempotency is scoped to the CURRENT launch, not the ref (card #960): a
// ref-only alreadyDead set would let one stale 'dead' entry from an EARLIER,
// recycled occupant of this ref permanently suppress every future breadcrumb
// for it — the opposite failure from first-match, but just as poisonous,
// since a genuinely dying later task would then never trip
// deadAttemptsForTask at all.
// ANY terminal event, not just 'dead' (task #1904, 2026-08-26). cmux RECYCLES
// workspace refs, and this function's only question was "is there already a
// death for this ref since its launch?" — so once a finished dispatch's ref
// was handed to a brand-new, unrelated tab, the next sweep that found that tab
// idle journaled a death against the OLD task, hours after it had completed.
// Live: #1887 and #1888 both finished (prune-closed, ✅ titles, 05:03Z/05:16Z)
// and were journaled dead at 13:19:55Z on refs cmux had reassigned to
// ZZ-probe tabs; 11 such rows since 08-19. Those rows are not merely a
// metric artifact — deadAttemptsForTask() counts RAW 'dead' rows by taskId, so
// each one burns one of the task's two DEAD_ATTEMPT_LIMIT dispatch attempts.
// This is the rule vanishedEntries() below already states for itself ("Only
// launches with no terminal entry recorded after them, which is what makes
// ✅-then-closed workspaces (prune-closed) immune"); deadBreadcrumbs was the
// one ref-reconciling function in this file still gating on a bare
// already-dead check instead of TERMINAL_LAUNCH_EVENTS.
//
// Still scoped to the CURRENT launch, never the ref (card #960): the
// comparison is against THIS launch's ts, so one stale terminal row from an
// earlier occupant of a recycled ref cannot suppress a genuinely dying later
// task's breadcrumb.
// THIRD SIGNAL — the OS process table (BRO-2575, 2026-08-31)
// ─────────────────────────────────────────────────────────────────────────
// The `idleWorkspaces` handed to this function are "dead by BOTH signals"
// per cmux-workspaces.checkLiveness. That dual-signal design (cards
// #559/#564) rests on the two signals being INDEPENDENT — but they are not:
// claudeAliveIn reads `cmux top --processes` and terminalSurfaceAliveIn reads
// `cmux read-screen`, both over the same socket, from the same daemon. When
// cmux itself degrades, both go quiet together and every live session in the
// fleet reads as dead at once.
//
// That is not hypothetical. On 2026-08-31T00:55:32Z one sweep journaled
// 'dead' for FIVE workspaces in the same 2ms — every dispatch launched in the
// preceding 20 minutes — while its "dead but un-marked" list jumped from 7
// workspaces to 25 and the `⚠ Registry desync` list of surface-ALIVE
// workspaces from the immediately preceding sweep dropped to zero. workspace:138
// (linear:BRO-2506) was in that batch; it committed its fix at 00:53Z and
// posted its session report at 01:31Z, 36 minutes after being declared dead.
// The false row then drove a wasted --force opus re-dispatch at 02:15Z.
// Across the whole ledger 52 of 61 sweep batches journal exactly ONE task;
// every batch of 3+ is one of these correlated misreads.
//
// A per-workspace predicate cannot fix this, and it is worth being precise
// about why: a live session whose terminal surface cmux has EVICTED and a
// #1199 husk whose surface NEVER RENDERED emit the identical pair of cmux
// signals (no process row, read-screen throwing "Terminal surface not
// found"). Narrowing either signal to spare the first necessarily strands the
// second — and nothing else reaps husks, since sweepNoPayload swallows the
// read-screen throw into an empty screen (never flagging) and sweepVanished
// only fires once a ref leaves the listing, which an open husk never does.
//
// What DOES separate them is a signal that is not cmux's to lie about. The
// bash wrapper cmux-launch.js writes runs as the foreground parent of the real
// claude process for the session's whole lifetime, so its presence in `ps` is
// ground truth about THIS launch — cmux-launch.js already calls it "ground
// truth, independent of cmux's internal bookkeeping" and gates every launch
// on it (computeStrictAliveness). This wires the same check into the death
// path: refuse to journal a death for a workspace whose wrapper is still
// running. Evicted-surface live session -> wrapper alive -> spared. Husk ->
// no wrapper -> journaled, and the zombie sweep still reaps it. Genuine mass
// death -> no wrappers -> all journaled, so there is no stall.
//
// isWrapperAlive is OPTIONAL and defaults to "no opinion": callers that don't
// pass it (and launches predating the ledger's `marker` field) keep the exact
// pre-BRO-2575 behaviour rather than silently losing breadcrumbs. Suppressions
// are reported through opts.onSuppressed — bsc-prune prints them, because a
// suppression is direct evidence of the cmux desync and must never be silent.
// The RETURN stays a plain array of breadcrumbs: every caller and a dozen
// existing tests compare it with deepEqual, which an extra own property on the
// array would break.
// Kill switch, matching ZOMBIE_TAB_SWEEP_DISABLED / NO_PAYLOAD_REAPER_DISABLED.
// This check can only ever SUPPRESS a death, so a bug in it strands tabs and
// tasks rather than killing them — but "strands forever" is still an outage,
// and every other behaviour-changing sweep in this fleet ships with a way to
// turn it off without a deploy (ship-check, Codex P1).
function wrapperCheckDisabled() {
  return process.env.DEAD_WRAPPER_CHECK_DISABLED === '1';
}

// Shared BRO-2575 predicate: does this launch's wrapper process vouch that the
// session is still alive? Used by deadBreadcrumbs (bsc-prune + checkDeadDispatch)
// AND bsc-reconcile, which re-dispatches with --force off the same cmux-only
// verdict — one predicate rather than two hand-rolled copies (CLAUDE.md rule 15).
//
// launch.marker is either a wrapper cmd-file basename or, for a launch the
// BRO-2885 seed-signature tie-breaker verified (its wrapper already gone), an
// encoded `claude-seed:v1:<claudeStartMs>:<signature>` marker (BRO-9054). Both
// are resolved by cmux-launch.makeSeedProcessProbe, so this predicate stays one
// opaque-marker call; the encoded form matches only a claude that started
// within seconds of the journaled instant, never a later same-seed session.
//
// Every "no" answer means "no positive evidence of life", never "proved dead":
// no probe, no launch, a launch predating the `marker` field, a throwing probe,
// or the kill switch all fall back to whatever the caller already believed.
function wrapperVouchesAlive(launch, isWrapperAlive) {
  if (wrapperCheckDisabled()) return false;
  if (typeof isWrapperAlive !== 'function') return false;
  if (!launch || !launch.marker) return false;
  try { return isWrapperAlive(launch.marker) === true; } catch { return false; }
}

// The launch that OWNS a ref right now — null once a terminal event has
// reconciled it. This is deadBreadcrumbs' own ownership rule, extracted so
// bsc-prune's idle filter applies exactly the same one (ship-check, Claude P1).
//
// Without it the filter strands husks permanently: cmux renumbers on restart,
// live session S moves workspace:138 -> workspace:120 (remapEntries writes a
// terminal row for 138), a dead husk lands on the recycled 138, launchByRef
// still returns S's launch, S's wrapper is alive in `ps` — so the husk is
// spared from `idle` forever, getting neither a breadcrumb nor a
// sweepZombieTabs close. deadBreadcrumbs would have skipped that ref as
// already-reconciled; the filter has to skip it for the same reason.
function unreconciledLaunchForRef(ref, entries, lastTerminal = null) {
  const launch = launchByRef(ref, entries);
  if (!launch) return null; // not a bsc-next auto-dispatch — not ours to judge
  const terminals = lastTerminal || lastByRef(entries, e => TERMINAL_LAUNCH_EVENTS.has(e.event));
  const term = terminals.get(ref);
  // A launch with no ts can't be ordered against anything; treat any terminal
  // row for the ref as already-reconciled rather than guessing — the
  // pre-existing `!e.ts || !launch.ts` fallback made the same choice.
  const reconciled = term && (!term.ts || !launch.ts || term.ts >= launch.ts);
  return reconciled ? null : launch;
}

// The terminal event that ended THIS task's launch, or null if none has been
// recorded — i.e. "has the ledger already journaled that this specific launch
// is over?". Returns the entry (not a boolean) so a caller can name the event
// and its timestamp when it explains a decision to a human.
//
// BRO-3045. isAttemptEvent above deliberately excludes 'vanished' /
// 'prune-closed' / 'remapped' because they describe what happened to a
// WORKSPACE, not a fresh attempt. That is correct for latestAttemptForTask,
// but it left linear-dispatch.js's hasLiveLedgerEntry with no way to see a
// death the ledger had already written: latestAttemptForTask skipped straight
// past the terminal row back to the stale 'launch', so the dispatch dedup
// guard called the task live forever. Measured on the live ledger 2026-09-08:
// 133 linear:BRO-* tasks were "already dispatched", 127 of them already
// carried one of these breadcrumbs (117 prune-closed, 8 vanished, 2 remapped)
// and the oldest was 630 hours old. Those cards could only be dispatched with
// --force. The breadcrumb was written; the reader threw it away.
//
// KEYED ON taskId AS WELL AS ref, unlike unreconciledLaunchForRef above.
// That helper asks a WORKSPACE-ownership question, so ref-scoping is right for
// it. This one asks a TASK question, and cmux recycles workspace:N across
// restarts — review measured 8 of the 133 whose launch ref was later
// re-launched by a different taskId, and for 8 the last same-ref terminal row
// belonged to a stranger (linear:BRO-2586 held workspace:59, task 75 recycled
// the ref weeks later and wrote 'remapped' onto it). A ref-only rule would
// read a stranger's death as this task's.
//
// A remapped-then-still-running task is structurally safe here: remapEntries
// writes 'remapped' AND a new same-taskId 'launch' for the new ref, so
// latestAttemptForTask returns the new launch and the old ref's terminal row
// is never consulted.
//
// Timestamp handling deliberately DIVERGES from unreconciledLaunchForRef's.
// That helper treats an unorderable pair as reconciled, which is right for it:
// its failure direction is stranding a husk. This helper's failure direction is
// dispatching a SECOND worker onto a card someone is already working, so it
// requires both timestamps to be present and parseable and the terminal row to
// be at-or-after the launch. Anything unorderable means "not proven over" and
// the task stays live. Adversarial review supplied the four sequences that
// forced this (each of which the looser `e.ts && launch.ts && e.ts < launch.ts`
// form got wrong, all in the dangerous direction):
//   launch(A,R,t10) -> prune-closed(A,R,t11) -> launch(A,R, ts missing)
//   launch(A,R,t10) -> prune-closed(A,R, ts missing) -> launch(A,R,t12)
//   launch(A,R,t10) -> prune-closed(A,R, malformed ts) -> launch(A,R,t12)
//   a terminal row appended before its launch by two concurrent writers
function terminalForLaunch(launch, entries) {
  if (!launch || !launch.workspaceRef) return null;
  const launchTs = Date.parse(launch.ts || '');
  if (!Number.isFinite(launchTs)) return null; // unorderable launch — never claim it is over
  let found = null;
  for (const e of entries || []) {
    if (!e || typeof e !== 'object') continue;
    if (!TERMINAL_LAUNCH_EVENTS.has(e.event)) continue;
    if (e.workspaceRef !== launch.workspaceRef) continue;
    if (String(e.taskId) !== String(launch.taskId)) continue;
    const ts = Date.parse(e.ts || '');
    if (!Number.isFinite(ts)) continue; // unorderable terminal — proves nothing
    // STRICTLY after. A terminal row sharing a timestamp with the launch is
    // ambiguous — it can be a relaunch onto the same ref in the same
    // millisecond as an older terminal — and the ambiguous answer must be
    // "still live", never "safe to dispatch a second worker".
    if (ts <= launchTs) continue;
    found = e; // last-wins, matching this file's lastByRef/launchByRef convention
  }
  return found;
}

// BRO-3481: terminalForLaunch above only recognizes the cmux-tab vocabulary
// (dead/vanished/prune-closed/remapped), which a --headless dispatch never
// writes at all — it finishes through JOB_EVENTS (job-done/job-failed/...)
// instead, keyed by taskId, not workspaceRef (job events carry no ref). A
// headless launch's own terminal signal therefore needs a separate lookup,
// not a workspaceRef match against the wrong vocabulary. Without this,
// dispatchCommentIsOurFinishedLaunch (linear-dispatch.js) could never
// recognize a successfully-finished headless dispatch as "ours, already
// done" — reproduced live on BRO-3431: a Linear issue reopened after its
// headless job reached job-done still refused re-dispatch with "it already
// looks dispatched", because the only finished-check available asked the
// wrong vocabulary and always came back empty.
//
// Deliberately a NARROWER set than TERMINAL_JOB_EVENTS (second-opinion
// review caught this): JOB_EVENTS.RETRIED means this jobId was SUPERSEDED by
// a brand-new job (see TERMINAL_JOB_EVENTS's own header above), not that the
// dispatch is over — a live successor could still be running. JOB_EVENTS.
// ABANDONED means this specific attempt never ran because something else
// held the lease, which says nothing about whether that something else is
// still live. Trusting either here would let this function call a launch
// "finished" while real work might still be in flight. This function only
// answers "is THIS SPECIFIC launch resolved" — hasLiveLedgerEntry (which
// reads the task's true LATEST attempt, not this one launch) is what
// actually decides current liveness, so this must fail toward "not
// resolved" for anything short of an unambiguous stop.
//
// Declared as `let`, assigned lower down (near TERMINAL_JOB_EVENTS) rather
// than here: it needs JOB_EVENTS, which isn't defined until later in this
// file, and this function isn't called until module load has finished.
let LAUNCH_FINISHED_JOB_EVENTS;

function terminalJobEventForLaunch(launch, entries) {
  if (!launch) return null;
  // Codex adversarial review (BRO-3481): JOB_EVENTS are only ever written by
  // bsc-runner.js's headless runner — a live CMUX launch shares the same
  // taskId namespace but is invisible to that runner's lease. Without this
  // guard, a later UNRELATED headless attempt on the same task (forced
  // manually, or the duplicate-tab hole this codebase's own "guard parity"
  // test exists to narrow) that fails at provisioning writes job-failed,
  // which would then wrongly read as proof the still-running cmux launch is
  // "over" — dismissing a genuinely live cross-machine warning. Headless
  // launches always carry this exact prefix (linear-next.js/bsc-next.js's
  // own `workspaceRef: \`headless:${taskId}\`` convention); a cmux launch's
  // workspaceRef never does.
  if (!launch.workspaceRef || !String(launch.workspaceRef).startsWith('headless:')) return null;
  const launchTs = Date.parse(launch.ts || '');
  if (!Number.isFinite(launchTs)) return null; // unorderable launch — never claim it is over
  let found = null;
  for (const e of entries || []) {
    if (!e || typeof e !== 'object') continue;
    if (!LAUNCH_FINISHED_JOB_EVENTS.has(e.event)) continue;
    if (String(e.taskId) !== String(launch.taskId)) continue;
    const ts = Date.parse(e.ts || '');
    if (!Number.isFinite(ts)) continue; // unorderable terminal — proves nothing
    if (ts <= launchTs) continue; // strictly after, same ambiguity rule as terminalForLaunch
    found = e; // last-wins
  }
  return found;
}

function deadBreadcrumbs(idleWorkspaces, entries, opts = {}) {
  const isWrapperAlive = typeof opts.isWrapperAlive === 'function' ? opts.isWrapperAlive : null;
  const onSuppressed = typeof opts.onSuppressed === 'function' ? opts.onSuppressed : null;
  const out = [];
  const lastTerminal = lastByRef(entries, e => TERMINAL_LAUNCH_EVENTS.has(e.event));
  for (const w of idleWorkspaces) {
    // Not a bsc-next auto-dispatch, or already reconciled by a terminal event
    // (prune-closed / vanished / remapped / an earlier death) — not ours to
    // journal either way. See unreconciledLaunchForRef.
    const launch = unreconciledLaunchForRef(w.ref, entries, lastTerminal);
    if (!launch) continue;
    if (wrapperVouchesAlive(launch, isWrapperAlive)) {
      if (onSuppressed) {
        try { onSuppressed({ workspaceRef: w.ref, taskId: launch.taskId, subject: launch.subject, marker: launch.marker, title: w.title }); }
        catch { /* a reporting failure must never change the sweep's verdict */ }
      }
      continue;
    }
    out.push({ event: 'dead', taskId: launch.taskId, subject: launch.subject, workspaceRef: w.ref, title: w.title });
  }
  return out;
}

// Entries to append when a dispatch launch FAILED verification (task #503).
// Before this, an unverified launch wrote nothing at all: the shell cmux left
// behind had no 'launch' record, so deadBreadcrumbs() skipped it ("not a
// bsc-next auto-dispatch — not ours to journal") and deadAttemptsForTask()
// counted zero deaths however many times the task was blind-redispatched.
// That is how #334's guard shipped armed and still let 10 orphan auto-shells
// and 4 duplicate dispatches accumulate on 2026-07-26.
//
// Two entries, on purpose:
//   'dead'   — makes the attempt COUNT right now, without waiting for a sweep.
//   'launch' — makes the leftover shell ATTRIBUTABLE to this task, so a later
//              bsc-prune sweep can name it instead of listing a mystery tab.
//
// ORDER MATTERS: 'dead' is written FIRST (Opus ship-check blocker, Codex).
// These are two separate appends, so a bsc-prune sweep can interleave between
// them. With 'launch' first, a sweep landing in the gap would see a launch with
// no recorded death, emit its OWN 'dead' breadcrumb, and deadAttemptsForTask()
// would then count TWO deaths for a single failed launch — tripping the
// 2-death guard off one bad dispatch. Writing 'dead' first makes every
// interleaving safe: a sweep in the gap finds no launch record for the ref and
// skips it ("not ours to journal"); any later sweep sees the existing 'dead'
// and skips it as already-recorded. No lock needed.
//
// Returns [] when cmux left no workspace behind (nothing to attribute).
function failedLaunchEntries({ taskId, subject, workspaceRef, model = null, verifyCmd = null, verifyReason = null, notionId = null, failureReason = null, deadConfirmed = true, marker = null }) {
  if (!workspaceRef) return [];
  const base = { taskId: String(taskId), subject, workspaceRef, failureReason };
  // marker (BRO-2575, ship-check catch): the deadConfirmed=false branch below
  // is literally "verification gave up while this launch's wrapper was STILL
  // RUNNING" — the highest-value case for a later sweep's wrapper cross-check,
  // and the one most likely to be wrongly journaled dead without it.
  const launch = { event: 'launch', ...base, model, verifyCmd, verifyReason, notionId, marker, unverified: true };
  // deadConfirmed=false is the card #705 slow-boot case: verification gave up
  // while this launch's wrapper process was STILL RUNNING, so the workspace is
  // very likely booting a real session. Recording a 'dead' breadcrumb for it
  // would be a lie with teeth — it feeds the 2-death dispatch guard and marks
  // a LIVE shell as a corpse for the pruner. The unverified launch entry still
  // lands, so the attempt is tracked and attributable.
  return deadConfirmed ? [{ event: 'dead', ...base, title: null }, launch] : [launch];
}

// ── Owner-closed workspaces (task #578) ────────────────────────────────────
// deadBreadcrumbs above can only see workspaces cmux STILL LISTS. When the
// owner closes a tab it leaves the list entirely, so its 'launch' entry was
// orphaned: deadAttemptsForTask() counted zero deaths and the dispatch guard
// re-opened the same card, forever (owner report 2026-08-02 — 17 launches in
// one day, 194 distinct launch refs against 26 live workspaces).
//
// A closed tab is an OWNER SIGNAL ("stop working this card"), not a failure,
// so it deliberately does NOT join the DEADLIKE set — burning one of two
// retries would mean closing a tab twice to make it stop. It parks instead.
//
// Absence is weak evidence (the whole #559/#564/#567 bug family came from
// trusting one liveness signal), so three things fence this in:
//   1. Only workspace-shaped refs. 'headless:N' and ref-less launches are
//      never in a cmux listing and would park instantly — they belong to the
//      headless-liveness half of #578, not here.
//   2. Only launches newer than a recorded epoch. Without this the first
//      sweep parks every historically-closed tab, including ones that closed
//      because they FINISHED.
//   3. Only launches with no terminal entry recorded after them, which is
//      what makes ✅-then-closed workspaces (prune-closed) immune.
const WORKSPACE_REF_RE = /^workspace:\d+$/;

// Events that end a launch's life. Any of these recorded AFTER a launch means
// that launch is already reconciled and needs no vanished breadcrumb.
// 'remapped' (task #883) is terminal for the OLD ref a renumber replaces —
// see remapEntries() below for why leaving it non-terminal reopens the exact
// bug this file's park guard exists to close.
const TERMINAL_LAUNCH_EVENTS = new Set(['dead', 'vanished', 'prune-closed', 'remapped']);

function isWorkspaceRef(ref) {
  return typeof ref === 'string' && WORKSPACE_REF_RE.test(ref);
}

// Last entry per workspaceRef matching `pred`, restricted to workspace:N refs
// (unlike launchByRef, which also matches headless:N and ref-less launches).
// Last-wins, same as launchByRef, because cmux refs are only monotonic until
// someone reinstalls it — after a counter reset, workspace:12 can belong to a
// 2026-07 task and a 2026-09 one, and the recent launch is the one a sweep is
// reconciling.
function lastByRef(entries, pred) {
  const m = new Map();
  for (const e of entries) {
    if (!isWorkspaceRef(e.workspaceRef) || !pred(e)) continue;
    m.set(e.workspaceRef, e);
  }
  return m;
}

// Timestamp this machine started trusting absence-means-closed. Returns null
// when unset, which every caller must treat as "do not sweep" — see
// vanishedBreadcrumbs' fail-closed guard.
function vanishEpoch(entries) {
  const e = entries.find(x => x.event === 'vanish-epoch');
  return e ? e.ts : null;
}

function vanishEpochEntry() {
  return { event: 'vanish-epoch', taskId: 'epoch' };
}

// How long the pre-epoch exclusion below holds. The epoch's job is a ONE-TIME
// guard against the first sweep after rollout mass-parking ~150 historical
// tabs that had already closed normally before #578 existed to record a
// terminal event for them. That job is done the moment the first sweep
// completes. A permanent (unbounded) exclusion instead makes epochTs a dead
// line in the sand: ANY task launched before it can never be parked again,
// however long its tab has been gone — card #801's root cause (health check
// "Stuck work: orphaned in-progress cards" never clearing; #434/#752/#758/#832
// were still "in flight" 6-14 days after their pre-epoch launch, ledger-wise
// immortal). 72h comfortably exceeds a normal session's runtime, so it never
// races a legitimately-long session, while still letting truly-dead pre-epoch
// history rejoin the same re-validate/ratio-guard/renumber protections every
// post-epoch launch already relies on.
const HISTORICAL_EXCLUSION_GRACE_MS = 72 * 60 * 60 * 1000;

// `liveRefs`: Set of workspace refs cmux currently lists. Returns the NEW
// 'vanished' breadcrumbs to append — one per launched-but-absent workspace.
// Idempotent: a ref only ever contributes one breadcrumb, because the
// breadcrumb itself is a terminal event for the next sweep.
//
// `now` (ms epoch) is required, matching this file's own detectLauncherOutage
// and dispatch-watchdog-core.js's planSweep — a silent default would let a
// caller forget it and keep getting the (soon-to-be-legacy) permanent-
// exclusion behavior with no signal, masking exactly the bug class this
// grace window exists to fix.
//
// opts.isWrapperAlive / opts.onSuppressed (BRO-2649): same THIRD SIGNAL guard
// deadBreadcrumbs already applies (see its header for the 2026-08-31
// blackout), extended to the vanished path — a cmux blackout doesn't just
// make live workspaces read as dead, it can drop them out of the live
// listing entirely, which is exactly vanishedBreadcrumbs' trigger condition.
// Reuses the SAME wrapperVouchesAlive() predicate deadBreadcrumbs uses (one
// guard, not two hand-rolled copies — CLAUDE.md rule 15), and stays optional
// with the identical "no opinion" default so every existing caller (only
// bsc-prune.js today) that doesn't pass it keeps today's exact behavior.
function vanishedBreadcrumbs(liveRefs, entries, opts = {}) {
  if (!(liveRefs instanceof Set)) {
    throw new Error('vanishedBreadcrumbs requires a Set of live workspace refs');
  }
  const { epochTs = null, now } = opts;
  const isWrapperAlive = typeof opts.isWrapperAlive === 'function' ? opts.isWrapperAlive : null;
  const onSuppressed = typeof opts.onSuppressed === 'function' ? opts.onSuppressed : null;
  if (!Number.isFinite(now)) throw new Error('vanishedBreadcrumbs requires now (ms epoch)');
  // Fail closed on both "no epoch recorded" and "cmux listed nothing". An
  // empty listing is indistinguishable from cmux being restarted, crashed, or
  // mid-reinstall — and that is precisely the moment when every ref on the
  // machine looks vanished at once.
  if (!epochTs || liveRefs.size === 0) return [];
  // NaN epochMs (malformed epoch entry) must fail CLOSED — never let a bad
  // timestamp accidentally expire the grace and mass-park pre-epoch history.
  const epochMs = Date.parse(epochTs);
  const graceExpired = Number.isFinite(epochMs) && (now - epochMs) >= HISTORICAL_EXCLUSION_GRACE_MS;

  // Per-task liveness view: if a DIFFERENT, still-open launch for the same
  // taskId is CURRENTLY LIVE (in liveRefs), any other ref for that task is
  // superseded, not vanished — parking it would flip the Notion card to
  // Paused while a newer session is actively working the task under its own
  // ref. vanishedBreadcrumbs iterates per-REF (below), so without this a
  // stale pre-epoch ref surviving the grace above could independently
  // "vanish" even though the task moved on (ship-check catch, card #801).
  //
  // Requiring liveRefs.has() (not just "no terminal event yet") matters: a
  // newer launch that's ALSO absent from liveRefs is exactly as dead as the
  // one being considered — treating its mere existence as "superseding"
  // would suppress the older ref (which may carry the notionId Notion needs
  // to update) while the newer ref becomes its own candidate and, lacking a
  // notionId, parks in the ledger only — silently reproducing the exact
  // "Notion card stuck forever" bug this fix exists to close (Codex
  // adversarial review catch, card #801 ship-check).
  const openByTask = openTaskWorkspaceLaunches(entries);

  const lastTerminal = lastByRef(entries, e => TERMINAL_LAUNCH_EVENTS.has(e.event));
  const out = [];
  for (const [ref, launch] of lastByRef(entries, e => e.event === 'launch')) {
    if (liveRefs.has(ref)) continue;                       // still on screen
    if (!launch.ts) continue;
    if (launch.ts < epochTs && !graceExpired) continue;    // pre-epoch history is not ours to park (yet)
    const openElsewhere = openByTask.get(String(launch.taskId));
    if (openElsewhere && openElsewhere.workspaceRef !== ref && liveRefs.has(openElsewhere.workspaceRef)) continue; // superseded by a newer LIVE launch
    const term = lastTerminal.get(ref);
    if (term && term.ts >= launch.ts) continue;            // already reconciled
    // Wrapper check LAST, same order as deadBreadcrumbs: only reached once
    // ownership/supersession/reconciliation have already cleared this ref, so
    // a suppression reported via onSuppressed always means "this ref was
    // actually about to be journaled vanished" — never noise about a ref that
    // was never a real candidate.
    if (wrapperVouchesAlive(launch, isWrapperAlive)) {
      if (onSuppressed) {
        try { onSuppressed({ workspaceRef: ref, taskId: launch.taskId, subject: launch.subject, marker: launch.marker }); }
        catch { /* a reporting failure must never change the sweep's verdict */ }
      }
      continue;
    }
    out.push({
      event: 'vanished',
      taskId: launch.taskId,
      subject: launch.subject,
      workspaceRef: ref,
      notionId: launch.notionId || null,
      // BRO-3431: linear-next.js's own 'launch' entries already carry this
      // (issue.identifier) — copied through so a vanished Linear-dispatched
      // tab can be parked on its real board, not silently dropped the way it
      // was before (bsc-prune.js's park loop only ever checked notionId).
      linearId: launch.linearId || null,
    });
  }
  return out;
}

// Terminal entry for a workspace bsc-prune is about to close because it is
// ✅-marked (i.e. FINISHED). Written BEFORE the close, for the same reason
// failedLaunchEntries writes 'dead' before 'launch': the two writes are
// separate appends and a concurrent sweep can land between them. Written
// after the close, that sweep would see a launched, absent, unreconciled ref
// and park a card whose work is already done.
//
// READER BEWARE (BRO-3218 / BRO-3228): this row is written for EVERY ✅ tab
// the sweep sees, including ones pruneDone then SKIPS (live claude mid-turn,
// selected, owner-opened). A 'prune-closed' row is therefore NOT proof the
// tab was closed — on 2026-09-08 one was misread that way twice. The truth
// is the sweep's "Closed N / Skipped N" lines in ~/Library/Logs/bsc-autoprune.log.
function pruneClosedEntry(workspace, entries) {
  const launch = launchByRef(workspace.ref, entries);
  if (!launch) return null; // not a bsc-next auto-dispatch — not ours to journal
  // Idempotence for the scheduled auto-prune tick (owner escalation
  // 2026-08-02): a ✅ workspace bsc-prune SKIPS (live claude) used to get a
  // fresh terminal breadcrumb on every sweep — harmless at owner-run cadence,
  // ~288 duplicate lines/day/ref at a 5-min tick. Same already-reconciled
  // rule vanishedBreadcrumbs applies: a terminal entry at or after this
  // launch means the ref is journaled and needs nothing more.
  const term = lastByRef(entries, e => TERMINAL_LAUNCH_EVENTS.has(e.event)).get(workspace.ref);
  if (term && launch.ts && term.ts && term.ts >= launch.ts) return null;
  return {
    event: 'prune-closed',
    taskId: launch.taskId,
    subject: launch.subject,
    workspaceRef: workspace.ref,
    title: workspace.title || null,
  };
}

// Reconciling events for isLedgerAutoDispatched, DELIBERATELY narrower than
// TERMINAL_LAUNCH_EVENTS — excludes 'prune-closed'. Verified live against
// production data (2026-08-03): mainLocked (bsc-prune.js) writes a
// 'prune-closed' entry for EVERY ✅-marked workspace BEFORE pruneDone even
// evaluates it, including ones pruneDone goes on to SKIP (its own header
// comment: "Entries are written for ✅ workspaces pruneDone may go on to
// SKIP... that is the safe direction"). workspace:124 in production had a
// same-tick 'prune-closed' entry for a tab that was still open with its 🤖
// glyph already gone — treating 'prune-closed' as reconciling here would
// have self-defeated this exact function on the FIRST sweep after every
// glyph-loss, since the write always lands in the ledger before this read.
// 'dead' (idle-unmarked bucket), 'vanished' (absent-from-listing sweep), and
// 'remapped' (renumber) are never written for a ref that is CURRENTLY ✅ and
// listed — the only bucket pruneDone calls this for — so none of them share
// prune-closed's same-tick self-defeat risk.
const LEDGER_DISPATCH_RECONCILED_EVENTS = new Set(['dead', 'vanished', 'remapped']);

// The unreconciled launch record for `workspaceRef`, or null. Uses lastByRef
// (same last-match semantics as launchByRef — see card #960/3b1637c5: cmux
// recycles workspace refs across restarts, so first-match can attribute a
// recycled ref to a long-dead task) AND requires the launch to be
// UNRECONCILED against LEDGER_DISPATCH_RECONCILED_EVENTS.
function findLedgerAutoDispatchLaunch(workspaceRef, entries) {
  if (!isWorkspaceRef(workspaceRef)) return null;
  const launch = lastByRef(entries, e => e.event === 'launch').get(workspaceRef);
  if (!launch) return null;
  const term = lastByRef(entries, e => LEDGER_DISPATCH_RECONCILED_EVENTS.has(e.event)).get(workspaceRef);
  if (term && launch.ts && term.ts && term.ts >= launch.ts) return null; // reconciled — not ours anymore
  return launch;
}

// Whether the CURRENT occupant of `workspaceRef` (identified by its LIVE
// title) is a 🤖 auto-dispatch according to the ledger — the fallback
// pruneDone's isAutoDispatched check falls back to when the 🤖 title glyph
// is gone (card #971: a dispatched session that renames its tab mid-work —
// common for status-reflecting renames — drops the glyph, so the title-only
// check misreads it as owner-opened and it never auto-closes, even after it
// ✅-marks and goes idle/dead).
//
// Requires TWO independent signals to agree, not just an unreconciled ledger
// launch (Codex adversarial review, 2026-08-03, P0 catch): 'prune-closed' is
// deliberately excluded from LEDGER_DISPATCH_RECONCILED_EVENTS above (see its
// header comment — it self-defeats on every still-open skip), which means a
// ref that was GENUINELY closed via a real prune-closed close, then recycled
// by cmux to an unrelated owner-opened tab, has no reconciling event left for
// findLedgerAutoDispatchLaunch to see — that stale launch would otherwise
// read as "still open." titleMatchesSubject (used elsewhere in this file for
// exactly this "does the same session still occupy this ref" question, in
// findRenumberedWorkspace) is the second signal: an owner's unrelated tab
// will not share a >=20-char prefix with a launch subject it has never seen,
// while a genuine status-reflecting rename preserves the original title as a
// prefix by convention (dispatch instructions require appending, never
// replacing, the title). Same dual-signal doctrine as checkLiveness in
// cmux-workspaces.js (never trust one registry alone for a close decision).
function isLedgerAutoDispatched(workspaceRef, title, entries) {
  const launch = findLedgerAutoDispatchLaunch(workspaceRef, entries);
  return Boolean(launch) && titleMatchesSubject(title, launch.subject);
}

// ── Restart-vs-close disambiguation (task #883) ────────────────────────────
// A cmux crash/restart renumbers EVERY open workspace ref at once, so a
// naive "ref not in the current listing" read (vanishedBreadcrumbs above)
// cannot tell that apart from the owner closing every one of those tabs by
// hand in the same 5-minute tick — physically implausible. Owner report
// 2026-08-03: task #853 was found dead only by manual audit, and the park
// guard demanded --force because it had already (wrongly) parked it as an
// owner-close. Two independent signals, either one enough to withhold a
// park (matches the card's "match by tab TITLE... OR mass renumbering"):
//   1. titleMatchesSubject / findRenumberedWorkspace — the SAME session is
//      still listed, just under a new ref. Remap, don't park.
//   2. looksLikeRestart — even without a title hit (a rename, a still-
//      rendering surface at the exact sweep moment), a large fraction of
//      currently-tracked launches vanishing in one sweep is never a batch of
//      individual owner closes.

// Prefix-compares a workspace title against a launch subject, ignoring
// cmux's activity-glyph prefix and the auto-dispatch "<Project>·" prefix.
// Same >=20-char rule bsc-next.js's findLiveWorkspaceForTask uses for the
// duplicate-dispatch guard (scope add, card #168) — a short match is
// coincidence, not evidence, so both guards agree on the bar.
function titleMatchesSubject(title, subject) {
  const launchTitle = String(subject || '').slice(0, 50);
  const t = stripAutoPrefix(String(title || '').replace(/^[^\p{L}\p{N}[]+/u, ''));
  const n = Math.min(t.length, launchTitle.length);
  return n >= 20 && t.slice(0, n) === launchTitle.slice(0, n);
}

// Find a currently-live workspace (from a fresh listWorkspaces() call) whose
// title still matches this vanished-candidate launch's subject — i.e. the
// same session under a NEW ref after a renumbering. `excludeRefs` stops two
// candidates in the same sweep from both claiming the one still-alive match.
function findRenumberedWorkspace(launch, liveWorkspaces, excludeRefs = new Set()) {
  return (liveWorkspaces || []).find(w =>
    !excludeRefs.has(w.ref) && titleMatchesSubject(w.title, launch.subject)) || null;
}

// Two-entry write for a renumber remap (ship-check P0 catch, 2026-08-03): a
// bare new 'launch' for the new ref with nothing terminal for the OLD one
// left the old ref permanently "open" — vanishedBreadcrumbs re-flagged it as
// a fresh candidate on every following sweep, and findRenumberedWorkspace
// re-matched the SAME live workspace again, so one restart produced a
// remap line every 5 minutes forever (the exact spam pruneClosedEntry's
// before-the-close ordering already exists to prevent for the ✅ path).
// 'remapped' is written FIRST for the old ref (a sweep landing between the
// two appends sees it already terminal and skips re-detecting it — same
// ordering rationale as failedLaunchEntries' 'dead'-before-'launch' above).
// model/verifyCmd/verifyReason are carried forward from the ORIGINAL launch
// so the nightly acceptance recheck (which reads the latest launch per
// notionId) doesn't silently downgrade a remapped card to "unverifiable".
// marker is carried across a remap (BRO-2575, ship-check catch): the SESSION is
// the same one — cmux only renumbered its ref — so the same wrapper process is
// still its ground-truth liveness signal. Dropping it would silently revert
// every remapped ref to the pre-fix, cmux-only verdict, and a cmux restart is
// exactly when the fleet-wide desync this guards against is most likely.
function remapEntries({ taskId, subject, oldRef, newRef, notionId = null, model = null, verifyCmd = null, verifyReason = null, marker = null }) {
  const id = String(taskId);
  return [
    { event: 'remapped', taskId: id, subject, workspaceRef: oldRef, newRef },
    { event: 'launch', taskId: id, subject, workspaceRef: newRef, notionId, model, verifyCmd, verifyReason, marker, remapped: true, previousRef: oldRef },
  ];
}

// Denominator for looksLikeRestart: how many workspace-shaped launches the
// ledger currently believes are still open (post-epoch, no terminal event
// yet) — regardless of whether cmux's live listing still contains them.
// `now` (ms epoch) must apply the SAME pre-epoch grace as vanishedBreadcrumbs
// — this count is the denominator looksLikeRestart() compares candidates
// against (bsc-prune.js), so counting a different population than
// vanishedBreadcrumbs' candidates (e.g. still excluding pre-epoch launches
// here while they've become eligible candidates there) would distort the
// mass-restart ratio (ship-check catch, card #801: Codex adversarial
// review flagged the two functions drifting out of sync).
function openWorkspaceLaunchCount(entries, { epochTs, now } = {}) {
  if (!epochTs) return 0;
  if (!Number.isFinite(now)) throw new Error('openWorkspaceLaunchCount requires now (ms epoch)');
  const epochMs = Date.parse(epochTs);
  const graceExpired = Number.isFinite(epochMs) && (now - epochMs) >= HISTORICAL_EXCLUSION_GRACE_MS;
  const lastTerminal = lastByRef(entries, e => TERMINAL_LAUNCH_EVENTS.has(e.event));
  let n = 0;
  for (const [ref, launch] of lastByRef(entries, e => e.event === 'launch')) {
    if (!launch.ts) continue;
    if (launch.ts < epochTs && !graceExpired) continue;
    const term = lastTerminal.get(ref);
    if (term && term.ts >= launch.ts) continue;
    n++;
  }
  return n;
}

// Raw count of 'launch' entries within a trailing window (task #1915,
// dispatch-watchdog's flow-dead check). Deliberately simpler than
// openWorkspaceLaunchCount above — that function answers "how many OPEN
// tasks have an unreconciled launch," folding in terminal-event
// resolution and the historical-exclusion grace period; this one answers
// "did ANY launch happen recently at all," which needs none of that. A
// dead flow (zero launches in the window) can't be masked by an event
// happening to be terminal — a terminal entry is itself proof something
// dispatched.
function countRecentLaunches(entries, { now, windowMs }) {
  if (!Number.isFinite(now)) throw new Error('countRecentLaunches requires now (ms epoch)');
  const cutoff = now - windowMs;
  let n = 0;
  for (const e of entries) {
    if (e.event !== 'launch' || !e.ts) continue;
    const ts = Date.parse(e.ts);
    // ts <= now (BRO-395): a future-dated row must never count as "recent" —
    // `ts > cutoff` alone is satisfied forever by a future timestamp, since
    // now-t is negative and always < any positive window. This is the exact
    // mechanism that gave dispatch-watchdog's flow-dead check three
    // consecutive false "still alive" readings against a real dead flow.
    if (Number.isFinite(ts) && ts > cutoff && ts <= now) n++;
  }
  return n;
}

// Conservative on purpose (owner escalation 2026-08-03 is the incident this
// exists to prevent): a false "looks like restart" only costs one extra
// sweep before parking resumes; a false "not a restart" wrongly parks live
// work and demands the owner notice and --force it back. RESTART_MIN_COUNT
// keeps a single ordinary tab-close (the overwhelmingly common case) from
// ever tripping this — that always parks normally.
const RESTART_MIN_COUNT = 3;
const RESTART_FRACTION = 0.5;
function looksLikeRestart(candidateCount, totalOpenCount) {
  return candidateCount >= RESTART_MIN_COUNT && totalOpenCount > 0 &&
    (candidateCount / totalOpenCount) >= RESTART_FRACTION;
}

// Bounded hold for the restart circuit breaker (ship-check P0 catch,
// 2026-08-03): without a decay, a GENUINE mass-close (owner closes 3+ tabs
// in one cleanup pass, none of them renumbered — no title match ever
// arrives) trips looksLikeRestart forever, since the candidate set never
// shrinks on its own. That silently regresses #578 (parking a closed tab
// stops it from being re-dispatched) for exactly the cards this feature
// must not break. A real restart's remap resolves within a tick or two once
// cmux stabilizes; capping the hold at RESTART_HOLD_MAX_MS means a genuine
// mass-close is merely delayed (one extra reconcile cycle), never stuck.
const RESTART_HOLD_MAX_MS = 15 * 60 * 1000; // 3 ticks at the 5-min ledger cadence

function restartHoldEntry(refs) {
  return { event: 'restart-hold', taskId: 'sweep', refs };
}

// Most recent restart-hold entry (last-wins — an expired hold from a prior,
// already-resolved incident must never suppress a later, unrelated one).
function lastRestartHold(entries) {
  let hold = null;
  for (const e of entries) if (e.event === 'restart-hold') hold = e;
  return hold;
}

// ── Reconciler input (task #883) ────────────────────────────────────────
// Latest workspace-shaped launch per task that has no terminal event after
// it yet — i.e. what the ledger currently believes is a live cmux session
// for that task. This is the reconciler's worklist: cross-reference against
// the shared task list's in_progress tasks and cmux's actual live listing to
// find sessions that died silently (the #853 "found dead manually" gap).
// Headless jobs are deliberately excluded (isWorkspaceRef) — bsc-reconcile's
// existing lease/PID orphan sweep already covers those; this must not
// duplicate or race that detector.
function openTaskWorkspaceLaunches(entries) {
  const byTask = new Map();
  for (const e of entries) {
    if (e.event !== 'launch' || !isWorkspaceRef(e.workspaceRef) || e.taskId == null) continue;
    byTask.set(String(e.taskId), e); // last launch per task wins (file order)
  }
  const lastTerminal = lastByRef(entries, e => TERMINAL_LAUNCH_EVENTS.has(e.event));
  const open = new Map();
  for (const [taskId, launch] of byTask) {
    const term = lastTerminal.get(launch.workspaceRef);
    if (term && launch.ts && term.ts && term.ts >= launch.ts) continue; // reconciled
    open.set(taskId, launch);
  }
  return open;
}

// ── Cross-task launcher outage detector (card #900, 2026-08-03) ────────────
// The 8/3 cmux restart produced six dead cmux-launch attempts across FIVE
// distinct tasks (897/855x2/857/902/901) in under two hours, every one of
// them "command injection never ran (no wrapper process appeared)" — the
// wake fix (#849) already covers a single stuck launch, but nothing had ever
// looked ACROSS tasks to notice that a run of these in a short window is not
// "this task is unlucky," it's "cmux itself is not accepting new-workspace
// injections right now." Each task silently ate its own dead-attempt count
// and fell back to headless (or gave up) with no signal that the common
// cause was the launcher, not the task. Pure + ledger-shaped like
// looksLikeRestart above, but a distinct signal: that one detects EXISTING
// workspaces vanishing from cmux's listing; this one detects NEW launches
// failing to ever start.
const OUTAGE_MIN_DISTINCT_TASKS = 3;
const OUTAGE_LOOKBACK_MS = 30 * 60 * 1000; // matches the observed 8/3 cluster width with room to spare
// 'wrapper exited' deliberately EXCLUDED (Codex adversarial review, 2026-08-03):
// that state means the typed command DID run and then the process died — a
// per-task crash/bad-command signature, proof injection is working, not the
// launcher failing to inject. Conflating it here would raise a confident,
// false "cmux is not accepting commands" alarm off three unrelated task
// bugs, exactly the kind of silent-wrongness this detector exists to avoid.
// 'never attached a terminal' INCLUDED (task #1904): that is the same class as
// 'injection never ran' — the launcher handed cmux a command that cmux never
// ran — and it is now the DOMINANT signature, since the capacity fix
// reclassifies exactly those deaths under a more precise name. Leaving it out
// would have silently retired this cross-task alarm for the failure mode it
// most needs to catch (ship-check catch): the reason strings would simply have
// stopped matching and the detector would have gone quiet with nothing to
// indicate it had.
const OUTAGE_REASON_RE = /injection never ran|never attached a terminal/;

// entries: full ledger (readEntries()). now: ms epoch (test seam — Date.now()
// is unavailable in workflow scripts, callers pass it explicitly).
function detectLauncherOutage(entries, { now, lookbackMs = OUTAGE_LOOKBACK_MS, minDistinctTasks = OUTAGE_MIN_DISTINCT_TASKS } = {}) {
  if (!Number.isFinite(now)) throw new Error('detectLauncherOutage requires now (ms epoch)');
  const cutoff = now - lookbackMs;
  const deaths = entries.filter(e => e.event === 'dead' && isWorkspaceRef(e.workspaceRef) &&
    OUTAGE_REASON_RE.test(String(e.failureReason || '')) && e.ts && Date.parse(e.ts) >= cutoff);
  if (!deaths.length) return { outage: false, count: 0, taskIds: [] };

  // Newest death, not oldest (Codex adversarial review, 2026-08-03 — P0):
  // comparing against the OLDEST death let failure→success→3-more-failures
  // read as "recovered" the instant that one success landed, even though the
  // launcher broke again right after it. Only a verified success AFTER every
  // death currently in the window is real evidence the launcher is healthy
  // right now.
  const newestDeathTs = deaths.reduce((max, e) => e.ts > max ? e.ts : max, deaths[0].ts);
  const recovered = entries.some(e => e.event === 'launch' && !e.unverified && e.ts && e.ts > newestDeathTs);
  if (recovered) return { outage: false, count: deaths.length, taskIds: [...new Set(deaths.map(e => String(e.taskId)))], recovered: true };

  const taskIds = [...new Set(deaths.map(e => String(e.taskId)))];
  const oldestDeathTs = deaths.reduce((min, e) => e.ts < min ? e.ts : min, deaths[0].ts);
  return {
    outage: taskIds.length >= minDistinctTasks,
    count: deaths.length,
    taskIds,
    sinceTs: oldestDeathTs,
  };
}

// ── Leaky-launcher failure-rate detector (BRO-2318) ─────────────────────────
// detectLauncherOutage above is tuned for a SUSTAINED outage — it deliberately
// calls a run "recovered" the moment one verified launch lands after the
// newest injection death, because that is real evidence the launcher is
// healthy again RIGHT NOW (see the 2026-08-03 Codex-review comment above).
// That rule is correct for the failure mode it targets and must not change.
// But it is blind to a different regime: a launcher that drops roughly one
// dispatch in three, where a verified success always follows the next death
// within minutes. Every such window has a success newer than the newest
// death, so `recovered` is always true — and nobody is told that a third of
// dispatches never start. This is an independent signal, not a replacement:
// a launcher can be leaky without ever sustaining an outage, and vice versa.
//
// Denominator is every cmux-tab launch attempt (isWorkspaceRef), verified or
// not — failedLaunchEntries() always pairs a 'dead' with an unverified
// 'launch', so this counts every attempt exactly once. Restricting to
// isWorkspaceRef on BOTH sides matters: headless/linear-prefixed launches
// never go through cmux injection at all, so folding them into the
// denominator only dilutes the rate with attempts that were never at risk of
// this failure mode (confirmed against the live ledger: including them pulls
// an 8/25 ≈ 32% cmux-only rate down to 8/62 ≈ 13%, silently masking the leak).
const FAILURE_RATE_LOOKBACK_MS = 6 * 60 * 60 * 1000; // wide enough to see a slow leak across a normal dispatch cadence; OUTAGE_LOOKBACK_MS's 30min is tuned for a tight sustained-outage cluster instead
const FAILURE_RATE_MIN_LAUNCHES = 8; // below this a single bad dispatch swings the rate past any threshold — not enough sample to alarm on
const FAILURE_RATE_THRESHOLD = 0.2; // the observed incident ran 29-36%; 1-in-5 sustained is already worth paging

// entries: full ledger (readEntries()). now: ms epoch (test seam — Date.now()
// is unavailable in workflow scripts, callers pass it explicitly).
function detectLauncherFailureRate(entries, { now, lookbackMs = FAILURE_RATE_LOOKBACK_MS, minLaunches = FAILURE_RATE_MIN_LAUNCHES, rateThreshold = FAILURE_RATE_THRESHOLD } = {}) {
  if (!Number.isFinite(now)) throw new Error('detectLauncherFailureRate requires now (ms epoch)');
  const cutoff = now - lookbackMs;
  const inWindow = e => e && e.ts && Date.parse(e.ts) >= cutoff;
  const totalLaunches = entries.filter(e => e.event === 'launch' && isWorkspaceRef(e.workspaceRef) && inWindow(e)).length;
  const failures = entries.filter(e => e.event === 'dead' && isWorkspaceRef(e.workspaceRef) && inWindow(e) &&
    OUTAGE_REASON_RE.test(String(e.failureReason || '')));
  const rate = totalLaunches > 0 ? failures.length / totalLaunches : 0;
  return {
    leaking: totalLaunches >= minLaunches && rate >= rateThreshold,
    rate,
    failureCount: failures.length,
    totalLaunches,
    taskIds: [...new Set(failures.map(e => String(e.taskId)))],
  };
}

// Tasks currently parked by an owner tab-close. A later 'launch' clears the
// park on purpose: dispatching anyway (bsc-next --force) IS the unpark, so the
// state is self-healing rather than a trap only a remembered flag escapes.
// 'unpark' exists for clearing without dispatching.
function parkedTasks(entries) {
  const parked = new Map();
  for (const e of entries) {
    if (e.taskId == null) continue;
    const id = String(e.taskId);
    if (e.event === 'vanished') parked.set(id, e);
    else if (e.event === 'unpark' || e.event === 'launch') parked.delete(id);
  }
  return parked;
}

function unparkEntry({ taskId, reason = null }) {
  return { event: 'unpark', taskId: String(taskId), reason };
}

// Newest-parked-first, capped shape for a single digest line (card #777).
// Extracted as a pure function (CLAUDE.md §15) so autonomous-email.js and
// bsc-status.js share one tested selection instead of each re-deriving it —
// an unbounded historical replay in one email footer line becomes
// unwieldy/clipped over months and buries the card the owner most needs to
// see (ship-check finding, Codex adversarial review).
function selectParkedCardsForDigest(parked, maxShown = 10) {
  const sorted = [...parked.values()].sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  const shown = sorted.slice(0, maxShown).map(e => ({ taskId: e.taskId, subject: e.subject, workspaceRef: e.workspaceRef }));
  return { shown, moreCount: Math.max(0, sorted.length - maxShown) };
}

// ── Headless-job events (Autopilot v5, task #459) ──────────────────────────
// bsc-runner.js appends these; bsc-reconcile.js and bsc-status.js fold them.
// One ledger for tabs AND jobs on purpose: the dead-attempt guard must see
// every prior attempt on a task in ONE file (plan-review design finding P1-6 —
// a second ledger recreates "counts only recorded deaths" in a new shape).
// Lines stay SMALL (ids + paths, never prompt/result text) so appendFileSync
// stays within the atomic-append window; big text lives in the per-job log.
const JOB_EVENTS = Object.freeze({
  SPAWNED: 'job-spawned',   // + pid, sessionId(null until envelope), cwd, logFile, model
  DONE: 'job-done',         // + sessionId, costUSD
  FAILED: 'job-failed',     // + stage (claude-cli STAGES / autonomous-run-core vocabulary)
  ORPHANED: 'job-orphaned', // appended by bsc-reconcile when pid is dead with no terminal event
  RETRIED: 'job-retried',   // reconciler-initiated resume attempt (capped)
  // Card #1454: a headless `launch` row (workspaceRef `headless:N`/`linear:N`) can
  // reach runJob() and still never spawn a job — acquireLease() finds the task's
  // lease already held (a duplicate-dispatch race), or something throws before the
  // spawn (e.g. LEASE_ROOT mkdir failure). Before this event existed, that launch
  // got NO jobId-bearing row at all: foldJobs()/openJobs() are jobId-keyed, so it
  // was invisible to every job-outcome read, forever. Written ONLY by
  // bsc-runner.runJob() itself (the jobId is already minted before the lease check,
  // so it's always available). Deliberately NOT in isDeadlikeEvent below: a
  // lease-held abandon means a DIFFERENT job for this task is healthy right now —
  // feeding it into the substantive-dead-attempt count would let two benign
  // concurrent-dispatch races permanently park a task that never actually failed.
  ABANDONED: 'job-abandoned',
  // BRO-3052: written by bsc-reconcile the FIRST tick it finds a job's lease
  // pid not alive, BEFORE it ever writes ORPHANED. Deliberately NOT terminal
  // (see TERMINAL_JOB_EVENTS below) and NOT deadlike — a single negative
  // liveness glance is a suspicion, never a verdict. See ORPHAN_CONFIRM_MS's
  // header for the incident this exists to close.
  ORPHAN_SUSPECT: 'job-orphan-suspect',
  // BRO-3052 (Codex adversarial ship-check catch): a bare elapsed-time bound
  // on ORPHAN_SUSPECT is not "two observations" — it's one observation plus a
  // clock. Without this event, a one-off `ps` blip writes a suspect row, the
  // VERY NEXT tick finds the job alive again (falls into the `alive` branch
  // and does nothing), and if that same job genuinely dies for real minutes
  // later — well within ORPHAN_SUSPECT_MAX_AGE_MS — the old, already-refuted
  // blip is wrongly read as corroboration. Written the moment a job with a
  // pending suspicion is observed ALIVE again, so a later confirmation check
  // can tell "unbroken silence since the suspicion" from "confirmed dead,
  // then alive, then dead again" (see lastOrphanEvidence).
  ORPHAN_CLEARED: 'job-orphan-cleared',
  // BRO-3442 (BRO-3424 follow-up): bsc-runner.js used to journal DONE for
  // ANY exit-0 job regardless of what the session's own final text said.
  // These three split that open using headless-result-classifier.js's
  // classification of the job's final result text (BLOCKED/STOPPED_SHORT)
  // plus headless-unlanded-detection.js's detectJobLanding() ancestry check
  // (STRANDED) — see bsc-runner.js's runJob() for where each is decided.
  //
  // BLOCKED: the session ended `THIS SESSION: CLOSE ME|IDLE — BLOCKED:
  // <reason>` (+ `reason`) — it hit something only the owner can resolve and
  // said so honestly (exit-status-gate.sh's Gate H, 2026-09-15). Deliberately
  // NOT in isDeadlikeEvent below, same carve-out as ABANDONED: this is not a
  // dispatch/task defect, it is the job correctly recognizing a stop
  // condition only the owner can clear — burning a DEAD_ATTEMPT_LIMIT strike
  // for it would eventually hard-park a fine task for legitimately needing an
  // owner decision more than twice.
  BLOCKED: 'job-blocked',
  // STOPPED_SHORT (+ `reason`): the session ended with no `THIS SESSION:`
  // verdict at all, or `THIS SESSION: KEEP OPEN` (legacy `NOT SAFE TO EXIT`)
  // — a `claude -p` session is NEVER resumed by a background notification,
  // so ending a turn this way silently abandons the work (BRO-3388: 2
  // commits stranded, counted as job-done). A real dispatch defect — IS in
  // isDeadlikeEvent, same class as FAILED/ORPHANED.
  STOPPED_SHORT: 'job-stopped-short',
  // STRANDED (+ `sha`): the session ended cleanly (`THIS SESSION: CLOSE
  // ME|IDLE`, no BLOCKED) but its job worktree's HEAD never reached
  // origin/main. Distinct from backlog-drain.js's unrelated `card-stranded`
  // (branch-name `rev-list` against the shared REPO checkout, a different
  // mechanism, computed for a different consumer) — this one is the
  // SHA-ancestry check bsc-runner.js runs itself, in-process, right after
  // the job exits. A real dispatch defect — IS in isDeadlikeEvent.
  STRANDED: 'job-stranded',
  // LANDED_ACKED (+ `sha`, `verifyCmd`, `reason`, `ackedBy`, `jobId`): the
  // OWNING session's explicit, auditable "I verified this by hand" row for a
  // job bsc-runner classified STOPPED_SHORT/STRANDED (or otherwise terminal)
  // but whose commits genuinely reached origin/main. Written ONLY by
  // scripts/ack-landed.js after it re-checks the sha's ancestry on a fresh
  // origin/main, ties the sha to the job (post-launch commit that names the
  // ref, or descends from a stranded row's sha) and re-runs a safe-form
  // acceptance command to exit 0. exit-status-gate.sh's Gate O v2 accepts it
  // as terminal-and-landed when it is NEWER than the last bad row. NOT a
  // `job-` event on purpose: foldJobs()/openJobs() skip it, so no job-state
  // consumer changes; deliberately NOT in isDeadlikeEvent (it is the opposite
  // of a defect) and NOT in TERMINAL_JOB_EVENTS (it does not close a jobId —
  // the STOPPED_SHORT/STRANDED row already did).
  LANDED_ACKED: 'landed-acked',
  // LANDED_BEFORE_DISPATCH (+ `sha`, `verifyCmd`, `reason`, `ackedBy`,
  // `jobId`): BRO-4069 — the sibling case LANDED_ACKED cannot express. A
  // card whose work already reached origin/main BEFORE this dispatch even
  // launched (a stale/mistaken re-dispatch of an already-done card — e.g.
  // linear:BRO-3471, landed 2026-09-15, re-dispatched by mistake on
  // 2026-09-20 and 2026-09-21) has no sha that is "this job's work": every
  // attempt on the card postdates the real landing, so decideAck's
  // authored-after-launch tie can never pass, and the card could never
  // acquire a clean terminal ledger row. Written ONLY by
  // scripts/ack-landed.js's `--already-landed` path, which asserts the
  // OPPOSITE timing from decideAck (sha authored BEFORE the ref's EARLIEST
  // launch row, not after some attempt's launch) and still re-verifies
  // ancestry + reruns a safe-form acceptance command. Deliberately a
  // DISTINCT event from LANDED_ACKED so a no-op re-dispatch is never
  // misrecorded as this job's own productive work. Same non-membership as
  // LANDED_ACKED: not a `job-` event (foldJobs/openJobs skip it), not in
  // isDeadlikeEvent, not in TERMINAL_JOB_EVENTS.
  LANDED_BEFORE_DISPATCH: 'landed-before-dispatch',
  // LANDED_OUTSIDE_DISPATCH (+ `sha`, `verifyCmd`, `launchVerifyCmd`,
  // `reason`, `ackedBy`, `jobId`): BRO-4662 — the third cell. Every dispatch
  // attempt produced nothing and the card's work landed LATER by a route that
  // writes no ledger rows (a crowned OWNER tab). Written ONLY by
  // scripts/ack-landed.js `--landed-elsewhere` (sha names the card, changes a
  // real path, authored after the earliest launch and outside every
  // attempt's own window; the card's recorded acceptance command rerun to
  // exit 0). Distinct from LANDED_ACKED so the failed job stays recorded as
  // failed while the CARD is recorded satisfied. Same non-membership as
  // LANDED_ACKED.
  LANDED_OUTSIDE_DISPATCH: 'landed-outside-dispatch',
  // FANOUT_VERIFIED (+ `refs`, `verifyCmd`, `exitCode`, `reason`, `ackedBy`;
  // taskId 'fanout'): BRO-3939 — a session that dispatched >= 2 children ran
  // a real safe-form check across the COMBINED result after every child
  // landed (scripts/fanout-verified.js). Gate O v2 requires this row before
  // such a session may CLOSE ME / IDLE. Not a job event: not terminal, not
  // dead-like, not an attempt; it names refs, never a jobId.
  FANOUT_VERIFIED: 'fanout-verified',
});

// The ack-event family: every row ack-landed.js writes to certify a card's
// work is on origin/main. ONE list (BRO-4662) — it was hand-copied into five
// consumers and drifted once already (fanout-verified-core.js header).
// scripts/tests/ack-landed-landed-elsewhere.test.mjs asserts every consumer,
// including exit-status-gate.sh's literals, carries each member.
const LANDED_ACK_EVENTS = Object.freeze(new Set([
  JOB_EVENTS.LANDED_ACKED, JOB_EVENTS.LANDED_BEFORE_DISPATCH, JOB_EVENTS.LANDED_OUTSIDE_DISPATCH,
]));

// RETRIED is terminal for the OLD jobId: a retry supersedes it with a brand-new
// job (its own spawned→done/failed chain). Leaving it open made the old id a
// permanent ghost that every tick re-orphaned (ship-check Codex blocker).
// ABANDONED joins the set for the same reason (card #1454): without it, a
// lease-held/pre-spawn-abandoned "job" reads as perpetually open to every
// TERMINAL_JOB_EVENTS consumer (bsc-status.js, backlog-drain.js,
// dispatch-card-drift.js, digest-autofix.js, autofix-canary.js).
// BLOCKED/STOPPED_SHORT/STRANDED join for the same reason (BRO-3442): each is
// a definitive, no-further-progress verdict on its jobId.
// ORPHAN_SUSPECT and ORPHAN_CLEARED are deliberately EXCLUDED — both must
// keep reading as open (same bucket as SPAWNED) until a later tick writes the
// real terminal ORPHANED row (see orphanConfirmed/orphanSuspectIsStale).
const TERMINAL_JOB_EVENTS = new Set([
  JOB_EVENTS.DONE, JOB_EVENTS.FAILED, JOB_EVENTS.ORPHANED, JOB_EVENTS.RETRIED, JOB_EVENTS.ABANDONED,
  JOB_EVENTS.BLOCKED, JOB_EVENTS.STOPPED_SHORT, JOB_EVENTS.STRANDED,
]);

// BRO-3481: the subset of TERMINAL_JOB_EVENTS that terminalJobEventForLaunch
// (above, near terminalForLaunch) trusts as proof a specific LAUNCH is over —
// see that function's own header for why RETRIED and ABANDONED are excluded.
// Assigned here (declared as `let` earlier) because it needs JOB_EVENTS,
// which isn't defined until this point in the file.
LAUNCH_FINISHED_JOB_EVENTS = new Set([
  JOB_EVENTS.DONE, JOB_EVENTS.FAILED, JOB_EVENTS.ORPHANED,
  JOB_EVENTS.BLOCKED, JOB_EVENTS.STOPPED_SHORT, JOB_EVENTS.STRANDED,
]);

// BRO-9881: the row in which the job behind this 'job-spawned' row journaled its
// own end, or null. Exact jobId and taskId match, so no clock is needed. Same
// narrow set as terminalJobEventForLaunch: RETRIED (a successor may be running)
// and ABANDONED prove nothing here.
function endOfSpawnedJob(spawned, entries) {
  if (!spawned || spawned.event !== JOB_EVENTS.SPAWNED || !spawned.jobId) return null;
  return (entries || []).filter((e) => e && e.jobId === spawned.jobId
    && String(e.taskId) === String(spawned.taskId) && LAUNCH_FINISHED_JOB_EVENTS.has(e.event)).pop() || null;
}

// ── Orphan-detection debounce (BRO-3052) ────────────────────────────────────
// bsc-reconcile.js's orphan sweep used to treat a SINGLE liveness glance
// (lease pid vs `ps`) as proof of death, immediately writing job-orphaned AND
// releasing the task's lease — the exact mutex a second worker needs stolen
// out from under a live job. Reproduced live 2026-09-08 (linear:BRO-2565):
// job-orphaned landed 7 minutes after job-spawned, `hadLease:true`, and the
// job's wrapper process was still demonstrably running 15+ minutes later —
// isDeadlikeEvent('job-orphaned') then made isLatestDispatchDead() /
// hasLiveLedgerEntry() read the still-working card as free to re-dispatch.
// A second, independent case (linear:BRO-2817) was marked orphaned AFTER its
// work had already merged — the process finished the real work but the
// ledger's own terminal job-done write never landed (killed in the gap
// between finishing and appending it).
//
// Fix: a negative liveness reading is a SUSPICION, not a verdict.
// bsc-reconcile writes ORPHAN_SUSPECT (not ORPHANED) the first time a job's
// lease pid isn't alive, then only promotes to the real terminal ORPHANED row
// — and releases the lease — once a LATER tick confirms it. Same risk
// asymmetry this file already applies elsewhere (RESTART_HOLD_MAX_MS below):
// one extra sweep costs nothing, a false death costs a duplicate dispatch
// onto live work.
//
// EXPLICITLY CLEARED, not just time-bounded (Codex adversarial ship-check
// catch on the first version of this fix): an elapsed-time bound alone is not
// "two observations", it's one observation plus a clock. Consider a `ps`
// blip that writes a suspect row, the VERY NEXT tick finding the job alive
// again (falls into bsc-reconcile's `alive` branch and does nothing further),
// and then the SAME job genuinely dying for real a few minutes later — well
// inside a bare time bound. A time-only check would wrongly treat the
// already-refuted blip as corroboration for an unrelated later death. The fix
// is JOB_EVENTS.ORPHAN_CLEARED: bsc-reconcile writes it the moment a job with
// a pending suspicion is found alive again, and lastOrphanSuspect (below)
// treats CLEARED as superseding any earlier SUSPECT for the same jobId (last-
// wins, same convention as lastByRef/foldJobs elsewhere in this file) — so
// orphanConfirmed/orphanSuspectIsStale see "no suspicion" again, exactly as
// if the blip had never happened.
//
// STILL BOUNDED like RESTART_HOLD_MAX_MS on top of that (defense in depth): a
// suspect row only counts as corroboration while it is FRESH. Even with
// explicit clearing, a suspect row could in principle survive uncleared for a
// long time (e.g. bsc-reconcile itself stops running for days) — ORPHAN_
// SUSPECT_MAX_AGE_MS still refuses to treat an ancient, unconfirmed suspicion
// as evidence for a fresh negative reading today.
//
// ORPHAN_CONFIRM_MS (3min) is < the 5-min launchd cadence bsc-reconcile.js
// runs on (com.broadwayscore.bsc-reconcile.plist, StartInterval=300 — same
// file's own header comment), so the very next tick always qualifies.
// ORPHAN_SUSPECT_MAX_AGE_MS (15min = 3 ticks) matches RESTART_HOLD_MAX_MS's
// own "3 ticks at the 5-min ledger cadence" bound: generous enough to absorb
// one skipped/delayed tick without falsely expiring, but never letting a
// stale suspicion stand in for corroboration indefinitely.
const ORPHAN_CONFIRM_MS = 3 * 60 * 1000;
const ORPHAN_SUSPECT_MAX_AGE_MS = 15 * 60 * 1000;

function orphanSuspectEntry(taskId, jobId) {
  return { event: JOB_EVENTS.ORPHAN_SUSPECT, taskId: String(taskId), jobId };
}

function orphanClearedEntry(taskId, jobId) {
  return { event: JOB_EVENTS.ORPHAN_CLEARED, taskId: String(taskId), jobId };
}

// Last ORPHAN_SUSPECT row for this exact jobId that has NOT since been
// cleared by a later ORPHAN_CLEARED row for the same jobId, or null. Scoped
// to jobId, not taskId: a taskId can cycle through multiple jobIds (retries/
// redispatch), and a stale suspicion about an OLD job must never confirm a
// death for a NEW, unrelated one. A CLEARED row strictly after the SUSPECT
// row means the job was observed alive in between — the suspicion is void,
// same as if it had never been written (see this section's header).
function lastOrphanSuspect(jobId, entries) {
  let found = null;
  for (const e of entries || []) {
    if (!e || e.jobId !== jobId) continue;
    if (e.event === JOB_EVENTS.ORPHAN_SUSPECT) found = e;
    else if (e.event === JOB_EVENTS.ORPHAN_CLEARED) found = null;
  }
  return found;
}

// True once a job's non-liveness has been observed on two reconcile ticks
// with no intervening "alive" observation: an existing, uncleared suspect row
// whose age is inside [ORPHAN_CONFIRM_MS, ORPHAN_SUSPECT_MAX_AGE_MS] — old
// enough to be a genuinely separate, later observation, not so old it's
// disconnected evidence. `nowMs` is the caller's own clock (test seam,
// matching this file's now-threading convention throughout — see
// countRecentLaunches/vanishedBreadcrumbs/detectLauncherOutage).
function orphanConfirmed(jobId, entries, nowMs) {
  if (!Number.isFinite(nowMs)) throw new Error('orphanConfirmed requires nowMs (ms epoch)');
  const suspect = lastOrphanSuspect(jobId, entries);
  if (!suspect) return false;
  const suspectTs = Date.parse(suspect.ts || '');
  if (!Number.isFinite(suspectTs)) return false;
  const age = nowMs - suspectTs;
  return age >= ORPHAN_CONFIRM_MS && age <= ORPHAN_SUSPECT_MAX_AGE_MS;
}

// True when a fresh ORPHAN_SUSPECT row needs to be (re-)written: none exists
// (or the last one was cleared), or the existing one has aged past
// ORPHAN_SUSPECT_MAX_AGE_MS (stale — see this section's header for why an
// expired suspect must never be reused as corroboration for an unrelated
// later observation).
function orphanSuspectIsStale(jobId, entries, nowMs) {
  if (!Number.isFinite(nowMs)) throw new Error('orphanSuspectIsStale requires nowMs (ms epoch)');
  const suspect = lastOrphanSuspect(jobId, entries);
  if (!suspect) return true;
  const suspectTs = Date.parse(suspect.ts || '');
  if (!Number.isFinite(suspectTs)) return true;
  return (nowMs - suspectTs) > ORPHAN_SUSPECT_MAX_AGE_MS;
}

// Latest job state per jobId: fold events, last one wins. Returns
// Map<jobId, {jobId, taskId, event, ...lastEntryFields}>.
function foldJobs(entries) {
  const jobs = new Map();
  for (const e of entries) {
    if (!e.jobId || !String(e.event || '').startsWith('job-')) continue;
    jobs.set(e.jobId, { ...(jobs.get(e.jobId) || {}), ...e });
  }
  return jobs;
}

function openJobs(entries) {
  return [...foldJobs(entries).values()].filter(j => !TERMINAL_JOB_EVENTS.has(j.event));
}

// Task #1184 S1: a timed-out job the reconciler resumes ends 'job-retried'
// (terminal for the OLD jobId) while a SUCCESSOR job continues the same card.
// Every reader that scores a dispatch by its job's terminal event must follow
// the chain, or a live/successful resume reads as a failure (ship-check Codex
// finding: digest-autofix and backlog-drain each scored resumed jobs
// card-fail). ONE shared implementation here so the two readers cannot drift.
//
// Attribution is CAUSAL when possible: bsc-runner stamps the successor's
// job-spawned entry with resumeOfSession (the session id it continued),
// matched against the RETRIED entry's own sessionId — a manual `bsc-next
// --headless` job spawned in the gap can never be credited as the resume
// (Codex finding: time-ordering alone is not causal). Fallback for entries
// predating the stamp: earliest spawn AFTER the retry that is itself marked
// `resumed`. A chain ending at RETRIED (successor not spawned yet, or resume
// child died pre-spawn) is returned as-is — callers treat it as in-flight
// within their own orphan bound.
function followRetryChain(entries, taskId, firstJobId) {
  const taskEntries = (entries || []).filter(e => e && String(e.taskId) === String(taskId));
  const jobs = foldJobs(taskEntries);
  const spawns = taskEntries.filter(e => e.event === JOB_EVENTS.SPAWNED)
    .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
  let job = jobs.get(firstJobId) || null;
  const visited = new Set();
  while (job && job.event === JOB_EVENTS.RETRIED && !visited.has(job.jobId)) {
    visited.add(job.jobId);
    const causal = spawns.find(s => !visited.has(s.jobId) && s.jobId !== job.jobId
      && s.resumeOfSession && job.sessionId && s.resumeOfSession === job.sessionId);
    const retriedMs = Date.parse(job.ts || '') || 0;
    const next = causal || spawns.find(s => !visited.has(s.jobId) && s.jobId !== job.jobId
      && s.resumed === true && (Date.parse(s.ts || '') || 0) >= retriedMs - 5000);
    if (!next) break;
    job = jobs.get(next.jobId) || null;
  }
  return job;
}

module.exports = {
  LEDGER_PATH, defaultLedgerPath, DEAD_ATTEMPT_LIMIT, INFRA_DEAD_ATTEMPT_LIMIT, JOB_EVENTS, TERMINAL_JOB_EVENTS, LANDED_ACK_EVENTS,
  TERMINAL_LAUNCH_EVENTS, SUCCESSION_DEPTH_CAP, successionDepthForTask,
  appendEntry, readEntries, deadAttemptsForTask, launchByRef, deadBreadcrumbs,
  wrapperVouchesAlive, wrapperCheckDisabled, unreconciledLaunchForRef, lastByRef,
  failedLaunchEntries, foldJobs, openJobs,
  // isInfraDeadEntry/deadDispatchCapStatus were card #1233's v1 API. The v2
  // implementation (ba2a4f22d3f) replaced both with classifyDeadAttemptsForTask
  // + dispatchCapDecision and deleted their definitions, but two racing
  // sessions on the same card left the v1 names in this list: require() then
  // threw ReferenceError and EVERY consumer (backlog-drain, bsc-runner,
  // bsc-next, dispatch-watchdog, the S6 canary) died on load. Do not re-add
  // them when resolving a merge from an older branch.
  classifyDeadAttemptsForTask, substantiveDeadAttemptsForTask, dispatchCapDecision,
  isDeadlikeEvent, isAttemptEvent, isDeadShapedAttempt, latestAttemptForTask, isLatestDispatchDead, resolveDeadAttempt,
  landedAckOverridesDeath, followRetryChain, newestRowForTask,
  terminalForLaunch, terminalJobEventForLaunch, endOfSpawnedJob, LAUNCH_FINISHED_JOB_EVENTS,
  isWorkspaceRef, vanishEpoch, vanishEpochEntry, vanishedBreadcrumbs,
  pruneClosedEntry, isLedgerAutoDispatched, findLedgerAutoDispatchLaunch, parkedTasks, unparkEntry, selectParkedCardsForDigest,
  titleMatchesSubject, findRenumberedWorkspace, openWorkspaceLaunchCount, countRecentLaunches,
  looksLikeRestart, RESTART_MIN_COUNT, RESTART_FRACTION,
  RESTART_HOLD_MAX_MS, restartHoldEntry, lastRestartHold,
  remapEntries,
  openTaskWorkspaceLaunches,
  detectLauncherOutage, OUTAGE_MIN_DISTINCT_TASKS, OUTAGE_LOOKBACK_MS,
  detectLauncherFailureRate, FAILURE_RATE_LOOKBACK_MS, FAILURE_RATE_MIN_LAUNCHES, FAILURE_RATE_THRESHOLD,
  FUTURE_TS_GRACE_MS,
  ORPHAN_CONFIRM_MS, ORPHAN_SUSPECT_MAX_AGE_MS, orphanSuspectEntry, orphanClearedEntry, lastOrphanSuspect, orphanConfirmed, orphanSuspectIsStale,
};
