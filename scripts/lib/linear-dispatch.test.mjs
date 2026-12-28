// BRO-2466: the BRO team has THREE terminal state types (completed,
// canceled, duplicate), not two. This colocated test requires() the real
// linear-dispatch.js / linear-state-types.js so a production regression
// (someone hand-rolling `stateType === 'completed' || stateType ===
// 'canceled'` again instead of using isTerminalStateType) fails this test
// instead of drifting silently past it (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssueQuery,
  buildOpenIssuesQuery,
  buildOpenIssuesWithDescriptionsQuery,
  checkTerminalStateGuard,
  marketingProjectGuard,
  autofixFiledIssueGuard,
  startedStateGuard,
  reportedOutcomeGuard,
  newestDispatchComment,
  sortedCommentBodies,
  dispatchCommentMode,
  dispatchFloor,
  isCompletePrEvidence,
  bypassReasonForLedger,
  RESOLVED_REPORT_STATUSES,
  REPORTED_WORK_BYPASS_FLAG,
  REPORTED_WORK_BYPASS_MIN_REASON,
  findUnresolvedDispatchComment,
  hasLiveLedgerEntry,
  blockedRetryRefusal,
  terminalBreadcrumbForTask,
  dispatchCommentIsOurFinishedLaunch,
} from './linear-dispatch.js';
import { buildOutcomeCommentBody, VALID_STATUSES, SESSION_REPORT_PREFIX, parseSessionReportStatus } from './linear-session-reporting.js';
import { TERMINAL_STATE_TYPES, isTerminalStateType } from './linear-state-types.js';
import dispatchLedgerModule from './dispatch-ledger.js';

test('TERMINAL_STATE_TYPES includes duplicate alongside completed/canceled', () => {
  assert.deepEqual([...TERMINAL_STATE_TYPES].sort(), ['canceled', 'completed', 'duplicate']);
});

test('isTerminalStateType: true for all three terminal types, false otherwise', () => {
  assert.equal(isTerminalStateType('completed'), true);
  assert.equal(isTerminalStateType('canceled'), true);
  assert.equal(isTerminalStateType('duplicate'), true);
  assert.equal(isTerminalStateType('started'), false);
  assert.equal(isTerminalStateType('backlog'), false);
  assert.equal(isTerminalStateType(undefined), false);
});

test('buildOpenIssuesQuery: excludes duplicate (not just completed/canceled) from the open-issue filter', () => {
  const query = buildOpenIssuesQuery();
  assert.match(query, /nin:\s*\["completed","canceled","duplicate"\]/);
});

test('buildOpenIssuesWithDescriptionsQuery: excludes duplicate too (rail 2 dedupe query)', () => {
  const query = buildOpenIssuesWithDescriptionsQuery();
  assert.match(query, /nin:\s*\["completed","canceled","duplicate"\]/);
});

test('checkTerminalStateGuard: refuses re-dispatch of a duplicate-type issue, names the state', () => {
  const issue = { identifier: 'BRO-2400', state: { type: 'duplicate', name: 'Duplicate' } };
  const refusal = checkTerminalStateGuard(issue);
  assert.match(refusal, /BRO-2400/);
  assert.match(refusal, /Duplicate/);
});

test('buildIssueQuery: fetches project so marketingProjectGuard can see it (BRO-2488)', () => {
  const query = buildIssueQuery();
  assert.match(query, /project\s*\{\s*name\s*\}/);
});

// BRO-2488: the documented dispatch funnel excludes "· Marketing" issues, but
// nothing enforced it — BRO-128 (Linear project "Marketing/distribution")
// dispatched cleanly with zero refusal. This must fail against the
// pre-fix behavior (issue.project was never fetched, so any check reading it
// evaluated against undefined and refused nothing).
test('marketingProjectGuard: refuses an issue in the Marketing/distribution project', () => {
  const issue = { identifier: 'BRO-128', project: { name: 'Marketing/distribution' } };
  const refusal = marketingProjectGuard(issue, {});
  assert.match(refusal, /BRO-128/);
  assert.match(refusal, /Marketing\/distribution/);
});

test('marketingProjectGuard: case/whitespace-insensitive on the project name', () => {
  const issue = { identifier: 'BRO-1', project: { name: '  MARKETING/DISTRIBUTION  ' } };
  assert.match(marketingProjectGuard(issue, {}), /BRO-1/);
});

test('marketingProjectGuard: a non-Marketing project is allowed', () => {
  const issue = { identifier: 'BRO-2', project: { name: 'Infrastructure' } };
  assert.equal(marketingProjectGuard(issue, {}), null);
});

test('marketingProjectGuard: no project set (undefined) is allowed — fails open like every other guard', () => {
  const issue = { identifier: 'BRO-3' };
  assert.equal(marketingProjectGuard(issue, {}), null);
});

test('marketingProjectGuard: --force does NOT bypass the refusal (BRO-2584)', () => {
  const issue = { identifier: 'BRO-128', project: { name: 'Marketing/distribution' } };
  const err = marketingProjectGuard(issue, { force: true });
  assert.match(err, /--force does NOT clear this/);
  assert.match(err, /--allow-marketing/);
});

test('marketingProjectGuard: a bare --allow-marketing (no reason) does not apply, and says so (BRO-2584)', () => {
  const issue = { identifier: 'BRO-128', project: { name: 'Marketing/distribution' } };
  assert.match(marketingProjectGuard(issue, { 'allow-marketing': true }), /without a reason/);
  assert.match(marketingProjectGuard(issue, { 'allow-marketing': 'ok', force: true }), /without a reason/);
});

test('marketingProjectGuard: --allow-marketing "<reason>" bypasses, and is journaled via bypassReasonForLedger (BRO-2584)', () => {
  const issue = { identifier: 'BRO-128', project: { name: 'Marketing/distribution' } };
  const opts = { 'allow-marketing': '  owner approved in chat 2026-10-13  ' };
  assert.equal(marketingProjectGuard(issue, opts), null);
  assert.equal(bypassReasonForLedger(opts, 'allow-marketing'), 'owner approved in chat 2026-10-13');
  assert.equal(bypassReasonForLedger(opts), null, 'default flag is still --allow-reported-work');
});

test('marketingProjectGuard: --dry-run and --print-prompt also bypass it (preview stays side-effect-free)', () => {
  const issue = { identifier: 'BRO-128', project: { name: 'Marketing/distribution' } };
  assert.equal(marketingProjectGuard(issue, { 'dry-run': true }), null);
  assert.equal(marketingProjectGuard(issue, { 'print-prompt': true }), null);
});

test('findUnresolvedDispatchComment: a "Dispatched ..." comment on a now-duplicate issue is not live', () => {
  const dispatched = { body: 'Dispatched abcd1234 to workspace-9 at 2026-08-01T00:00:00Z' };
  const issue = { state: { type: 'duplicate' }, comments: { nodes: [dispatched] } };
  assert.equal(findUnresolvedDispatchComment(issue), null);
});

// ── autofixFiledIssueGuard (BRO-2499) ───────────────────────────────────────
// The other half of the SAME documented funnel line marketingProjectGuard
// above closes: "Backlog/Todo, not `· Marketing`, not BSC Daily/CANARY". It
// was equally unenforced — a grep for CANARY/BSC Daily across linear-next.js,
// linear-dispatch.js and dispatch-guards.js returned only BRO-2488's own
// doc-quote comment. These cases fail against that pre-fix behaviour (no
// predicate existed at all, so nothing was ever refused).
//
// The guard is NOT a blanket title refusal: digest-autofix.js and
// autofix-canary.js dispatch these very issues themselves through
// `linear-next.js --id ... --headless`, so a blanket refusal would disable
// the daily autofix drain and the daily canary. Hence the opt-in bypass those
// two pipelines pass at their own call sites — covered by the last case here
// and, end-to-end, by digest-autofix.test.mjs's dispatchDetached argv test.

test('autofixFiledIssueGuard: a "BSC Daily: ..."-titled issue is REFUSED by the dispatch funnel', () => {
  const issue = { identifier: 'BRO-2500', title: 'BSC Daily: Cron failed: data-health-check' };
  const refusal = autofixFiledIssueGuard(issue, {});
  assert.match(refusal, /BRO-2500/);
  assert.match(refusal, /refusing to dispatch/);
  assert.match(refusal, /--force/);
  // Which pipeline the refusal NAMES depends on the PARKED provenance, not the
  // title — this fixture carries no description, so it is attributed to the
  // alert-router/drain owner. See the owner-attribution test below.
});

test('autofixFiledIssueGuard: the legacy "Fix: BSC Daily: ..." title variant is refused too', () => {
  const issue = { identifier: 'BRO-2501', title: 'Fix: BSC Daily: ScrapingBee credits low' };
  assert.match(autofixFiledIssueGuard(issue, {}), /BRO-2501/);
});

test('autofixFiledIssueGuard: the daily CANARY card is refused (canaryCardTitle shape)', () => {
  const issue = { identifier: 'BRO-2502', title: 'CANARY: touch data/audit/canary-2026-08-26.marker' };
  assert.match(autofixFiledIssueGuard(issue, {}), /BRO-2502/);
});

test('autofixFiledIssueGuard: provenance alone refuses, even if the title were renamed', () => {
  // linear-issue-create.js:141 writes `PARKED: <reason>` into the description;
  // digest-autofix.js's fileCard supplies AUTOFIX_FILED_MARKER as that reason.
  const issue = {
    identifier: 'BRO-2503',
    title: 'Renamed by hand to something ordinary',
    description: 'PARKED: Auto-filed by digest-autofix; runAutofix dispatches via linear-next separately in the same pass.\n\n## Problem\n...',
  };
  assert.match(autofixFiledIssueGuard(issue, {}), /BRO-2503/);
});

// BRO-2499 ship-check P2: provenance means "this filer created this issue",
// which only linear-issue-create.js:141's leading `PARKED: ` line attests. An
// unanchored substring match refuses any meta-issue that merely QUOTES the
// marker while discussing the pipeline — BRO-2499's own card is that shape.
test('autofixFiledIssueGuard: an issue that merely QUOTES the marker in its body is ALLOWED (BRO-2499)', () => {
  const issue = {
    identifier: 'BRO-2505',
    title: 'P1: the autofix guard is too broad',
    description: '## Problem\nThe guard keys on "Auto-filed by digest-autofix" appearing anywhere in the body, so this very issue is refused.\n\n## Acceptance criteria\n`node --test scripts/lib/linear-dispatch.test.mjs`',
  };
  assert.equal(autofixFiledIssueGuard(issue, {}), null);
});

test('autofixFiledIssueGuard: an ordinary backlog issue is ALLOWED', () => {
  assert.equal(autofixFiledIssueGuard({ identifier: 'BRO-1', title: 'Fix the score badge width' }, {}), null);
  assert.equal(autofixFiledIssueGuard({ identifier: 'BRO-2' }, {}), null);
  // An owner-alert-router tracker whose title does NOT follow the BSC Daily
  // convention is untouched.
  assert.equal(autofixFiledIssueGuard({
    identifier: 'BRO-3',
    title: 'Alert: prod deploy stale',
    description: 'PARKED: Auto-filed by owner-alert-router.',
  }, {}), null);
});

// BRO-2499 ship-check P0 (Codex): the two auto-filed populations are NOT
// disjoint by title. scripts/health-check.js:3951 routes actionable health
// rows through owner-alert-router with `title: "BSC Daily: <row>"`, so an
// alert-filed tracker carries the BSC Daily title with the OTHER PARKED
// marker. It is still machine-owned, so refusing a human/crown-loop `--id`
// on it is correct — but scripts/linear-drain-parked.js, which owns and
// dispatches that population, must pass the waiver. The first pass of this
// change did not, which would have silently refused every dispatch that
// drain made (its ledger records "attempted" either way, so the refusal
// would only have existed in the detached child's log file).
test('autofixFiledIssueGuard: an owner-alert-router tracker titled "BSC Daily:" is refused too — its drain must waive (BRO-2499)', () => {
  const issue = {
    identifier: 'BRO-2504',
    title: 'BSC Daily: ScrapingBee credits below threshold',
    description: 'PARKED: Auto-filed by owner-alert-router (condition: health-check:ScrapingBee credits); parked for triage.',
  };
  assert.match(autofixFiledIssueGuard(issue, {}), /BRO-2504/);
  assert.equal(autofixFiledIssueGuard(issue, { 'allow-autofix-filed': true }), null,
    'linear-drain-parked.js passes this waiver — without it that drain silently stops dispatching');
});

// Code-review finding: the refusal has to name the RIGHT owner. Sending an
// operator to digest-autofix's logs for an alert-router tracker (or vice
// versa) wastes the one action the message exists to enable.
test('autofixFiledIssueGuard: the refusal names the owning pipeline that actually filed it (BRO-2499)', () => {
  const digestOwned = {
    identifier: 'BRO-2506',
    title: 'BSC Daily: Cron failed: X',
    description: 'PARKED: Auto-filed by digest-autofix; runAutofix dispatches via linear-next separately in the same pass.',
  };
  const alertOwned = {
    identifier: 'BRO-2507',
    title: 'BSC Daily: ScrapingBee credits below threshold',
    description: 'PARKED: Auto-filed by owner-alert-router (condition: health-check:Credits); parked for triage.',
  };
  assert.match(autofixFiledIssueGuard(digestOwned, {}), /digest-autofix/);
  assert.match(autofixFiledIssueGuard(alertOwned, {}), /linear-drain-parked/);
  assert.doesNotMatch(autofixFiledIssueGuard(alertOwned, {}), /autofix dispatch is in flight/,
    'an alert-router tracker must not be blamed on the autofix pipeline — wrong log to check');
});

test('autofixFiledIssueGuard: --force/--dry-run/--print-prompt and the pipeline opt-in all bypass it', () => {
  const issue = { identifier: 'BRO-2500', title: 'BSC Daily: Cron failed: data-health-check' };
  assert.equal(autofixFiledIssueGuard(issue, { force: true }), null);
  assert.equal(autofixFiledIssueGuard(issue, { 'dry-run': true }), null);
  assert.equal(autofixFiledIssueGuard(issue, { 'print-prompt': true }), null);
  assert.equal(autofixFiledIssueGuard(issue, { 'allow-autofix-filed': true }), null,
    'digest-autofix / autofix-canary pass this flag — without the bypass the daily drain and canary stop dispatching');
});

// ── startedStateGuard (BRO-2518) ────────────────────────────────────────────
// The third clause of the same documented funnel line marketingProjectGuard
// (BRO-2488) and autofixFiledIssueGuard (BRO-2499) close — "Backlog/Todo,
// not `· Marketing`, not BSC Daily/CANARY". checkTerminalStateGuard only
// ever refused TERMINAL state types; nothing refused a STARTED one (In
// Progress / In Review), so 238 of 807 open issues on the live snapshot at
// filing time were freely dispatchable despite being mid-flight.

test('startedStateGuard: refuses an In Progress issue, names the state', () => {
  const issue = { identifier: 'BRO-2510', state: { type: 'started', name: 'In Progress' } };
  const refusal = startedStateGuard(issue, {});
  assert.match(refusal, /BRO-2510/);
  assert.match(refusal, /In Progress/);
});

test('startedStateGuard: refuses an In Review issue too — same "started" type', () => {
  const issue = { identifier: 'BRO-2511', state: { type: 'started', name: 'In Review' } };
  assert.match(startedStateGuard(issue, {}), /In Review/);
});

test('startedStateGuard: a Backlog issue is allowed', () => {
  const issue = { identifier: 'BRO-2512', state: { type: 'backlog', name: 'Backlog' } };
  assert.equal(startedStateGuard(issue, {}), null);
});

test('startedStateGuard: a Todo (unstarted) issue is allowed', () => {
  const issue = { identifier: 'BRO-2513', state: { type: 'unstarted', name: 'Todo' } };
  assert.equal(startedStateGuard(issue, {}), null);
});

test('startedStateGuard: a terminal-type issue (completed/canceled/duplicate) is allowed — checkTerminalStateGuard owns that refusal', () => {
  assert.equal(startedStateGuard({ identifier: 'BRO-2514', state: { type: 'completed', name: 'Done' } }, {}), null);
});

test('startedStateGuard: no state on the issue at all is allowed — fails open like every other guard', () => {
  assert.equal(startedStateGuard({ identifier: 'BRO-2515' }, {}), null);
});

test('startedStateGuard: --force/--dry-run/--print-prompt all bypass it', () => {
  const issue = { identifier: 'BRO-2516', state: { type: 'started', name: 'In Progress' } };
  assert.equal(startedStateGuard(issue, { force: true }), null);
  assert.equal(startedStateGuard(issue, { 'dry-run': true }), null);
  assert.equal(startedStateGuard(issue, { 'print-prompt': true }), null);
});

// Acceptance criteria: prove the three machine dispatch paths still
// dispatch. Each owns a population that is, by construction, never already
// started when it calls --id (see startedStateGuard's header for the
// per-caller check) — this guard must not refuse any of them.
test('startedStateGuard: a freshly-filed digest-autofix / canary / drain-parked issue (Backlog or Todo at file time) is never refused', () => {
  // digest-autofix.js's fileCard / autofix-canary.js's fileCard both create
  // issues that start in the team's default (backlog-type) state; linear-
  // drain-parked.js's selectDrainCandidates only ever selects from
  // PARKED_STATE_TYPES = backlog/unstarted (scripts/lib/linear-drain-
  // parked.js). None of these three ever hand --id a started-type issue.
  const freshlyFiled = { identifier: 'BRO-2517', state: { type: 'backlog', name: 'Backlog' } };
  const parkedCandidate = { identifier: 'BRO-2518', state: { type: 'unstarted', name: 'Todo' } };
  assert.equal(startedStateGuard(freshlyFiled, {}), null);
  assert.equal(startedStateGuard(parkedCandidate, {}), null);
});


// -- reportedOutcomeGuard (BRO-2543) -----------------------------------------
// BRO-2506's fix landed on origin/main at 00:53Z; its worker posted a session
// report at 01:31Z and the issue sat in In Review. At 02:15Z a crown-loop
// dead-session recovery ran `linear-next.js --id BRO-2506 --model opus
// --force` and a SECOND worker opened on it, re-did the discovery and closed
// with "duplicate dispatch - no new code needed". startedStateGuard above
// already refused that issue; --force cleared it. This guard is the one
// --force does not clear.

// The exact 02:15:05Z payload, reconstructed from BRO-2506's real comment
// thread: In Review, the 00:43 dispatch comment, the 01:31 session report,
// and nothing after (the 02:15 dispatch comment and 02:18 duplicate report
// only exist BECAUSE this guard wasn't there). Comments are newest-first,
// which is the order Linear's API actually returned them.
const BRO_2506_AT_INCIDENT = Object.freeze({
  identifier: 'BRO-2506',
  state: { id: 's1', name: 'In Review', type: 'started' },
  description: '## Acceptance criteria\n`node --test scripts/lib/digest-autofix.test.mjs`',
  comments: { nodes: [
    { body: '**Session report (in-review)**\n\nPorted the isDispatchResolved pattern from BRO-2434.', createdAt: '2026-08-31T01:31:24.775Z' },
    { body: 'Dispatched 0e0f245d to workspace:138 at 2026-08-31T00:43:00.598Z (cmux)', createdAt: '2026-08-31T00:43:00.704Z' },
  ] },
});

const clone = (o) => JSON.parse(JSON.stringify(o));

test('reportedOutcomeGuard: refuses the EXACT BRO-2506 incident — dead workspace, In Review, report already posted, --force passed', () => {
  // The literal command that wasted a dispatch: --id BRO-2506 --model opus --force.
  const refusal = reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { force: true, model: 'opus' });
  assert.ok(refusal, 'the incident command must be refused');
  assert.match(refusal, /BRO-2506/);
  assert.match(refusal, /In Review/);
  assert.match(refusal, /session report \(in-review\)/);
  assert.match(refusal, /2026-08-31T01:31:24\.775Z/);
});

test('reportedOutcomeGuard: --force does NOT bypass it — the entire point of the guard', () => {
  // If this ever passes with force, BRO-2506 recurs verbatim.
  assert.ok(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, {}));
  assert.ok(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { force: true }));
});

test('reportedOutcomeGuard: the refusal quotes the issue\'s own acceptance command and says --force will not help', () => {
  // SHOULD-FIX from the plan review: "read the report" is advice an LLM
  // operator skips; a pasteable command is one it runs.
  const refusal = reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { force: true });
  assert.match(refusal, /node --test scripts\/lib\/digest-autofix\.test\.mjs/);
  assert.match(refusal, /--force alone does NOT bypass/);
  // The refusal must name the COMPLETE working recovery command, not just its
  // own flag: startedStateGuard independently refuses a started-type issue and
  // still wants --force, so an operator handed half the invocation bounces off
  // a second refusal. tests/unit/linear-next.test.mjs drives this exact flag
  // pair through the real main() and proves it dispatches.
  assert.match(refusal, new RegExp(`--force --${REPORTED_WORK_BYPASS_FLAG} "<reason`));
});

test('reportedOutcomeGuard: --allow-reported-work with a real reason is the escape hatch', () => {
  assert.equal(
    reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { [REPORTED_WORK_BYPASS_FLAG]: 'checked main, the commit is not there' }),
    null,
  );
});

test('reportedOutcomeGuard: a BARE --allow-reported-work (no reason) does not bypass — a reflex is not a claim', () => {
  // parseArgs yields boolean true for a valueless flag. Requiring a reason is
  // what stops an operator reaching for this the instant the message names it.
  const refusal = reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { [REPORTED_WORK_BYPASS_FLAG]: true });
  assert.ok(refusal);
  assert.match(refusal, /without a reason/);
  // ...and so does a too-short one.
  assert.ok(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { [REPORTED_WORK_BYPASS_FLAG]: 'oops' }));
});

test('reportedOutcomeGuard: --dry-run/--print-prompt bypass it — a preview launches nothing', () => {
  assert.equal(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { 'dry-run': true }), null);
  assert.equal(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, { 'print-prompt': true }), null);
});

// -- the case the escape hatch exists for: it must stay dispatchable ---------

test('reportedOutcomeGuard: a BLOCKED session report never refuses — that is exactly the stall --force exists to recover', () => {
  // planCompletion() maps 'blocked' to NO state change, so a blocked worker's
  // report sits on an issue still in a started type. Refusing on any report
  // at all would have broken the crown loop's actual job.
  const blocked = clone(BRO_2506_AT_INCIDENT);
  blocked.comments.nodes[0].body = '**Session report (blocked)**\n\nMissing credential, cannot proceed.';
  assert.equal(reportedOutcomeGuard(blocked, { force: true }), null);
  assert.equal(reportedOutcomeGuard(blocked, {}), null);
});

test('reportedOutcomeGuard: a PAUSED session report never refuses either', () => {
  const paused = clone(BRO_2506_AT_INCIDENT);
  paused.comments.nodes[0].body = '**Session report (paused)**\n\nRECHECK-AFTER: 2026-09-15';
  assert.equal(reportedOutcomeGuard(paused, { force: true }), null);
});

test('reportedOutcomeGuard: only done/in-review count as resolved — pinned against the writer\'s own status list', () => {
  // Requires the REAL VALID_STATUSES so that adding a status upstream without
  // deciding which side of this line it falls on fails here (CLAUDE.md rule 15).
  assert.deepEqual([...VALID_STATUSES].sort(), ['blocked', 'done', 'in-review', 'paused']);
  assert.deepEqual([...RESOLVED_REPORT_STATUSES].sort(), ['done', 'in-review']);
  for (const status of VALID_STATUSES) {
    const issue = clone(BRO_2506_AT_INCIDENT);
    // Build the body with the REAL writer, never a hand-rolled copy of its format.
    issue.comments.nodes[0].body = buildOutcomeCommentBody({ summary: 'did a thing', status });
    const refused = !!reportedOutcomeGuard(issue, { force: true });
    assert.equal(refused, RESOLVED_REPORT_STATUSES.has(status), `status "${status}" refused=${refused}`);
  }
});

test('reportedOutcomeGuard: a report OLDER than the newest dispatch never refuses — a real re-dispatch that then died', () => {
  // The load-bearing ordering rule (dispatch-reconcile.js: "resolved by an
  // outcome recorded AT OR AFTER it, never by 'has an outcome somewhere in
  // history'"). Without it an issue re-dispatched after a genuine death would
  // stay refused forever on its previous run's report.
  const redispatched = clone(BRO_2506_AT_INCIDENT);
  redispatched.comments.nodes.unshift({
    body: 'Dispatched aaaa1111 to workspace:99 at 2026-08-31T05:00:00.000Z (cmux)',
    createdAt: '2026-08-31T05:00:00.000Z',
  });
  assert.equal(reportedOutcomeGuard(redispatched, { force: true }), null);
  assert.equal(reportedOutcomeGuard(redispatched, {}), null);
});

test('reportedOutcomeGuard: a report after the NEWEST of several dispatch comments refuses again', () => {
  // The mirror of the case above — proves the ordering rule is a real
  // comparison and not a blanket "more than one dispatch comment ⇒ allow".
  const reported = clone(BRO_2506_AT_INCIDENT);
  reported.comments.nodes.unshift(
    { body: '**Session report (done)**\n\nSecond run finished it.', createdAt: '2026-08-31T06:00:00.000Z' },
    { body: 'Dispatched aaaa1111 to workspace:99 at 2026-08-31T05:00:00.000Z (cmux)', createdAt: '2026-08-31T05:00:00.000Z' },
  );
  assert.ok(reportedOutcomeGuard(reported, { force: true }));
});

// -- the second signal: PR-EVIDENCE ------------------------------------------

test('reportedOutcomeGuard: a PR-EVIDENCE comment refuses even with no session report at all', () => {
  // Covers the worker that commits and dies before reporting, and every
  // worker still in flight under the pre-BRO-2543 seed (which told them to
  // hand-roll commentCreate, producing no recognisable report header).
  const prEvidence = clone(BRO_2506_AT_INCIDENT);
  prEvidence.comments.nodes[0] = {
    body: 'All done here.\n\nPR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/f3262ef00d5)',
    createdAt: '2026-08-31T01:31:24.775Z',
  };
  const refusal = reportedOutcomeGuard(prEvidence, { force: true });
  assert.ok(refusal);
  assert.match(refusal, /PR-EVIDENCE marker/);
});

// -- must never fire ---------------------------------------------------------

test('reportedOutcomeGuard: a Backlog/Todo/terminal issue is never refused, however many reports it carries', () => {
  // The three machine dispatch paths (digest-autofix, canary, drain-parked)
  // only ever hand --id a backlog- or unstarted-type issue, so none of them
  // can be refused by this guard regardless of thread contents.
  for (const state of [
    { type: 'backlog', name: 'Backlog' },
    { type: 'unstarted', name: 'Todo' },
    { type: 'completed', name: 'Done' },
    { type: 'canceled', name: 'Canceled' },
  ]) {
    const issue = clone(BRO_2506_AT_INCIDENT);
    issue.state = state;
    assert.equal(reportedOutcomeGuard(issue, {}), null, `state ${state.type} must not be refused`);
  }
});

test('reportedOutcomeGuard: an issue with no comments / no state / malformed nodes fails open and never throws', () => {
  assert.equal(reportedOutcomeGuard({ identifier: 'BRO-1' }, {}), null);
  assert.equal(reportedOutcomeGuard({ identifier: 'BRO-1', state: { type: 'started' } }, {}), null);
  assert.equal(reportedOutcomeGuard({ identifier: 'BRO-1', state: { type: 'started' }, comments: { nodes: null } }, {}), null);
  assert.equal(reportedOutcomeGuard({ identifier: 'BRO-1', state: { type: 'started' }, comments: { nodes: [null, {}, { body: 42 }] } }, {}), null);
  assert.equal(reportedOutcomeGuard(null, {}), null);
});

test('reportedOutcomeGuard: a report with no createdAt cannot be ordered, so it fails OPEN', () => {
  // Absent ordering information the guard must not refuse — matching every
  // other guard in this file, and keeping legacy/fixture payloads dispatchable.
  const noTs = { identifier: 'BRO-1', state: { type: 'started', name: 'In Review' }, comments: { nodes: [
    { body: '**Session report (done)**\n\nfinished' },
  ] } };
  assert.equal(reportedOutcomeGuard(noTs, {}), null);
});

test('reportedOutcomeGuard: a session report is matched only at the START of a body — quoting one does not count', () => {
  // The refusal text itself names the format; a worker pasting it back into
  // the thread must not thereby manufacture a "report".
  const quoted = clone(BRO_2506_AT_INCIDENT);
  quoted.comments.nodes[0].body = 'The guard said:\n\n**Session report (done)** was already posted';
  assert.equal(reportedOutcomeGuard(quoted, { force: true }), null);
});

// -- newestDispatchComment ordering (the bug the incident exposed) -----------

test('newestDispatchComment: picks the newest by createdAt from a NEWEST-FIRST array (Linear\'s real order)', () => {
  // Linear's `comments` connection has no orderBy in buildIssueQuery, so it
  // returns its default — updatedAt DESCENDING. Verified live on BRO-2506.
  // The old `dispatched[length - 1]` returned the OLDEST here.
  const newestFirst = [
    { body: 'Dispatched cd34 to workspace:2 at t2 (cmux)', createdAt: 't2' },
    { body: 'Dispatched ab12 to workspace:1 at t1 (cmux)', createdAt: 't1' },
    { body: 'unrelated comment', createdAt: 't0' },
  ];
  assert.equal(newestDispatchComment(newestFirst).createdAt, 't2');
});

test('newestDispatchComment: also picks the newest from an OLDEST-FIRST array', () => {
  const oldestFirst = [
    { body: 'unrelated comment', createdAt: 't0' },
    { body: 'Dispatched ab12 to workspace:1 at t1 (cmux)', createdAt: 't1' },
    { body: 'Dispatched cd34 to workspace:2 at t2 (cmux)', createdAt: 't2' },
  ];
  assert.equal(newestDispatchComment(oldestFirst).createdAt, 't2');
});

test('newestDispatchComment: with no timestamps at all, last-in-array still wins (old behaviour preserved)', () => {
  const noTs = [
    { body: 'Dispatched ab12 to workspace:1 at t1 (cmux)', id: 'first' },
    { body: 'Dispatched cd34 to workspace:2 at t2 (cmux)', id: 'last' },
  ];
  assert.equal(newestDispatchComment(noTs).id, 'last');
});

test('newestDispatchComment: null for an empty/absent list', () => {
  assert.equal(newestDispatchComment([]), null);
  assert.equal(newestDispatchComment(null), null);
});

// -- sortedCommentBodies (BRO-2796: evaluateVerifiability's "newest wins" ---
// -- contract needs a guaranteed oldest-first body array) -------------------

test('sortedCommentBodies: sorts newest-first API order into oldest-first bodies', () => {
  const issue = { comments: { nodes: [
    { body: 'newest', createdAt: 't2' },
    { body: 'oldest', createdAt: 't0' },
    { body: 'middle', createdAt: 't1' },
  ] } };
  assert.deepEqual(sortedCommentBodies(issue), ['oldest', 'middle', 'newest']);
});

test('sortedCommentBodies: already oldest-first input stays oldest-first', () => {
  const issue = { comments: { nodes: [
    { body: 'oldest', createdAt: 't0' },
    { body: 'middle', createdAt: 't1' },
    { body: 'newest', createdAt: 't2' },
  ] } };
  assert.deepEqual(sortedCommentBodies(issue), ['oldest', 'middle', 'newest']);
});

test('sortedCommentBodies: drops empty/missing bodies, tolerates missing createdAt', () => {
  const issue = { comments: { nodes: [
    { body: 'has body', createdAt: 't1' },
    { body: '', createdAt: 't2' },
    { createdAt: 't3' },
    null,
  ] } };
  assert.deepEqual(sortedCommentBodies(issue), ['has body']);
});

test('sortedCommentBodies: warns once for missing timestamps without changing legacy ordering', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  const issue = { identifier: 'BRO-3157', comments: { nodes: [
    { body: 'unknown first' },
    { body: 'known', createdAt: '2026-10-11T19:34:00Z' },
    { body: 'unknown second', createdAt: null },
    { body: 'unknown third', createdAt: '' },
  ] } };
  const originalNodes = issue.comments.nodes.slice();
  assert.deepEqual(sortedCommentBodies(issue), ['unknown first', 'unknown second', 'unknown third', 'known']);
  assert.deepEqual(issue.comments.nodes, originalNodes);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /BRO-3157.*3 comments missing createdAt.*API order/);
  assert.ok(!warnings[0].includes('unknown first'), 'diagnostic must not print comment bodies');
});

test('sortedCommentBodies: warns for legacy payloads without issue identifiers', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  assert.deepEqual(sortedCommentBodies({ comments: { nodes: [{ body: 'legacy' }] } }), ['legacy']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 comment missing createdAt/);
});

test('sortedCommentBodies: does not warn for timestamped comments or discarded empty bodies', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  assert.deepEqual(sortedCommentBodies({ comments: { nodes: [
    { body: 'known', createdAt: '2026-10-11T19:34:00Z' },
    { body: '' },
    {},
    null,
  ] } }), ['known']);
  assert.deepEqual(sortedCommentBodies(null), []);
  assert.equal(warnings.length, 0);
});

test('sortedCommentBodies: no comments/no issue never throws', () => {
  assert.deepEqual(sortedCommentBodies({}), []);
  assert.deepEqual(sortedCommentBodies({ comments: { nodes: [] } }), []);
  assert.deepEqual(sortedCommentBodies(null), []);
});

test('REPORTED_WORK_BYPASS_MIN_REASON is long enough that a reflex answer will not clear it', () => {
  assert.ok(REPORTED_WORK_BYPASS_MIN_REASON >= 10);
});


// -- headless dispatch ordering (adversarial pre-ship review) ---------------
//
// The first cut of this guard compared a report against the newest dispatch
// comment's createdAt unconditionally. That is right for cmux (the comment is
// posted immediately after launch) and WRONG for headless: linear-next.js
// awaits runJob() to completion and only then calls reportDispatchOnIssue(),
// past an `if (!res.ok) return` — so a headless "Dispatched ..." comment is
// written at the END of a job that succeeded, and the worker's own report is
// necessarily older than it. The guard silently ignored that report on every
// headless dispatch: a false negative on exactly the case it exists for.

const HEADLESS_DISPATCHED = 'Dispatched 0e0f245d to headless:linear:BRO-2506 at 2026-08-31T02:00:00.000Z (headless)';
const CMUX_DISPATCHED = 'Dispatched 0e0f245d to workspace:138 at 2026-08-31T00:43:00.598Z (cmux)';

test('dispatchCommentMode: reads the trailing (mode) buildDispatchComment writes', () => {
  assert.equal(dispatchCommentMode({ body: CMUX_DISPATCHED }), 'cmux');
  assert.equal(dispatchCommentMode({ body: HEADLESS_DISPATCHED }), 'headless');
  assert.equal(dispatchCommentMode({ body: 'Dispatched abc to workspace:1 at t' }), null);
  assert.equal(dispatchCommentMode(null), null);
});

test('reportedOutcomeGuard: a HEADLESS dispatch whose report predates its own comment still refuses', () => {
  // Report at 01:31, headless dispatch comment at 02:00 (written when the job
  // finished). Naive ordering discards the report; the mode-aware floor keeps it.
  const issue = {
    identifier: 'BRO-2506',
    state: { name: 'In Review', type: 'started' },
    description: '## Acceptance criteria\n`node --test scripts/lib/digest-autofix.test.mjs`',
    comments: { nodes: [
      { body: HEADLESS_DISPATCHED, createdAt: '2026-08-31T02:00:00.000Z' },
      { body: '**Session report (in-review)**\n\nFix landed.', createdAt: '2026-08-31T01:31:24.775Z' },
    ] },
  };
  const refusal = reportedOutcomeGuard(issue, { force: true });
  assert.ok(refusal, 'a headless worker report must not be discarded as "older than the dispatch"');
  assert.match(refusal, /session report \(in-review\)/);
});

test('reportedOutcomeGuard: a headless re-dispatch after an EARLIER cmux run only counts reports from the newer window', () => {
  // Thread: cmux dispatch 00:43 -> report 01:31 -> headless re-dispatch
  // comment 05:00. The headless floor is the previous dispatch comment
  // (00:43), so the 01:31 report still counts — correct, because that headless
  // comment proves its own job ran to completion.
  const issue = {
    identifier: 'BRO-2506',
    state: { name: 'In Review', type: 'started' },
    comments: { nodes: [
      { body: HEADLESS_DISPATCHED.replace('02:00:00', '05:00:00'), createdAt: '2026-08-31T05:00:00.000Z' },
      { body: '**Session report (in-review)**\n\nFix landed.', createdAt: '2026-08-31T01:31:24.775Z' },
      { body: CMUX_DISPATCHED, createdAt: '2026-08-31T00:43:00.704Z' },
    ] },
  };
  assert.ok(reportedOutcomeGuard(issue, { force: true }));
});

test('reportedOutcomeGuard: a CMUX re-dispatch after a report still allows — the cmux floor is its own createdAt', () => {
  // The mode-aware floor must not weaken the cmux case: a cmux dispatch
  // comment IS posted at launch, so a report older than it belongs to a
  // previous run and a genuine recovery must stay dispatchable.
  const issue = {
    identifier: 'BRO-2506',
    state: { name: 'In Review', type: 'started' },
    comments: { nodes: [
      { body: CMUX_DISPATCHED.replace('00:43:00.598', '05:00:00.000'), createdAt: '2026-08-31T05:00:00.000Z' },
      { body: '**Session report (in-review)**\n\nFix landed.', createdAt: '2026-08-31T01:31:24.775Z' },
      { body: CMUX_DISPATCHED, createdAt: '2026-08-31T00:43:00.704Z' },
    ] },
  };
  assert.equal(reportedOutcomeGuard(issue, { force: true }), null);
});

test('dispatchFloor: cmux uses its own ts; headless falls back to the previous dispatch comment, else empty', () => {
  const cmux = { body: CMUX_DISPATCHED, createdAt: 't5' };
  assert.equal(dispatchFloor(cmux, [cmux]), 't5');
  const headless = { body: HEADLESS_DISPATCHED, createdAt: 't5' };
  assert.equal(dispatchFloor(headless, [headless]), '', 'no previous dispatch ⇒ no lower bound');
  const prior = { body: CMUX_DISPATCHED, createdAt: 't1' };
  assert.equal(dispatchFloor(headless, [headless, prior]), 't1');
});

test('reportedOutcomeGuard: no "Dispatched ..." comment at all fails OPEN, however many reports exist', () => {
  // With no identified outstanding dispatch there is nothing to order against,
  // and on a long thread the dispatch comment may simply have fallen outside
  // the fetched window — a confident refusal built on a truncated view is
  // worse than none. (Pre-ship review: `since=''` previously let any historical
  // outcome block dispatch here.)
  const issue = {
    identifier: 'BRO-2506',
    state: { name: 'In Review', type: 'started' },
    comments: { nodes: [
      { body: '**Session report (done)**\n\nAncient history.', createdAt: '2026-01-01T00:00:00.000Z' },
    ] },
  };
  assert.equal(reportedOutcomeGuard(issue, {}), null);
  assert.equal(reportedOutcomeGuard(issue, { force: true }), null);
});

test('reportedOutcomeGuard: REPORTED_OUTCOME_GUARD_DISABLED=1 is the incident rollback path', () => {
  // The only non-per-dispatch way out. LINEAR_NEXT_DISABLED cannot serve here:
  // it is checked AFTER this guard and kills the whole dispatcher.
  const prev = process.env.REPORTED_OUTCOME_GUARD_DISABLED;
  try {
    process.env.REPORTED_OUTCOME_GUARD_DISABLED = '1';
    assert.equal(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, {}), null);
  } finally {
    if (prev === undefined) delete process.env.REPORTED_OUTCOME_GUARD_DISABLED;
    else process.env.REPORTED_OUTCOME_GUARD_DISABLED = prev;
  }
  // ...and it is off by default: the same call refuses again once unset.
  assert.ok(reportedOutcomeGuard(BRO_2506_AT_INCIDENT, {}));
});


// -- codebase-QA review findings (pre-ship) ---------------------------------

test('reportedOutcomeGuard: a dispatch comment with no createdAt fails OPEN, not maximally strict', () => {
  // Found pre-ship: with no timestamp on the dispatch comment the floor fell
  // back to '', so ANY resolved comment anywhere on the thread refused — the
  // guard was strictest exactly where it knew least, and the refusal read
  // "after the dispatch comment at undefined".
  const issue = {
    identifier: 'BRO-1',
    state: { name: 'In Review', type: 'started' },
    comments: { nodes: [
      { body: '**Session report (done)**\n\nancient history', createdAt: '2026-01-01T00:00:00.000Z' },
      { body: 'Dispatched abcd to workspace:1 at t (cmux)' },
    ] },
  };
  assert.equal(reportedOutcomeGuard(issue, { force: true }), null);
});

test('isCompletePrEvidence: "PR-EVIDENCE: not merged yet" does NOT count as landed', () => {
  // linear-pr-evidence.js reports merged/deployed/checked by looking for each
  // word ANYWHERE on the line, so the negated form parses as {merged:true}.
  // Verified pre-ship that bare truthiness refused the dispatch on it.
  assert.equal(isCompletePrEvidence('PR-EVIDENCE: not merged yet, still blocked on review'), false);
  assert.equal(isCompletePrEvidence('PR-EVIDENCE: merged'), false, 'a partial claim is not "it landed"');
  assert.equal(isCompletePrEvidence('PR-EVIDENCE: merged deployed'), false);
  assert.equal(
    isCompletePrEvidence('PR-EVIDENCE: merged deployed checked (https://github.com/x/y/commit/abc)'),
    true,
    'the complete CLAUDE.md section 6 form counts',
  );
  assert.equal(isCompletePrEvidence('no marker here'), false);
  assert.equal(isCompletePrEvidence(null), false);
});

test('reportedOutcomeGuard: an incomplete/negated PR-EVIDENCE line leaves the issue dispatchable', () => {
  const mk = (body) => ({
    identifier: 'BRO-2',
    state: { name: 'In Review', type: 'started' },
    comments: { nodes: [
      { body, createdAt: '2026-08-31T02:00:00.000Z' },
      { body: 'Dispatched abcd to workspace:1 at t (cmux)', createdAt: '2026-08-31T01:00:00.000Z' },
    ] },
  });
  assert.equal(reportedOutcomeGuard(mk('PR-EVIDENCE: not merged yet, still blocked on review'), { force: true }), null);
  assert.equal(reportedOutcomeGuard(mk('PR-EVIDENCE: merged'), { force: true }), null);
  assert.ok(reportedOutcomeGuard(mk('PR-EVIDENCE: merged deployed checked (https://github.com/x/y/commit/abc)'), { force: true }));
});

test('bypassReasonForLedger: journals only a bypass that actually applied', () => {
  // A bare --allow-reported-work does NOT clear the guard, so recording `true`
  // for it would leave the ledger implying a waiver that never happened.
  assert.equal(bypassReasonForLedger({ [REPORTED_WORK_BYPASS_FLAG]: true }), null);
  assert.equal(bypassReasonForLedger({ [REPORTED_WORK_BYPASS_FLAG]: 'short' }), null);
  assert.equal(bypassReasonForLedger({}), null);
  assert.equal(bypassReasonForLedger(null), null);
  assert.equal(
    bypassReasonForLedger({ [REPORTED_WORK_BYPASS_FLAG]: '  checked main, the commit is not there  ' }),
    'checked main, the commit is not there',
  );
});

test('parseSessionReportStatus regex is derived from SESSION_REPORT_PREFIX, not a second copy of it', () => {
  // Pinned because the constant was exported with a "no second copy" rationale
  // while the parser still hardcoded the literal in its own regex.
  assert.ok(SESSION_REPORT_PREFIX.length > 0);
  assert.ok(buildOutcomeCommentBody({ summary: 's', status: 'done' }).startsWith(SESSION_REPORT_PREFIX));
  assert.equal(parseSessionReportStatus(buildOutcomeCommentBody({ summary: 's', status: 'done' })), 'done');
});

// ── BRO-3045: the dedup guard must read the death breadcrumb it already writes ─
//
// Measured on the live ledger 2026-09-08: 133 linear:BRO-* tasks were held
// "already dispatched", 127 of them already carried a terminal breadcrumb
// (117 prune-closed, 8 vanished, 2 remapped) and the oldest was 630 hours old.
// isAttemptEvent excludes those events (correctly — they describe a workspace,
// not a fresh attempt), so latestAttemptForTask walked straight past them back
// to the stale 'launch'. The ledger recorded the death; the reader threw it
// away, and every one of those cards needed --force to dispatch.

const launch = (taskId, ref, ts, extra = {}) => ({ event: 'launch', taskId, workspaceRef: ref, ts, ...extra });

test('BRO-3045: a launch closed by prune-closed is not live', () => {
  const entries = [
    launch('linear:BRO-1', 'workspace:9', '2026-08-12T10:00:00.000Z'),
    { event: 'prune-closed', taskId: 'linear:BRO-1', workspaceRef: 'workspace:9', ts: '2026-08-12T11:00:00.000Z' },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-1', entries), false);
  assert.equal(terminalBreadcrumbForTask('linear:BRO-1', entries).event, 'prune-closed');
});

// 'dead' is deliberately NOT in this list: isDeadlikeEvent makes it an ATTEMPT
// event, so isLatestDispatchDead already demoted it before this change and
// asserting it here would pass identically against the pre-fix code — a vacuous
// test (ship-check finding). Only vanished/prune-closed/remapped exercise the
// new reader, because only those are excluded from isAttemptEvent.
test('BRO-3045: vanished and remapped close a launch too', () => {
  for (const event of ['vanished', 'remapped']) {
    const entries = [
      launch('linear:BRO-2', 'workspace:9', '2026-08-12T10:00:00.000Z'),
      { event, taskId: 'linear:BRO-2', workspaceRef: 'workspace:9', ts: '2026-08-12T11:00:00.000Z' },
    ];
    assert.equal(hasLiveLedgerEntry('linear:BRO-2', entries), false, `should not be live after ${event}`);
  }
});

test('BRO-3045: a launch with NO terminal breadcrumb stays live', () => {
  const entries = [launch('linear:BRO-3', 'workspace:9', '2026-09-08T03:30:00.000Z')];
  assert.equal(hasLiveLedgerEntry('linear:BRO-3', entries), true);
  assert.equal(terminalBreadcrumbForTask('linear:BRO-3', entries), null);
});

// The stranger case. cmux recycles workspace:N across restarts; review measured
// 8 of the 133 whose launch ref was later re-launched by a DIFFERENT taskId.
// A ref-only rule would read a stranger's prune-closed as this task's death and
// declare a running job dead — which is why terminalForLaunch keys on taskId
// as well as workspaceRef.
test('BRO-3045: a terminal breadcrumb belonging to ANOTHER task on the same recycled ref does not close this launch', () => {
  const entries = [
    launch('linear:BRO-4', 'workspace:59', '2026-09-08T03:30:00.000Z'),
    { event: 'prune-closed', taskId: 'linear:BRO-999', workspaceRef: 'workspace:59', ts: '2026-09-08T03:45:00.000Z' },
    { event: 'remapped', taskId: '75', workspaceRef: 'workspace:59', ts: '2026-09-08T03:50:00.000Z' },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-4', entries), true);
  assert.equal(terminalBreadcrumbForTask('linear:BRO-4', entries), null);
});

test('BRO-3045: a terminal breadcrumb for a DIFFERENT ref does not close this launch', () => {
  const entries = [
    launch('linear:BRO-5', 'workspace:9', '2026-09-08T03:30:00.000Z'),
    { event: 'prune-closed', taskId: 'linear:BRO-5', workspaceRef: 'workspace:10', ts: '2026-09-08T03:45:00.000Z' },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-5', entries), true);
});

// A recycled-then-relaunched task: the old terminal row predates the CURRENT
// launch, so it says nothing about it.
test('BRO-3045: a terminal breadcrumb dated BEFORE the launch does not close it', () => {
  const entries = [
    { event: 'prune-closed', taskId: 'linear:BRO-6', workspaceRef: 'workspace:9', ts: '2026-08-01T10:00:00.000Z' },
    launch('linear:BRO-6', 'workspace:9', '2026-09-08T03:30:00.000Z'),
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-6', entries), true);
});

test('BRO-3045: a headless job-spawned latest attempt is unaffected', () => {
  const entries = [
    { event: 'job-spawned', taskId: 'linear:BRO-7', jobId: 'linear:BRO-7-abc', ts: '2026-09-08T03:31:00.000Z' },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-7', entries), true);
});

// BRO-4075 (Codex + QA-subagent adversarial review catch on the sibling
// dispatch-ledger.js fix): a landed-acked row proving a stopped-short job
// actually landed must NOT make hasLiveLedgerEntry read the task as "live"
// forever — a first version of that fix widened isAttemptEvent to include
// LANDED_ACKED, which made it become "latest attempt" here too, and since
// landed-acked rows carry no workspaceRef, terminalForLaunch couldn't
// rescue it (dispatch-ledger.js:594's very first line: no workspaceRef ->
// null). That misread 28 real production ledger rows as "live", causing
// linear-next.js to wrongly refuse a legitimate future re-dispatch on an
// already-finished, already-verified task. The actual fix (a jobId-scoped
// override inside resolveDeadAttempt, not a change to isAttemptEvent) never
// changes what latestAttemptForTask returns, so this must still read false.
test('BRO-4075: a landed-acked row after job-stopped-short does not make hasLiveLedgerEntry read the task as live', () => {
  const entries = [
    { event: 'launch', taskId: 'linear:BRO-4065', workspaceRef: 'headless:linear:BRO-4065', ts: '2026-09-23T06:00:00.000Z' },
    { event: 'job-spawned', taskId: 'linear:BRO-4065', jobId: 'j4065', ts: '2026-09-23T06:01:00.000Z' },
    { event: 'job-stopped-short', taskId: 'linear:BRO-4065', jobId: 'j4065', ts: '2026-09-23T06:11:07.000Z' },
    { event: 'landed-acked', taskId: 'linear:BRO-4065', jobId: 'j4065', sha: 'ff10e4de1a6', ts: '2026-09-23T06:15:41.000Z' },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-4065', entries), false, 'a landed-acked, verified-finished task must never read as live');
});

// ── BRO-9881: a finished job is never "still running" ───────────────────────
const jobRows = (end, extra = {}) => [
  { event: 'launch', taskId: 'linear:BRO-8', workspaceRef: 'headless:linear:BRO-8', ts: '2026-12-05T17:14:00.000Z' },
  { event: 'job-spawned', taskId: 'linear:BRO-8', jobId: 'j8', ts: '2026-12-05T17:14:02.136Z' },
  { event: end, taskId: 'linear:BRO-8', jobId: 'j8', ts: '2026-12-05T17:51:29.000Z', ...extra },
];

test('BRO-9881 class guard: EVERY terminal job event except job-retried ends the job', () => {
  const { TERMINAL_JOB_EVENTS, JOB_EVENTS } = dispatchLedgerModule;
  assert.ok(TERMINAL_JOB_EVENTS.size >= 8);
  for (const event of TERMINAL_JOB_EVENTS) {
    // job-retried is superseded by a new job that may be running, so it stays live.
    assert.equal(hasLiveLedgerEntry('linear:BRO-8', jobRows(event)), event === JOB_EVENTS.RETRIED, event);
  }
});

test('BRO-9881: job-blocked is named as the ending, so linear-next prints why it stopped refusing', () => {
  assert.equal(terminalBreadcrumbForTask('linear:BRO-8', jobRows('job-blocked')).event, 'job-blocked');
});

test('BRO-9881: another job or card ending does not close this one, and a newer spawn stays live', () => {
  assert.equal(hasLiveLedgerEntry('linear:BRO-8', jobRows('job-blocked', { jobId: 'other' })), true);
  assert.equal(hasLiveLedgerEntry('linear:BRO-8', jobRows('job-blocked', { taskId: 'linear:BRO-9' })), true);
  const respawned = [...jobRows('job-blocked'), { event: 'job-spawned', taskId: 'linear:BRO-8', jobId: 'j9', ts: '2026-12-24T20:00:00.000Z' }];
  assert.equal(hasLiveLedgerEntry('linear:BRO-8', respawned), true);
  assert.equal(blockedRetryRefusal({ state: { type: 'unstarted' } }, 'linear:BRO-8', respawned), null);
});

test('BRO-9881: the answer the email page and record-owner-answer.js really write lifts the block', async () => {
  const { buildAnswerComment } = (await import('../../src/lib/owner-decision-link.js')).default;
  const write = (voided) => buildAnswerComment({ choiceLabel: 'Option A', text: 'yes\nDECISION NEEDED: quoted', ref: 'ODEabc', voided });
  const issue = (body) => ({ state: { type: 'unstarted' }, comments: { nodes: [{ body, createdAt: '2026-12-05T20:43:00.000Z' }] } });
  assert.equal(blockedRetryRefusal(issue(write(false)), 'linear:BRO-8', jobRows('job-blocked')), null);
  assert.match(blockedRetryRefusal(issue(write(true)), 'linear:BRO-8', jobRows('job-blocked')), /ended BLOCKED/, 'closed without a tap is no answer');
});

test('BRO-9881: a blocked card is refused until it is back in Todo with a real answer', () => {
  const at = '2026-12-05T20:43:00.000Z';
  const card = (type, ...bodies) => ({ state: { type }, comments: { nodes: bodies.map((body) => ({ body, createdAt: at })) } });
  const refusal = (issue) => blockedRetryRefusal(issue, 'linear:BRO-8', jobRows('job-blocked', { reason: 'owner decision pending' }));
  for (const body of [
    '**Session report (blocked)** Watchdog safety net: headless job j8 ended BLOCKED',
    'Emailed the owner this decision with answer buttons. Decision email ref ODEabc',
    'Dispatched fc1bcb7a to linear:BRO-8-x at 2026-12-05T17:51:29.307Z (headless)',
    'Claimed by local session 1 on Mac at 2026-12-05T17:14:09.689Z',
    'RECLAIMED-ABANDONED: 2026-12-06 (BRO-7183 stalled-session sweep)',
    'landed-acked by 55162343 (2026-12-08T00:35:37.539Z): d07e is on origin/main',
    '**DECISION NEEDED:** may I log in to the existing account?',
    "Listed in the owner's decisions email with answer buttons.",
    'OWNER-CLEARED: settled elsewhere',
    'Failed again: run 123',
    'Still waiting for access.',
    'BLOCKER-CLEARED:',
  ]) assert.match(refusal(card('unstarted', body)) || '', /ended BLOCKED.*owner decision pending.*nothing on the card answers/s, body);
  assert.match(refusal(card('unstarted')), /nothing on the card answers/);
  const answer = '**Owner decision** (answered by the owner through the email link)\n\nChose: Option A';
  assert.equal(refusal(card('unstarted', answer)), null);
  assert.equal(refusal(card('unstarted', 'Owner answered: approved\n\n> DECISION NEEDED: may I?')), null, 'an answer may quote the question');
  assert.equal(refusal(card('unstarted', 'BLOCKER-CLEARED: the key is in .env now')), null);
  assert.match(refusal(card('backlog', answer)), /not in Todo/);
  const older = card('unstarted', answer); older.comments.nodes[0].createdAt = '2026-12-05T17:00:00.000Z';
  assert.match(refusal(older), /nothing on the card answers/, 'an answer from before the block does not count');
  for (const end of ['job-done', 'job-failed']) assert.equal(blockedRetryRefusal(card('unstarted'), 'linear:BRO-8', jobRows(end)), null);
});

// ── the comment half, which is load-bearing ──────────────────────────────────
//
// reportDispatchOnIssue posts a "Dispatched ..." comment on EVERY dispatch and
// findUnresolvedDispatchComment returns it for any non-terminal issue, so the
// ledger fix alone would have unblocked exactly zero cards. The comment is also
// the only CROSS-MACHINE signal in the system, so it is demoted on IDENTITY
// (a correlationId this host launched and has since journaled terminal), never
// on a clock — reconcile-landed-but-open.js records that a timestamp test there
// produced 82/82 false positives.

test('BRO-3045: a dispatch comment matching a finished local launch is our own finished work', () => {
  const entries = [
    launch('linear:BRO-8', 'workspace:9', '2026-08-12T10:00:00.000Z', { correlationId: 'deadbeef' }),
    { event: 'prune-closed', taskId: 'linear:BRO-8', workspaceRef: 'workspace:9', ts: '2026-08-12T11:00:00.000Z' },
  ];
  const comment = { body: 'Dispatched deadbeef to workspace:9 at 2026-08-12T10:00:00.000Z (tab)', createdAt: '2026-08-12T10:00:01.000Z' };
  assert.equal(dispatchCommentIsOurFinishedLaunch(comment, 'linear:BRO-8', entries), true);
});

test('BRO-3045: a dispatch comment whose correlationId this host never recorded stays live (cross-machine)', () => {
  const entries = [
    launch('linear:BRO-9', 'workspace:9', '2026-08-12T10:00:00.000Z', { correlationId: 'deadbeef' }),
    { event: 'prune-closed', taskId: 'linear:BRO-9', workspaceRef: 'workspace:9', ts: '2026-08-12T11:00:00.000Z' },
  ];
  const comment = { body: 'Dispatched cafebabe to workspace:44 at 2026-09-08T03:00:00.000Z (tab)', createdAt: '2026-09-08T03:00:00.000Z' };
  assert.equal(dispatchCommentIsOurFinishedLaunch(comment, 'linear:BRO-9', entries), false);
});

test('BRO-3045: an unparseable dispatch comment fails toward possibly-live', () => {
  const entries = [launch('linear:BRO-10', 'workspace:9', '2026-08-12T10:00:00.000Z', { correlationId: 'deadbeef' })];
  for (const body of ['Dispatched to workspace:9 at 2026-08-12T10:00:00.000Z', 'some other comment', '']) {
    assert.equal(dispatchCommentIsOurFinishedLaunch({ body, createdAt: '2026-08-12T10:00:01.000Z' }, 'linear:BRO-10', entries), false, `should stay live: "${body}"`);
  }
  assert.equal(dispatchCommentIsOurFinishedLaunch(null, 'linear:BRO-10', entries), false);
});

test('BRO-3045: a matching correlationId whose launch is NOT yet finished stays live', () => {
  const entries = [launch('linear:BRO-11', 'workspace:9', '2026-09-08T03:30:00.000Z', { correlationId: 'deadbeef' })];
  const comment = { body: 'Dispatched deadbeef to workspace:9 at 2026-09-08T03:30:00.000Z (tab)', createdAt: '2026-09-08T03:30:01.000Z' };
  assert.equal(dispatchCommentIsOurFinishedLaunch(comment, 'linear:BRO-11', entries), false);
});

// BRO-4623: Linear backslash-escapes markdown punctuation in stored
// descriptions, so a bracketed marker never matched and the pending-review
// digest filed a new issue every day.
test('findOpenIssueForTerm matches a bracketed marker Linear stored escaped', async () => {
  const { findOpenIssueForTerm } = await import('./linear-dispatch.js');
  const stored = [
    { identifier: 'BRO-1', title: 'Other', description: 'unrelated' },
    { identifier: 'BRO-2', title: 'Commercial data: pending review', description: 'PARKED: digest\n\n\\[commercial-pending-review\\]\n\n## Pending' },
  ];
  assert.equal(findOpenIssueForTerm(stored, '[commercial-pending-review]')?.identifier, 'BRO-2');
  assert.equal(findOpenIssueForTerm(
    [{ identifier: 'BRO-3', title: 't', description: '\\[conditionKey:cron-health-chronic:Weekly Grosses\\]' }],
    '[conditionKey:cron-health-chronic:Weekly Grosses]',
  )?.identifier, 'BRO-3');
  assert.equal(findOpenIssueForTerm(stored, '[not-there]'), null);
});

// BRO-3536: the headless refusal listed a sentinel that --force had already
// waived, because the card ALSO carried OWNER_DECISION_GATE (which only
// --allow-human-gated waives). --force looked broken. remainingHeadlessBlockers
// is the one place the waiver set lives; the refusal prints only what it returns.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const hdRequire = createRequire(import.meta.url);
const hd = hdRequire('./headless-dispatchability.js');

const BRO_3532_NOTES = 'PARKED: Unrelated pre-existing failures surfaced while landing BRO-3527. Needs someone to find the duplicate.\n\nParked, needs owner judgment on which showId keeps the Show Score URL.';
const classify = (notes) => hd.classifyHeadlessDispatchability({ subject: 'Main red on push: x', notes }, { verifyCmd: 'node x' }).blockers;
const codes = (bs) => bs.map((b) => b.code).sort();

test('remainingHeadlessBlockers: --force clears PARKED_SENTINEL but NOT a co-occurring owner-decision gate (BRO-3532)', () => {
  const blockers = classify(BRO_3532_NOTES);
  assert.deepEqual(codes(blockers), ['OWNER_DECISION_GATE', 'PARKED_SENTINEL']);
  assert.deepEqual(codes(hd.remainingHeadlessBlockers(blockers, { force: true })), ['OWNER_DECISION_GATE']);
  assert.deepEqual(codes(hd.remainingHeadlessBlockers(blockers, {})), ['OWNER_DECISION_GATE', 'PARKED_SENTINEL']);
});

test('remainingHeadlessBlockers: sentinel-only card is fully cleared by --force, --allow-automation-parked, --allow-session-parked', () => {
  const blockers = classify('PARKED: waiting on the next monitor window.');
  assert.deepEqual(codes(blockers), ['PARKED_SENTINEL']);
  for (const flag of ['force', 'automationParked', 'sessionParked']) {
    assert.deepEqual(hd.remainingHeadlessBlockers(blockers, { [flag]: true }), [], flag);
  }
});

test('remainingHeadlessBlockers: NO_VERIFY_CMD is never a headless refusal reason', () => {
  const bs = [{ code: hd.BLOCKERS.NO_VERIFY_CMD, detail: 'x' }];
  assert.deepEqual(hd.remainingHeadlessBlockers(bs, {}), []);
});

test('dispatch-guards re-exports remainingHeadlessBlockers (BRO-3536 review: linear-next/bsc-next import it from there)', () => {
  const dg = hdRequire('./dispatch-guards.js');
  assert.equal(typeof dg.remainingHeadlessBlockers, 'function');
  assert.equal(dg.remainingHeadlessBlockers, hd.remainingHeadlessBlockers);
});

test('both dispatchers load and resolve the shared helper at require time', () => {
  // A missing export only throws when the refusal path runs; spawn the real
  // modules and check the name each destructures from dispatch-guards.
  for (const f of ['../linear-next.js', '../bsc-next.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /remainingHeadlessBlockers\(hg\.blockers/, f);
    assert.doesNotMatch(src, /for \(const b of hg\.blockers\) console\.error\(`    \$\{b\.code\}/, f);
  }
});

// ── BRO-2583: a headless dispatch comment is posted at job END ──────────────
import { liveDispatchCommentVerdict } from './linear-dispatch.js';

const OPEN_ISSUE = (body) => ({
  identifier: 'BRO-2583',
  state: { type: 'unstarted', name: 'Todo' },
  comments: { nodes: [{ body, createdAt: '2026-10-01T00:00:00.000Z' }] },
});

test('liveDispatchCommentVerdict: a headless comment with an EMPTY ledger (other machine / lost ledger) is not live', () => {
  const v = liveDispatchCommentVerdict(OPEN_ISSUE(HEADLESS_DISPATCHED), 'linear:BRO-2583', []);
  assert.equal(v.live, null);
  assert.equal(v.demotedBy, 'headless-completion');
  assert.ok(v.raw, 'raw comment still returned for the NOTE line');
});

test('liveDispatchCommentVerdict: a cmux comment with an empty ledger is still live (unchanged)', () => {
  const v = liveDispatchCommentVerdict(OPEN_ISSUE(CMUX_DISPATCHED), 'linear:BRO-2583', []);
  assert.equal(v.live && v.live.body, CMUX_DISPATCHED);
  assert.equal(v.demotedBy, null);
});

test('liveDispatchCommentVerdict: a comment with no (mode) suffix stays live (fail toward refusing)', () => {
  const body = 'Dispatched to workspace:42 at 2026-08-12T12:00:00.000Z';
  const v = liveDispatchCommentVerdict(OPEN_ISSUE(body), 'linear:BRO-2583', []);
  assert.equal(v.live && v.live.body, body);
});

test('liveDispatchCommentVerdict: own finished launch is still demoted as before', () => {
  const taskId = 'linear:BRO-2583';
  const entries = [
    { event: 'launch', taskId, workspaceRef: 'headless:linear:BRO-2583', correlationId: '0e0f245d', ts: '2026-08-31T01:00:00.000Z' },
    { event: 'job-spawned', taskId, jobId: 'j', ts: '2026-08-31T01:00:05.000Z' },
    { event: 'job-done', taskId, jobId: 'j', ts: '2026-08-31T01:59:00.000Z' },
  ];
  const v = liveDispatchCommentVerdict(OPEN_ISSUE(HEADLESS_DISPATCHED), taskId, entries);
  assert.equal(v.demotedBy, 'own-finished-launch');
});

test('liveDispatchCommentVerdict: only the NEWEST comment counts — an older cmux comment behind a newer headless one is not resurrected', () => {
  const issue = {
    identifier: 'BRO-2583', state: { type: 'unstarted' },
    comments: { nodes: [
      { body: HEADLESS_DISPATCHED, createdAt: '2026-08-31T02:00:00.000Z' },
      { body: CMUX_DISPATCHED, createdAt: '2026-08-31T00:43:00.704Z' },
    ] },
  };
  assert.equal(liveDispatchCommentVerdict(issue, 'linear:BRO-2583', []).live, null);
});

test('liveDispatchCommentVerdict: terminal issue → nothing', () => {
  const issue = { ...OPEN_ISSUE(CMUX_DISPATCHED), state: { type: 'completed' } };
  assert.deepEqual(liveDispatchCommentVerdict(issue, 'linear:BRO-2583', []), { raw: null, live: null, demotedBy: null });
});
