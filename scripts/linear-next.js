#!/usr/bin/env node
/**
 * linear-next.js — thin Linear-issue dispatcher (task #1303 / BRO-266 Linear
 * transition). Fetches a Linear issue via GraphQL and launches a Claude Code
 * worker on it, reusing the SAME battle-tested launch primitives bsc-next.js
 * uses for Notion-mirror tasks:
 *   - scripts/lib/cmux-launch.js's launchCmuxSession() for the cmux-tab path
 *     (the canonical --dangerously-skip-permissions flow is baked into that
 *     primitive itself, not re-typed here)
 *   - scripts/lib/bsc-runner.js's runJob() for --headless
 *   - scripts/lib/dispatch-ledger.js so bsc-prune/reconcile/watchdog see
 *     Linear dispatches exactly like Notion-mirror ones
 *   - scripts/lib/dispatch-guards.js's six shared guard/gate predicates
 *     (findLiveWorkspaceForTask, checkDeadDispatch, parkedGuard,
 *     evaluateVerifiability, classifyHeadlessDispatchability) — extracted
 *     out of bsc-next.js (task #1303 plan review) so both dispatchers share
 *     ONE set of refusals instead of forking them. See that file's header.
 *   - scripts/lib/linear-client.js for every Linear API call (issue fetch,
 *     open-issue list, comment, state update) — the CI gate
 *     (audit-linear-issuecreate-chokepoint.js) fails any reference to
 *     Linear's GraphQL endpoint outside that file, so this script never
 *     talks to Linear directly.
 *
 * Ledger taskId namespace: `linear:<identifier>` (e.g. `linear:BRO-123`) —
 * distinct from bare numeric Notion task ids so a Linear dispatch can never
 * collide with (or be mistaken for) a Notion-mirror one in the shared
 * dispatch-ledger.jsonl. Every dispatch also gets a `linearId` field on its
 * ledger entries for anything that wants to filter Linear-origin launches.
 *
 * Idempotency (task #1303 plan review item 4): before launching, this
 * refuses if EITHER (a) the issue's own comment thread already carries an
 * unresolved "Dispatched ..." comment, or (b) the local dispatch ledger has
 * a live (non-dead, non-finished) entry for this issue — two independent
 * signals, since (a) survives a lost/rotated local ledger or a dispatch from
 * a different machine, and (b) is cheap and cross-checks (a). The ledger
 * 'launch' entry (carrying verifyCmd + linearId + a correlationId) is always
 * written BEFORE the Linear comment/state mutation, so a crash mid-sequence
 * leaves the ledger as the more-current record and a retry's idempotency
 * check on (b) still catches it even if (a) never landed.
 *
 * On a successful dispatch: posts "Dispatched <correlationId> to <ref> at
 * <ts>" as a comment on the issue. In cmux mode it also moves the issue to the
 * team's "started"-type workflow state (In Progress), so a second, accidental
 * dispatch is visible on the board. Headless mode posts the comment only: the
 * run has already ended, the worker claims and closes its own card, and a
 * post-run state write clobbered a worker's Paused close (BRO-7116).
 *
 * Usage:
 *   node scripts/linear-next.js --id BRO-123                 DEFAULT (BRO-3652): supervised headless job (bsc-runner
 *                                                            awaits it, classifies job-done vs job-stranded at the end),
 *                                                            re-exec'd in its own session so it survives this shell —
 *                                                            no caller-side signal can reach the job (BRO-3053)
 *   node scripts/linear-next.js --id BRO-123 --no-detach     same job, but THIS process stays its parent for the whole run
 *   node scripts/linear-next.js --id BRO-123 --tab           opt OUT of headless: launch a local cmux tab instead
 *   node scripts/linear-next.js --id BRO-123 --headless      accepted no-op alias for the default (kept for old callers)
 *   node scripts/linear-next.js --id BRO-123 --detach        accepted no-op alias for the default (kept for old callers)
 *   node scripts/linear-next.js --list                       open BRO issues, priority-sorted
 *   node scripts/linear-next.js --id BRO-123 --model opus    override the resolved model
 *   node scripts/linear-next.js --id BRO-123 --force         bypass duplicate/dead-dispatch/parked/idempotency/terminal-state guards (not reported-work or marketing)
 *   node scripts/linear-next.js --id BRO-123 --allow-reported-work "<reason>"
 *                                                            re-dispatch work that already reported back; --force does not cover it (BRO-2543)
 *   node scripts/linear-next.js --id BRO-123 --allow-marketing "<reason>"  dispatch an owner-approved Marketing/distribution issue (--force does NOT cover this; BRO-2584)
 *   node scripts/linear-next.js --id BRO-123 --allow-unverifiable  dispatch with no runnable "## Acceptance criteria" command
  node scripts/linear-next.js --id BRO-123 --allow-fresh-claim   dispatch even though another session claimed it <6h ago
 *   node scripts/linear-next.js --id BRO-123 --allow-fresh-claim   dispatch even though another session claimed it <6h ago
 *   node scripts/linear-next.js --id BRO-123 --allow-human-gated   dispatch headless even when the issue needs a human to finish it
 *                                                            (the default refuses such a card loudly and points at --tab)
 *   node scripts/linear-next.js --id BRO-123 --allow-autofix-filed  dispatch an issue the digest-autofix/canary pipeline filed (that pipeline passes this itself; BRO-2499)
 *   node scripts/linear-next.js --id BRO-123 --allow-automation-parked  waive PARKED_SENTINEL only (not the wider --force set) for an issue an automation pipeline parked itself, pending its own drain (BRO-3060; those pipelines pass this at their own call sites)
 *   node scripts/linear-next.js --id BRO-123 --allow-session-parked  waive PARKED_SENTINEL only when every PARKED line names a technical reason a worker can clear (rule-18 review, worktree, monitor window); used by the parked drain (BRO-4535)
 *   node scripts/linear-next.js --id BRO-123 --mac-headless  a 'mac-only' card runs supervised headless on this Mac instead of a tab; used by the parked drain (BRO-6080)
 *   node scripts/linear-next.js --id BRO-123 --dry-run       print the seed prompt, launch nothing
 *   node scripts/linear-next.js --help, -h                   show this message, do nothing else
 *
 * Kill switch: LINEAR_NEXT_DISABLED=1 refuses ALL dispatch (both cmux-tab
 * and headless — this whole dispatcher is new, so this is stricter than
 * BSC_RUNNER_DISABLED, which only ever killed the headless half of
 * bsc-next.js). --list and --dry-run still work under the kill switch — it
 * blocks LAUNCHING, not reading.
 *
 * Machine-bound routing (v1): an issue labeled 'mac-only' always gets a local
 * cmux tab, whatever --tab/--headless flag was passed (and whatever the
 * headless default says) — see scripts/lib/linear-dispatch.js's
 * decideRouting(). The PARENT process resolves that routing before it
 * detaches, so a mac-only card never enters the detached settle window
 * (BRO-3652). No Cyrus/queue routing yet (--decide is explicitly out of
 * scope for #1303).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

require('./lib/load-env').loadEnv();

const linear = require('./lib/linear-client.js');
const ld = require('./lib/linear-dispatch.js');
const { contradictedDeadKeysForTask } = require('./lib/contradicted-dead-rows.js');
const lsr = require('./lib/linear-session-reporting.js');
const her = require('./lib/headless-end-report.js');
const { saveUnlandedWork } = require('./lib/unlanded-backup.js');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { parseArgs: parseCliArgs } = require('./lib/cli-args.js');
const { launchCmuxSession, makeSeedProcessProbe } = require('./lib/cmux-launch.js');
const dispatchLedger = require('./lib/dispatch-ledger.js');
// BRO-8079: launch rows name the interactive session that dispatched them, so dispatch-watchdog can wake it.
const { dispatchedByField } = require('./lib/dispatcher-wake.js');
const cmuxws = require('./lib/cmux-workspaces.js');
const { buildAutoTitle, projectOf } = require('./lib/workspace-naming.js');
const { pickLinearModel } = require('./lib/bsc-next-model.js');
// The shared guard/gate lib (task #1303 plan review item 2) — see that
// file's header for the DispatchGuardTask shape these expect.
const {
  findLiveWorkspaceForTask, makeProvablyDeadFn, safeLedgerEntries, checkDeadDispatch, parkedGuard, parkAnsweredByTodo,
  evaluateVerifiability, classifyHeadlessDispatchability, remainingHeadlessBlockers, HEADLESS_BLOCKERS, isAutomationParked, isDrainableSessionParked,
  exactTitleOverlapGuard, sessionTrackingCloneGuard, dispatchClaimGuard,
  workBranchCollisionGuard, resolvePathCheck, pathVerifiabilityGuard, resolveCanonicalRepoRoot,
  resolveVacuousCheck, vacuousCheckGuard,
} = require('./lib/dispatch-guards.js');
const { findOverlappingCards } = require('./lib/dispatch-overlap-check.js');
const { freshClaimGuard } = require('./lib/fresh-claim-guard.js');
const { claimSessionRef, isSessionSpecificRef } = require('./lib/linear-session-reporting.js');
// Cross-session work-branch collision guard (BRO-278, port of card #1281's
// bsc-next.js check — see docs/dispatcher-safety-port-table.md row A5). Was
// never wired into this dispatcher; combined with dispatch-guards.js's own
// id-sanitization gap, every Linear-issue collision was invisible.
const { listWorkBranchStatuses } = require('./lib/worktree-branch-guard.js');
// Mirror-staleness dispatch claim (task #1898, parity with bsc-next.js's
// task #1896 fix) — same shared primitive, separate claim dir/id-space (see
// DISPATCH_CLAIM_DIR below).
const { acquireClaim, releaseClaim } = require('./lib/atomic-claim.js');
const { MAC_REPO } = require('./lib/repo-root');

// BRO-3045: the idempotency refusal used to print a dispatch record's body and
// timestamp but never its AGE, so "it already looks dispatched" read the same
// for a job spawned 90 seconds ago and one abandoned 26 days ago. Nothing in
// the message told a human which they were looking at. Purely cosmetic — the
// staleness DECISION is made from the ledger's own terminal breadcrumb (see
// dispatch-ledger.js's terminalForLaunch), never from this number.
function describeAge(ts, now = Date.now()) {
  const t = Date.parse(ts || '');
  if (!Number.isFinite(t)) return '';
  const hours = (now - t) / 3600000;
  if (hours < 0) return ' — timestamped in the future';
  if (hours < 1) return ` — ${Math.round(hours * 60)}m ago`;
  if (hours < 48) return ` — ${hours.toFixed(1)}h ago`;
  return ` — ${Math.round(hours / 24)}d ago`;
}

// Resolved, not __dirname-relative: this script is routinely run from
// inside a worktree (this session included), and a relative REPO would
// resolve into that worktree's own tree instead of the canonical checkout —
// the same fix dispatch-ledger.js and bsc-next.js already apply to their own
// REPO constants, for the same reason (their header comments explain why).
//
// BRO-2668: routed through resolveCanonicalRepoRoot() (dispatch-guards.js) —
// BRO-2647 fixed only the two resolvePathCheck call sites that used to read
// this literal directly; every other REPO use (DISPATCH_CLAIM_DIR, subprocess
// cwd, listWorkBranchStatusesFn's repoDir, ...) was still resolving the raw
// hardcoded path, reproducing BRO-2647's same CI-only failure mode for any of
// THEM. resolveCanonicalRepoRoot() is a no-op on the dev machine (returns
// this literal unchanged whenever it exists on disk, which it always does
// there, worktree or not) — byte-identical here, so cross-session dispatch-
// claim coordination is unaffected. Aliased import (not the
// `resolveCanonicalRepoRoot` name used by the guard destructure below) to
// avoid a duplicate top-level binding for the same identifier.
// Called eagerly here, unlike resolveCanonicalRepoRoot()'s own header
// ("call this lazily... so --force/--dry-run/--print-prompt still skip the
// fs I/O") — that convention is about the ternary at its own call site
// skipping I/O whose result would be discarded; REPO itself is needed
// unconditionally by DISPATCH_CLAIM_DIR/subprocess cwd regardless of any
// flag, so deferring its own single fs.existsSync() stat buys nothing.
const { resolveCanonicalRepoRoot: resolveDispatchRepoRoot } = require('./lib/dispatch-guards.js');
const REPO = resolveDispatchRepoRoot(MAC_REPO, __dirname);

const CLI_NAME = 'scripts/linear-next.js';

// Fresh-dispatch claim (task #1898, mirrors bsc-next.js's DISPATCH_CLAIM_DIR
// from task #1896) — a SEPARATE dir from bsc-next.js's own dispatch-claims/,
// since Linear issue ids (`BRO-123`) and Notion task ids are different id
// spaces that could theoretically collide as bare strings. Same 8-minute
// staleMs as bsc-next.js's, for the same reason (cmux-launch.js's
// slowBootCapSec allows up to 6 minutes of boot).
const DISPATCH_CLAIM_DIR = path.join(REPO, 'data', 'audit', 'linear-dispatch-claims');
const DISPATCH_CLAIM_STALE_MS = 8 * 60 * 1000;

const USAGE = `linear-next — fetch a Linear issue and dispatch a Claude Code worker on it.

Usage:
  node scripts/linear-next.js --id BRO-123                 DEFAULT: supervised headless job (bsc-runner awaits it and
                                                            classifies job-done vs job-stranded at the end), re-exec'd
                                                            in its own session so it survives this shell (BRO-3652)
  node scripts/linear-next.js --id BRO-123 --no-detach      same job, but THIS process stays its parent for the whole
                                                            run — do NOT wrap it in \`timeout\` and do not close the shell
  node scripts/linear-next.js --id BRO-123 --tab            opt out of headless: launch a local cmux tab instead
  node scripts/linear-next.js --id BRO-123 --headless       no-op alias for the default (kept for older callers)
  node scripts/linear-next.js --list                        list open BRO issues, priority-sorted
  node scripts/linear-next.js --id BRO-123 --model opus     override the resolved model
  node scripts/linear-next.js --id BRO-123 --force          bypass duplicate/dead-dispatch/parked/idempotency/terminal-state guards
  node scripts/linear-next.js --id BRO-123 --allow-unverifiable  dispatch with no runnable "## Acceptance criteria" command
  node scripts/linear-next.js --id BRO-123 --allow-human-gated   dispatch headless even when the issue needs a human to finish it
                                                            (the default refuses such a card loudly and points at --tab)
  node scripts/linear-next.js --id BRO-123 --allow-autofix-filed  dispatch an issue digest-autofix/canary filed (that pipeline passes this itself; BRO-2499)
  node scripts/linear-next.js --id BRO-123 --allow-automation-parked  waive PARKED_SENTINEL only for an issue an automation pipeline parked itself, pending its own drain (BRO-3060; those pipelines pass this at their own call sites)
  node scripts/linear-next.js --id BRO-123 --allow-session-parked  waive PARKED_SENTINEL only when every PARKED line names a technical reason a worker can clear (BRO-4535)
  node scripts/linear-next.js --id BRO-123 --mac-headless  a 'mac-only' card runs supervised headless on this Mac instead of a tab (BRO-6080)
  node scripts/linear-next.js --id BRO-123 --allow-reported-work "<reason>"  re-dispatch even though this issue's outstanding dispatch already reported done/in-review (--force does NOT cover this; BRO-2543)
  node scripts/linear-next.js --id BRO-123 --allow-marketing "<reason>"  dispatch a Marketing/distribution-project issue the owner approved (--force does NOT cover this; BRO-2584)
  node scripts/linear-next.js --id BRO-123 --dry-run        print the seed prompt, launch nothing
  node scripts/linear-next.js --help, -h                    show this message, do nothing else

Kill switch: LINEAR_NEXT_DISABLED=1 refuses ALL dispatch (--list/--dry-run
still work). Machine-bound routing: an issue tagged 'mac-only' always forces
a local cmux tab, overriding the headless default. No --decide / Cyrus routing yet.
`;

// Every downstream read of a boolean-switch flag (--force, --tab,
// --dry-run, ...) is a truthiness check, so `--force=0` must parse as false,
// not the truthy string "0" (BRO-2543/BRO-2576). The shared parser does that
// for every flag except the declared free-text ones below (BRO-2628): an
// undeclared new flag is treated as a switch, the safe direction.
const LINEAR_NEXT_TEXT_FLAGS = ['id', 'model', 'allow-reported-work', 'allow-marketing'];
const LINEAR_NEXT_FLAGS = ['id', 'list', 'model', 'force', 'dry-run', 'print-prompt', 'detach', 'no-detach', 'headless',
  'mac-headless', 'tab', 'allow-reported-work', 'allow-marketing', 'allow-autofix-filed', 'allow-automation-parked',
  'allow-human-gated', 'allow-fresh-claim', 'allow-phantom-path', 'allow-session-parked', 'allow-unverifiable', 'allow-vacuous-check'];
function parseArgs(argv) {
  return parseCliArgs(argv, { coerceBooleans: true, textFlags: LINEAR_NEXT_TEXT_FLAGS });
}

function ledgerTaskId(identifier) { return `linear:${identifier}`; }

// Millisecond env knob: an explicit numeric value (0 included — "skip the
// watch") wins; empty/unset/non-numeric means the default.
function envMs(name, dflt) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// Last N lines of a detached child's log, for the --detach settle window's
// refusal report. Best-effort: a missing/unreadable log must never turn a
// refusal report into a crash, so it degrades to a one-line note.
function readLogTail(logFile, lines = 40) {
  try {
    const txt = fs.readFileSync(logFile, 'utf8').trimEnd();
    if (!txt) return '  (the child wrote nothing before exiting)';
    return txt.split('\n').slice(-lines).map(l => `  ${l}`).join('\n');
  } catch (e) {
    return `  (could not read ${logFile}: ${e.message})`;
  }
}

// Notion-mirror task dir (~/.claude/tasks/<list-id>/*.json) — the SAME
// directory bsc-next.js's loadTasks() reads (task #1696). Duplicated here
// (not required from bsc-next.js) rather than importing a CLI entry point
// whose main() runs under `require.main === module` — every other dispatcher
// script in this repo (autonomous-triage.js, notion-tasks-sync.js, etc.)
// re-derives this same small block instead of cross-requiring bsc-next.js.
const LIST_ID = process.env.CLAUDE_CODE_TASK_LIST_ID || 'broadwayscore';
const TASKS_DIR = path.join(os.homedir(), '.claude', 'tasks', LIST_ID);

function loadNotionMirrorTasks(dir = TASKS_DIR) {
  let files;
  try { files = fs.readdirSync(dir); } catch { return []; }
  return files
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
    .filter(Boolean);
}

// Cross-task/cross-system overlap check (task #1696 — the #917/#1672 class,
// extended to the Linear side). bsc-next.js's own overlap check only ever
// compared its dispatch against OTHER Notion-mirror tasks; a Linear-issue
// dispatch can duplicate work already live on EITHER side of the Notion<->
// Linear mirror, so the comparison pool combines both:
//   - live Linear issues (state.type === 'started' — Linear's "in progress"
//     workflow-state type, the same one reportDispatchOnIssue() above moves
//     an issue INTO), excluding this dispatch's own issue
//   - in_progress Notion-mirror tasks (the exact pool bsc-next.js's own
//     overlap check builds from tasksWithArchive)
// Pure — no I/O — so it's directly unit-testable against fixture data
// (CLAUDE.md rule 15) without a live Linear/Notion round trip.
function buildOverlapComparisonPool(openLinearIssuesWithDesc, notionMirrorTasks, selfIdentifier) {
  const linearPool = (openLinearIssuesWithDesc || [])
    .filter((iss) => iss && iss.identifier !== selfIdentifier && iss.state && iss.state.type === 'started')
    .map((iss) => ({ id: iss.identifier, subject: iss.title, description: iss.description || '', status: 'in_progress' }));
  const notionPool = (notionMirrorTasks || [])
    .filter((t) => t && t.status === 'in_progress')
    .map((t) => ({ id: t.id, subject: t.subject, description: t.description || '', status: t.status }));
  return linearPool.concat(notionPool);
}

// Pure: runs dispatch-guards.js's sessionTrackingCloneGuard + exactTitleOverlapGuard
// over a pre-built comparison pool (see buildOverlapComparisonPool above),
// same shape/ordering bsc-next.js's main() uses (clone check first, then the
// exact-title refusal, then non-blocking warnings for the rest). Returns
// { refusal, warnings } — refusal is a string or null (caller exits on it),
// warnings is an array of printable strings for non-blocking overlaps.
function checkLinearOverlapGuards(pseudoTask, pool, opts) {
  const cloneErr = sessionTrackingCloneGuard(pseudoTask, pool, opts);
  if (cloneErr) return { refusal: cloneErr, warnings: [] };

  const overlapCards = pool.map((t) => ({ id: t.id, subject: t.subject, notes: t.description }));
  const targetCard = { id: pseudoTask.id, subject: pseudoTask.subject, notes: pseudoTask.description };
  const overlaps = findOverlappingCards(targetCard, overlapCards);
  const overlapErr = exactTitleOverlapGuard(pseudoTask, overlaps, opts);
  if (overlapErr) return { refusal: overlapErr, warnings: [] };

  const warnings = overlaps.map((o) => {
    const why = o.reason === 'exact-title-match'
      ? 'has an exact title match (refusal bypassed via --force/--dry-run/--print-prompt)'
      : o.reason === 'shared-file-path' ? `shares file(s) ${o.sharedPaths.join(', ')}` : 'has a near-identical title';
    return `${pseudoTask.id} ${why} with in_progress work ${o.card.id} ("${o.card.subject}") — check it isn't already being worked before dispatching a duplicate.`;
  });
  return { refusal: null, warnings };
}

async function runList() {
  const issues = await linear.listOpenIssues();
  const sorted = ld.sortIssuesByPriority(issues);
  console.log(`Open ${linear.TEAM_KEY} issues (${sorted.length}), priority-sorted:`);
  sorted.slice(0, 25).forEach((iss, i) => {
    const labels = ld.issueLabelNames(iss);
    const stateName = (iss.state && iss.state.name) || '?';
    // BRO-2499 (code-review finding): this is the only candidate list this CLI
    // offers, and it is where selection actually happens — an operator reading
    // it and picking an auto-filed issue burns a refused --id per pick. Mark
    // them rather than hide them: a crown loop reporting funnel counts needs
    // to see the whole list, and a silently shortened list is its own bug.
    // Annotation only, so the refusal itself stays the single enforcement
    // point (autofixFiledIssueGuard) rather than becoming two half-guards.
    const owned = ld.autofixFiledIssueGuard(iss, {}) ? ' [auto-filed — a pipeline owns this, --id will refuse]' : '';
    console.log(`  ${i + 1}. ${iss.identifier} [${ld.priorityLabel(iss)}] [${stateName}]${labels.length ? ` [${labels.join(',')}]` : ''} ${iss.title}${owned}`);
  });
}

// Best-effort: an issue-side write failing must never turn a VERIFIED launch
// into a reported failure — the dispatch already happened and is already
// journaled locally (BEFORE this runs — see the header's ordering note).
// Logs and moves on.
async function reportDispatchOnIssue(issue, ref, mode, correlationId, deps = {}) {
  const linearClient = deps.linear || linear; // test seam — see reportDispatchOnIssue tests in tests/unit/linear-next.test.mjs
  try {
    const body = ld.buildDispatchComment({ ref, ts: new Date().toISOString(), mode, correlationId });
    await linearClient.createComment(issue.id, body);
  } catch (e) { console.error(`[linear-next] WARN could not post dispatch comment on ${issue.identifier}: ${e.message}`); }
  // BRO-7116: a headless report runs AFTER the worker exited, so nothing is
  // running to claim the card for. The worker claims its own card at start
  // (linear-session.js claim) and closes it itself. Writing "In Progress"
  // here clobbered a worker's own Paused close (Paused is a backlog-type
  // state, so the type check below let it through): BRO-7116 went Paused ->
  // In Progress 30s after its worker paused it, then the 26h reclaim sweep
  // moved it to Todo and a second paid worker re-ran finished work. A
  // stranded run is reported by postEndReportIfMissing, not by a state move.
  if (mode === 'headless') {
    console.log(`[linear-next] ${issue.identifier}: headless job finished — leaving its state to the worker`);
    return;
  }
  try {
    const team = await linearClient.getTeam();
    // Team BRO has TWO states of type 'started' (In Progress, In Review) —
    // the old `.find(s => s.type === 'started')` picked whichever one the
    // API happened to return first, order-dependent and unverified against a
    // name. That silently landed dispatched issues in "In Review" instead of
    // "In Progress" (caught reviewing BRO-387 itself, which was sitting in
    // "In Review" with zero work done on it). Prefer the literal "In
    // Progress" name; fall back to the first started-type state only if that
    // exact name doesn't exist on this team.
    // team.states can be a bare array or getTeam()'s raw GraphQL {nodes: [...]}
    // connection shape — pickStateByName/pickStateByType normalize either via
    // their own normalizeStates(), so team.states is passed through as-is
    // rather than re-normalized here (BRO-287: an earlier inline
    // normalization duplicating that logic was provably dead — pickStateByName
    // already unwraps {nodes} internally, so the duplicate had no effect on
    // behavior and made the {nodes}-shape regression test it was meant to
    // guard untestable).
    const started =
      lsr.pickStateByName(team.states, lsr.CLAIM_STATE_NAME) || lsr.pickStateByType(team.states, 'started');
    if (!started) { console.error(`[linear-next] WARN no 'started'-type workflow state on team ${linearClient.TEAM_KEY} — leaving ${issue.identifier}'s state unchanged`); return; }
    // cmux mode only (headless returned above). A human or the just-launched
    // session may have moved the card since it was fetched at dispatch time,
    // so re-fetch and only claim it if it still sits in backlog/unstarted
    // (BRO-287: an earlier version overwrote an "In Review" a session had set).
    let currentType = issue.state && issue.state.type;
    try {
      const fresh = await linearClient.getIssue(issue.identifier);
      if (fresh && fresh.state) currentType = fresh.state.type;
    } catch (e) { /* refetch failure — fall back to the stale type below rather than block the claim */ }
    if (currentType && currentType !== 'backlog' && currentType !== 'unstarted') {
      console.log(`[linear-next] ${issue.identifier} is already "${currentType}" (moved since dispatch) — leaving its state alone`);
      return;
    }
    await linearClient.updateIssue(issue.id, { stateId: started.id });
  } catch (e) { console.error(`[linear-next] WARN could not move ${issue.identifier} to In Progress: ${e.message}`); }
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    getIssue: getIssueFn = linear.getIssue,
    launchCmux: launchCmuxFn = launchCmuxSession,
    runJobFn = null, // lazily required below (bsc-runner.js) — test seam
    // cmux + ledger I/O — injectable test seams, same naming convention
    // bsc-next.js's own main() uses for the identical guards (findLiveWorkspaceForTask
    // et al are pure over whatever these return, so no other seam is needed).
    cmuxAvailable: cmuxAvailableFn = cmuxws.cmuxAvailable,
    listWorkspaces: listWorkspacesFn = cmuxws.listWorkspaces,
    isDoneTitle: isDoneTitleFn = cmuxws.isDoneTitle,
    claudeAliveIn: claudeAliveInFn = cmuxws.claudeAliveIn,
    terminalSurfaceAliveIn: surfaceAliveInFn = cmuxws.terminalSurfaceAliveIn,
    readLedgerEntries: readLedgerEntriesFn = dispatchLedger.readEntries,
    appendLedgerEntry: appendLedgerEntryFn = dispatchLedger.appendEntry,
    // BRO-278: same test-seam convention — real git I/O by default,
    // injectable so tests exercise workBranchCollisionGuard's refusal
    // without shelling out to git in this repo.
    listWorkBranchStatuses: listWorkBranchStatusesFn = listWorkBranchStatuses,
    // Cross-task/cross-system overlap check (task #1696) I/O seams — same
    // convention as the rest of this list: real implementation by default,
    // injectable so tests never make a live Linear API call or read this
    // machine's actual ~/.claude/tasks mirror (this file's sibling test,
    // tests/unit/linear-next.test.mjs, states "no live Linear API calls" as
    // an explicit invariant).
    listOpenIssuesWithDescriptions: listOpenIssuesWithDescriptionsFn = linear.listOpenIssuesWithDescriptions,
    loadNotionMirrorTasks: loadNotionMirrorTasksFn = loadNotionMirrorTasks,
    // Task #1898: injectable so tests can simulate "another attempt already
    // holds this issue's claim" without touching the real filesystem dir.
    acquireDispatchClaim: acquireDispatchClaimFn = (id, opts) => acquireClaim(DISPATCH_CLAIM_DIR, id, opts),
    releaseDispatchClaim: releaseDispatchClaimFn = (id, token) => releaseClaim(DISPATCH_CLAIM_DIR, id, token),
    // BRO-287: reportDispatchOnIssue()'s own Linear client, threaded through
    // so a successful dispatch in a test never falls through to the real
    // network client — closes the same "no live Linear API calls" gap the
    // comment above already claims for this file (a --force/cmux-success
    // test path was calling the real getTeam/getIssue/createComment/
    // updateIssue with no override before this was added).
    linear: reportLinearFn = linear,
    probeHealthRow: probeHealthRowFn = (name) => require('./lib/health-row-probe.js').probeHealthRowLive(name),
    // BRO-3652: the detached-parent path's two I/O primitives, injectable so
    // tests/unit/linear-next.test.mjs can prove the child argv and the
    // settle-window verdict without spawning a real process. Real
    // implementations by default (lazily required, same as before).
    spawnDetachedDispatch: spawnDetachedFn = null,
    waitForSettle: waitForSettleFn = null,
  } = deps;

  // BRO-1703: a matching workspace the ledger + cmux both PROVE dead must not
  // block its own card's relaunch (see makeProvablyDeadFn). Ledger re-read at
  // call time so a 'dead' row the self-heal above just journaled counts.
  const deadShellFn = (t) => makeProvablyDeadFn({
    task: t, ledgerEntries: safeLedgerEntries(readLedgerEntriesFn), claudeAliveInFn, surfaceAliveInFn, isWrapperAlive: makeSeedProcessProbe(),
    onIgnored: w => console.error(`[linear-next] ignoring dead shell ${w.ref} "${w.title}" (ledger death + cmux both say no live session) — not counting it as in-flight`),
  });

  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const args = parseArgs(argv);
  // BRO-8506: refuse a flag this CLI does not read instead of dropping it silently.
  require('./lib/cli-flag-check').rejectUnknownFlags('linear-next', args, LINEAR_NEXT_FLAGS);

  if (args.list) { await runList(); return; }

  // Identifier validation runs BEFORE the --detach branch, not after it.
  // Detaching first made `--detach` with a missing or malformed --id print
  // "detached dispatcher started" and exit 0 while the child exited 1 into a
  // log file — a success-looking silent failure, which is the exact class
  // this change exists to remove (ship-check finding).
  if (!args.id || typeof args.id !== 'string') {
    console.error('[linear-next] --id <identifier> or --list is required (e.g. --id BRO-123).');
    console.error(USAGE);
    process.exit(1);
  }
  const identifier = String(args.id).trim().toUpperCase();
  if (!/^[A-Z]+-\d+$/.test(identifier)) {
    console.error(`[linear-next] "${args.id}" doesn't look like a Linear issue identifier (expected e.g. BRO-123).`);
    process.exit(1);
  }

  // BRO-3652: `--no-detach` is the spelled-out form of `--detach=false` —
  // parseArgs sees it as its own boolean key, so fold it into args.detach
  // here and every read below has exactly one flag to consult.
  if (args['no-detach']) args.detach = false;

  let issue;
  try {
    issue = await getIssueFn(identifier);
  } catch (e) {
    console.error(`[linear-next] Linear fetch failed for ${identifier}: ${e.message}`);
    process.exit(1);
  }
  if (!issue) {
    console.error(`[linear-next] ${identifier} not found.`);
    process.exit(1);
  }

  const taskId = ledgerTaskId(issue.identifier);
  const pseudoTask = { id: taskId, subject: `${issue.identifier} ${issue.title}`, description: issue.description || '' };
  const explicitModel = typeof args.model === 'string' ? args.model : null;
  // BRO-4523: flag, then a "Model:" hint line, then P0-or-retry → Opus; a card's own
  // Opus line spends the daily Opus budget (BRO-6684). (resolveModel's Notion triage
  // layer never applied to Linear cards, so every card used to land on Sonnet.)
  const opusBudget = explicitModel ? null : await require('./lib/opus-budget.js').loadOpusBudget({
    readEntries: readLedgerEntriesFn,
    fetchClaims: (ms) => require('./lib/cloud-worker-pick.js').fetchOpusClaimEntries(ms, deps.linear || linear),
  });
  const pick = pickLinearModel({ explicitFlag: explicitModel, issue, taskId, readEntries: readLedgerEntriesFn, opusBudget });
  const model = pick.model;
  console.log(`[linear-next] model: ${model} (${pick.reason})`);
  const project = projectOf({ tags: ld.issueLabelNames(issue).join(','), category: null, subject: issue.title });
  // BRO-3652 (owner escalation 2026-09-16, "no more fire-and-forget
  // dispatches"): the supervised headless path is the DEFAULT. bsc-runner
  // awaits the job, runs detectJobLanding() at job end and writes job-done vs
  // job-stranded — the only lane that can tell an operator whether the work
  // actually landed. `--tab` is the explicit opt-out; `--headless` is kept as
  // a no-op alias so every existing caller (dispatch-watchdog.js,
  // linear-drain-parked.js, docs) keeps working unchanged. --tab always wins
  // over --headless (explicit local override), matching the flag-precedence
  // CLAUDE.md rule 5's "caller states intent explicitly" convention elsewhere
  // in this codebase. Machine-bound routing (a 'mac-only' label) still wins
  // over both inside decideRouting.
  const wantsHeadless = !args.tab;
  const routing = ld.decideRouting(issue, { headless: wantsHeadless, macHeadless: !!args['mac-headless'] });
  let seed = ld.buildLinearSeed({
    identifier: issue.identifier, title: issue.title, description: issue.description,
    url: issue.url, model, project, mode: routing.mode,
  });

  // BRO-3053: detaching re-execs this CLI in its OWN session and returns
  // immediately, so no signal on the caller's side can ever reach the job.
  //
  // The attached headless path awaits runJob() for the job's whole life
  // (see the `routing.mode === 'headless'` branch below), which makes THIS
  // process the parent of the entire job tree. On 2026-09-08 an operator
  // wrapped six dispatches in `timeout 110 … | tail`; `timeout` SIGTERMed
  // this process, node's default disposition exited instantly,
  // claude-cli.js's close handler never ran, and six jobs died mid-thought
  // with no exit marker and no terminal ledger row — while the `| tail`
  // reported exit 0. Detaching makes that class impossible rather than
  // merely observable. Full write-up in scripts/lib/spawn-detached-dispatch.js.
  //
  // BRO-3652: detach is now the DEFAULT on the headless path (so a bare
  // `--id` dispatch survives the caller's shell); `--no-detach` keeps this
  // process as the job's parent for callers that want that.
  //
  // Placed AFTER the read-only Linear fetch and decideRouting() but BEFORE
  // every side effect (no lease, no dispatch claim, no ledger row, no
  // mutation). The ordering matters (BRO-3652 review blocker, "settle-window
  // inversion"): with headless the default, a mac-only card routes to a cmux
  // tab — and a tab launch returns fast after launching. Had the parent
  // detached FIRST, its child would have launched the tab and exited inside
  // the settle window, and the parent would have misreported a successful
  // tab launch as "refused". So the PARENT resolves the routing and only
  // detaches a genuinely headless dispatch; a tab-routed card takes the tab
  // path in this process and never enters the settle window. The child
  // re-fetches the issue (one extra read-only GET) — cheap, and it must
  // re-run every guard against a fresh read anyway.
  //
  // Injected deps (tests) cannot cross a process boundary — a detached child
  // ignores every stubbed seam and hits the real ledger/API — so a main()
  // call that injects ANY dep stays attached (decideDetach's depsInjected).
  // No production caller injects deps: the CLI entry below calls main() bare.
  const detachDecision = ld.decideDetach({
    routingMode: routing.mode, routingReason: routing.reason,
    detachFlag: args.detach, tab: !!args.tab,
    preview: !!(args['dry-run'] || args['print-prompt']),
    depsInjected: Object.keys(deps).length > 0,
    // Two guards the parent can already evaluate read-only (kill switch,
    // terminal state — both pure over env/the fetched issue) refuse
    // instantly in-process instead of after a settle wait on a child that
    // was always going to say no. The in-process path below still owns the
    // actual refusal text; this only decides not to detach first.
    refusesFast: process.env.LINEAR_NEXT_DISABLED === '1' || (!args.force && !!ld.checkTerminalStateGuard(issue)),
  });
  if (detachDecision.refusal) {
    console.error(`[linear-next] ${detachDecision.refusal}`);
    process.exit(1);
  }
  if (detachDecision.detach) {
    const sdd = require('./lib/spawn-detached-dispatch.js');
    const { stripFlag } = sdd;
    const spawnDetachedDispatch = spawnDetachedFn || sdd.spawnDetachedDispatch;
    const waitForSettle = waitForSettleFn || sdd.waitForSettle;
    const idForLog = identifier.replace(/[^A-Z0-9-]/g, '');
    // Log OUTSIDE the repo, beside the job logs. data/audit/ is committed by
    // several workflows (`git add data/audit/` in adjudicate-review-queue.yml
    // and backfill-aggregators.yml) and headless-logs/ is not gitignored, so
    // a per-dispatch Date.now() file there would be committed forever and
    // nothing sweeps the directory (ship-check finding).
    const logFile = path.join(os.homedir(), 'Library', 'Logs', 'bsc-jobs', `detached-linear-next-${idForLog}-${Date.now()}.log`);
    // REPO, not __dirname. This CLI is routinely run from a worktree, and the
    // dispatcher must be the one canonical copy — the same doctrine the REPO
    // constant already exists for (see its own comment). Re-execing the
    // worktree's possibly half-edited copy is exactly what that rule forbids.
    // The child MUST run attached: with detach now the default (BRO-3652),
    // stripping `--detach` alone would make the child detach a grandchild,
    // and so on. `--no-detach` is appended explicitly (and `--no-detach`
    // stripped first so it is never doubled). `--headless` is appended too
    // (Codex review, version skew): the re-exec targets the CANONICAL
    // checkout, which may still be — or be rolled back to — the pre-3652
    // copy whose default is a tab and which does not know `--no-detach`.
    // That copy honours `--headless` (attached, no --detach), so the child
    // lands on the same lane either way.
    const childArgv = [...stripFlag(stripFlag(stripFlag(argv, 'detach'), 'no-detach'), 'headless'), '--headless', '--no-detach'];
    const { pid } = spawnDetachedDispatch({
      scriptPath: path.join(REPO, 'scripts', 'linear-next.js'),
      argv: childArgv,
      logFile,
      cwd: REPO,
      label: 'linear-next',
    });
    // SETTLE WINDOW — ship-check finding, and the sharpest one against this
    // change. Detaching before the guards means the PARENT validates only
    // the id, the fetch and the routing, so every other loud refusal this
    // CLI is built to give (parked sentinel, human-gate, verify gate,
    // LINEAR_NEXT_DISABLED, terminal state, lease already held) would move
    // into a detached child's log file that nobody is watching. That trades
    // one silent failure for another, which is the whole bug class this
    // change exists to close.
    //
    // Every one of those refusals exits within a couple of seconds; a real
    // dispatch stays alive for the job's whole run. So: watch the child from
    // OUTSIDE (kill(pid,0) — we are not its parent and cannot wait() on it)
    // for a short window. Still alive at the end = dispatched. Gone = it
    // refused, so print its log and exit non-zero, exactly as the attached
    // path would have.
    // 30s, not a guess: a real refusal on this machine takes ~10.3s measured
    // end to end (`time node scripts/linear-next.js --id BRO-2694 --headless`
    // → 10.285s), because the refusal path does the Linear fetch AND
    // runOverlapCheck's branch scan before it can say no. A 6s window was
    // tried first and reported a refusing dispatch as "running", which is the
    // very failure this window exists to prevent. 30s is ~3x the measured
    // worst case and trivial beside a 30-minute job. Set
    // LINEAR_NEXT_DETACH_SETTLE_MS=0 to skip the watch in automation that
    // reads the ledger instead.
    // Non-numeric or empty env values fall back to the default rather than
    // becoming NaN/0, which waitForSettle reads as "skip the watch" and would
    // silently disable the refusal report (ship-check finding).
    const settleMs = envMs('LINEAR_NEXT_DETACH_SETTLE_MS', 30000);
    const settled = await waitForSettle(pid, settleMs);
    if (!settled.alive) {
      console.error(`[linear-next] the detached dispatcher for ${idForLog} EXITED after ${settled.waitedMs}ms — it refused or failed. Its output:`);
      console.error(readLogTail(logFile, 40));
      console.error(`[linear-next] full log: ${logFile}`);
      process.exit(1);
    }
    // LAUNCH ACK (Codex review on BRO-3652, two findings closed at once):
    // "still alive at the end of the window" was the only evidence of a
    // dispatch, but (1) linear-client.js allows 30s per attempt plus retries
    // on the child's re-fetch, so a slow fetch followed by a refusal outlives
    // the window and would have been reported as dispatched; and (2) a card
    // that gains 'mac-only' between the parent's fetch and the child's
    // launches a tab and exits fast, which the liveness check alone would
    // have called a refusal. The child writes its `launch` ledger row (with
    // linearId) BEFORE it spawns anything on either lane, so that row is the
    // real acknowledgement: keep watching past the settle window until the
    // row appears (dispatched — report its lane), the child exits (refused),
    // or the ack cap passes (alive but unconfirmed — say so, never claim
    // "dispatched"). LINEAR_NEXT_DETACH_ACK_MS caps the extra wait (default
    // 120s); 0 disables the ack watch and keeps the liveness-only verdict.
    const spawnedAt = Date.now();
    const ackMs = envMs('LINEAR_NEXT_DETACH_ACK_MS', 120000);
    const findLaunchRow = () => {
      let rows = [];
      try { rows = readLedgerEntriesFn(); } catch { rows = []; }
      return ld.findChildLaunchRow(rows, { linearId: identifier, sinceMs: spawnedAt - 1000 });
    };
    let launchRow = findLaunchRow();
    let ackWaited = 0;
    while (!launchRow && ackMs > 0 && ackWaited < ackMs) {
      const tick = await waitForSettle(pid, 1000);
      ackWaited += tick.waitedMs || 1000;
      if (!tick.alive) {
        console.error(`[linear-next] the detached dispatcher for ${idForLog} EXITED after ${settled.waitedMs + ackWaited}ms without writing a launch row — it refused or failed. Its output:`);
        console.error(readLogTail(logFile, 40));
        console.error(`[linear-next] full log: ${logFile}`);
        process.exit(1);
      }
      launchRow = findLaunchRow();
    }
    if (launchRow) {
      console.log(`[linear-next] dispatched ${identifier} → ${launchRow.workspaceRef || '(no workspaceRef)'} (launch row ${launchRow.correlationId || 'n/a'} at ${launchRow.ts}); the detached dispatcher (pid ${pid}) is NOT this process's child.`);
    } else {
      console.log(`[linear-next] WARNING: detached dispatcher (pid ${pid}) is still alive after ${settled.waitedMs + ackWaited}ms but has NOT written a launch ledger row yet — NOT confirmed as dispatched. Check the ledger for linearId ${identifier} before relying on it.`);
    }
    console.log(`[linear-next] dispatcher output: ${logFile}`);
    console.log('[linear-next] exit 0 here means DISPATCHED, not done — the job\'s own verdict (job-done / job-stranded / job-blocked) lands in the ledger and in that log; watch those, not this process.');
    return;
  }

  // (--id, the issue fetch and the routing were all resolved above, before
  // the detach branch — see the BRO-3652 ordering note there.)

  // Cross-task/cross-system overlap check (task #1696, the #917/#1672 class
  // extended to the Linear side): findLiveWorkspaceForTask further below only
  // ever catches a SECOND dispatch of THIS SAME issue — it has no way to
  // catch a DIFFERENT Linear issue, or a Notion-mirror task, whose notes
  // describe the same underlying work. See buildOverlapComparisonPool /
  // checkLinearOverlapGuards above for the pool + guard wiring (reuses
  // dispatch-guards.js's exactTitleOverlapGuard + sessionTrackingCloneGuard
  // unchanged — no new guard logic, matching task #1672's own suggested
  // approach). Defined as a local closure (not called yet) so it can run in
  // BOTH the --dry-run/--print-prompt preview branch below AND the normal
  // launch path AFTER the terminal-state guard/kill switch (second-opinion
  // review, task #1696: a Done/Canceled issue or a LINEAR_NEXT_DISABLED=1 run
  // should refuse on THAT cheaper, more specific reason first, not burn a
  // live paginated Linear fetch deciding whether it's also a duplicate) — but
  // --dry-run must still preview it (bsc-next.js's own "runs before the
  // dry-run bail" contract), and this file's dry-run branch returns before
  // ever reaching the terminal-state guard.
  async function runOverlapCheck() {
    try {
      const openIssuesWithDesc = await listOpenIssuesWithDescriptionsFn();
      const notionMirrorTasks = loadNotionMirrorTasksFn();
      const pool = buildOverlapComparisonPool(openIssuesWithDesc, notionMirrorTasks, issue.identifier);
      // Bare issue.title, NOT pseudoTask.subject: the pool's title fields
      // (both the Linear and Notion-mirror halves) are unprefixed, but
      // pseudoTask.subject carries the "<identifier> <title>" launch-title
      // prefix (used for cmux/workspace matching elsewhere in this file) —
      // comparing that prefixed form against unprefixed pool titles would
      // make normalizeTitle() never match even a byte-for-byte duplicate.
      const overlapTarget = { id: taskId, subject: issue.title, description: issue.description || '' };
      const { refusal, warnings } = checkLinearOverlapGuards(overlapTarget, pool, args);
      if (refusal) { console.error(`[linear-next] ${refusal}`); process.exit(1); }
      warnings.forEach((w) => console.error(`[linear-next] WARNING: ${w}`));
    } catch (e) { console.error(`[linear-next] WARN overlap check failed (continuing): ${e.message}`); }
  }

  if (args['dry-run'] || args['print-prompt']) {
    // The guards themselves self-exempt the hard refusal under
    // --dry-run/--print-prompt/--force, so this only ever surfaces the
    // non-blocking warnings — never a process.exit — matching bsc-next.js's
    // "--dry-run previews the overlap check too" contract.
    await runOverlapCheck();
    console.log(`# would launch (${routing.mode} — ${routing.reason}) on: ${identifier} ${issue.title}\n`);
    console.log(seed);
    return;
  }

  // Terminal-state guard (task #1517, BRO-247 incident root cause): refuse
  // outright rather than silently self-healing through the archive dance
  // (task #1510) every time. Checked after --dry-run/--print-prompt (which
  // stay side-effect-free previews even for a terminal issue — matching
  // bsc-next.js's completedLaunchGuard, which self-exempts the same two
  // flags, and this file's own documented "--list/--dry-run still work"
  // kill-switch contract) but before every other launch gate below — an
  // already-Done/Canceled issue should never reach the verify/idempotency
  // gates that assume a live, dispatchable issue.
  if (!args.force) {
    const terminalRefusal = ld.checkTerminalStateGuard(issue);
    if (terminalRefusal) {
      console.error(`[linear-next] ${terminalRefusal}`);
      process.exit(1);
    }
  }

  // Marketing-project guard (BRO-2488): closes the gap that let BRO-128
  // (Linear project "Marketing/distribution") dispatch cleanly with no
  // refusal — see ld.marketingProjectGuard's header for the incident and why
  // its only override is --allow-marketing "<reason>" (BRO-2584: --force no
  // longer clears it), not --id. Same placement rationale as the
  // terminal-state guard above: a Marketing card should never even reach the
  // verify/idempotency gates below, which assume a card safe for unattended
  // work.
  const marketingRefusal = ld.marketingProjectGuard(issue, args);
  if (marketingRefusal) {
    console.error(`[linear-next] ${marketingRefusal}`);
    process.exit(1);
  }

  // Auto-filed-pipeline guard (BRO-2499): the other half of the SAME
  // documented funnel line the marketing guard above closes ("Backlog/Todo,
  // not `· Marketing`, not BSC Daily/CANARY"). Refuses a backlog sweep that
  // picks up an issue digest-autofix / autofix-canary filed and is already
  // dispatching itself; those two pipelines pass --allow-autofix-filed at
  // their own call sites. See ld.autofixFiledIssueGuard's header for why
  // this is an opt-in bypass and not a blanket title refusal. Same placement
  // rationale as the two guards above.
  const autofixRefusal = ld.autofixFiledIssueGuard(issue, args);
  if (autofixRefusal) {
    console.error(`[linear-next] ${autofixRefusal}`);
    process.exit(1);
  }

  // Reported-outcome guard (BRO-2543): deliberately placed BEFORE
  // startedStateGuard below, not after. Both refuse the same issue on a
  // no-flag run, so ordering decides only WHICH message the operator reads -
  // and startedStateGuard's remedy line is literally "Re-run with --force if
  // you know this is a stalled issue that needs re-dispatch", which walks the
  // operator straight into the exact action that caused BRO-2506's wasted
  // dispatch. This one names the session report, quotes the acceptance
  // command, and says --force will not help. More-specific-reason-first is
  // this dispatcher's own convention (see the terminal-state/marketing/
  // autofix ordering above).
  //
  // NOT gated on `!args.force` - that is the whole point of the guard; it
  // self-exempts only on --dry-run/--print-prompt and its own
  // --allow-reported-work "<reason>". See ld.reportedOutcomeGuard's header.
  const reportedRefusal = ld.reportedOutcomeGuard(issue, args);
  if (reportedRefusal) {
    console.error(`[linear-next] REFUSING to dispatch ${identifier}: ${reportedRefusal}`);
    process.exit(1);
  }

  // Pause-history hold (BRO-6764): a card a worker just paused, or paused on a
  // RECHECK-AFTER date still ahead, sits in a backlog-type state that the two
  // guards around this one pass. See ld.pausedHoldGuard's header.
  // getIssue reads the newest 50 comments; a card in a relaunch loop can bury
  // its pause report under 50 machine receipts, so read the whole thread then.
  let holdIssue = issue;
  if (!args.force && ((issue.comments && issue.comments.nodes) || []).length >= 50 && typeof (deps.linear || linear).listIssueComments === 'function') {
    try {
      const deep = (await (deps.linear || linear).listIssueComments([identifier], undefined, { maxPerIssue: 500 })).get(identifier);
      if (deep && deep.length) holdIssue = { ...issue, comments: { nodes: deep } };
    } catch (e) { console.error(`[linear-next] WARN full comment read for the pause-history check failed (${e.message}); using the newest 50`); }
  }
  const pausedRefusal = ld.pausedHoldGuard(holdIssue, args);
  if (pausedRefusal) {
    console.error(`[linear-next] REFUSING to dispatch ${identifier}: ${pausedRefusal}`);
    process.exit(1);
  }
  // BRO-7880: a NOT-BEFORE card waits for its time.
  const notBeforeRefusal = ld.notBeforeGuard(issue, args);
  if (notBeforeRefusal) {
    console.error(`[linear-next] REFUSING to dispatch ${identifier}: ${notBeforeRefusal}`);
    process.exit(1);
  }

  // BRO-7116: headless runs no longer move the card after the run, so cap
  // back-to-back runs that end with no report (see ld.strandedRepeatGuard).
  const strandedRefusal = ld.strandedRepeatGuard(holdIssue, args);
  if (strandedRefusal) {
    console.error(`[linear-next] REFUSING to dispatch ${identifier}: ${strandedRefusal}`);
    process.exit(1);
  }

  // Started-state guard (BRO-2518): the third clause of the same documented
  // funnel line the two guards above close ("Backlog/Todo, not `·
  // Marketing`, not BSC Daily/CANARY") — refuses an issue already in a
  // STARTED workflow-state type (In Progress / In Review) that a backlog
  // sweep should never pick up regardless of whether this dispatcher's own
  // idempotency signals (checked further below) happen to see it. See
  // ld.startedStateGuard's header for why this is a blanket
  // --force-only guard, not a per-caller opt-in. Same placement rationale as
  // the two guards above.
  const startedRefusal = ld.startedStateGuard(issue, args);
  if (startedRefusal) {
    console.error(`[linear-next] ${startedRefusal}`);
    process.exit(1);
  }

  // Kill switch (task #1303 plan review item 3): refuses ALL dispatch,
  // checked after --dry-run/--print-prompt (which stay side-effect-free
  // previews) but before every other gate — a session that hits this should
  // learn "the dispatcher is off" first, not "no verify command".
  if (process.env.LINEAR_NEXT_DISABLED === '1') {
    console.error('[linear-next] LINEAR_NEXT_DISABLED=1 — this dispatcher is switched off (cmux and headless both); rerun once it is re-enabled.');
    process.exit(1);
  }

  // BRO-7554: a cloud container cannot host a detached job (it is reclaimed when the turn or session ends, and cmux
  // does not exist there), so a "(headless)" receipt from here is a job nobody watches. Previews above stay free.
  const cloudRefusal = ld.cloudDispatchRefusal(process.env, identifier);
  if (cloudRefusal) {
    console.error(cloudRefusal);
    process.exit(1);
  }

  // Mirror-staleness dispatch claim (task #1898, parity with bsc-next.js's
  // task #1896 fix — see that file's own claim block for the full race
  // analysis and dispatchClaimGuard's header in dispatch-guards.js). Placed
  // after the terminal-state guard and kill switch above (both read freshly-
  // fetched live state, not a stale local mirror, so they're not part of the
  // race and gain nothing from running after the claim) but before every
  // guard below that DOES read a locally-cached snapshot (the overlap check,
  // idempotency, parked, dead-dispatch/duplicate-tab) — a second
  // linear-next.js process racing on this SAME issue is refused here instead
  // of independently passing every guard below on an equally stale snapshot.
  // Keyed on the bare `identifier` (e.g. "BRO-123"), not the ledger-
  // namespaced `taskId` ("linear:BRO-123") — dispatchClaimGuard's refusal
  // text prints `#${task.id}` verbatim, and this file's own top-level
  // refusals (terminal-state, kill switch, idempotency's console lines)
  // already print the bare identifier that way; the `linear:` prefix exists
  // to avoid collision in the SHARED dispatch-ledger.jsonl (and the guards
  // imported from dispatch-guards.js that build messages from pseudoTask.id
  // still print the namespaced form — that's pre-existing, unrelated to this
  // claim), which DISPATCH_CLAIM_DIR (a separate directory from bsc-next.js's
  // own) doesn't need.
  // `dispatchConfirmed` guards the process.on('exit', ...) release below —
  // set true only at this issue's two real dispatch-success points (the
  // headless branch once a job is actually spawned, and the cmux `res.ok`
  // branch) so the claim survives long enough to block a near-simultaneous
  // second success, while any guard refusal or failed launch after claiming
  // releases immediately so a legitimate same-session retry isn't blocked
  // for the full staleMs window.
  //
  // process.on('exit', ...) rather than try/finally, matching bsc-next.js's
  // identical reasoning: this file has many process.exit(1) calls between
  // here and the launch branches below, and process.exit() skips pending
  // finally blocks — process.on('exit', cb) is a DIFFERENT mechanism, run
  // synchronously as an explicit part of process.exit()'s own implementation
  // (the standard idiom lock-file libraries use for exactly this reason), so
  // it needs no changes to any existing guard's exit sites.
  let dispatchConfirmed = false;
  if (!args.force && !args['dry-run'] && !args['print-prompt']) {
    const claimResult = acquireDispatchClaimFn(identifier, { staleMs: DISPATCH_CLAIM_STALE_MS });
    const claimErr = dispatchClaimGuard({ id: identifier }, claimResult, args);
    if (claimErr) { console.error(`[linear-next] ${claimErr}`); process.exit(1); }
    process.on('exit', () => { if (!dispatchConfirmed) releaseDispatchClaimFn(identifier, claimResult.nonce); });
  }

  await runOverlapCheck();

  // Verify gate (mirrors bsc-next.js's dispatch gate exactly): a Linear
  // issue's description carries its own "## Acceptance criteria" section by
  // the same convention a Notion card's notes would, so evaluateVerifiability
  // (scripts/lib/autonomous-verify-cmd.js's SECTION_RE) needs no Linear-
  // specific parsing. Unlike bsc-next.js there is no "truncated mirror"
  // degraded path here — linear.getIssue() always returns the FULL
  // description, so an unarmed card always refuses outright rather than
  // warning.
  //
  // BRO-2796: linear-brain.js's `update` command has no path to edit an
  // issue's description (--state/--comment only), so a correction to a
  // broken/wrong VERIFY command can only ever be posted as a comment. The
  // gate now sees those comments too (oldest-first, matching evaluateVerifiability's
  // "newest wins" contract) instead of reading the description alone — a
  // correction posted after dispatch used to be entirely inert here.
  // getIssue()'s query already fetches comments(first: 50, orderBy:
  // createdAt); ld.sortedCommentBodies re-sorts explicitly rather than
  // trusting that as-is — BRO-2543 found Linear's comments connection
  // returns updatedAt DESCENDING by default when no orderBy is requested,
  // so an explicit sort here is the only way to be sure "newest wins"
  // actually means newest.
  // BRO-6262 item 5: a card another session claimed minutes ago is not ours to dispatch again.
  {
    const selfRef = claimSessionRef();
    const msg = freshClaimGuard(identifier, (issue.comments && issue.comments.nodes) || [], Date.now(), { ...args, selfRef: isSessionSpecificRef(selfRef) ? selfRef : '' });
    if (msg) { console.error(`[linear-next] ${msg}`); process.exit(1); }
  }
  const gate = evaluateVerifiability(issue.description || '', ld.sortedCommentBodies(issue));
  if (!gate.cmd && !gate.ownerJudgment && !args['allow-unverifiable']) {
    console.error(`[linear-next] REFUSING to dispatch ${identifier}: no runnable verify command (${gate.reason}).`);
    console.error(`  The nightly acceptance recheck can only verify Done work by re-running a command captured at dispatch.`);
    console.error(`  Fix one of:`);
    console.error(`    1. Add a backticked safe-form command to the issue's "## Acceptance criteria" section.`);
    console.error(`    2. Add "VERIFY: owner-judgment" to the issue if this outcome cannot be machine-checked.`);
    console.error(`    3. Re-run with --allow-unverifiable to dispatch anyway (recorded in the ledger).`);
    process.exit(1);
  }

  // Phantom-path guard (BRO-2569): a well-formed, safe-shaped gate.cmd can
  // still name a file/directory that will never exist — see
  // dispatch-guards.js's pathVerifiabilityGuard header for the full
  // rationale (BRO-2546 closed this for LLM-drafted acceptance criteria
  // only; every other route a Linear issue's description arrives by never
  // got the check until now). Skips the fs I/O entirely under force/dry-run/
  // print-prompt, same convention as workBranchCollisionGuard's call site
  // below (ship-check finding, BRO-2569: doing the I/O and then discarding
  // it for a preview is the exact inconsistency that guard's own comment
  // warns against).
  const skipPathCheck = args.force || args['dry-run'] || args['print-prompt'];
  // BRO-2647: REPO is hardcoded to this dev machine's checkout and doesn't
  // exist on a CI runner, which made this check refuse every real
  // acceptance path as phantom there. See resolveCanonicalRepoRoot()'s own
  // header (dispatch-guards.js) for the full trace of how that produced
  // main's red Unit Tests job. Called lazily inside the ternary so
  // force/dry-run/print-prompt still skip the fs I/O entirely.
  const pathCheck = skipPathCheck ? null : resolvePathCheck(gate, resolveCanonicalRepoRoot(REPO, __dirname));
  const pathErr = pathVerifiabilityGuard(pseudoTask, pathCheck, args);
  if (pathErr) { console.error(`[linear-next] ${pathErr}`); process.exit(1); }

  // Vacuous-check guard (BRO-3394): opposite-polarity twin of the phantom-path
  // guard just above — see dispatch-guards.js's vacuousCheckGuard header for
  // the full rationale (BRO-3378 closed this for the enricher's own drafts
  // only; every other path a Linear issue's description arrives by never got
  // the check). Same skipPathCheck gating as the phantom-path guard above,
  // for the identical reason, PLUS --allow-vacuous-check (unlike
  // skipPathCheck's own fs-only I/O, this guard's I/O is a live `git fetch` —
  // a caller who already decided to bypass the verdict shouldn't pay for it;
  // adversarial review, Codex, BRO-3394). `log` surfaces a fetch failure
  // instead of letting the guard disable itself silently on a network blip.
  const skipVacuousCheck = skipPathCheck || args['allow-vacuous-check'];
  const vacuousCheck = skipVacuousCheck ? null : resolveVacuousCheck(gate, {
    repo: resolveCanonicalRepoRoot(REPO, __dirname),
    log: (msg) => console.error(`[linear-next] ${msg}`),
  });
  const vacuousErr = vacuousCheckGuard(pseudoTask, vacuousCheck, args);
  if (vacuousErr) { console.error(`[linear-next] ${vacuousErr}`); process.exit(1); }

  // Idempotency (task #1303 plan review item 4) — two independent "this
  // already looks dispatched" signals, checked before any launch attempt.
  // See linear-dispatch.js's findUnresolvedDispatchComment/hasLiveLedgerEntry
  // for why both exist (cross-machine vs. host-local).
  const entries0 = readLedgerEntriesFn();
  if (!args.force) {
    // BRO-3045 / BRO-2583: see ld.liveDispatchCommentVerdict's header. A
    // comment naming a launch this host journaled terminal, or ANY headless
    // dispatch comment (posted only after the job finished), is demoted.
    const commentVerdict = ld.liveDispatchCommentVerdict(issue, taskId, entries0);
    const rawComment = commentVerdict.raw;
    const priorComment = commentVerdict.live;
    const liveLedger = ld.hasLiveLedgerEntry(taskId, entries0);
    // Demotions are printed even when the dispatch proceeds — a guard that
    // silently stops refusing is indistinguishable from a guard that broke.
    const ledgerCrumb = ld.terminalBreadcrumbForTask(taskId, entries0);
    // A 'prune-closed' row does NOT prove the workspace actually closed.
    // bsc-prune writes one for EVERY ✅-titled workspace, including those it
    // then SKIPS closing because a claude process is still alive in them (an
    // accepted tradeoff there, because it was only ever used for PARKING).
    // Consuming it as a death would make a card dispatchable during the whole
    // mark-✅-then-run-/ship-check-/wrap-up-and-push window — minutes to hours
    // on this fleet — and the ordinary duplicate-tab brake cannot catch it,
    // because findLiveWorkspaceForTask excludes done-titled workspaces by
    // design. So for that one event we ask the machine, not the ledger.
    // Adversarial ship-check finding; the other terminal events are unaffected
    // (a 'vanished'/'remapped'/'dead' row is written about a workspace that
    // demonstrably went away).
    if (ledgerCrumb && !liveLedger && ledgerCrumb.event === 'prune-closed' && ledgerCrumb.workspaceRef) {
      let stillAlive = false;
      try {
        stillAlive = cmuxAvailableFn() && claudeAliveInFn(ledgerCrumb.workspaceRef);
      } catch (e) {
        // Unknown liveness is not evidence of death. Fail toward refusing.
        console.error(`[linear-next] liveness probe for ${ledgerCrumb.workspaceRef} failed (${e.message}) — treating as still live.`);
        stillAlive = true;
      }
      if (stillAlive) {
        console.error(`[linear-next] REFUSING to dispatch ${identifier}: its ledger record was closed by a 'prune-closed' breadcrumb at ${ledgerCrumb.ts}, but a claude process is STILL ALIVE in ${ledgerCrumb.workspaceRef}.`);
        console.error(`  bsc-prune writes prune-closed for every ✅-titled workspace, including ones it skips closing because work is still running.`);
        console.error(`  Re-run with --force if you know that session is finished.`);
        process.exit(1);
      }
    }
    if (ledgerCrumb && !liveLedger) {
      console.error(`[linear-next] NOTE: ledger dispatch record for ${taskId} was already closed by a '${ledgerCrumb.event}' breadcrumb at ${ledgerCrumb.ts} — not treating it as live.`);
    }
    if (commentVerdict.demotedBy === 'own-finished-launch') {
      console.error(`[linear-next] NOTE: the "Dispatched ..." comment on ${identifier} (${rawComment.createdAt}) names a dispatch this host already journaled as finished — not treating it as live.`);
    } else if (commentVerdict.demotedBy === 'headless-completion') {
      console.error(`[linear-next] NOTE: the "Dispatched ..." comment on ${identifier} (${rawComment.createdAt}) is a HEADLESS dispatch comment, which is only posted after that job finished — not treating it as live.`);
    }
    const blockedRefusal = liveLedger || priorComment ? null : ld.blockedRetryRefusal(issue, taskId, entries0);
    if (blockedRefusal) {
      console.error(`[linear-next] REFUSING to dispatch ${identifier}: ${blockedRefusal}`);
      process.exit(1);
    }
    if (priorComment || liveLedger) {
      console.error(`[linear-next] REFUSING to dispatch ${identifier}: it already looks dispatched.`);
      if (priorComment) {
        console.error(`  Linear comment: "${priorComment.body}" (${priorComment.createdAt}${describeAge(priorComment.createdAt)})`);
        const staleNote = ld.staleDispatchCommentNote(priorComment, { liveLedger });
        if (staleNote) console.error(`  ${staleNote}`);
      }
      if (liveLedger) {
        const latest = dispatchLedger.latestAttemptForTask(taskId, entries0);
        const when = latest && latest.ts ? ` — latest attempt '${latest.event}' at ${latest.ts}${describeAge(latest.ts)}` : '';
        console.error(`  Local dispatch ledger has a live (non-dead, non-finished) entry for ${taskId}${when}.`);
      }
      console.error(`  Re-run with --force if you know this is stale.`);
      process.exit(1);
    }
  }

  // Parked (owner closed the tab without marking it done) — refuse a blind
  // re-dispatch, same as bsc-next.js. --force is the unpark.
  if (!args.force) {
    try {
      const answered = parkAnsweredByTodo(pseudoTask, issue, entries0, args);
      if (answered) {
        console.error(`[linear-next] NOTE: ${identifier} was parked when its tab vanished on ${String(answered.ts || '').slice(0, 10)}, but the card is back in Todo; going ahead.`);
      }
      const parkErr = answered ? null : parkedGuard(pseudoTask, entries0, args, CLI_NAME);
      if (parkErr) { console.error(`[linear-next] ${parkErr}`); process.exit(1); }
    } catch (e) { console.error(`[linear-next] park check failed (continuing): ${e.message}`); }
  }

  // Cross-session work-branch collision guard (BRO-278, card #1281's A5 port
  // — see docs/dispatcher-safety-port-table.md). Mirrors bsc-next.js's own
  // call site: runs unconditionally (not gated on cmuxAvailableFn(), like the
  // cmux duplicate-tab check below) because local git state exists
  // independent of cmux, and both routing modes continue past this point
  // with no other check of local branch state. --dry-run/--print-prompt skip
  // the git I/O itself, not just the refusal, so a "dry" preview never
  // shells out.
  if (!args.force && !args['dry-run'] && !args['print-prompt']) {
    let branchStatuses = null;
    try {
      branchStatuses = listWorkBranchStatusesFn(taskId, { repoDir: REPO });
    } catch (e) {
      console.error(`[linear-next] WARN worktree-branch collision check failed (continuing): ${e.message}`);
    }
    if (branchStatuses) {
      // BRO-10086: an ended job's work saved on origin is for this worker to continue, not a reason to refuse it.
      const branchErr = workBranchCollisionGuard(pseudoTask, branchStatuses.filter((b) => !b.savedRef), args);
      if (branchErr) { console.error(`[linear-next] ${branchErr}`); process.exit(1); }
      const saved = branchStatuses.filter((b) => b.savedRef).map((b) => `origin/${b.savedRef}`);
      if (saved.length) {
        console.log(`[linear-next] ${identifier}: earlier unlanded work is saved on ${saved.join(', ')}; the worker is told to continue from it`);
        seed += `\n\nEARLIER WORK: a previous job on this card ended before landing. Its commits are on ${saved.join(', ')}. Fetch and read them first, and continue from them (merge or cherry-pick what still applies) instead of redoing the work.`;
      }
    }
  }

  // Dead-dispatch self-heal (both routing modes — task-level, not mode-
  // specific) + duplicate-cmux-tab guard. The duplicate-tab check below runs
  // for --headless too, on purpose: bsc-runner's cross-dispatcher lease
  // (bsc-runner.js's acquireLease()) is keyed by taskId ONLY and only ever
  // sees OTHER headless jobs — it is blind to a live cmux TAB on the same
  // task. bsc-next.js's own --headless branch keeps this exact
  // findLiveWorkspaceForTask check for precisely that reason (ship-check
  // Codex blocker, see bsc-next.js's --headless block comment) — skipping it
  // here for headless would silently reopen that same duplicate-dispatch
  // hole a headless Linear dispatch has no other guard against.
  if (cmuxAvailableFn()) {
    let workspaces = null;
    try { workspaces = listWorkspacesFn(); } catch (e) { console.error(`[linear-next] workspace list failed (continuing): ${e.message}`); }
    if (workspaces) {
      try {
        // BRO-2575 — see bsc-next.js's identical call: the OS-process
        // cross-check that keeps a cmux blackout from manufacturing a 'dead'
        // row in this very dispatch's own self-heal pass.
        // BRO-2648: discount dead rows this issue's own thread disproves (the
        // buried worker reported back afterwards). Always computed — pure and
        // cheap, and a pre-check would miss the case where this very call's
        // freshDead self-heal row is what reaches the cap. Comments are the
        // ones buildIssueQuery already fetched for this invocation (first 50;
        // a longer thread only means fewer discounts, i.e. the old stricter
        // behaviour). Spread LAST so no CLI token can shadow it.
        const deadEntries = readLedgerEntriesFn();
        const contradictedDeadKeys = contradictedDeadKeysForTask(taskId, deadEntries, (issue.comments && issue.comments.nodes) || []);
        if (contradictedDeadKeys.size) {
          console.error(`[linear-next] NOTE: ${contradictedDeadKeys.size} 'dead' ledger row(s) for ${taskId} are contradicted by a later session report on ${identifier} — not counting them toward the dead-dispatch cap: ${[...contradictedDeadKeys].join(', ')}`);
        }
        const { freshDead, refusal } = checkDeadDispatch(
          pseudoTask, workspaces, deadEntries,
          isDoneTitleFn, claudeAliveInFn, surfaceAliveInFn,
          { ...args, isWrapperAlive: makeSeedProcessProbe(), onSuppressed: s => console.error(`[linear-next] cmux said ${s.workspaceRef} is dead but its wrapper ${s.marker} is still running — not journaling a death for ${s.taskId}`), contradictedDeadKeys },
        );
        freshDead.forEach((b) => { try { appendLedgerEntryFn(b); } catch (e) { console.error(`[linear-next] WARN ledger self-heal write failed for ${b.workspaceRef}: ${e.message}`); } });
        if (refusal) { console.error(`[linear-next] ${refusal}`); process.exit(1); }
      } catch (e) { console.error(`[linear-next] dead-dispatch check failed (continuing): ${e.message}`); }

      if (!args.force) {
        try {
          const dup = findLiveWorkspaceForTask(pseudoTask, workspaces, isDoneTitleFn, safeLedgerEntries(readLedgerEntriesFn), deadShellFn(pseudoTask));
          if (dup) {
            console.error(`[linear-next] a live workspace already matches ${identifier}: ${dup.ref} "${dup.title}".`);
            console.error(`  Another session may be on this issue. Check it (cmux read-screen --workspace ${dup.ref}),`);
            console.error(`  or re-run with --force to launch a second workspace anyway.`);
            process.exit(1);
          }
        } catch (e) { console.error(`[linear-next] duplicate check failed (continuing): ${e.message}`); }
      }
    }
  }

  // Human-gate refusal (mirrors bsc-next.js's --headless block exactly, task
  // #1004 class): "can this issue's outcome be CHECKED" (the verify gate
  // above) is a different question from "can an UNATTENDED session FINISH
  // it" — a headless job that completes and then stalls at an owner-only
  // gate (visual-qa approval, an async wait) strands cost with nothing to
  // show. Refusing here costs nothing; the issue is still dispatchable to a
  // cmux tab where the owner is present.
  if (routing.mode === 'headless' && !args['allow-human-gated']) {
    const hg = classifyHeadlessDispatchability({ subject: issue.title, notes: issue.description, comments: ld.sortedCommentBodies(issue) }, { verifyCmd: gate.cmd, ignoreDueRecheckStamps: !!(issue.state && issue.state.type === 'unstarted') }); // BRO-8495: same rule as the cloud picker
    // PARKED_SENTINEL must honour --force, like the ledger-based parkedGuard at
    // :673 whose comment is literally "--force is the unpark". Nothing ever
    // strips the `PARKED: <reason>` prefix linear-issue-create.js:141 writes
    // into the description — unparking is a LEDGER event — so without this the
    // sentinel is sticky and an unparked issue would be permanently
    // undispatchable headlessly, with only the differently-named
    // --allow-human-gated to escape. Caught in review of BRO-2753.
    //
    // --allow-automation-parked (BRO-3060) is a THIRD, narrower way past the
    // same blocker — for the population --force and --allow-human-gated are
    // both wrong tools for. digest-autofix.js/autofix-canary.js/linear-drain-
    // parked.js park issues THEY filed via --park (linear-issue-create.js:141
    // writes the same PARKED: prefix an owner's park uses), then dispatch
    // those exact issues themselves. --force also waives terminal-state and
    // the dispatch-claim/idempotency guard below (too broad — an automated
    // drain has no business re-dispatching an already-Done issue or racing
    // its own idempotency check); --allow-human-gated waives the ENTIRE
    // human-gate block (also too broad — a card that's automation-parked AND
    // touches a UI path should still trip VISUAL_QA_GATE). This flag waives
    // PARKED_SENTINEL alone, nothing else, matching --force's own scope for
    // that one blocker.
    //
    // UNLIKE --allow-autofix-filed (which trusts the caller blindly),
    // --allow-automation-parked also re-verifies the description against
    // isAutomationParked (ship-check finding, Codex adversarial review,
    // BRO-3060): a blindly-trusted flag would waive PARKED_SENTINEL for a
    // GENUINE owner park too, the moment any caller passed the flag on the
    // wrong issue — the exact mass-unpark the sentinel exists to prevent.
    // The 3 legitimate callers (linear-drain-parked.js, digest-autofix.js,
    // autofix-canary.js) only ever pass this for issues they just parked
    // themselves, so the re-check is a no-op for them and a real backstop
    // for everyone else.
    const automationParked = args['allow-automation-parked'] && isAutomationParked(issue.description);
    // --allow-session-parked (BRO-4535): same re-verify-don't-trust shape, for
    // a card a session parked on a technical reason a worker can clear itself.
    const sessionParked = args['allow-session-parked'] && isDrainableSessionParked(issue.description);
    const blocking = remainingHeadlessBlockers(hg.blockers, { force: !!args.force, automationParked: !!automationParked, sessionParked: !!sessionParked });
    if (!hg.dispatchable && blocking.length) {
      // BRO-3652: headless is the default now, so this refusal is what a bare
      // `--id` dispatch of a human-gated card hits. It stays LOUD (exit 1 in
      // the attached path; surfaced through the settle window in the detached
      // one) and never silently downgrades to a tab — the owner has to say
      // `--tab` themselves, because a tab is only right when they are present.
      console.error(`[linear-next] REFUSING headless dispatch of ${identifier}: an unattended session cannot finish this issue.`);
      // BRO-3536: list only what still blocks. A sentinel that --force /
      // --allow-*-parked already waived is not a reason for this refusal, and
      // printing it made --force look broken.
      for (const b of blocking) console.error(`    ${b.code}: ${b.detail}`);
      if (blocking.length < hg.blockers.filter((b) => b.code !== HEADLESS_BLOCKERS.NO_VERIFY_CMD).length) {
        console.error(`  (PARKED_SENTINEL was waived by your flag; the blocker(s) above are NOT covered by --force/--allow-*-parked — only --allow-human-gated waives them.)`);
      }
      console.error(`  Dispatch it to a cmux tab instead (add --tab), where the owner is present to clear the gate:`);
      console.error(`    node scripts/linear-next.js --id ${identifier} --tab`);
      console.error(`  or re-run with --allow-human-gated if you know the gate does not apply,`);
      console.error(`  or --allow-automation-parked if the sentinel was filed by automation, not an owner.`);
      console.error(`  (--allow-session-parked only waives a sentinel whose every PARKED line names a technical reason.)`);
      process.exit(1);
    }
  }

  // BRO-3973: after previews and all refusal guards, immediately before launch.
  // Comments alone never reached buildLinearSeed's prompt.
  const { refreshDigestDispatchBrief } = require('./lib/digest-dispatch-freshness.js');
  const healthBrief = await refreshDigestDispatchBrief(issue, {
    probeRow: probeHealthRowFn,
    createComment: (id, body) => reportLinearFn.createComment(id, body),
  });
  if (healthBrief) seed += `\n\n${healthBrief}`;

  // Every dispatch attempt gets one correlationId, threaded into the ledger
  // entry AND the Linear comment — the cross-reference a human or a future
  // audit script uses to tie the two together (see buildDispatchComment's
  // header). Generated once, here, so both write paths (ledger, comment) use
  // the identical value for the SAME attempt.
  const correlationId = ld.generateCorrelationId();

  if (routing.mode === 'headless') {
    const { runJob } = runJobFn ? { runJob: runJobFn } : require('./lib/bsc-runner.js');
    console.log(`[linear-next] headless job starting on ${identifier}: ${issue.title} (model ${model}, correlation ${correlationId})`);
    // BRO-3053: say it out loud. This process stays alive as the job's parent
    // for the whole run; anything that signals it (a `timeout` wrapper, a
    // closing shell, Ctrl-C) kills the job with no exit marker and no
    // terminal ledger row. Six jobs were lost that way on 2026-09-08.
    console.log('[linear-next] NOTE: this process is the job\'s PARENT for its entire run — do NOT wrap it in `timeout`, and do not close the shell. Use --detach to hand the job its own session.');
    // Ledger write happens BEFORE the job even starts (matches bsc-next.js's
    // own --headless ordering) — the leftmost half of the crash-safety
    // ordering this file's header describes: the ledger is the durable
    // record of intent, written before anything that could fail partway.
    try {
      appendLedgerEntryFn({
        event: 'launch', ...dispatchedByField(), taskId, subject: pseudoTask.subject, workspaceRef: `headless:${taskId}`,
        model, verifyCmd: gate.cmd, verifyReason: gate.reason, verifySource: gate.source || null,
        allowUnverifiable: (!gate.cmd && args['allow-unverifiable']) || null,
        // BRO-2569: journals a phantom-path override the same way — the
        // guard's own refusal message promises this is "recorded in the
        // ledger" (ship-check finding: it wasn't, until this field existed).
        allowPhantomPath: args['allow-phantom-path'] || null,
        // BRO-3394: journals a vacuous-check override the same way — same
        // "recorded in the ledger" promise the refusal message makes.
        allowVacuousCheck: args['allow-vacuous-check'] || null,
        // BRO-2499: the autofix-pipeline bypass is journaled the same way
        // --allow-unverifiable is, so a dispatch that only happened because
        // the guard was waived is auditable in the ledger rather than
        // invisible.
        allowAutofixFiled: args['allow-autofix-filed'] || null,
        // BRO-3060 — same reasoning as allowAutofixFiled above: a dispatch
        // that only happened because PARKED_SENTINEL was waived for an
        // automation park must be auditable, not invisible (ship-check
        // finding, Codex adversarial review).
        allowAutomationParked: args['allow-automation-parked'] || null,
        allowSessionParked: args['allow-session-parked'] || null,
        allowReportedWork: ld.bypassReasonForLedger(args),
        allowMarketing: ld.bypassReasonForLedger(args, ld.MARKETING_BYPASS_FLAG),
        notionId: null, linearId: issue.identifier, correlationId,
      });
    } catch (e) { console.error(`[linear-next] WARN ledger launch write failed (non-fatal): ${e.message}`); }

    // killSwitchEnv: this dispatcher answers to LINEAR_NEXT_DISABLED only —
    // BSC_RUNNER_DISABLED (the retired Notion-loop's plist switch, #1311)
    // must not gate the Linear path at the runner level (BRO-286).
    const jobStartMs = Date.now();
    const { cardNeedsImages } = require('./lib/codex-runner.js');
    const cardText = [issue.title, issue.description, gate.cmd, ...ld.sortedCommentBodies(issue)].join('\n');
    const worktreeMode = process.env.BSC_FULL_JOB_CHECKOUT === '1' || cardNeedsImages(cardText) ? 'full' : 'slim';
    const res = await runJob({ taskId, subject: pseudoTask.subject, prompt: seed, model, isolate: true, killSwitchEnv: 'LINEAR_NEXT_DISABLED', worktreeMode });
    if (res.stage === 'lease-held') {
      console.error(`[linear-next] ${identifier} already has a live headless job (${(res.holder && res.holder.jobId) || 'unknown'}). Use bsc-status to inspect.`);
      process.exitCode = 1;
      return;
    }
    if (res.stage === 'disk-pressure') {
      // BRO-2319: same "nothing was actually spawned" shape as lease-held —
      // dispatchConfirmed must stay false so the claim releases immediately
      // and a retry once disk pressure clears isn't blocked for the full
      // staleMs window.
      console.error(`[linear-next] ${identifier} NOT dispatched: ${res.detail || 'disk pressure'}. The card stays queued; do not wait for it here.`);
      process.exitCode = 1;
      return;
    }
    if (res.stage === 'memory-pressure') {
      // BRO-8167: kernel memory pressure is not normal — nothing spawned, same
      // release-the-claim shape as disk-pressure.
      console.error(`[linear-next] ${identifier} dispatch refused: memory pressure. Retry once the Mac recovers.`);
      process.exitCode = 1;
      return;
    }
    if (res.stage === 'auth-rejected' || res.failureClass === 'auth') {
      // BRO-9199: Claude login is broken on this Mac: refused before spawn, or the
      // worker died at login having done nothing. Same release-the-claim shape;
      // no end-of-run comment on the card, which is not at fault.
      console.error(`[linear-next] ${identifier} did not run: Claude login is broken on this Mac. The card stays queued.`);
      process.exitCode = 1;
      return;
    }
    // Task #1898: only NOW (not before runJob() was even called) is this a
    // real dispatch — 'lease-held' above means nothing was actually spawned,
    // and the dispatch claim must release immediately in that case rather
    // than sit held for the full staleMs window blocking a legitimate retry.
    dispatchConfirmed = true;
    // BRO-3652 (review blocker): res.ok only means the claude process exited
    // cleanly. bsc-runner classifies HOW the session ended into
    // res.headlessOutcome ∈ {done, blocked, stopped-short, stranded} and
    // writes the matching job-* ledger row — printing "DONE" for all four and
    // exiting 0 was the fire-and-forget this card exists to end. Name the
    // outcome and fail the exit code for anything but 'done', so a caller
    // (or a `&&` chain) cannot mistake a stranded or blocked job for a
    // finished one.
    const verdict = ld.describeHeadlessOutcome(res);
    console.log(`[linear-next] headless job ${res.jobId} ${verdict.label}${verdict.detail ? ` — ${verdict.detail}` : ''}`);
    if (res.logFile) console.log(`  log: ${res.logFile}`);
    // BRO-6092: whatever the ending, the card must say so unless the worker already did.
    // BRO-7464: save its commits off this Mac first, whether or not a note is posted.
    if (res.keptWorktree) res.unlandedNote = saveUnlandedWork(res.cwd).note;
    if (res.unlandedNote) console.log(`  ${res.unlandedNote}`);
    await her.postEndReportIfMissing(issue, res, jobStartMs, reportLinearFn);
    if (!res.ok) { process.exitCode = 1; return; }
    if (!verdict.success) process.exitCode = 1;
    // Issue-side write happens AFTER the durable ledger write above, per the
    // header's crash-safety ordering — a crash between them leaves the
    // ledger (not the issue thread) as the authoritative "this was
    // dispatched" record, and hasLiveLedgerEntry() still catches it on retry.
    await reportDispatchOnIssue(issue, res.jobId, 'headless', correlationId, { linear: reportLinearFn });
    return;
  }

  // cmux tab path
  const title = buildAutoTitle({ subject: pseudoTask.subject, project, model });
  const res = launchCmuxFn({
    title, seed, seedKey: taskId.replace(/[^a-zA-Z0-9-]/g, '_'), cwd: REPO, model,
    focus: true, autoColor: !!project,
    // Task #1904: --force must actually reach the terminal-capacity preflight
    // — it is the documented escape hatch from a ceiling learned too low, and
    // the refusal message advertises it. It does NOT weaken the reclaim or
    // liveness checks; see launchCmuxSession's @param note.
    force: !!args.force,
    // Same launch-verification budget bsc-next.js uses (card #503/#705): 90s
    // for the typed command to start, 360s slow-boot cap, 60s late-adopt
    // grace. NOT re-tuned here — this is the same primitive, same host.
    verifyTimeoutSec: 90, lateAdoptSec: 60, slowBootCapSec: 360,
  });

  if (!res.ok && res.refusedForCapacity && !res.workspaceRef) {
    // Task #1904: a REFUSAL, not a failure. cmux is at its terminal-runtime
    // ceiling, so nothing was created — there is no workspace to journal and
    // no dead attempt to burn against this issue.
    console.error(`[linear-next] LAUNCH REFUSED — ${res.reason}`);
    console.error(`  Nothing was created for ${identifier}. Past this ceiling cmux opens the workspace and accepts the`);
    console.error('  command but never attaches a terminal, so the command can never run there.');
    console.error(`    node scripts/linear-next.js --id ${identifier}   # drop --tab: headless is the default and needs no cmux terminal (0 dead in 158 launches)`);
    console.error('    node scripts/bsc-prune.js                                    # owner-run: close finished tabs to free a runtime');
    try {
      appendLedgerEntryFn({
        // 'launch-refused', not 'launch-failed' — see bsc-next.js's identical
        // branch: 'launch-failed' is a START_EVENT in
        // audit-archived-in-progress.js, and nothing started here.
        event: 'launch-refused', taskId, subject: pseudoTask.subject, workspaceRef: null, model,
        failureReason: res.reason, refusedForCapacity: true, liveRuntimes: res.liveRuntimes ?? null,
        terminalCeiling: res.terminalCeiling ?? null, linearId: issue.identifier, correlationId,
      });
    } catch (e) { console.error(`[linear-next] WARN ledger write failed (non-fatal): ${e.message}`); }
    process.exit(1);
  }

  if (!res.ok) {
    console.error(`[linear-next] LAUNCH NOT VERIFIED (${res.reason}).`);
    try {
      const failedEntries = dispatchLedger.failedLaunchEntries({
        taskId, subject: pseudoTask.subject, workspaceRef: res.workspaceRef, model,
        verifyCmd: gate.cmd, verifyReason: gate.reason, verifySource: gate.source || null,
        failureReason: res.reason, deadConfirmed: res.deadConfirmed !== false,
        marker: res.marker || null, // BRO-2575
      });
      failedEntries.forEach((e) => appendLedgerEntryFn({ ...e, linearId: issue.identifier, correlationId }));
    } catch (e) { console.error(`[linear-next] WARN ledger dead write failed (non-fatal): ${e.message}`); }
    if (res.workspaceRef) console.error(`  workspace: ${res.workspaceRef} (left open for inspection)`);
    console.error(`  command that should have run:`);
    console.error(`  ${res.command}`);
    process.exit(1);
  }

  // Task #1898: this is a real dispatch — hold the claim (let it expire via
  // staleMs) instead of releasing on exit, so a near-simultaneous second
  // dispatch attempt still sees it held.
  dispatchConfirmed = true;
  console.log(`[linear-next] opened Cmux tab "${title}" (${res.ref}) on ${identifier} (claude verified running${res.adoptedLate ? ', adopted after a late start' : ''}, correlation ${correlationId})`);
  // Ledger write BEFORE the Linear comment/state mutation — see this file's
  // header for why (crash-safety: a crash here still leaves a live ledger
  // entry a retry's hasLiveLedgerEntry() check will find).
  try {
    appendLedgerEntryFn({
      event: 'launch', ...dispatchedByField(), taskId, subject: pseudoTask.subject, workspaceRef: res.ref, model,
      verifyCmd: gate.cmd, verifyReason: gate.reason, verifySource: gate.source || null,
      allowUnverifiable: (!gate.cmd && args['allow-unverifiable']) || null,
      // BRO-2569 — see the headless launch entry above for why this is journaled.
      allowPhantomPath: args['allow-phantom-path'] || null,
      // BRO-3394 — see the headless launch entry above for why this is journaled.
      allowVacuousCheck: args['allow-vacuous-check'] || null,
      // BRO-2499 — see the headless launch entry above for why the
      // autofix-pipeline bypass is journaled.
      allowAutofixFiled: args['allow-autofix-filed'] || null,
      // BRO-3060 — see the headless launch entry above.
      allowAutomationParked: args['allow-automation-parked'] || null,
      allowSessionParked: args['allow-session-parked'] || null,
        allowReportedWork: ld.bypassReasonForLedger(args),
        allowMarketing: ld.bypassReasonForLedger(args, ld.MARKETING_BYPASS_FLAG),
      notionId: null, adoptedLate: res.adoptedLate || null, linearId: issue.identifier, correlationId,
      // Task #1904 — see bsc-next.js's identical field for why the live cmux
      // terminal-runtime count is worth carrying on every launch row.
      liveRuntimes: res.liveRuntimes ?? null,
      // BRO-2575 — see bsc-next.js's identical field: this launch's wrapper
      // basename, re-checked against the OS process table before a sweep
      // journals this ref dead.
      marker: res.marker || null,
    });
  } catch (e) { console.error(`[linear-next] WARN ledger write failed (non-fatal): ${e.message}`); }

  await reportDispatchOnIssue(issue, res.ref, 'cmux', correlationId, { linear: reportLinearFn });
}

if (require.main === module) {
  main().catch((e) => { console.error(`[linear-next] fatal: ${e.stack || e.message}`); process.exit(1); });
}

module.exports = {
  parseArgs, ledgerTaskId, envMs, runList, main, USAGE,
  // Task #1696: pure overlap-guard wiring, exported for
  // scripts/tests/linear-next-overlap-guards.test.mjs (CLAUDE.md rule 15 —
  // the test require()s these real functions rather than restating them).
  buildOverlapComparisonPool, checkLinearOverlapGuards, loadNotionMirrorTasks, TASKS_DIR,
  // BRO-287: exported so tests/unit/linear-next.test.mjs can drive its
  // {nodes}-shape state normalization via the injected `deps.linear` seam
  // without a live Linear API call.
  reportDispatchOnIssue,
};
