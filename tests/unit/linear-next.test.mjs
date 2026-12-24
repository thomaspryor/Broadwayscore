// Tests scripts/lib/linear-dispatch.js's pure decision logic (seed-prompt
// construction, machine-bound routing, priority sort, GraphQL query/mutation
// builders) and scripts/linear-next.js's own pure CLI helpers — no live
// Linear API calls, no cmux, no filesystem. CLAUDE.md rule 15: these
// require() the real modules rather than re-deriving their logic here, so a
// production change to either file fails this test instead of drifting
// silently past it.
import { test, afterEach } from 'node:test';
import { guardProcessExit } from '../helpers/process-exit-guard.mjs';

// These tests drive main() down its REFUSAL paths, and the code under test
// signals refusal with `process.exitCode = 1` (scripts/linear-next.js:774,783,793;
// scripts/bsc-next.js:1416,1425,1439,1441) rather than by calling process.exit.
// The per-test `finally` blocks below restore process.exit and console.error but
// cannot restore that, because it is set on the TEST RUNNER's own process.
//
// node --test then reports the whole FILE as failed with exitCode 1 while every
// subtest passes — a file-level `not ok` with failureType 'testCodeFailure' and
// no named failing subtest. That is precisely the signature that made main's
// Unit Tests job red while the same files passed locally: locally the refusal
// path that sets it does not always run.
//
// Reset after every test. Proven: a single passing test that leaks
// process.exitCode = 1 makes `node --test` exit 1 on the file; with this hook it
// exits 0.
afterEach(() => {
  process.exitCode = 0;
});

// BRO-2647: turn any unstubbed process.exit into a NAMED failing subtest
// instead of a decapitated TAP stream. See tests/helpers/process-exit-guard.mjs.
guardProcessExit();
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  MAC_ONLY_LABEL,
  buildIssueQuery,
  buildOpenIssuesQuery,
  buildOpenIssuesWithDescriptionsQuery,
  findOpenIssueForTerm,
  buildCommentMutation,
  priorityRank,
  priorityLabel,
  sortIssuesByPriority,
  issueLabelNames,
  hasMacOnlyLabel,
  decideRouting,
  decideDetach,
  describeHeadlessOutcome,
  findChildLaunchRow,
  checkTerminalStateGuard,
  buildLinearSeed,
  buildDispatchComment,
  generateCorrelationId,
  findUnresolvedDispatchComment,
  hasLiveLedgerEntry,
  dispatchCommentIsOurFinishedLaunch,
} from '../../scripts/lib/linear-dispatch.js';
import { createRequire } from 'node:module';
import { parseArgs, ledgerTaskId, envMs, main, reportDispatchOnIssue } from '../../scripts/linear-next.js';

// BRO-7554: linear-next refuses a cloud container; these tests drive the dispatcher itself (and real subprocesses), so opt out.
process.env.LINEAR_NEXT_ALLOW_CLOUD = '1';

// REPO root for the subprocess regression test below — spawned from a fixed
// cwd so scripts/linear-next.js's own require('./bsc-next.js') etc. resolve
// normally, same as running the CLI for real.
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

// main() without --model loads the daily Opus budget, which asks LIVE Linear for cloud Opus
// claims (opus-budget.js fetchClaims). Under a Linear 429 the client backs off 60s and the
// 15s subprocess tests time out (seen 2026-11-01, BRO-6764). Off for every test here, inherited
// by spawned subprocesses; the BRO-6684 budget test turns it back on with its own env.
if (process.env.OPUS_BUDGET_DISABLED === undefined) process.env.OPUS_BUDGET_DISABLED = '1';

// A no-op Linear client for any main() test whose launch path reaches
// reportDispatchOnIssue() — without this, main()'s default `deps.linear`
// falls through to the REAL scripts/lib/linear-client.js, and a successful
// dispatch (e.g. --force reaching a stubbed launchCmux) makes a genuine
// network call to the live Linear workspace (BRO-287: caught live — a test
// here was silently calling real getTeam/getIssue/createComment/updateIssue
// against a real issue whenever LINEAR_API_KEY happened to be set, violating
// this file's own "no live Linear API calls" invariant stated above).
function noopLinearDeps() {
  return {
    probeHealthRow: async () => ({ verdict: 'unknown', matched: null }),
    linear: {
      createComment: async () => {},
      getTeam: async () => ({ states: [] }),
      getIssue: async () => null,
      updateIssue: async () => {},
      TEAM_KEY: 'BRO',
    },
  };
}

// ── GraphQL query/mutation builders ─────────────────────────────────────────

test('buildIssueQuery: parameterized on $id, fetches the fields the dispatcher needs', () => {
  const q = buildIssueQuery();
  assert.match(q, /\$id: String!/);
  assert.match(q, /issue\(id: \$id\)/);
  for (const field of ['identifier', 'title', 'description', 'priority', 'url', 'state', 'labels']) {
    assert.match(q, new RegExp(field), `query should fetch ${field}`);
  }
  // Never a raw issueCreate/api.linear.app literal — this file must stay
  // clean under audit-linear-issuecreate-chokepoint.js regardless of where
  // it's required from.
  assert.doesNotMatch(q, /issueCreate/);
});

test('buildOpenIssuesQuery: parameterized on $teamKey, excludes completed/canceled/duplicate, cursor-paginated', () => {
  const q = buildOpenIssuesQuery();
  assert.match(q, /\$teamKey: String!/);
  assert.match(q, /team: \{ key: \{ eq: \$teamKey \} \}/);
  assert.match(q, /"completed","canceled","duplicate"/);
  assert.match(q, /orderBy: updatedAt/);
  // 200+ issue workspace: a single first:100 page silently truncates — the
  // query must expose the cursor machinery linear-client.js's loop consumes.
  assert.match(q, /\$after: String/);
  assert.match(q, /after: \$after/);
  assert.match(q, /pageInfo \{ hasNextPage endCursor \}/);
});

test('buildCommentMutation: parameterized on $issueId/$body, uses commentCreate', () => {
  const m = buildCommentMutation();
  assert.match(m, /\$issueId: String!/);
  assert.match(m, /\$body: String!/);
  assert.match(m, /commentCreate\(input: \{ issueId: \$issueId, body: \$body \}\)/);
});

// ── Rail 2 (Phase 0 parallel-run safety, plan 2026-08-12, task #1341) ──────

test('buildOpenIssuesWithDescriptionsQuery: parameterized on $teamKey, excludes completed/canceled/duplicate, fetches description, cursor-paginated', () => {
  const q = buildOpenIssuesWithDescriptionsQuery();
  assert.match(q, /\$teamKey: String!/);
  assert.match(q, /team: \{ key: \{ eq: \$teamKey \} \}/);
  assert.match(q, /"completed","canceled","duplicate"/);
  assert.match(q, /description/);
  // Dedupe must see EVERY open issue: missing a page-2 match means filing the
  // exact duplicate tracker rail 2 exists to prevent.
  assert.match(q, /\$after: String/);
  assert.match(q, /after: \$after/);
  assert.match(q, /pageInfo \{ hasNextPage endCursor \}/);
  // Never a raw issueCreate/api.linear.app literal — same chokepoint rule
  // as buildIssueQuery's test above.
  assert.doesNotMatch(q, /issueCreate/);
});

test('findOpenIssueForTerm: matches on title', () => {
  const issues = [{ identifier: 'BRO-1', title: 'Cookies expiration alert', description: '' }];
  const match = findOpenIssueForTerm(issues, 'Cookies expiration');
  assert.equal(match.identifier, 'BRO-1');
});

test('findOpenIssueForTerm: matches on description (e.g. the conditionKey embedded in a filed card body)', () => {
  const issues = [{ identifier: 'BRO-2', title: 'Some other title', description: 'blah blah [conditionKey:health-check:Cookies: expiration] blah' }];
  const match = findOpenIssueForTerm(issues, 'health-check:Cookies: expiration');
  assert.equal(match.identifier, 'BRO-2');
});

test('findOpenIssueForTerm: null when no issue matches', () => {
  const issues = [{ identifier: 'BRO-3', title: 'Unrelated', description: 'nothing here' }];
  assert.equal(findOpenIssueForTerm(issues, 'health-check:Cookies: expiration'), null);
});

test('findOpenIssueForTerm: first match wins over a later one', () => {
  const issues = [
    { identifier: 'BRO-4', title: 'x', description: '[conditionKey:test:dup]' },
    { identifier: 'BRO-5', title: 'x', description: '[conditionKey:test:dup]' },
  ];
  assert.equal(findOpenIssueForTerm(issues, 'test:dup').identifier, 'BRO-4');
});

test('findOpenIssueForTerm: tolerates null/missing fields and an empty term/issues list', () => {
  assert.equal(findOpenIssueForTerm([null, { identifier: 'BRO-6' }], 'x'), null);
  assert.equal(findOpenIssueForTerm([], 'x'), null);
  assert.equal(findOpenIssueForTerm(null, 'x'), null);
  assert.equal(findOpenIssueForTerm([{ identifier: 'BRO-7', title: 'x' }], ''), null);
  assert.equal(findOpenIssueForTerm([{ identifier: 'BRO-7', title: 'x' }], null), null);
});

// ── priority ────────────────────────────────────────────────────────────

test('priorityRank: Urgent(1) < High(2) < Medium(3) < Low(4) < No-priority(0)', () => {
  assert.equal(priorityRank({ priority: 1 }), 1);
  assert.equal(priorityRank({ priority: 2 }), 2);
  assert.equal(priorityRank({ priority: 3 }), 3);
  assert.equal(priorityRank({ priority: 4 }), 4);
  // The load-bearing case: raw priority 0 ("No priority") must NOT sort
  // ahead of Urgent — it is the LEAST urgent, not the most.
  assert.equal(priorityRank({ priority: 0 }), 5);
  assert.equal(priorityRank({}), 5);
  assert.equal(priorityRank({ priority: null }), 5);
});

test('priorityLabel: maps the raw int to Linear\'s own vocabulary', () => {
  assert.equal(priorityLabel({ priority: 1 }), 'Urgent');
  assert.equal(priorityLabel({ priority: 2 }), 'High');
  assert.equal(priorityLabel({ priority: 3 }), 'Medium');
  assert.equal(priorityLabel({ priority: 4 }), 'Low');
  assert.equal(priorityLabel({ priority: 0 }), 'None');
  assert.equal(priorityLabel({}), 'None');
});

test('sortIssuesByPriority: Urgent first, No-priority last, ties keep server order', () => {
  const issues = [
    { identifier: 'A', priority: 0 },
    { identifier: 'B', priority: 3 },
    { identifier: 'C', priority: 1 },
    { identifier: 'D', priority: 1 },
    { identifier: 'E', priority: 2 },
  ];
  const sorted = sortIssuesByPriority(issues).map((i) => i.identifier);
  assert.deepEqual(sorted, ['C', 'D', 'E', 'B', 'A']);
});

test('sortIssuesByPriority: does not mutate the input array', () => {
  const issues = [{ identifier: 'A', priority: 4 }, { identifier: 'B', priority: 1 }];
  const copy = [...issues];
  sortIssuesByPriority(issues);
  assert.deepEqual(issues, copy);
});

test('sortIssuesByPriority: tolerates an empty/missing list', () => {
  assert.deepEqual(sortIssuesByPriority([]), []);
  assert.deepEqual(sortIssuesByPriority(undefined), []);
});

// ── labels / machine-bound routing ─────────────────────────────────────────

test('issueLabelNames: lowercases label names, tolerates missing labels', () => {
  assert.deepEqual(
    issueLabelNames({ labels: { nodes: [{ name: 'Mac-Only' }, { name: 'P1' }] } }),
    ['mac-only', 'p1']
  );
  assert.deepEqual(issueLabelNames({}), []);
  assert.deepEqual(issueLabelNames(null), []);
});

test(`hasMacOnlyLabel: true only when the literal '${MAC_ONLY_LABEL}' label is present`, () => {
  assert.equal(hasMacOnlyLabel({ labels: { nodes: [{ name: 'mac-only' }] } }), true);
  assert.equal(hasMacOnlyLabel({ labels: { nodes: [{ name: 'Mac-Only' }] } }), true); // case-insensitive
  assert.equal(hasMacOnlyLabel({ labels: { nodes: [{ name: 'p1' }] } }), false);
  assert.equal(hasMacOnlyLabel({}), false);
});

test('decideRouting: mac-only label forces a tab even when --headless was requested', () => {
  const issue = { labels: { nodes: [{ name: 'mac-only' }] } };
  const routing = decideRouting(issue, { headless: true });
  assert.equal(routing.mode, 'tab');
  assert.match(routing.reason, /mac-only/);
});

test('decideRouting: no mac-only label defers entirely to the --headless flag', () => {
  const issue = { labels: { nodes: [] } };
  assert.equal(decideRouting(issue, { headless: true }).mode, 'headless');
  assert.equal(decideRouting(issue, { headless: false }).mode, 'tab');
  assert.equal(decideRouting(issue, {}).mode, 'tab'); // default, no opts
});

test('decideRouting: mac-only label wins regardless of other labels present', () => {
  const issue = { labels: { nodes: [{ name: 'p0' }, { name: 'mac-only' }, { name: 'infra' }] } };
  assert.equal(decideRouting(issue, { headless: true }).mode, 'tab');
});

test('decideRouting: --mac-headless (Mac drain, BRO-6080) runs a mac-only card headless, only with headless on', () => {
  const issue = { labels: { nodes: [{ name: 'mac-only' }] } };
  assert.equal(decideRouting(issue, { headless: true, macHeadless: true }).mode, 'headless');
  assert.match(decideRouting(issue, { headless: true, macHeadless: true }).reason, /mac-headless/);
  assert.equal(decideRouting(issue, { headless: false, macHeadless: true }).mode, 'tab', '--tab still wins');
  assert.equal(decideRouting({ labels: { nodes: [] } }, { headless: true, macHeadless: true }).mode, 'headless');
});

test('decideRouting: a labelled card with a MAC-ONLY line stays headless for any headless dispatcher (watchdog re-dispatch, BRO-6080)', () => {
  const issue = { labels: { nodes: [{ name: 'mac-only' }] }, description: 'MAC-ONLY: reads the Mac keychain\n\nbody' };
  assert.equal(decideRouting(issue, { headless: true }).mode, 'headless');
  assert.equal(decideRouting(issue, { headless: false }).mode, 'tab');
  assert.equal(decideRouting({ ...issue, description: 'body' }, { headless: true }).mode, 'tab', 'label alone keeps its tab');
});

// ── BRO-3652: supervised headless is the DEFAULT; --tab is the opt-out ──────
//
// Owner escalation 2026-09-16 ("no more fire-and-forget dispatches"): a bare
// `--id` must take the bsc-runner path (awaits the job, runs
// detectJobLanding() at the end, writes job-done vs job-stranded), detached
// by default so it survives the caller's shell. All of these drive the REAL
// main() through its existing seams (runJobFn / launchCmux / appendLedgerEntry
// / spawnDetachedDispatch / waitForSettle) — rule 15, nothing re-derived.

function makeHeadlessDefaultIssue(over = {}) {
  return {
    id: 'issue-uuid-3652', identifier: 'BRO-3652', title: 'Headless-by-default fixture issue',
    description: '## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-3652/headless-by-default-fixture-issue',
    priority: 2,
    state: { id: 'state-1', name: 'Todo', type: 'unstarted' },
    labels: { nodes: [] }, comments: { nodes: [] },
    ...over,
  };
}

// The seams every launch-reaching main() call below needs so nothing touches
// cmux, git, the real ledger, the claim dir or the live Linear API.
function headlessDefaultDeps(over = {}) {
  return {
    cmuxAvailable: () => false,
    listWorkspaces: () => [],
    isDoneTitle: () => false,
    claudeAliveIn: () => false,
    terminalSurfaceAliveIn: () => false,
    readLedgerEntries: () => [],
    appendLedgerEntry: () => {},
    listOpenIssuesWithDescriptions: async () => [],
    loadNotionMirrorTasks: () => [],
    acquireDispatchClaim: () => true,
    releaseDispatchClaim: () => {},
    listWorkBranchStatuses: () => [],
    ...noopLinearDeps(),
    ...over,
  };
}

function captureConsole() {
  const origLog = console.log, origError = console.error;
  const out = [], err = [];
  console.log = (...a) => out.push(a.map(String).join(' '));
  console.error = (...a) => err.push(a.map(String).join(' '));
  return { out, err, restore() { console.log = origLog; console.error = origError; } };
}

test('decideDetach: truth table — headless detaches by default, --no-detach/--tab/preview/injected deps stay attached, explicit --detach on a tab route refuses', () => {
  // the default: bare --id on a headless route, real CLI (no injected deps)
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: undefined }), { detach: true, refusal: null });
  // explicit --detach: same thing (kept as a no-op alias for dispatch-watchdog.js et al)
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: true }), { detach: true, refusal: null });
  // --no-detach / --detach=false: this process stays the job's parent
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: false }), { detach: false, refusal: null });
  // --dry-run / --print-prompt launch nothing, so there is nothing to detach
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: undefined, preview: true }), { detach: false, refusal: null });
  // injected deps cannot cross a process boundary — stay attached unless --detach was explicit
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: undefined, depsInjected: true }), { detach: false, refusal: null });
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: true, depsInjected: true }), { detach: true, refusal: null });
  // tab route by default (mac-only label) — takes the tab path, never the settle window
  assert.deepEqual(decideDetach({ routingMode: 'tab', routingReason: "label 'mac-only' forces a local cmux tab", detachFlag: undefined }), { detach: false, refusal: null });
  // tab route + explicit --detach — refused loudly, never silently something else
  const macOnly = decideDetach({ routingMode: 'tab', routingReason: "label 'mac-only' forces a local cmux tab", detachFlag: true });
  assert.equal(macOnly.detach, false);
  assert.match(macOnly.refusal, /mac-only/);
  const tabFlag = decideDetach({ routingMode: 'tab', detachFlag: true, tab: true });
  assert.equal(tabFlag.detach, false);
  assert.match(tabFlag.refusal, /--tab was passed/);
  // `--detach=1` / `--detach yes` survive parseArgs as strings — still explicit
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: '1', depsInjected: true }), { detach: true, refusal: null });
  assert.match(decideDetach({ routingMode: 'tab', detachFlag: 'yes', tab: true }).refusal, /--tab was passed/);
  // a guard the parent can already see will refuse (kill switch / terminal state) → stay attached, refuse instantly in-process
  assert.deepEqual(decideDetach({ routingMode: 'headless', detachFlag: undefined, refusesFast: true }), { detach: false, refusal: null });
});

test('envMs: numeric wins (0 included), empty/unset/garbage fall back to the default', () => {
  const name = 'LINEAR_NEXT_TEST_ENVMS_3652';
  const prev = process.env[name];
  try {
    delete process.env[name]; assert.equal(envMs(name, 30000), 30000);
    process.env[name] = ''; assert.equal(envMs(name, 30000), 30000);
    process.env[name] = 'abc'; assert.equal(envMs(name, 30000), 30000);
    process.env[name] = '-5'; assert.equal(envMs(name, 30000), 30000);
    process.env[name] = '0'; assert.equal(envMs(name, 30000), 0);
    process.env[name] = '4500'; assert.equal(envMs(name, 30000), 4500);
  } finally { if (prev === undefined) delete process.env[name]; else process.env[name] = prev; }
});

test('main(): LINEAR_NEXT_DISABLED=1 with a bare --id refuses in-process and instantly — never spawns a detached child to find out', async () => {
  const prev = process.env.LINEAR_NEXT_DISABLED;
  process.env.LINEAR_NEXT_DISABLED = '1';
  let exitCode = null, spawned = 0;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const cap = captureConsole();
  try {
    await assert.rejects(() => main(['--id', 'BRO-3652', '--detach'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
      getIssue: async () => makeHeadlessDefaultIssue(),
      spawnDetachedDispatch: () => { spawned++; return { pid: 1 }; },
      waitForSettle: async () => ({ alive: true, waitedMs: 30000 }),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must not be called'); },
    })), /EXIT/);
  } finally {
    process.exit = origExit; cap.restore();
    if (prev === undefined) delete process.env.LINEAR_NEXT_DISABLED; else process.env.LINEAR_NEXT_DISABLED = prev;
  }
  assert.equal(exitCode, 1);
  assert.equal(spawned, 0, 'kill switch must be honoured in the parent, before any detach');
  assert.ok(cap.err.some(l => /LINEAR_NEXT_DISABLED=1/.test(l)), cap.err.join(' | '));
});


test('describeHeadlessOutcome: only done is success; blocked/stopped-short/stranded/unknown all fail and are named', () => {
  assert.equal(describeHeadlessOutcome({ ok: true, headlessOutcome: 'done' }).success, true);
  assert.equal(describeHeadlessOutcome({ ok: true, headlessOutcome: 'done' }).label, 'DONE');
  for (const [outcome, label] of [['stranded', 'STRANDED'], ['blocked', 'BLOCKED'], ['stopped-short', 'STOPPED SHORT']]) {
    const v = describeHeadlessOutcome({ ok: true, headlessOutcome: outcome });
    assert.equal(v.success, false, outcome);
    assert.equal(v.label, label);
    assert.match(v.detail, /ledger row/);
  }
  const unknown = describeHeadlessOutcome({ ok: true });
  assert.equal(unknown.success, false);
  assert.match(unknown.label, /UNKNOWN OUTCOME/);
  const failed = describeHeadlessOutcome({ ok: false, stage: 'timeout' });
  assert.equal(failed.success, false);
  assert.equal(failed.label, 'FAILED (timeout)');
});

test('findChildLaunchRow: newest launch row for the issue at/after sinceMs; ignores other issues, other events and stale rows', () => {
  const rows = [
    { event: 'launch', linearId: 'BRO-1', workspaceRef: 'headless:linear:BRO-1', ts: '2026-09-16T10:00:00.000Z' },
    { event: 'launch', linearId: 'BRO-1', workspaceRef: 'workspace:7', ts: '2026-09-16T10:05:00.000Z' },
    { event: 'job-spawned', linearId: 'BRO-1', ts: '2026-09-16T10:06:00.000Z' },
    { event: 'launch', linearId: 'BRO-2', workspaceRef: 'headless:linear:BRO-2', ts: '2026-09-16T10:07:00.000Z' },
    { event: 'launch', linearId: 'BRO-1', workspaceRef: 'headless:linear:BRO-1', ts: 'garbage' },
  ];
  const since = Date.parse('2026-09-16T10:01:00.000Z');
  assert.equal(findChildLaunchRow(rows, { linearId: 'BRO-1', sinceMs: since }).workspaceRef, 'workspace:7');
  assert.equal(findChildLaunchRow(rows, { linearId: 'BRO-1', sinceMs: Date.parse('2026-09-16T11:00:00.000Z') }), null);
  assert.equal(findChildLaunchRow(rows, { linearId: 'BRO-3', sinceMs: 0 }), null);
  assert.equal(findChildLaunchRow([], { linearId: 'BRO-1', sinceMs: 0 }), null);
  assert.equal(findChildLaunchRow(null, { linearId: 'BRO-1', sinceMs: 0 }), null);
});

test('main(): (a) bare --id on an unlabeled verifiable issue takes the headless path — runJobFn called, launchCmux not, ledger launch row workspaceRef headless:<id>', async () => {
  const cap = captureConsole();
  const ledger = [];
  let runJobCalls = 0, cmuxCalls = 0;
  try {
    await main(['--id', 'BRO-3652'], headlessDefaultDeps({
      getIssue: async () => makeHeadlessDefaultIssue(),
      appendLedgerEntry: (e) => ledger.push(e),
      runJobFn: async () => { runJobCalls++; return { ok: true, jobId: 'job-a', logFile: null, headlessOutcome: 'done' }; },
      launchCmux: () => { cmuxCalls++; return { ok: true, ref: 'workspace:1' }; },
    }));
  } finally { cap.restore(); }
  assert.equal(runJobCalls, 1, `runJob must be called once. stderr: ${cap.err.join(' | ')}`);
  assert.equal(cmuxCalls, 0, 'launchCmux must NOT be called for the headless default');
  const launch = ledger.find(e => e.event === 'launch');
  assert.ok(launch, 'a launch ledger row must be written');
  assert.equal(launch.workspaceRef, 'headless:linear:BRO-3652');
  assert.ok(cap.out.some(l => /headless job job-a DONE/.test(l)), `expected DONE line, got: ${cap.out.join(' | ')}`);
  assert.notEqual(process.exitCode, 1, 'a done job must not fail the exit code');
});

test('main(): (b) a mac-only label with a bare --id routes to a cmux tab in the PARENT — launchCmux called, runJob not, no settle window, no "refused" report', async () => {
  const cap = captureConsole();
  let runJobCalls = 0, cmuxCalls = 0, spawned = 0;
  try {
    await main(['--id', 'BRO-3652'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
      getIssue: async () => makeHeadlessDefaultIssue({ labels: { nodes: [{ name: 'mac-only' }] } }),
      runJobFn: async () => { runJobCalls++; return { ok: true, jobId: 'x', headlessOutcome: 'done' }; },
      launchCmux: () => { cmuxCalls++; return { ok: true, ref: 'workspace:9', adoptedLate: false }; },
      spawnDetachedDispatch: () => { spawned++; return { pid: 1 }; },
    }));
  } finally { cap.restore(); }
  assert.equal(cmuxCalls, 1, `launchCmux must be called for a mac-only card. stderr: ${cap.err.join(' | ')}`);
  assert.equal(runJobCalls, 0);
  // NOTE: injected deps already keep the default attached, so spawned===0 is
  // not by itself the ordering proof — the explicit-`--detach` + mac-only
  // block in the "detached parent" test below is (it refuses without
  // spawning). This asserts the tab lane was taken cleanly.
  assert.equal(spawned, 0);
  assert.ok(!cap.err.some(l => /EXITED after|refused/i.test(l)), `must not report a refusal: ${cap.err.join(' | ')}`);
});

test('main(): (c) runJob returning {ok:true, headlessOutcome:"stranded"} prints STRANDED and sets exit code 1', async () => {
  const cap = captureConsole();
  try {
    await main(['--id', 'BRO-3652'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
      getIssue: async () => makeHeadlessDefaultIssue(),
      runJobFn: async () => ({ ok: true, jobId: 'job-c', logFile: '/tmp/job-c.log', headlessOutcome: 'stranded' }),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
    }));
  } finally { cap.restore(); }
  assert.ok(cap.out.some(l => /headless job job-c STRANDED/.test(l)), `expected STRANDED, got: ${cap.out.join(' | ')}`);
  assert.ok(!cap.out.some(l => /job job-c DONE/.test(l)), 'must not print DONE for a stranded job');
  assert.equal(process.exitCode, 1, 'a stranded job must fail the exit code');
});

test('main(): (c2) blocked and stopped-short also fail the exit code; done does not', async () => {
  for (const [outcome, expectFail] of [['blocked', true], ['stopped-short', true], ['done', false]]) {
    process.exitCode = 0;
    const cap = captureConsole();
    try {
      await main(['--id', 'BRO-3652'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
        getIssue: async () => makeHeadlessDefaultIssue(),
        runJobFn: async () => ({ ok: true, jobId: 'job-' + outcome, logFile: null, headlessOutcome: outcome }),
      }));
    } finally { cap.restore(); }
    assert.equal(process.exitCode === 1, expectFail, `${outcome}: exitCode=${process.exitCode}. out: ${cap.out.join(' | ')}`);
  }
});

test('main(): (d) --tab is the explicit opt-out — launchCmux called, runJob not', async () => {
  const cap = captureConsole();
  let runJobCalls = 0, cmuxCalls = 0;
  try {
    await main(['--id', 'BRO-3652', '--tab'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
      getIssue: async () => makeHeadlessDefaultIssue(),
      runJobFn: async () => { runJobCalls++; return { ok: true, jobId: 'x', headlessOutcome: 'done' }; },
      launchCmux: () => { cmuxCalls++; return { ok: true, ref: 'workspace:2', adoptedLate: false }; },
    }));
  } finally { cap.restore(); }
  assert.equal(cmuxCalls, 1, `stderr: ${cap.err.join(' | ')}`);
  assert.equal(runJobCalls, 0);
});

test('main(): --headless stays a no-op alias (same headless path as the bare default); --headless --tab still means tab', async () => {
  for (const [argv, wantHeadless] of [[['--id', 'BRO-3652', '--headless'], true], [['--id', 'BRO-3652', '--headless', '--tab'], false]]) {
    const cap = captureConsole();
    let runJobCalls = 0, cmuxCalls = 0;
    try {
      await main(argv, headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
        getIssue: async () => makeHeadlessDefaultIssue(),
        runJobFn: async () => { runJobCalls++; return { ok: true, jobId: 'x', headlessOutcome: 'done' }; },
        launchCmux: () => { cmuxCalls++; return { ok: true, ref: 'workspace:3', adoptedLate: false }; },
      }));
    } finally { cap.restore(); }
    assert.equal(runJobCalls, wantHeadless ? 1 : 0, argv.join(' '));
    assert.equal(cmuxCalls, wantHeadless ? 0 : 1, argv.join(' '));
  }
});

test('main(): a human-gated card (OWNER_DECISION_GATE) with a bare --id refuses LOUDLY with the --tab hint — never silently downgraded to a tab', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const cap = captureConsole();
  let runJobCalls = 0, cmuxCalls = 0;
  const ledger = [];
  try {
    await assert.rejects(() => main(['--id', 'BRO-3652'], headlessDefaultDeps({
      getIssue: async () => makeHeadlessDefaultIssue({
        description: 'DECISION NEEDED: the owner must decide which of two layouts ships.\n\n## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
      }),
      appendLedgerEntry: (e) => ledger.push(e),
      runJobFn: async () => { runJobCalls++; return { ok: true, jobId: 'x', headlessOutcome: 'done' }; },
      launchCmux: () => { cmuxCalls++; return { ok: true, ref: 'workspace:4' }; },
    })), /EXIT/);
  } finally { process.exit = origExit; cap.restore(); }
  assert.equal(exitCode, 1);
  assert.equal(runJobCalls, 0);
  assert.equal(cmuxCalls, 0, 'must NOT silently fall back to a tab');
  assert.equal(ledger.filter(e => e.event === 'launch').length, 0, 'no launch ledger row for a refused dispatch');
  assert.ok(cap.err.some(l => /REFUSING headless dispatch of BRO-3652/.test(l)), cap.err.join(' | '));
  assert.ok(cap.err.some(l => /OWNER_DECISION_GATE/.test(l)), cap.err.join(' | '));
  assert.ok(cap.err.some(l => /add --tab/.test(l) && !/drop --headless/.test(l)), `hint must say "add --tab": ${cap.err.join(' | ')}`);
  assert.ok(cap.err.some(l => /linear-next\.js --id BRO-3652 --tab/.test(l)), 'must print the exact --tab command');
});

test('main(): detached parent — child argv carries --no-detach (never re-detaches) and drops --detach; a child that exits inside the settle window is reported as a refusal', async () => {
  // Injected deps keep the DEFAULT attached (they cannot cross a process
  // boundary), so an explicit --detach is what drives the seam-backed
  // detached-parent path here. The real CLI (no deps) takes it by default —
  // decideDetach's truth-table test above pins that.
  let childArgv = null, spawnCwd = null, scriptPath = null;
  // alive at the end of the window AND the child's launch row appears → dispatched (lane named)
  {
    const cap = captureConsole();
    let reads = 0;
    try {
      await main(['--id', 'BRO-3652', '--detach', '--headless', '--model', 'opus'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
        getIssue: async () => makeHeadlessDefaultIssue(),
        runJobFn: async () => { throw new Error('the parent must never run the job itself when detaching'); },
        launchCmux: () => { throw new Error('launchCmux must not be called'); },
        spawnDetachedDispatch: (o) => { childArgv = o.argv; spawnCwd = o.cwd; scriptPath = o.scriptPath; return { pid: 424242 }; },
        waitForSettle: async () => ({ alive: true, waitedMs: 1000 }),
        // the child's launch row shows up on the second read (i.e. after the settle window)
        readLedgerEntries: () => (++reads >= 2
          ? [{ event: 'launch', taskId: 'linear:BRO-3652', linearId: 'BRO-3652', workspaceRef: 'headless:linear:BRO-3652', correlationId: 'abc12345', ts: new Date().toISOString() }]
          : []),
      }));
    } finally { cap.restore(); }
    assert.ok(childArgv, 'spawnDetachedDispatch must be called');
    assert.ok(childArgv.includes('--no-detach'), `child must run attached: ${childArgv.join(' ')}`);
    assert.ok(!childArgv.includes('--detach'), `child must not re-detach: ${childArgv.join(' ')}`);
    assert.equal(childArgv.filter(a => a === '--no-detach').length, 1, 'never doubled');
    assert.equal(childArgv.filter(a => a === '--headless').length, 1, '--headless pinned exactly once (version-skew guard for the canonical copy)');
    assert.deepEqual(childArgv.slice(0, 2), ['--id', 'BRO-3652']);
    assert.ok(childArgv.includes('--model') && childArgv.includes('opus'), 'other flags pass through');
    assert.match(scriptPath, /scripts[\/\\]linear-next\.js$/);
    assert.equal(spawnCwd, path.dirname(path.dirname(scriptPath)), 'child cwd is the canonical repo the script lives in');
    assert.ok(cap.out.some(l => /dispatched BRO-3652 → headless:linear:BRO-3652 \(launch row abc12345/.test(l)), cap.out.join(' | '));
    assert.ok(cap.out.some(l => /exit 0 here means DISPATCHED, not done/.test(l)), 'must say what exit 0 means');
  }
  // alive but NO launch row within the ack cap → NOT claimed as dispatched
  {
    const cap = captureConsole();
    const prevAck = process.env.LINEAR_NEXT_DETACH_ACK_MS;
    process.env.LINEAR_NEXT_DETACH_ACK_MS = '3000';
    try {
      await main(['--id', 'BRO-3652', '--detach'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
        getIssue: async () => makeHeadlessDefaultIssue(),
        spawnDetachedDispatch: () => ({ pid: 424244 }),
        waitForSettle: async () => ({ alive: true, waitedMs: 1000 }),
        readLedgerEntries: () => [
          // a STALE launch row from an earlier dispatch must not count as this one's ack
          { event: 'launch', taskId: 'linear:BRO-3652', linearId: 'BRO-3652', workspaceRef: 'headless:linear:BRO-3652', ts: '2026-09-01T00:00:00.000Z' },
        ],
      }));
    } finally { cap.restore(); if (prevAck === undefined) delete process.env.LINEAR_NEXT_DETACH_ACK_MS; else process.env.LINEAR_NEXT_DETACH_ACK_MS = prevAck; }
    assert.ok(cap.out.some(l => /NOT confirmed as dispatched/.test(l)), cap.out.join(' | '));
    assert.ok(!cap.out.some(l => /dispatched BRO-3652 →/.test(l)), 'must not claim dispatched without a fresh launch row');
  }
  // gone inside the window → refusal, exit 1
  {
    let exitCode = null;
    const origExit = process.exit;
    process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
    const cap = captureConsole();
    try {
      await assert.rejects(() => main(['--id', 'BRO-3652', '--detach'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
        getIssue: async () => makeHeadlessDefaultIssue(),
        runJobFn: async () => { throw new Error('the parent must never run the job itself when detaching'); },
        launchCmux: () => { throw new Error('launchCmux must not be called'); },
        spawnDetachedDispatch: () => ({ pid: 424243 }),
        waitForSettle: async () => ({ alive: false, waitedMs: 9750 }),
      })), /EXIT/);
    } finally { process.exit = origExit; cap.restore(); }
    assert.equal(exitCode, 1);
    assert.ok(cap.err.some(l => /EXITED after 9750ms — it refused or failed/.test(l)), cap.err.join(' | '));
  }
  // explicit --detach on a mac-only (tab-routed) card → loud refusal, nothing spawned
  {
    let exitCode = null, spawned = 0;
    const origExit = process.exit;
    process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
    const cap = captureConsole();
    try {
      await assert.rejects(() => main(['--id', 'BRO-3652', '--detach'], headlessDefaultDeps({
      appendLedgerEntry: () => {}, // scripts/lib/ledger-write-isolation.test.mjs scans for this literal key
        getIssue: async () => makeHeadlessDefaultIssue({ labels: { nodes: [{ name: 'mac-only' }] } }),
        launchCmux: () => { throw new Error('launchCmux must not be called after a refusal'); },
        spawnDetachedDispatch: () => { spawned++; return { pid: 1 }; },
      })), /EXIT/);
    } finally { process.exit = origExit; cap.restore(); }
    assert.equal(exitCode, 1);
    assert.equal(spawned, 0);
    assert.ok(cap.err.some(l => /--detach applies only to the headless path/.test(l) && /mac-only/.test(l)), cap.err.join(' | '));
  }
});

// ── terminal-state guard (task #1517, BRO-247 incident root cause) ─────────

test('checkTerminalStateGuard: refuses a completed issue, names the state', () => {
  const issue = { identifier: 'BRO-247', state: { type: 'completed', name: 'Done' } };
  const refusal = checkTerminalStateGuard(issue);
  assert.match(refusal, /BRO-247/);
  assert.match(refusal, /"Done"/);
  assert.match(refusal, /--force/);
});

test('checkTerminalStateGuard: refuses a canceled issue', () => {
  const issue = { identifier: 'BRO-9', state: { type: 'canceled', name: 'Canceled' } };
  assert.match(checkTerminalStateGuard(issue), /BRO-9/);
});

test('checkTerminalStateGuard: refuses a duplicate issue (BRO-2466 — the third terminal type)', () => {
  const issue = { identifier: 'BRO-2400', state: { type: 'duplicate', name: 'Duplicate' } };
  assert.match(checkTerminalStateGuard(issue), /BRO-2400/);
});

test('checkTerminalStateGuard: null (proceed) for any non-terminal state', () => {
  assert.equal(checkTerminalStateGuard({ identifier: 'BRO-1', state: { type: 'unstarted', name: 'Todo' } }), null);
  assert.equal(checkTerminalStateGuard({ identifier: 'BRO-1', state: { type: 'started', name: 'In Progress' } }), null);
  assert.equal(checkTerminalStateGuard({ identifier: 'BRO-1', state: { type: 'backlog', name: 'Backlog' } }), null);
});

test('checkTerminalStateGuard: tolerates missing state', () => {
  assert.equal(checkTerminalStateGuard({ identifier: 'BRO-1' }), null);
  assert.equal(checkTerminalStateGuard({ identifier: 'BRO-1', state: null }), null);
});

// ── seed prompt ─────────────────────────────────────────────────────────

test('buildLinearSeed: names the issue, links it, and instructs comment + In Review transition', () => {
  const seed = buildLinearSeed({
    identifier: 'BRO-123',
    title: 'Fix the thing',
    description: 'Full description text here.',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-123/fix-the-thing',
    model: 'sonnet',
    project: 'Infra',
    mode: 'tab',
  });
  assert.match(seed, /^\[BRO-123\] Fix the thing —/);
  assert.match(seed, /ISSUE: BRO-123 — Fix the thing/);
  assert.match(seed, /Linear: https:\/\/linear\.app\/broadway-scorecard\/issue\/BRO-123\/fix-the-thing/);
  assert.match(seed, /Full description text here\./);
  // The load-bearing instruction the whole task exists to encode: report back
  // ON THE ISSUE, not just in the ledger.
  //
  // BRO-2543 changed HOW: the seed used to say "commentCreate ... issueUpdate",
  // i.e. hand-roll the GraphQL call. That produced outcome comments in whatever
  // prose the worker chose, so the canonical `**Session report (<status>)**`
  // header existed only when the machine-local linear-issue-required-stop.sh
  // Stop hook happened to force linear-session.js — never on a cloud session,
  // and never for a worker killed at its runner timeout. reportedOutcomeGuard
  // has to RECOGNISE these comments to stop a duplicate dispatch, so the seed
  // now names the canonical reporter. Pinned here because a well-meaning
  // rewrite back to "just post a comment" would silently re-open BRO-2506's
  // wasted-dispatch hole with every test still green.
  assert.match(seed, /node scripts\/linear-session\.js report --issue=BRO-123/);
  assert.match(seed, /--status=<done\|in-review\|paused\|blocked>/);
  // --status=blocked must stay described as leaving the state alone: that is
  // what keeps a genuinely stalled issue re-dispatchable (reportedOutcomeGuard
  // deliberately ignores blocked/paused reports).
  assert.match(seed, /--status=blocked/);
  assert.match(seed, /"In Review"/);
  // BRO-7116: a headless dispatch no longer claims the card after the run, so
  // the worker must claim it itself or the card never shows as held.
  assert.match(seed, /node scripts\/linear-session\.js claim --issue=BRO-123/);
});

test('buildLinearSeed: falls back to a placeholder when description is empty', () => {
  const seed = buildLinearSeed({ identifier: 'BRO-1', title: 'T', description: '', url: '', model: 'sonnet', project: null });
  assert.match(seed, /\(no description\)/);
});

test('buildLinearSeed: omits the workspace-title line when project is null (no ref to quote)', () => {
  const seed = buildLinearSeed({ identifier: 'BRO-1', title: 'T', description: 'd', url: 'u', model: 'sonnet', project: null });
  assert.doesNotMatch(seed, /This workspace is named/);
});

test('buildLinearSeed: includes the workspace title convention when project is set', () => {
  const seed = buildLinearSeed({ identifier: 'BRO-1', title: 'T', description: 'd', url: 'u', model: 'sonnet', project: 'Data' });
  assert.match(seed, /This workspace is named/);
  assert.match(seed, /Data·/);
});

test('buildLinearSeed: done means landed on main and the card check passed there (BRO-4535)', () => {
  const seed = buildLinearSeed({ identifier: 'BRO-1', title: 'T', description: 'd', url: 'u', model: 'sonnet', project: null });
  assert.match(seed, /land the change on main yourself/);
  assert.match(seed, /land\/<name>/);
  assert.match(seed, /push-with-retry\.sh/);
  assert.match(seed, /VERIFY: line, or the command under "## Acceptance criteria"/);
  assert.match(seed, /if it has none, write a safe-form one/);
  assert.match(seed, /into --verification/);
  assert.match(seed, /--status=done only when that check passed on main/);
});

test('buildDispatchComment: reports the ref, timestamp, and mode', () => {
  const msg = buildDispatchComment({ ref: 'workspace:42', ts: '2026-08-12T12:00:00.000Z', mode: 'cmux' });
  assert.equal(msg, 'Dispatched to workspace:42 at 2026-08-12T12:00:00.000Z (cmux)');
});

test('buildDispatchComment: mode is optional', () => {
  const msg = buildDispatchComment({ ref: 'job-1a2b', ts: '2026-08-12T12:00:00.000Z' });
  assert.equal(msg, 'Dispatched to job-1a2b at 2026-08-12T12:00:00.000Z');
});

test('buildDispatchComment: embeds a correlationId when given, for cross-referencing the ledger entry', () => {
  const msg = buildDispatchComment({ ref: 'workspace:42', ts: '2026-08-12T12:00:00.000Z', mode: 'cmux', correlationId: 'ab12cd34' });
  assert.equal(msg, 'Dispatched ab12cd34 to workspace:42 at 2026-08-12T12:00:00.000Z (cmux)');
});

// ── idempotency (plan review item 4) ────────────────────────────────────────

test('generateCorrelationId: returns a short opaque hex string, different each call', () => {
  const a = generateCorrelationId();
  const b = generateCorrelationId();
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.notEqual(a, b);
});

test('findUnresolvedDispatchComment: finds the most recent "Dispatched ..." comment on an open issue', () => {
  const issue = {
    state: { type: 'started' },
    comments: { nodes: [
      { body: 'unrelated comment', createdAt: 't0' },
      { body: 'Dispatched ab12 to workspace:1 at t1 (cmux)', createdAt: 't1' },
      { body: 'Dispatched cd34 to workspace:2 at t2 (cmux)', createdAt: 't2' },
    ] },
  };
  const found = findUnresolvedDispatchComment(issue);
  assert.equal(found.createdAt, 't2'); // most recent wins
});

test('findUnresolvedDispatchComment: null when no Dispatched comment exists', () => {
  const issue = { state: { type: 'unstarted' }, comments: { nodes: [{ body: 'just a note' }] } };
  assert.equal(findUnresolvedDispatchComment(issue), null);
});

test('findUnresolvedDispatchComment: null once the issue itself is completed/canceled — a stale comment on a closed issue is not live', () => {
  const dispatched = { body: 'Dispatched ab12 to workspace:1 at t1 (cmux)' };
  assert.equal(findUnresolvedDispatchComment({ state: { type: 'completed' }, comments: { nodes: [dispatched] } }), null);
  assert.equal(findUnresolvedDispatchComment({ state: { type: 'canceled' }, comments: { nodes: [dispatched] } }), null);
});

test('findUnresolvedDispatchComment: tolerates missing state/comments', () => {
  assert.equal(findUnresolvedDispatchComment({}), null);
  assert.equal(findUnresolvedDispatchComment(null), null);
});

test('hasLiveLedgerEntry: true for a verified cmux launch with no later terminal entry', () => {
  const entries = [{ event: 'launch', taskId: 'linear:BRO-1', workspaceRef: 'workspace:9', ts: '2026-08-12T10:00:00.000Z' }];
  assert.equal(hasLiveLedgerEntry('linear:BRO-1', entries), true);
});

test('hasLiveLedgerEntry: false when no attempt has ever been recorded for this task', () => {
  assert.equal(hasLiveLedgerEntry('linear:BRO-999', []), false);
});

test('hasLiveLedgerEntry: false when the latest attempt is dead/unverified', () => {
  const entries = [
    { event: 'dead', taskId: 'linear:BRO-2', workspaceRef: 'workspace:5', ts: '2026-08-12T10:00:00.000Z' },
    { event: 'launch', taskId: 'linear:BRO-2', workspaceRef: 'workspace:5', ts: '2026-08-12T10:00:00.001Z', unverified: true },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-2', entries), false);
});

test('hasLiveLedgerEntry: false once a headless job finished (JOB_EVENTS.DONE is terminal, not live)', () => {
  const entries = [
    { event: 'job-spawned', taskId: 'linear:BRO-3', jobId: 'j1', ts: '2026-08-12T10:00:00.000Z' },
    { event: 'job-done', taskId: 'linear:BRO-3', jobId: 'j1', ts: '2026-08-12T10:05:00.000Z' },
  ];
  assert.equal(hasLiveLedgerEntry('linear:BRO-3', entries), false);
});

test('hasLiveLedgerEntry: ignores entries for other tasks', () => {
  const entries = [{ event: 'launch', taskId: 'linear:BRO-OTHER', workspaceRef: 'workspace:1', ts: '2026-08-12T10:00:00.000Z' }];
  assert.equal(hasLiveLedgerEntry('linear:BRO-4', entries), false);
});

// BRO-3481: a Linear issue that was dispatched HEADLESS, finished (job-done),
// and later REOPENED could never be re-dispatched by the watchdog's own argv
// (no --force) — the idempotency guard's "is this comment our own finished
// launch" check (dispatchCommentIsOurFinishedLaunch) only recognized the
// cmux-tab terminal vocabulary (terminalForLaunch's dead/vanished/
// prune-closed/remapped, matched by workspaceRef), which a headless launch
// never writes at all. Fixture below is shaped exactly like the BRO-3431
// incident evidence quoted in the ticket: a 'launch' row for a headless
// dispatch, its job-spawned/job-done pair, and the "Dispatched ..." comment
// that same launch posted.
test('dispatchCommentIsOurFinishedLaunch: recognizes a finished HEADLESS launch via JOB_EVENTS, not just the cmux-tab vocabulary', () => {
  const taskId = 'linear:BRO-3431';
  const entries = [
    { event: 'launch', taskId, workspaceRef: 'headless:linear:BRO-3431', correlationId: '2f595adb', ts: '2026-09-15T20:34:40.000Z' },
    { event: 'job-spawned', taskId, jobId: 'job1', ts: '2026-09-15T20:34:46.000Z' },
    { event: 'job-done', taskId, jobId: 'job1', ts: '2026-09-15T21:07:40.000Z' },
  ];
  const comment = { body: 'Dispatched 2f595adb to linear:BRO-3431-mu34ri7q at 2026-09-15T21:07:44.458Z (headless)', createdAt: '2026-09-15T21:07:44.458Z' };
  assert.equal(dispatchCommentIsOurFinishedLaunch(comment, taskId, entries), true);
});

// Codex adversarial review (BRO-3481): JOB_EVENTS are only ever written by
// the HEADLESS runner (bsc-runner.js) — headless has no visibility into a
// live cmux tab for the same taskId (that gap is exactly what the sibling
// "guard parity" test above exists to narrow, not close). Without a
// launch-mode check, an unrelated LATER headless attempt on the same task
// that fails at provisioning (job-failed) would wrongly read as proof a
// still-running CMUX launch is "over", dismissing a genuinely live
// cross-machine warning.
test('dispatchCommentIsOurFinishedLaunch: a CMUX launch is never "finished" by an unrelated headless job event for the same taskId', () => {
  const taskId = 'linear:BRO-7001';
  const entries = [
    { event: 'launch', taskId, workspaceRef: 'workspace:42', correlationId: 'cc11', ts: '2026-09-15T20:00:00.000Z' },
    { event: 'job-failed', taskId, jobId: 'j9', ts: '2026-09-15T20:10:00.000Z', stage: 'worktree-error' },
  ];
  const comment = { body: 'Dispatched cc11 to workspace:42 at 2026-09-15T20:00:01.000Z (cmux)', createdAt: '2026-09-15T20:00:01.000Z' };
  assert.equal(dispatchCommentIsOurFinishedLaunch(comment, taskId, entries), false);
});

test('dispatchCommentIsOurFinishedLaunch: still false for a headless launch with no terminal job event (genuinely live)', () => {
  const taskId = 'linear:BRO-9002';
  const entries = [
    { event: 'launch', taskId, workspaceRef: 'headless:linear:BRO-9002', correlationId: 'ab12cd34', ts: '2026-09-15T20:00:00.000Z' },
    { event: 'job-spawned', taskId, jobId: 'job1', ts: '2026-09-15T20:00:05.000Z' },
  ];
  const comment = { body: 'Dispatched ab12cd34 to linear:BRO-9002-x at 2026-09-15T20:00:06.000Z (headless)', createdAt: '2026-09-15T20:00:06.000Z' };
  assert.equal(dispatchCommentIsOurFinishedLaunch(comment, taskId, entries), false);
});

// End-to-end regression, real main() (BRO-3481's own acceptance criterion:
// dispatchable by the watchdog's own argv with no hand-added --force).
test('BRO-3481: a reopened issue with a finished headless dispatch comment is dispatchable via the watchdog\'s own argv (no --force)', () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const taskId = 'linear:BRO-3431';
    const issue = {
      id: 'issue-uuid-bro-3481', identifier: 'BRO-3431',
      title: 'Reopened after a finished headless dispatch',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-3431/reopened',
      priority: 2,
      // Reopened: back to a non-terminal state, same as the real incident.
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: 'Dispatched 2f595adb to linear:BRO-3431-mu34ri7q at 2026-09-15T21:07:44.458Z (headless)', createdAt: '2026-09-15T21:07:44.458Z' },
      ] },
    };
    const entries = [
      { event: 'launch', taskId, workspaceRef: 'headless:linear:BRO-3431', correlationId: '2f595adb', ts: '2026-09-15T20:34:40.000Z' },
      { event: 'job-spawned', taskId, jobId: 'job1', ts: '2026-09-15T20:34:46.000Z' },
      { event: 'job-done', taskId, jobId: 'job1', ts: '2026-09-15T21:07:40.000Z' },
    ];
    // No --detach: that re-execs a real detached subprocess (see
    // dispatchArgvFor's own comment on why it's required for the true
    // watchdog dispatch) which ignores every injected dep below and hits the
    // real Linear API/ledger — exactly like the sibling "guard parity" test
    // above, --headless alone is enough to exercise the idempotency guard
    // in-process against the fixture.
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue,
      readLedgerEntries: () => entries,
      appendLedgerEntry: () => {},
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'job2', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => false,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => false,
      terminalSurfaceAliveIn: () => false,
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      linear: {
        createComment: async () => {},
        getTeam: async () => ({ states: [] }),
        getIssue: async () => issue,
        updateIssue: async () => {},
        TEAM_KEY: 'BRO',
      },
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.match(res.stderr, /RUNJOB_WAS_CALLED/, `expected the dispatch to reach runJob, not refuse. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.doesNotMatch(res.stderr, /already looks dispatched/, 'must not hit the stale idempotency refusal — this is the BRO-3481 regression');
});

for (const answered of [true, false]) test(`BRO-9881: a card whose last job ended blocked ${answered ? 'dispatches once answered' : 'stays refused with no answer'}`, () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const taskId = 'linear:BRO-3431';
    const issue = {
      id: 'issue-uuid-bro-3481', identifier: 'BRO-3431',
      title: 'Reopened after a finished headless dispatch',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-3431/reopened',
      priority: 2,
      // Reopened: back to a non-terminal state, same as the real incident.
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: 'Dispatched 2f595adb to linear:BRO-3431-mu34ri7q at 2026-09-15T21:07:44.458Z (headless)', createdAt: '2026-09-15T21:07:44.458Z' },
        ${answered ? "{ body: '**Owner decision** (answered by the owner through the email link)', createdAt: '2026-09-15T22:00:00.000Z' }," : ''}
      ] },
    };
    const entries = [
      { event: 'launch', taskId, workspaceRef: 'headless:linear:BRO-3431', correlationId: '2f595adb', ts: '2026-09-15T20:34:40.000Z' },
      { event: 'job-spawned', taskId, jobId: 'job1', ts: '2026-09-15T20:34:46.000Z' },
      { event: 'job-blocked', taskId, jobId: 'job1', ts: '2026-09-15T21:07:40.000Z' },
      { event: 'watchdog-park', taskId, ts: '2026-09-15T21:09:00.000Z' },
      { event: 'landed-acked', taskId, jobId: 'job1', ts: '2026-09-18T00:35:00.000Z' },
    ];
    // No --detach: that re-execs a real detached subprocess (see
    // dispatchArgvFor's own comment on why it's required for the true
    // watchdog dispatch) which ignores every injected dep below and hits the
    // real Linear API/ledger — exactly like the sibling "guard parity" test
    // above, --headless alone is enough to exercise the idempotency guard
    // in-process against the fixture.
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue,
      readLedgerEntries: () => entries,
      appendLedgerEntry: () => {},
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'job2', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => false,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => false,
      terminalSurfaceAliveIn: () => false,
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      linear: {
        createComment: async () => {},
        getTeam: async () => ({ states: [] }),
        getIssue: async () => issue,
        updateIssue: async () => {},
        TEAM_KEY: 'BRO',
      },
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.doesNotMatch(res.stderr, /already looks dispatched/);
  if (answered) assert.match(res.stderr, /RUNJOB_WAS_CALLED/, res.stderr);
  else {
    assert.match(res.stderr, /REFUSING to dispatch BRO-3431: its last job \(job1\) ended BLOCKED/, res.stderr);
    assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/);
  }
});

for (const [label, body, expectDispatch] of [
  ['headless', 'Dispatched 9a9a9a9a to linear:BRO-3431-zz at 2026-09-15T21:07:44.458Z (headless)', true],
  ['cmux', 'Dispatched 9a9a9a9a to workspace:77 at 2026-09-15T21:07:44.458Z (cmux)', false],
]) test(`BRO-2583: a ${label} dispatch comment with an EMPTY ledger (other machine / lost ledger) ${expectDispatch ? 'dispatches' : 'still refuses'}`, () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const taskId = 'linear:BRO-3431';
    const issue = {
      id: 'issue-uuid-bro-3481', identifier: 'BRO-3431',
      title: 'Reopened after a finished headless dispatch',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-3431/reopened',
      priority: 2,
      // Reopened: back to a non-terminal state, same as the real incident.
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: ${JSON.stringify(body)}, createdAt: '2026-09-15T21:07:44.458Z' },
      ] },
    };
    const entries = [];
    // No --detach: that re-execs a real detached subprocess (see
    // dispatchArgvFor's own comment on why it's required for the true
    // watchdog dispatch) which ignores every injected dep below and hits the
    // real Linear API/ledger — exactly like the sibling "guard parity" test
    // above, --headless alone is enough to exercise the idempotency guard
    // in-process against the fixture.
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue,
      readLedgerEntries: () => entries,
      appendLedgerEntry: () => {},
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'job2', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => false,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => false,
      terminalSurfaceAliveIn: () => false,
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      linear: {
        createComment: async () => {},
        getTeam: async () => ({ states: [] }),
        getIssue: async () => issue,
        updateIssue: async () => {},
        TEAM_KEY: 'BRO',
      },
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  if (expectDispatch) {
    assert.match(res.stderr, /RUNJOB_WAS_CALLED/, `expected the dispatch to reach runJob. stderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stderr, /already looks dispatched/);
    assert.match(res.stderr, /HEADLESS dispatch comment/);
  } else {
    assert.match(res.stderr, /already looks dispatched/, `expected the cmux comment to still refuse. stderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/);
  }
});

// ── scripts/linear-next.js's own pure helpers ───────────────────────────────

test('ledgerTaskId: namespaces Linear dispatches distinctly from bare numeric Notion task ids', () => {
  assert.equal(ledgerTaskId('BRO-123'), 'linear:BRO-123');
  assert.notEqual(ledgerTaskId('123'), '123');
});

test('parseArgs: --id value, boolean flags, positional args', () => {
  const a = parseArgs(['--id', 'BRO-123', '--headless', '--model', 'opus', 'extra']);
  assert.equal(a.id, 'BRO-123');
  assert.equal(a.headless, true);
  assert.equal(a.model, 'opus');
  assert.deepEqual(a._, ['extra']);
});

test('parseArgs: a flag immediately followed by another flag is boolean, not a value-eater', () => {
  const a = parseArgs(['--dry-run', '--id', 'BRO-1']);
  assert.equal(a['dry-run'], true);
  assert.equal(a.id, 'BRO-1');
});

// ── guard-parity regression (ship-check P1) ─────────────────────────────────
//
// bsc-next.js's own --headless branch runs the findLiveWorkspaceForTask
// duplicate-tab check ON PURPOSE (see its comment at the top of the
// --headless block): bsc-runner's cross-dispatcher lease is keyed by taskId
// ONLY, so it only ever sees OTHER headless jobs — it has no visibility into
// a live cmux TAB already open on the same task. A prior version of
// linear-next.js's main() skipped this exact check for `routing.mode ===
// 'headless'`, which is the inverse of the reason the check exists.
//
// This drives main() end-to-end IN A REAL SUBPROCESS, not an in-process call
// with process.exit stubbed to throw: the guard's own `try { ... } catch (e)
// { console.error('...continuing...') }` wraps the process.exit(1) call, so a
// throwing stub is swallowed by that SAME catch (the since-removed bsc-next CI-red claim suite
// documents this exact unobservability for bsc-next.js's identical guard
// shape, which is why that suite uses structural source assertions instead).
// A real child process lets process.exit(1) actually terminate — genuine
// behavioral proof, not a structural stand-in.
test('guard parity: --headless dispatch is refused (real process exit) when a live cmux tab already matches the issue', () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-guard-parity', identifier: 'BRO-9001',
      title: 'Guard parity regression fixture issue',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9001/guard-parity-regression-fixture-issue',
      priority: 2,
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] }, comments: { nodes: [] },
    };
    // findLiveWorkspaceForTask/titleMatchesSubject matches on the launch
    // title (task.subject = "<identifier> <title>"), so the fixture
    // workspace's title is exactly that string — a real live-title match.
    const subject = issue.identifier + ' ' + issue.title;
    const liveWorkspace = { ref: 'workspace:77', title: subject };
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue,
      launchCmux: () => { throw new Error('launchCmux must not be called — refusal happens before any launch attempt'); },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [liveWorkspace],
      isDoneTitle: () => false,
      // workspace reads as LIVE — checkDeadDispatch must not self-heal it
      // into a 'dead' breadcrumb before the duplicate-tab check even runs.
      claudeAliveIn: () => true,
      terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      // task #1696's overlap check — no live Linear API call, no real
      // ~/.claude/tasks read, from a test subprocess.
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      // task #1898's fresh-dispatch claim runs before the overlap check /
      // duplicate-tab guard this test exercises — stub it so this subprocess
      // never touches the real data/audit/linear-dispatch-claims dir.
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      // BRO-278's work-branch collision check also runs before the
      // duplicate-tab guard this test exercises — stub it so this subprocess
      // never shells out to real git (fetch/branch/cherry) against this repo.
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1, `expected exit 1 (duplicate-tab refusal), got ${res.status}. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stderr, /a live workspace already matches/, 'must report the duplicate-tab refusal, not some other gate');
  assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/, 'runJob must NEVER be called once the duplicate-tab guard refuses — this is the regression the guard-parity fix closes');
});

// -- reportedOutcomeGuard wiring, BRO-2543 -----------------------------------
//
// This is a WIRING test on purpose, and it is the only kind that can catch
// this ticket's own bug class. A pure-predicate test of reportedOutcomeGuard
// passes identically whether linear-next.js calls it as
// `ld.reportedOutcomeGuard(issue, args)` or hides it behind
// `if (!args.force) { ... }` — and "the guard exists but can never fire" is
// literally BRO-2488's root cause (no query ever fetched `project`, so no
// predicate keyed on it could refuse anything). So: drive the real main()
// in a real subprocess with the real 02:15:05Z payload and the real
// --force, and assert nothing launches.
test('reportedOutcomeGuard wiring: --force does NOT dispatch an issue whose outstanding dispatch already reported in-review (BRO-2506 incident)', () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    // BRO-2506 exactly as it stood at 02:15:05Z: In Review, the 00:43
    // dispatch comment, the 01:31 session report. Comments newest-first,
    // the order Linear's API really returns them in.
    const issue = {
      id: 'issue-uuid-2506', identifier: 'BRO-9506',
      title: 'Reported-outcome guard regression fixture issue',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9506/reported-outcome-guard-regression-fixture-issue',
      priority: 2,
      state: { id: 'in-review-1', name: 'In Review', type: 'started' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: '**Session report (in-review)**\\n\\nFix landed on origin/main.', createdAt: '2026-08-31T01:31:24.775Z' },
        { body: 'Dispatched 0e0f245d to workspace:138 at 2026-08-31T00:43:00.598Z (cmux)', createdAt: '2026-08-31T00:43:00.704Z' },
      ] },
    };
    main(['--id', issue.identifier, '--model', 'opus', '--force'], {
      getIssue: async () => issue,
      launchCmux: () => { console.error('LAUNCHCMUX_WAS_CALLED'); return { ok: true, ref: 'workspace:36' }; },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => true,
      terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1, `expected exit 1 (reported-outcome refusal), got ${res.status}. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stderr, /ALREADY reported back/, 'must report the reported-outcome refusal, not some other gate');
  assert.match(res.stderr, /session report \(in-review\)/);
  // The regression that matters: --force must not reach a launch.
  assert.doesNotMatch(res.stderr, /LAUNCHCMUX_WAS_CALLED/, 'launchCmux must NEVER be called — this is BRO-2506 recurring');
  assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/, 'runJob must NEVER be called — this is BRO-2506 recurring');
});

// -- pausedHoldGuard wiring, BRO-6764 ---------------------------------------
// Same reason as the reportedOutcomeGuard wiring test above: a predicate test
// passes even if main() never calls the guard. BRO-6764 as it stood when the
// watchdog relaunched it: Paused (backlog type), paused report with a
// RECHECK-AFTER date still ahead. Without --force: refused, nothing launches.
for (const [label, extraArgs, expectRefusal] of [
  ['without --force refuses', [], true],
  ['with --force is waived', ['--force'], false],
]) test(`pausedHoldGuard wiring: a card paused on a future RECHECK-AFTER date ${label}`, () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const stamp = new Date(Date.now() + 2 * 86400e3).toISOString().slice(0, 10);
    const issue = {
      id: 'issue-uuid-6764', identifier: 'BRO-9764',
      title: 'Paused hold fixture issue',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9764/x',
      priority: 1,
      state: { id: 'paused-1', name: 'Paused', type: 'backlog' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: '**Session report (paused)**\\n\\nCutover landed. RECHECK-AFTER: ' + stamp + '.', createdAt: new Date(Date.now() - 30e3).toISOString() },
      ] },
    };
    main(['--id', issue.identifier, '--model', 'opus', ...${JSON.stringify(extraArgs)}], {
      getIssue: async () => issue,
      launchCmux: () => { console.error('LAUNCHCMUX_WAS_CALLED'); return { ok: true, ref: 'workspace:36' }; },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => true,
      terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  if (expectRefusal) {
    assert.equal(res.status, 1, `expected exit 1 (pause-history refusal), got ${res.status}. stderr:\n${res.stderr}`);
    assert.match(res.stderr, /held by its pause history \(recheck-pending\)/);
    assert.doesNotMatch(res.stderr, /LAUNCHCMUX_WAS_CALLED|RUNJOB_WAS_CALLED/);
  } else {
    assert.doesNotMatch(res.stderr, /held by its pause history/, `--force must waive the hold. stderr:\n${res.stderr}`);
  }
});

// -- strandedRepeatGuard, BRO-7116 -----------------------------------------
// Headless runs no longer move a card after the run, so the reclaim sweep's
// MAX_RECLAIMS park no longer bounds back-to-back runs that end with no
// report. Three such notes in a row (machine comments in between do not
// count) refuse the next dispatch; any worker or person comment resets it.
{
  const require = createRequire(import.meta.url);
  const ldx = require('../../scripts/lib/linear-dispatch.js');
  const at = (minsAgo) => new Date(Date.now() - minsAgo * 60e3).toISOString();
  const her = require('../../scripts/lib/headless-end-report.js');
  const note = (m) => ({ body: her.buildEndSummary({ ok: true, headlessOutcome: 'stopped-short', jobId: 'j' + m }), createdAt: at(m) });
  const mc = (body, m) => ({ body, createdAt: at(m) });
  const disp = (m) => ({ body: 'Dispatched abc123 to headless at x (headless)', createdAt: at(m) });
  for (const [label, nodes, expected] of [
    ['3 notes with Dispatched receipts between', [note(1), disp(2), note(3), disp(4), note(5), disp(6)], 3],
    ['2 notes', [note(1), disp(2), note(3)], 2],
    ['a person comment resets the count', [note(1), { body: 'try a narrower scope', createdAt: at(2) }, note(3), note(5)], 1],
    ['a worker report resets the count', [note(1), note(2), { body: '**Session report (blocked)**\nx', createdAt: at(3) }, note(4)], 2],
    ['no comments', [], 0],
    ['other machine notes between runs do not reset', [note(1), mc('<!-- digest-dispatch-freshness:ab12 -->\nbrief', 2), note(3), mc('RECLAIMED-ABANDONED: x', 4), mc('Claimed by https://claude.ai/code/s', 5), note(6), mc('LAND-STRANDED: land/x', 7), mc('[auto-fix-attempted:fail] x', 8)], 3],
    ['unsorted input, plain array, undated comment dropped', [note(6), { body: 'no date' }, note(1), note(3)], 3],
  ]) test(`strandedRepeatCount: ${label}`, () => {
    assert.equal(ldx.strandedRepeatCount({ comments: { nodes } }), expected);
  });
  test('strandedRepeatGuard: refuses at the limit, waived by --force', () => {
    const issue = { identifier: 'BRO-1', comments: { nodes: [note(1), note(2), note(3)] } };
    assert.match(ldx.strandedRepeatGuard(issue, {}), /3 headless runs in a row/);
    assert.equal(ldx.strandedRepeatGuard(issue, { force: true }), null);
    assert.equal(ldx.strandedRepeatGuard(issue, { 'dry-run': true }), null);
    assert.equal(ldx.strandedRepeatGuard(issue, { 'print-prompt': true }), null);
    // Queues skip it too, so the watchdog and cloud picker never pick a card main() refuses.
    const cwp = require('../../scripts/lib/cloud-worker-pick.js');
    assert.equal(cwp.historySkipReason({ priority: 1 }, issue.comments.nodes, Date.now()), 'stranded-repeatedly');
    assert.equal(cwp.historySkipReason({ priority: 1 }, [note(1), note(2)], Date.now()), null);
    assert.equal(ldx.strandedRepeatGuard({ identifier: 'BRO-1', comments: { nodes: [note(1), note(2)] } }, {}), null);
  });
  test('strandedRepeatGuard wiring: main() refuses before launching', () => {
    const script = `
      const { main } = require('./scripts/linear-next.js');
      const at = (m) => new Date(Date.now() - m * 60e3).toISOString();
      const n = (m) => ({ body: 'Headless worker ended without its own session report (stopped-short).\\nJob: j' + m + '\\n', createdAt: at(m) });
      const issue = {
        id: 'issue-uuid-7116', identifier: 'BRO-9716', title: 'Stranded fixture issue',
        description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
        url: 'https://linear.app/broadway-scorecard/issue/BRO-9716/x', priority: 1,
        state: { id: 'todo-1', name: 'Todo', type: 'unstarted' }, labels: { nodes: [] },
        comments: { nodes: [n(1), n(70), n(140)] },
      };
      main(['--id', issue.identifier, '--model', 'opus'], {
        getIssue: async () => issue,
        launchCmux: () => { console.error('LAUNCHCMUX_WAS_CALLED'); return { ok: true, ref: 'workspace:36' }; },
        runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
        cmuxAvailable: () => true, listWorkspaces: () => [], isDoneTitle: () => false,
        claudeAliveIn: () => true, terminalSurfaceAliveIn: () => true,
        readLedgerEntries: () => [], appendLedgerEntry: () => {},
        listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [],
        acquireDispatchClaim: () => true, releaseDispatchClaim: () => {}, listWorkBranchStatuses: () => [],
      });
    `;
    const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}. stderr:\n${res.stderr}`);
    assert.match(res.stderr, /3 headless runs in a row/);
    assert.doesNotMatch(res.stderr, /LAUNCHCMUX_WAS_CALLED|RUNJOB_WAS_CALLED/);
  });
}

// -- BRO-2648: contradicted dead rows in the LIVE dead-dispatch gate -------
// Two cmux deaths reach DEAD_ATTEMPT_LIMIT. When the second buried worker
// later posted its own (blocked) session report, that death is disproven and
// must not count — the dispatch proceeds. Without the report it still
// refuses. A stray `--contradictedDeadKeys` CLI token is now refused as an
// unknown flag (BRO-8506), and the computed Set is still spread LAST.
for (const [label, withReport, expectDispatch] of [
  ['with the buried worker\'s later report', true, true],
  ['without any report', false, false],
]) test(`BRO-2648: dead-dispatch cap ${label} ${expectDispatch ? 'dispatches' : 'still refuses'}`, () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const { buildOutcomeCommentBody } = require('./scripts/lib/linear-session-reporting.js');
    const taskId = 'linear:BRO-9648';
    const issue = {
      id: 'issue-uuid-2648', identifier: 'BRO-9648',
      title: 'Contradicted dead row fixture issue',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9648/x',
      priority: 2,
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] },
      comments: { nodes: ${withReport ? "[{ body: buildOutcomeCommentBody({ status: 'blocked', summary: 'needs a secret' }), createdAt: '2026-09-01T02:45:00.000Z' }]" : '[]'} },
    };
    const entries = [
      { event: 'launch', taskId, workspaceRef: 'workspace:1', ts: '2026-09-01T00:00:00.000Z' },
      { event: 'dead', taskId, workspaceRef: 'workspace:1', ts: '2026-09-01T00:30:00.000Z' },
      { event: 'launch', taskId, workspaceRef: 'workspace:2', ts: '2026-09-01T02:00:00.000Z' },
      { event: 'dead', taskId, workspaceRef: 'workspace:2', ts: '2026-09-01T02:30:00.000Z' },
    ];
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue,
      readLedgerEntries: () => entries,
      appendLedgerEntry: () => {},
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'job2', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => false,
      terminalSurfaceAliveIn: () => false,
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      linear: { createComment: async () => {}, getTeam: async () => ({ states: [] }), getIssue: async () => issue, updateIssue: async () => {}, TEAM_KEY: 'BRO' },
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  if (expectDispatch) {
    assert.match(res.stderr, /contradicted by a later session report/, `stderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stderr, /has died \dx/);
    assert.match(res.stderr, /RUNJOB_WAS_CALLED/, `stderr:\n${res.stderr}`);
  } else {
    assert.match(res.stderr, /has died 2x/, `stderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/);
  }
});

// -- BRO-6092: a headless job that ends without a worker report gets the fallback note -------------
for (const [label, runRes] of [
  ['failed (killed at the time limit)', "{ ok: false, stage: 'timeout', jobId: 'job6092', logFile: null, errorDetail: 'killed' }"],
  ['stopped short', "{ ok: true, jobId: 'job6092', logFile: null, headlessOutcome: 'stopped-short', endReason: 'no status line' }"],
]) test(`BRO-6092: ${label} headless job posts the end-of-job note on the card`, () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-6092', identifier: 'BRO-9692', title: 'End report wiring fixture',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9692/x', priority: 2,
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' }, labels: { nodes: [] }, comments: { nodes: [] },
    };
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue, readLedgerEntries: () => [], appendLedgerEntry: () => {},
      runJobFn: async () => (${runRes}),
      cmuxAvailable: () => true, listWorkspaces: () => [], isDoneTitle: () => false,
      claudeAliveIn: () => false, terminalSurfaceAliveIn: () => false,
      listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true, releaseDispatchClaim: () => {}, listWorkBranchStatuses: () => [],
      linear: { createComment: async (id, body) => { console.error('COMMENT>>' + body.split('\\n')[0]); }, getTeam: async () => ({ states: [] }), getIssue: async () => issue, updateIssue: async () => {}, TEAM_KEY: 'BRO' },
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.match(res.stderr, /COMMENT>>Headless worker ended without its own session report/, `stderr:\n${res.stderr}`);
});

// -- --allow-automation-parked wiring, BRO-3060 ------------------------------
//
// scripts/linear-drain-parked.js/digest-autofix.js/autofix-canary.js each
// dispatch issues THEY themselves parked (via fileCard's --park), and were
// passing --allow-autofix-filed to waive linear-dispatch.js's
// autofixFiledIssueGuard — but PARKED_SENTINEL is a SECOND, independent
// blocker on the exact same description, and nothing waived it. Every real
// dispatch these three pipelines ever attempted was refused inside the
// detached child, silently (the caller journals "attempted" regardless of
// outcome) — discovered live 2026-09-08 running scripts/linear-drain-
// parked.js for real: all 3 candidates were refused. Fixture description is
// the real BRO-327 shape (owner-alert-router's park reason, verbatim).
test('--allow-automation-parked wiring: a no-flag headless dispatch of an automation-parked issue is refused, real subprocess', () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-automation-parked', identifier: 'BRO-9327',
      title: 'Automation-parked regression fixture issue',
      description: 'PARKED: Auto-filed by owner-alert-router (condition: fixture); parked for triage. The Linear-side drain will dispatch machine-verifiable parked issues.\\n\\n## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9327/automation-parked-regression-fixture-issue',
      priority: 2,
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] }, comments: { nodes: [] },
    };
    main(['--id', issue.identifier, '--headless'], {
      getIssue: async () => issue,
      launchCmux: () => { throw new Error('launchCmux must not be called for a headless dispatch'); },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => true,
      terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1, `expected exit 1 (PARKED_SENTINEL refusal), got ${res.status}. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stderr, /PARKED_SENTINEL/, 'must report the parked-sentinel refusal');
  assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/, 'runJob must NEVER be called once PARKED_SENTINEL refuses');
});

test('--allow-automation-parked wiring: the SAME issue dispatches once the flag is passed (real subprocess)', () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-automation-parked-2', identifier: 'BRO-9328',
      title: 'Automation-parked regression fixture issue',
      description: 'PARKED: Auto-filed by owner-alert-router (condition: fixture); parked for triage. The Linear-side drain will dispatch machine-verifiable parked issues.\\n\\n## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9328/automation-parked-regression-fixture-issue',
      priority: 2,
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] }, comments: { nodes: [] },
    };
    main(['--id', issue.identifier, '--headless', '--allow-automation-parked'], {
      getIssue: async () => issue,
      launchCmux: () => { throw new Error('launchCmux must not be called for a headless dispatch'); },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => true,
      terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      linear: {
        createComment: async () => {},
        getTeam: async () => ({ states: [] }),
        getIssue: async () => null,
        updateIssue: async () => {},
        TEAM_KEY: 'BRO',
      },
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.match(res.stderr, /RUNJOB_WAS_CALLED/, `--allow-automation-parked must let the dispatch reach runJob. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.doesNotMatch(res.stderr, /PARKED_SENTINEL/, 'the sentinel must not still be refusing once the flag is passed');
});

// Ship-check finding (Claude + Codex adversarial review, BRO-3060): the flag
// must NOT be a blind trust — passing it on a GENUINELY owner-parked issue
// (no automation marker in the description) must still refuse, or an
// operator (or a future careless caller) could use --allow-automation-parked
// as a generic unpark, exactly the mass-unpark the sentinel exists to
// prevent. This is the regression test for that re-verification.
test('--allow-automation-parked wiring: does NOT dispatch a genuinely owner-parked issue even with the flag (real subprocess)', () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-owner-parked', identifier: 'BRO-9329',
      title: 'Genuinely owner-parked regression fixture issue',
      description: 'PARKED: card owns this file and is In Progress in a live parallel session\\n\\n## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9329/owner-parked-regression-fixture-issue',
      priority: 2,
      state: { id: 'todo-1', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [] }, comments: { nodes: [] },
    };
    main(['--id', issue.identifier, '--headless', '--allow-automation-parked'], {
      getIssue: async () => issue,
      launchCmux: () => { throw new Error('launchCmux must not be called for a headless dispatch'); },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [],
      isDoneTitle: () => false,
      claudeAliveIn: () => true,
      terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1, `expected exit 1 (PARKED_SENTINEL still refuses a real owner park), got ${res.status}. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stderr, /PARKED_SENTINEL/, 'must still report the parked-sentinel refusal for a genuine owner park');
  assert.doesNotMatch(res.stderr, /RUNJOB_WAS_CALLED/, '--allow-automation-parked must NOT act as a generic unpark for a genuinely owner-parked issue');
});

test('reportedOutcomeGuard wiring: it refuses BEFORE startedStateGuard, so the message never says "re-run with --force"', () => {
  // Ordering matters for behaviour, not just prose: startedStateGuard's own
  // remedy line is "Re-run with --force if you know this is a stalled issue
  // that needs re-dispatch" — which, on THIS issue, is the exact instruction
  // that wasted a dispatch. On a no-flag run both guards match, so whichever
  // runs first owns the operator's next action.
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-2506b', identifier: 'BRO-9507',
      title: 'Reported-outcome ordering fixture issue',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9507/reported-outcome-ordering-fixture-issue',
      priority: 2,
      state: { id: 'in-review-1', name: 'In Review', type: 'started' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: '**Session report (done)**\\n\\nAll finished.', createdAt: '2026-08-31T01:31:24.775Z' },
        { body: 'Dispatched 0e0f245d to workspace:138 at 2026-08-31T00:43:00.598Z (cmux)', createdAt: '2026-08-31T00:43:00.704Z' },
      ] },
    };
    main(['--id', issue.identifier], {
      getIssue: async () => issue,
      launchCmux: () => { console.error('LAUNCHCMUX_WAS_CALLED'); return { ok: true, ref: 'workspace:36' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [], isDoneTitle: () => false,
      claudeAliveIn: () => true, terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [], appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true, releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}. stderr:\n${res.stderr}`);
  assert.match(res.stderr, /ALREADY reported back/, 'reportedOutcomeGuard must win the race with startedStateGuard');
  assert.doesNotMatch(res.stderr, /is already in a started state/, 'startedStateGuard must not be the message the operator reads here');
});

test('reportedOutcomeGuard wiring: --allow-reported-work "<reason>" lets a genuine re-dispatch through', () => {
  // The escape hatch has to actually work end-to-end, or an operator facing a
  // truly-stalled issue is wedged. Proven by reaching a LATER gate (the
  // kill switch) rather than this one.
  //
  // Both flags, because these are two independent guards: --force clears
  // startedStateGuard ("something has hands on this"), --allow-reported-work
  // clears this one ("...and it already reported back"). This pair IS the
  // documented recovery command, and the refusal text names it verbatim —
  // asserted below so the message can never drift out of sync with what
  // actually works.
  const script = `
    process.env.LINEAR_NEXT_DISABLED = '1';
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-2506c', identifier: 'BRO-9508',
      title: 'Reported-outcome bypass fixture issue',
      description: '## Acceptance criteria\\n\`node --test tests/unit/some-fixture.test.mjs\`',
      url: 'https://linear.app/broadway-scorecard/issue/BRO-9508/reported-outcome-bypass-fixture-issue',
      priority: 2,
      state: { id: 'in-review-1', name: 'In Review', type: 'started' },
      labels: { nodes: [] },
      comments: { nodes: [
        { body: '**Session report (in-review)**\\n\\nClaimed done but never landed.', createdAt: '2026-08-31T01:31:24.775Z' },
        { body: 'Dispatched 0e0f245d to workspace:138 at 2026-08-31T00:43:00.598Z (cmux)', createdAt: '2026-08-31T00:43:00.704Z' },
      ] },
    };
    main(['--id', issue.identifier, '--force', '--allow-reported-work', 'checked main, the commit is not there'], {
      getIssue: async () => issue,
      launchCmux: () => { console.error('LAUNCHCMUX_WAS_CALLED'); return { ok: true, ref: 'workspace:36' }; },
      cmuxAvailable: () => true,
      listWorkspaces: () => [], isDoneTitle: () => false,
      claudeAliveIn: () => true, terminalSurfaceAliveIn: () => true,
      readLedgerEntries: () => [], appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true, releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
    });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
  assert.doesNotMatch(res.stderr, /ALREADY reported back/, 'a reasoned bypass must clear reportedOutcomeGuard');
  assert.match(res.stderr, /LINEAR_NEXT_DISABLED/, 'should reach the later kill-switch gate, proving it got past this guard');
});

test('parseArgs: --flag=value form is honoured, and --force=0/false/"" cannot bypass anything (BRO-2576)', () => {
  // BRO-2543 first "fixed" the `--k=v` form in passing and the pre-ship
  // adversarial review caught that it made things WORSE: naively splitting on
  // `=` turns `--force=0` into the truthy string "0", so a flag an operator
  // wrote expressly to DISABLE forcing would instead bypass every guard
  // --force gates. Reverted there. BRO-2576 fixes it properly by deciding the
  // `=0`/`=false`/`=` "off" semantics up front (coerceFlagValue) before ever
  // splitting on `=`, so `--model=opus` works AND `--force=0` stays inert.
  const a = parseArgs(['--force=0']);
  assert.equal(a.force, false, '--force=0 must coerce to false, not the truthy string "0"');
  assert.equal(a['force=0'], undefined);

  const a2 = parseArgs(['--force=false']);
  assert.equal(a2.force, false);

  const a3 = parseArgs(['--force=']);
  assert.equal(a3.force, false, 'a bare trailing = is also "off", not the truthy empty string');

  // Every guard in linear-next.js reads args.force via truthiness
  // (`!args.force`, `args.force || ...`), so `false` behaves exactly like
  // "flag never passed" — no guard needs to know about the `=` form.
  assert.ok(!a.force && !a2.force && !a3.force);

  // The space form still works, unchanged.
  const b = parseArgs(['--id', 'BRO-1', '--force', '--allow-reported-work', 'checked main, not there']);
  assert.equal(b.id, 'BRO-1');
  assert.equal(b.force, true);
  assert.equal(b['allow-reported-work'], 'checked main, not there');

  // And the `=` form now genuinely carries a value-flag's payload.
  const c = parseArgs(['--allow-reported-work=some reason here', '--id=BRO-1', '--model=opus']);
  assert.equal(c['allow-reported-work'], 'some reason here');
  assert.equal(c.id, 'BRO-1');
  assert.equal(c.model, 'opus');

  // Only the first `=` splits the key from the value.
  assert.equal(parseArgs(['--note=a=b']).note, 'a=b');

  // Case-insensitive: an operator typing --force=FALSE means the same thing
  // as --force=false. A pre-ship review of this exact commit caught that
  // matching only the lowercase literal would leave --force=FALSE (or
  // =False, =0 has no case) as the truthy string "FALSE" — reopening the
  // BRO-2543 hazard under different casing.
  assert.equal(parseArgs(['--force=FALSE']).force, false);
  assert.equal(parseArgs(['--force=False']).force, false);
});

// ── mirror-staleness dispatch claim, task #1898 (parity with bsc-next.js's
// task #1896 claim wiring tests, scripts/bsc-next.test.mjs:1400-1478) ───────
//
// A non-terminal issue with LINEAR_NEXT_DISABLED unset reaches the claim
// (placed after the terminal-state guard + kill switch, before the overlap
// check — see linear-next.js's claim block comment for why).
function makeClaimTestIssue() {
  return {
    id: 'issue-uuid-1898', identifier: 'BRO-1898', title: 'Some claimable issue',
    description: '## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-1898/some-claimable-issue',
    priority: 2,
    state: { id: 'state-1', name: 'Todo', type: 'unstarted' },
    labels: { nodes: [] }, comments: { nodes: [] },
  };
}

test('main(): a held dispatch claim refuses BEFORE the overlap check ever runs', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(String(msg));
  try {
    await assert.rejects(() => main(['--id', 'BRO-1898'], {
      getIssue: async () => makeClaimTestIssue(),
      acquireDispatchClaim: () => false, // "another attempt already holds it"
      releaseDispatchClaim: () => {},
      listOpenIssuesWithDescriptions: async () => { throw new Error('overlap check must never run once the claim guard refuses'); },
      loadNotionMirrorTasks: () => { throw new Error('overlap check must never run once the claim guard refuses'); },
      launchCmux: () => { throw new Error('launchCmux must never be called once the claim guard refuses'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called once the claim guard refuses'); },
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.ok(errors.some(e => /REFUSING to dispatch #BRO-1898/.test(e) && /mirror-staleness race/.test(e)),
    `expected a mirror-staleness claim refusal keyed on the bare identifier, got: ${errors.join(' | ')}`);
});

test('main(): --force bypasses the dispatch claim entirely (acquireDispatchClaim never even called)', async () => {
  const origError = console.error;
  console.error = () => {};
  let claimCalled = false;
  let launched = false;
  try {
    await main(['--id', 'BRO-1898', '--force', '--tab'], {
      getIssue: async () => makeClaimTestIssue(),
      acquireDispatchClaim: () => { claimCalled = true; return false; },
      releaseDispatchClaim: () => {},
      launchCmux: () => { launched = true; return { ok: true, ref: 'workspace:1', adoptedLate: false }; },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      ...noopLinearDeps(),
    });
  } finally {
    console.error = origError;
  }
  assert.equal(claimCalled, false, '--force must skip claim acquisition entirely, matching every sibling guard\'s carve-out');
  assert.equal(launched, true);
});

test('main(): --dry-run bypasses the dispatch claim entirely (no side-effecting claim I/O during a preview)', async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (msg) => logs.push(String(msg));
  let claimCalled = false;
  try {
    await main(['--id', 'BRO-1898', '--dry-run'], {
      getIssue: async () => makeClaimTestIssue(),
      acquireDispatchClaim: () => { claimCalled = true; return true; },
      releaseDispatchClaim: () => {},
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must never be called on a --dry-run preview'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    });
  } finally {
    console.log = origLog;
  }
  assert.equal(claimCalled, false, '--dry-run must never acquire a real claim');
  assert.ok(logs.some(l => /would launch/.test(l)));
});

// ── terminal-state dispatch guard, end-to-end (task #1517) ─────────────────
//
// Drives main() in-process (no live process.exit path is hit before the
// guard fires — it's the very first check after "issue not found", ahead of
// dry-run/kill-switch/verify-gate/idempotency), so a stubbed getIssue is
// enough; no subprocess needed here (unlike the guard-parity test above,
// which exercises a later guard whose own try/catch would swallow a thrown
// process.exit stub).

function makeTerminalIssue(stateType, stateName) {
  return {
    id: 'issue-uuid-1517', identifier: 'BRO-1517', title: 'Some terminal issue',
    description: '## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-1517/some-terminal-issue',
    priority: 2,
    state: { id: 'state-1', name: stateName, type: stateType },
    labels: { nodes: [] }, comments: { nodes: [] },
  };
}

test('main(): refuses to dispatch a completed issue', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    await assert.rejects(() => main(['--id', 'BRO-1517'], {
      getIssue: async () => makeTerminalIssue('completed', 'Done'),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called for a terminal issue'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.match(errors.join('\n'), /already in a terminal state \("Done"\)/);
});

test('main(): refuses to dispatch a canceled issue', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(() => main(['--id', 'BRO-1517'], {
      getIssue: async () => makeTerminalIssue('canceled', 'Canceled'),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called for a terminal issue'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
});

test('main(): --force overrides the terminal-state refusal and proceeds to launch', async () => {
  const origError = console.error;
  console.error = () => {};
  let launched = false;
  try {
    await main(['--id', 'BRO-1517', '--force', '--tab'], {
      getIssue: async () => makeTerminalIssue('completed', 'Done'),
      launchCmux: () => { launched = true; return { ok: true, ref: 'workspace:1', adoptedLate: false }; },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      ...noopLinearDeps(),
    });
  } finally {
    console.error = origError;
  }
  assert.equal(launched, true);
});

test('main(): a non-terminal issue is unaffected by the guard (dry-run reaches the seed print)', async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (msg) => logs.push(msg);
  try {
    await main(['--id', 'BRO-1517', '--dry-run'], {
      getIssue: async () => makeTerminalIssue('unstarted', 'Todo'),
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    });
  } finally {
    console.log = origLog;
  }
  assert.match(logs.join('\n'), /would launch/);
});

// ── marketing-project dispatch guard, end-to-end (BRO-2488) ────────────────
// BRO-128 (Linear project "Marketing/distribution") dispatched cleanly
// through this exact main() with no refusal, because issue.project was never
// fetched. These drive main() the same way the terminal-state tests above
// do, proving the wired-in guard actually blocks a live --id dispatch.
function makeMarketingIssue(projectName = 'Marketing/distribution') {
  return {
    id: 'issue-uuid-2488', identifier: 'BRO-2488', title: 'Some marketing issue',
    description: '## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-2488/some-marketing-issue',
    priority: 2,
    state: { id: 'state-1', name: 'Backlog', type: 'backlog' },
    project: { id: 'proj-1', name: projectName },
    labels: { nodes: [] }, comments: { nodes: [] },
  };
}

test('main(): refuses to dispatch a Marketing/distribution-project issue (BRO-2488)', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    await assert.rejects(() => main(['--id', 'BRO-2488'], {
      getIssue: async () => makeMarketingIssue(),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called for a Marketing-project issue'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.match(errors.join('\n'), /Marketing\/distribution/);
});

test('main(): --force ALONE no longer overrides the marketing-project refusal (BRO-2584)', async () => {
  const origExit = process.exit;
  const origError = console.error;
  const errors = [];
  let exitCode = null;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  console.error = (msg) => errors.push(String(msg));
  try {
    await assert.rejects(() => main(['--id', 'BRO-2488', '--force', '--tab'], {
      getIssue: async () => makeMarketingIssue(),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must not be called'); },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      ...noopLinearDeps(),
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.match(errors.join('\n'), /--force does NOT clear this/);
});

test('main(): --allow-marketing "<reason>" overrides the marketing-project refusal, journals it, and proceeds to launch (BRO-2584)', async () => {
  const origError = console.error;
  console.error = () => {};
  let launched = false;
  let journaled;
  try {
    await main(['--id', 'BRO-2488', '--force', '--tab', '--allow-marketing', 'owner approved this card 2026-10-13'], {
      getIssue: async () => makeMarketingIssue(),
      launchCmux: () => { launched = true; return { ok: true, ref: 'workspace:1', adoptedLate: false }; },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: (e) => { if (e.event === 'launch') journaled = e.allowMarketing; },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      ...noopLinearDeps(),
    });
  } finally {
    console.error = origError;
  }
  assert.equal(launched, true);
  assert.equal(journaled, 'owner approved this card 2026-10-13');
});

test('main(): a non-Marketing-project issue is unaffected by the guard (dry-run reaches the seed print)', async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (msg) => logs.push(msg);
  try {
    await main(['--id', 'BRO-2488', '--dry-run'], {
      getIssue: async () => makeMarketingIssue('Infrastructure'),
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    });
  } finally {
    console.log = origLog;
  }
  assert.match(logs.join('\n'), /would launch/);
});

// ── auto-filed-pipeline dispatch guard, end-to-end (BRO-2499) ──────────────
// The other half of the SAME documented funnel line BRO-2488 closed
// ("Backlog/Todo, not `· Marketing`, not BSC Daily/CANARY"). BRO-2488's own
// root cause was a guard that COULD NEVER FIRE (issue.project was never
// fetched), so a pure-predicate test would not have caught it — these drive
// the real main() to prove the guard is actually wired into the --id path,
// and that the pipeline's opt-in flag really lets its own dispatch through.
function makeAutofixFiledIssue(title = 'BSC Daily: Cron failed: data-health-check') {
  return {
    id: 'issue-uuid-2499', identifier: 'BRO-9499', title,
    description: 'PARKED: Auto-filed by digest-autofix; runAutofix dispatches via linear-next separately in the same pass.\n\n## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-2499/bsc-daily-cron-failed',
    priority: 2,
    state: { id: 'state-1', name: 'Backlog', type: 'backlog' },
    project: { id: 'proj-2', name: 'Infrastructure' },
    labels: { nodes: [] }, comments: { nodes: [] },
  };
}

test('main(): refuses to dispatch a "BSC Daily:"-titled auto-filed issue (BRO-2499)', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    await assert.rejects(() => main(['--id', 'BRO-9499'], {
      getIssue: async () => makeAutofixFiledIssue(),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called for an auto-filed issue'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.match(errors.join('\n'), /digest-autofix/);
});

test('main(): the daily CANARY card is refused the same way (BRO-2499)', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(() => main(['--id', 'BRO-9499'], {
      getIssue: async () => makeAutofixFiledIssue('CANARY: touch data/audit/canary-2026-08-26.marker'),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
});

// The load-bearing half: digest-autofix.js and autofix-canary.js dispatch
// their own issues through this exact CLI. If this case fails, the daily
// autofix drain and the daily end-to-end canary have both stopped dispatching
// — a failure that would otherwise only surface ~24h later in the canary row.
test('main(): --allow-autofix-filed lets the owning pipeline dispatch its own issue (BRO-2499)', async () => {
  const origError = console.error;
  console.error = () => {};
  let launched = false;
  try {
    await main(['--id', 'BRO-9499', '--allow-autofix-filed', '--tab'], {
      getIssue: async () => makeAutofixFiledIssue(),
      launchCmux: () => { launched = true; return { ok: true, ref: 'workspace:1', adoptedLate: false }; },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      // Unlike the --force cases above, this path does NOT bypass the
      // fresh-dispatch claim or the work-branch collision check — stub both
      // so this subprocess never writes a real claim into
      // data/audit/linear-dispatch-claims (a leftover claim makes the NEXT
      // run of this file take the refusal path and call the real
      // process.exit) and never shells out to git. Same convention as the
      // task #1898 claim tests above.
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      ...noopLinearDeps(),
    });
  } finally {
    console.error = origError;
  }
  assert.equal(launched, true);
});

test('BRO-3973: headless dispatch probes and comments before launching with current evidence', async () => {
  const cap = captureConsole();
  const events = [];
  const description = 'PARKED: Auto-filed by digest-autofix\n\n## Problem\nCannot measure from the local ledger.\n\n## Acceptance criteria\n`node scripts/check-health-row-absent.js --row-b64 UHVzaC1yZXRyeSBkZWFkbWFu`';
  let prompt;
  let comment;
  try {
    await main(['--id', 'BRO-9499', '--force', '--allow-autofix-filed', '--allow-automation-parked'], headlessDefaultDeps({
      getIssue: async () => ({ ...makeAutofixFiledIssue('BSC Daily: Push-retry deadman'), description }),
      appendLedgerEntry: () => {},
      probeHealthRow: async name => {
        events.push('probe');
        assert.equal(name, 'Push-retry deadman');
        return { verdict: 'present', matched: { status: 'warn', message: '222 genuine failures across 30 workflows.' } };
      },
      linear: {
        ...noopLinearDeps().linear,
        createComment: async (id, body) => {
          if (body.includes('Dispatch-time health evidence')) { events.push('comment'); comment = body; }
        },
      },
      runJobFn: async options => {
        events.push('launch');
        prompt = options.prompt;
        return { ok: true, jobId: 'bro3973-fixture', headlessOutcome: 'done' };
      },
    }));
  } finally { cap.restore(); }
  assert.deepEqual(events, ['probe', 'comment', 'launch']);
  assert.ok(prompt.includes(comment), 'the worker must receive the exact evidence posted to Linear');
  assert.ok(prompt.includes(description), 'the original description and acceptance command are retained');
});

test('BRO-3973: preview does not probe health or comment on a parked digest card', async () => {
  const cap = captureConsole();
  try {
    await main(['--id', 'BRO-9499', '--dry-run'], {
      getIssue: async () => makeAutofixFiledIssue(),
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      probeHealthRow: () => assert.fail('preview must not probe'),
      linear: { createComment: () => assert.fail('preview must not comment') },
    });
  } finally { cap.restore(); }
  assert.ok(cap.out.some(line => line.includes('would launch')));
});

test('main(): an ordinary backlog issue is unaffected by the auto-filed guard (BRO-2499)', async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (msg) => logs.push(msg);
  try {
    await main(['--id', 'BRO-9499', '--dry-run'], {
      getIssue: async () => ({ ...makeAutofixFiledIssue('Fix the score badge width'), description: '## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`' }),
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    });
  } finally {
    console.log = origLog;
  }
  assert.match(logs.join('\n'), /would launch/);
});

// ── started-state dispatch guard, end-to-end (BRO-2518) ────────────────────
// The third clause of the same documented funnel line BRO-2488/BRO-2499
// closed ("Backlog/Todo, not `· Marketing`, not BSC Daily/CANARY").
// checkTerminalStateGuard only ever refused TERMINAL types; nothing refused
// a STARTED one (In Progress / In Review) — these drive the real main() to
// prove the guard is actually wired into the --id path, the same way the
// BRO-2488/BRO-2499 tests above proved theirs.
function makeStartedIssue(stateName = 'In Progress') {
  return {
    id: 'issue-uuid-2518', identifier: 'BRO-2518', title: 'Some in-flight issue',
    description: '## Acceptance criteria\n`node --test tests/unit/some-fixture.test.mjs`',
    url: 'https://linear.app/broadway-scorecard/issue/BRO-2518/some-in-flight-issue',
    priority: 2,
    state: { id: 'state-1', name: stateName, type: 'started' },
    labels: { nodes: [] }, comments: { nodes: [] },
  };
}

test('main(): refuses to dispatch an In Progress issue (BRO-2518)', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    await assert.rejects(() => main(['--id', 'BRO-2518'], {
      getIssue: async () => makeStartedIssue('In Progress'),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called for a started issue'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.match(errors.join('\n'), /already in a started state \("In Progress"\)/);
});

test('main(): refuses to dispatch an In Review issue too (BRO-2518)', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(() => main(['--id', 'BRO-2518'], {
      getIssue: async () => makeStartedIssue('In Review'),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
});

test('main(): --force overrides the started-state refusal and proceeds to launch (BRO-2518)', async () => {
  const origError = console.error;
  console.error = () => {};
  let launched = false;
  try {
    await main(['--id', 'BRO-2518', '--force', '--tab'], {
      getIssue: async () => makeStartedIssue('In Progress'),
      launchCmux: () => { launched = true; return { ok: true, ref: 'workspace:1', adoptedLate: false }; },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      ...noopLinearDeps(),
    });
  } finally {
    console.error = origError;
  }
  assert.equal(launched, true);
});

test('main(): a non-started (Backlog) issue is unaffected by the guard (dry-run reaches the seed print) (BRO-2518)', async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (msg) => logs.push(msg);
  try {
    await main(['--id', 'BRO-2518', '--dry-run'], {
      getIssue: async () => ({ ...makeStartedIssue(), state: { id: 'state-1', name: 'Backlog', type: 'backlog' } }),
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    });
  } finally {
    console.log = origLog;
  }
  assert.match(logs.join('\n'), /would launch/);
});

// The load-bearing half of the acceptance criteria: the three machine
// dispatch paths (digest-autofix.js, autofix-canary.js,
// linear-drain-parked.js) must still dispatch their common case — a
// freshly-filed (backlog-type) or explicitly backlog/unstarted-filtered
// issue (see startedStateGuard's header in linear-dispatch.js) — this proves
// the auto-filed-pipeline path (BRO-2499's own load-bearing test above)
// still launches now that the started-state guard sits right next to it in
// the chain.
test('main(): --allow-autofix-filed still dispatches a freshly-filed (backlog) auto-filed issue with the started-state guard in place (BRO-2518 regression)', async () => {
  const origError = console.error;
  console.error = () => {};
  let launched = false;
  try {
    await main(['--id', 'BRO-9499', '--allow-autofix-filed', '--tab'], {
      getIssue: async () => makeAutofixFiledIssue(),
      launchCmux: () => { launched = true; return { ok: true, ref: 'workspace:1', adoptedLate: false }; },
      cmuxAvailable: () => false,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true,
      releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      ...noopLinearDeps(),
    });
  } finally {
    console.error = origError;
  }
  assert.equal(launched, true);
});

// Test gap closed (independent code-review finding on BRO-2518): the common
// case above is NOT the only one. digest-autofix.js's fileCard() dedups by
// exact-title match against LIVE Linear state — a reattach hit can land on
// an issue a PRIOR dispatch already moved to a started state (cross-host, or
// a stalled prior attempt), and runAutofix's dispatch-loop skip-list
// ('in-progress'/'card-failed'/'acknowledged'/'decision') does not include
// the 'card-filed' state a reattached row carries, so it reaches
// dispatchDetached the same as a freshly-filed row. Refusing here is the
// CORRECT outcome (this guard closing exactly that class of stray
// double-dispatch onto still-active work) — proving it explicitly, rather
// than assuming it, since a --allow-autofix-filed issue is exactly the
// population where a silent regression (dispatching a duplicate onto active
// work) would have been easy to miss.
test('main(): --allow-autofix-filed does NOT bypass the started-state guard — a reattached auto-filed issue already In Progress is still refused (BRO-2518)', async () => {
  let exitCode = null;
  const origExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    await assert.rejects(() => main(['--id', 'BRO-9499', '--allow-autofix-filed', '--tab'], {
      getIssue: async () => ({ ...makeAutofixFiledIssue(), state: { id: 'state-1', name: 'In Progress', type: 'started' } }),
      launchCmux: () => { throw new Error('launchCmux must not be called'); },
      runJobFn: async () => { throw new Error('runJob must never be called — the guard under test refused, and headless is the default lane now (BRO-3652)'); },
      appendLedgerEntry: () => { throw new Error('appendLedgerEntry must not be called for a started issue'); },
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    }), /EXIT/);
  } finally {
    process.exit = origExit;
    console.error = origError;
  }
  assert.equal(exitCode, 1);
  assert.match(errors.join('\n'), /already in a started state \("In Progress"\)/);
});

// bsc-next.js's own completedLaunchGuard (the Notion-mirror counterpart)
// self-exempts --dry-run/--print-prompt, and this file's own header/USAGE
// both document "--list/--dry-run still work" even under the kill switch —
// --dry-run on a TERMINAL issue must stay a side-effect-free preview, not a
// refusal, for the exact same reason.
test('main(): --dry-run on a completed issue still previews (terminal-state guard does not block previews)', async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (msg) => logs.push(msg);
  try {
    await main(['--id', 'BRO-1517', '--dry-run'], {
      getIssue: async () => makeTerminalIssue('completed', 'Done'),
      appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [],
      loadNotionMirrorTasks: () => [],
    });
  } finally {
    console.log = origLog;
  }
  assert.match(logs.join('\n'), /would launch/);
});

// Regression (2026-08-12): getTeam() returns states as a GraphQL connection
// ({nodes:[...]}), and pickStateForMode crashed on it (.find is not a
// function) — linear-brain.js create was broken on every invocation since
// it shipped. Normalization must accept both shapes.
test('pickStateForMode accepts both bare-array and {nodes} connection shapes', async () => {
  const { pickStateForMode } = await import('../../scripts/lib/linear-issue-create.js').then(m => m.default || m);
  const states = [ { id: 's1', name: 'Backlog', type: 'backlog' }, { id: 's2', name: 'Todo', type: 'unstarted' } ];
  assert.equal(pickStateForMode(states, 'dispatch').id, 's2');
  assert.equal(pickStateForMode({ nodes: states }, 'dispatch').id, 's2');
  assert.equal(pickStateForMode({ nodes: states }, 'park').id, 's1');
});

// BRO-287: reportDispatchOnIssue (scripts/linear-next.js) must move the
// issue to "In Progress" regardless of which shape getTeam() returns
// team.states in (bare array or GraphQL {nodes: [...]} connection) — the
// same {nodes}-shape class as pickStateForMode above, fixed here on
// 2026-08-12 but never given its own regression test until now. (A prior
// version of this fix duplicated the shape-check locally before handing off
// to lsr.pickStateByName/pickStateByType, which already normalize both
// shapes internally — that duplicate line was dead code, verified by
// deleting it and confirming these tests still pass unchanged; it has since
// been removed in favor of relying on lsr's normalization directly.) Drives
// the real function through its injected `deps.linear` seam, so no live
// Linear API call is made, for both shapes getTeam() can return.
function makeStubLinear(states, updateCalls, freshStateType = 'backlog') {
  return {
    createComment: async () => {},
    getTeam: async () => ({ states }),
    getIssue: async () => ({ state: { type: freshStateType } }),
    updateIssue: async (id, patch) => updateCalls.push({ id, patch }),
    TEAM_KEY: 'BRO',
  };
}

test('reportDispatchOnIssue: picks "In Progress" when getTeam() returns a bare states array', async () => {
  const states = [
    { id: 'backlog-1', name: 'Backlog', type: 'backlog' },
    { id: 'progress-1', name: 'In Progress', type: 'started' },
  ];
  const updateCalls = [];
  await reportDispatchOnIssue(
    { id: 'issue-1', identifier: 'BRO-1' }, 'ref', 'cmux', 'corr-1',
    { linear: makeStubLinear(states, updateCalls) }
  );
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].id, 'issue-1');
  assert.equal(updateCalls[0].patch.stateId, 'progress-1');
});

test('reportDispatchOnIssue: picks "In Progress" when getTeam() returns the {nodes} connection shape', async () => {
  const states = [
    { id: 'backlog-1', name: 'Backlog', type: 'backlog' },
    { id: 'progress-1', name: 'In Progress', type: 'started' },
  ];
  const updateCalls = [];
  await reportDispatchOnIssue(
    { id: 'issue-1', identifier: 'BRO-1' }, 'ref', 'cmux', 'corr-1',
    { linear: makeStubLinear({ nodes: states }, updateCalls) }
  );
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].id, 'issue-1');
  assert.equal(updateCalls[0].patch.stateId, 'progress-1');
});

test('reportDispatchOnIssue: no started-type state in the {nodes} shape leaves the issue untouched (warns, does not crash)', async () => {
  const states = [{ id: 'done-1', name: 'Done', type: 'completed' }];
  const updateCalls = [];
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    await reportDispatchOnIssue(
      { id: 'issue-1', identifier: 'BRO-1' }, 'ref', 'cmux', 'corr-1',
      { linear: makeStubLinear({ nodes: states }, updateCalls) }
    );
  } finally {
    console.error = origError;
  }
  assert.equal(updateCalls.length, 0);
  assert.match(errors.join('\n'), /no 'started'-type workflow state/);
});

// BRO-287 / BRO-7116: in cmux mode the claim re-fetches the card and leaves a
// state someone already moved alone.
test('reportDispatchOnIssue: cmux does not clobber a state already moved since dispatch', async () => {
  const states = [
    { id: 'backlog-1', name: 'Backlog', type: 'backlog' },
    { id: 'progress-1', name: 'In Progress', type: 'started' },
  ];
  const updateCalls = [];
  const logs = [];
  const origLog = console.log;
  console.log = (msg) => logs.push(msg);
  try {
    await reportDispatchOnIssue(
      { id: 'issue-1', identifier: 'BRO-1', state: { type: 'backlog' } }, 'ws-1', 'cmux', 'corr-1',
      { linear: makeStubLinear(states, updateCalls, 'started') }
    );
  } finally {
    console.log = origLog;
  }
  assert.equal(updateCalls.length, 0, 'must not overwrite a state the session already set');
  assert.match(logs.join('\n'), /already "started".*leaving its state alone/);
});

test('reportDispatchOnIssue: cmux still claims when the refetch confirms nothing moved it', async () => {
  const states = [
    { id: 'backlog-1', name: 'Backlog', type: 'backlog' },
    { id: 'progress-1', name: 'In Progress', type: 'started' },
  ];
  const updateCalls = [];
  await reportDispatchOnIssue(
    { id: 'issue-1', identifier: 'BRO-1', state: { type: 'backlog' } }, 'ws-1', 'cmux', 'corr-1',
    { linear: makeStubLinear(states, updateCalls, 'unstarted') }
  );
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].patch.stateId, 'progress-1');
});

// BRO-7116: a headless report runs after the worker exited. The worker paused
// its own card (Paused is a backlog-type state); the old post-run claim moved
// it back to In Progress, the reclaim sweep then reset it to Todo, and a
// second paid worker re-ran finished work. Headless must never write state.
for (const [label, freshType, freshName] of [
  ['the worker paused it (Paused, backlog-type)', 'backlog', 'Paused'],
  ['the team-fallback pause left it in Backlog', 'backlog', 'Backlog'],
  ['the worker never touched it (stranded run, still Todo)', 'unstarted', 'Todo'],
]) {
  test(`reportDispatchOnIssue: headless writes no state when ${label}`, async () => {
    const states = [
      { id: 'paused-1', name: 'Paused', type: 'backlog' },
      { id: 'progress-1', name: 'In Progress', type: 'started' },
    ];
    const updateCalls = [];
    const comments = [];
    const stub = makeStubLinear(states, updateCalls, freshType);
    stub.getIssue = async () => ({ state: { type: freshType, name: freshName } });
    stub.createComment = async (id, body) => comments.push(body);
    const origLog = console.log;
    console.log = () => {};
    try {
      await reportDispatchOnIssue(
        { id: 'issue-1', identifier: 'BRO-1', state: { type: 'unstarted', name: 'Todo' } }, 'job-1', 'headless', 'corr-1',
        { linear: stub }
      );
    } finally {
      console.log = origLog;
    }
    assert.equal(updateCalls.length, 0, 'headless post-run must not move the card');
    assert.equal(comments.length, 1, 'the Dispatched breadcrumb is still posted');
    assert.match(comments[0], /\(headless\)$/);
  });
}

for (const [label, claims, expect, priority] of [
  ['three cloud Opus claims leave room', 3, 'opus', 2],
  ['four spend the daily budget', 4, 'sonnet', 2],
  ['a P0 with many claims', 30, 'opus', 1],
]) test(`BRO-6684: a card's Opus line spends the daily Opus budget, counted with cloud claims (${label})`, () => {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'issue-uuid-5730', identifier: 'BRO-9001', title: 'Opus-hinted fixture', description: 'Model: Opus',
      url: 'https://linear.app/x/issue/BRO-9001', priority: ${priority},
      state: { id: 's', name: 'Todo', type: 'unstarted' }, labels: { nodes: [] }, comments: { nodes: [] },
    };
    const now = Date.now();
    const comments = Array.from({ length: ${claims} }, (_, i) => ({
      body: 'Claimed\\nWorker model: opus', createdAt: new Date(now - (i + 1) * 3600_000).toISOString(),
      issue: { identifier: 'BRO-' + (8000 + i) },
    }));
    main(['--id', issue.identifier, '--dry-run'], {
      getIssue: async () => issue,
      readLedgerEntries: () => [],
      appendLedgerEntry: () => {},
      linear: { listRecentCommentsContaining: async () => comments, TEAM_KEY: 'BRO' },
    }).catch((e) => { console.error(e.stack); process.exit(1); });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'opus-home-')), OPUS_BUDGET_DISABLED: '' } });
  assert.match(res.stdout, new RegExp(`model: ${expect} `), `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
});
