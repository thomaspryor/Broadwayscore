// BRO-8846: cuts to the Linear API spenders the usage ledger named on
// 2026-12-07 (scripts/linear-usage-report.js over the Mac ledger).
//   1. dispatch-watchdog re-launched runner-refused cards every 2-min sweep
//      (~430 requests/hour through linear-next.js) -> 30-min backoff.
//   2. reconcile-dead-completions --fix read every dead-launch candidate live
//      (~505 getIssue per 6h run) -> one bypass-comment search gates them.
//   3. the report prints the busiest hour, which the acceptance check reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../../scripts/lib/dispatch-watchdog-core.js');
const reconcile = require('../../scripts/reconcile-dead-completions.js');
const src = require('../../scripts/lib/linear-dead-completion-source.js');
const report = require('../../scripts/linear-usage-report.js');

const NOW = Date.parse('2026-12-07T15:02:00.000Z');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MIN = 60 * 1000;

// ── cut 1: watchdog backoff after a runner refusal ───────────────────────────
const p1 = (id) => ({ id: `linear:${id}`, subject: id, description: `[linear:${id}] P1 Next · Todo · no-category\n`, status: 'pending' });
const refused = (id, msAgo) => [
  { event: 'watchdog-redispatch', taskId: `linear:${id}`, ts: iso(msAgo + 10000), kind: 'p01-backlog' },
  { event: 'launch', taskId: `linear:${id}`, ts: iso(msAgo + 100), workspaceRef: `headless:linear:${id}` },
  { event: 'job-abandoned', taskId: `linear:${id}`, jobId: `linear:${id}-x`, ts: iso(msAgo), reason: 'disk-pressure: Storage deferred: 17.3 GiB free, 21.0 GiB needed (3 this job + 3 other jobs + 15 reserve)' },
];
const queued = (plan) => (plan.p01Queue || plan.toDispatch || []).map((t) => t.taskId);

test('recentAbandonment: inside the window returns the row, outside or other card returns null', () => {
  const entries = refused('BRO-7583', 2 * MIN);
  assert.equal(core.recentAbandonment('linear:BRO-7583', entries, { now: NOW }).event, 'job-abandoned');
  assert.equal(core.recentAbandonment('linear:BRO-8866', entries, { now: NOW }), null);
  assert.equal(core.recentAbandonment('linear:BRO-7583', refused('BRO-7583', core.ABANDONED_BACKOFF_MS + MIN), { now: NOW }), null);
});

test('planSweep does not re-claim a P1 card the runner refused 2 minutes ago (the 2026-12-07 loop)', () => {
  const tasks = new Map([[p1('BRO-7583').id, p1('BRO-7583')], [p1('BRO-8866').id, p1('BRO-8866')]]);
  const entries = [...refused('BRO-7583', 2 * MIN), ...refused('BRO-8866', 2 * MIN)];
  const plan = core.planSweep(entries, tasks, { now: NOW });
  assert.deepEqual(queued(plan).filter((id) => /BRO-(7583|8866)/.test(id)), []);
});

test('planSweep re-admits the card once the backoff has passed', () => {
  const tasks = new Map([[p1('BRO-7583').id, p1('BRO-7583')]]);
  const plan = core.planSweep(refused('BRO-7583', core.ABANDONED_BACKOFF_MS + MIN), tasks, { now: NOW });
  assert.ok(queued(plan).includes('linear:BRO-7583'), `expected re-admission, got ${JSON.stringify(queued(plan))}`);
});

test('a run of refusals holds the whole sweep, so it cannot rotate onto the next queued P1', () => {
  const ids = ['BRO-8875', 'BRO-8883', 'BRO-8897'];
  const tasks = new Map([...ids, 'BRO-8908'].map((id) => [p1(id).id, p1(id)]));
  const entries = [...refused('BRO-8875', 6 * MIN), ...refused('BRO-8883', 4 * MIN), ...refused('BRO-8897', 2 * MIN)];
  assert.ok(core.launchRefusalStreak(entries, { now: NOW }));
  const plan = core.planSweep(entries, tasks, { now: NOW });
  assert.equal(plan.budgets.globalHoldFlags.refusalStreak, true);
  assert.equal(plan.toDispatch.length, 0, 'BRO-8908 must wait for the probe window too');
  assert.ok(plan.budgets.globalHolds.some((h) => /launch refusals/.test(h)));
  // a successful spawn in between breaks the streak
  const healthy = [...entries.slice(0, 6), { event: 'job-spawned', taskId: 'linear:BRO-1', ts: iso(3 * MIN) }, ...entries.slice(6)];
  assert.equal(core.launchRefusalStreak(healthy, { now: NOW }), null);
  // lease conflicts are one card's problem, not the machine's: no global hold
  const lease = entries.map((e) => (e.event === 'job-abandoned' ? { ...e, reason: 'lease-held (held by linear:BRO-1-x)' } : e));
  assert.equal(core.launchRefusalStreak(lease, { now: NOW }), null);
  // BRO-9649: waiting for the Mac's one job slot is not a machine fault.
  const slot = entries.map((e) => ({ ...e, reason: 'disk-pressure: Mac job limit: linear:BRO-1-a is already running' }));
  assert.equal(core.launchRefusalStreak(slot, { now: NOW }), null);
  // once the newest refusal is older than the window, one probe sweep may launch
  assert.equal(core.launchRefusalStreak(entries, { now: NOW + core.ABANDONED_BACKOFF_MS }), null);
});

// ── cut 2: reconcile-dead-completions bypass-comment gate ────────────────────
const deadLaunch = (id, ts) => [
  { event: 'launch', taskId: `linear:${id}`, ts },
  { event: 'dead', taskId: `linear:${id}`, ts: new Date(Date.parse(ts) + 60000).toISOString() },
];
const noGit = { isAncestor: () => false, fileOnMain: () => null, exists: () => false };
const entries = [
  ...deadLaunch('BRO-1', '2026-11-01T00:00:00.000Z'),
  ...deadLaunch('BRO-2', '2026-11-10T00:00:00.000Z'),
  ...deadLaunch('BRO-3', '2026-11-20T00:00:00.000Z'),
];

async function run(listComments) {
  const calls = { list: [], correct: [] };
  const res = await reconcile.reconcileLinearDeadLaunches(entries, {
    fix: true, git: noGit, log: () => {}, warn: () => {},
    listComments: async (args) => { calls.list.push(args); return listComments(args); },
    correct: async (identifier) => { calls.correct.push(identifier); return false; },
  });
  return { res, calls };
}

test('reconcile: one comment search, live reads only for candidates carrying a bypass line', async () => {
  const { res, calls } = await run(() => [
    { body: `${src.BYPASS_LINE_PREFIX} --force by session`, createdAt: '2026-11-11T00:00:00Z', issue: { identifier: 'BRO-2' } },
    { body: 'mentions it mid-line DONE-GATE-BYPASS: only', createdAt: '2026-11-11T00:00:00Z', issue: { identifier: 'BRO-3' } },
  ]);
  assert.equal(calls.list.length, 1);
  assert.equal(calls.list[0].text, 'DONE-GATE-BYPASS:');
  assert.equal(calls.list[0].sinceIso, '2026-10-31T00:00:00.000Z', 'oldest candidate ledger row minus one day');
  assert.deepEqual(calls.correct, ['BRO-2']);
  assert.equal(res.candidates, 3);
});

test('reconcile: a failed search makes zero live reads (no per-card fallback); a capped one checks only its matches', async () => {
  const failed = await run(() => { throw new Error('rate limited'); });
  assert.deepEqual(failed.calls.correct, []);
  assert.equal(failed.res.skipped, 'search-failed');
  const full = Array.from({ length: src.BYPASS_LISTING_MAX }, () => ({ body: `${src.BYPASS_LINE_PREFIX} x`, issue: { identifier: 'BRO-1' } }));
  const truncated = await run(() => full);
  assert.deepEqual(truncated.calls.correct, ['BRO-1'], 'a capped search still checks the matches it returned');
  assert.equal(truncated.res.truncated, true);
});

// ── 3: report peak hour ──────────────────────────────────────────────────────
test('peakHour spreads a long-running row across the hours it ran', () => {
  const rows = [
    { caller: 'dispatch-watchdog.js|local', requests: 1000, startedAt: '2026-12-07T06:00:00.000Z', durationMs: 10 * 3.6e6 },
    { caller: 'reconcile-dead-completions.js|local', requests: 500, startedAt: '2026-12-07T12:17:00.000Z', durationMs: 60000 },
  ];
  assert.deepEqual(report.peakHour(rows), { hour: '2026-12-07T12:00Z', requests: 600 });
  const old = { caller: 'x', requests: 5, startedAt: '2026-12-05T00:00:00.000Z', durationMs: 0 };
  assert.equal(report.withinWindow([...rows, old], 24, Date.parse('2026-12-07T18:00:00Z')).length, 2);
  // a 10h process straddling a 1h window keeps one hour's share, not its lifetime total
  const clipped = report.withinWindow([rows[0]], 1, Date.parse('2026-12-07T16:00:00Z'));
  assert.equal(clipped[0].requests, 100);
  // compares unrounded counts; midnight-crossing, zero-duration and bad rows
  assert.deepEqual(report.peakHour([
    { requests: 50.4, startedAt: '2026-12-07T01:10:00.000Z', durationMs: 0 },
    { requests: 50.1, startedAt: '2026-12-07T02:10:00.000Z', durationMs: 0 },
  ]), { hour: '2026-12-07T01:00Z', requests: 50 });
  const b = report.hourlyBuckets([
    { requests: 60, startedAt: '2026-12-06T23:30:00.000Z', durationMs: 3.6e6 },
    { requests: 7, startedAt: 'not a date', durationMs: 10 },
  ]);
  assert.deepEqual([...b.values()].map(Math.round), [30, 30]);
});

// ── 2026-12-09 follow-up: the measurement itself under-read the spend ────────
const ledger = require('../../scripts/lib/linear-usage-ledger.js');

test('report parses "--hours 24" (the acceptance command) the same as "--hours=24"', () => {
  assert.deepEqual(report.parseArgs(['--hours', '24']), report.parseArgs(['--hours=24']));
  assert.equal(report.parseArgs(['--hours', '24']).hours, 24);
  assert.deepEqual(report.parseArgs(['--file', 'a.jsonl', '--log=b.log', '--json']), { files: ['a.jsonl'], logs: ['b.log'], hours: undefined, json: true });
});

test('report refuses unknown flags and bad --hours instead of silently widening the window', () => {
  assert.throws(() => report.parseArgs(['--hour', '24']), /unknown argument: --hour/);
  assert.throws(() => report.parseArgs(['--hours']), /needs a value/);
  assert.throws(() => report.parseArgs(['--hours', 'abc']), /positive number/);
  assert.throws(() => report.parseArgs(['--hours', '--json']), /needs a value/);
});

test('ledgerFile from a git worktree resolves to the main checkout ledger', () => {
  const readFile = () => 'gitdir: /Users/x/Broadwayscore/.git/worktrees/job-linear-BRO-1-abc\n';
  assert.equal(ledger.mainRepoRoot('/Users/x/Broadwayscore/.claude/worktrees/job-linear-BRO-1-abc', readFile), '/Users/x/Broadwayscore');
  assert.equal(ledger.ledgerFile({}, { repoDir: '/wt', readFile }), '/Users/x/Broadwayscore/.linear-usage-ledger.jsonl');
  // main checkout: .git is a directory, readFileSync throws EISDIR -> unchanged
  const isDir = () => { throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }); };
  assert.equal(ledger.ledgerFile({}, { repoDir: '/main', readFile: isDir }), '/main/.linear-usage-ledger.jsonl');
  // relative gitdir (git worktree.useRelativePaths) resolves against the worktree, not cwd
  assert.equal(ledger.mainRepoRoot('/Users/x/Broadwayscore/.claude/worktrees/w', () => 'gitdir: ../../../.git/worktrees/w'), '/Users/x/Broadwayscore');
  assert.equal(ledger.mainRepoRoot('/wt', () => 'gitdir: /Users/x/Broadwayscore/.git/worktrees/w/\n'), '/Users/x/Broadwayscore');
  assert.equal(ledger.mainRepoRoot('/wt', () => 'gitdir: /srv/repo.git/worktrees/w'), '/srv/repo.git');
  // a submodule-style gitdir is not a worktree -> unchanged
  assert.equal(ledger.mainRepoRoot('/sub', () => 'gitdir: ../.git/modules/sub'), '/sub');
  assert.equal(ledger.ledgerFile({ LINEAR_USAGE_LEDGER_FILE: '/explicit.jsonl' }, { repoDir: '/wt', readFile }), '/explicit.jsonl');
});

test('flush skips the shared file under node --test unless a ledger file is named', () => {
  const l = ledger.createLedger({ caller: 't|local' });
  l.record({ query: 'query issue { issue { id } }', status: 200 });
  const writes = [];
  const appendFile = (f, s) => writes.push(f);
  assert.equal(ledger.flush(l, { env: { NODE_TEST_CONTEXT: 'child-v8' }, appendFile, log: () => {} }), false);
  assert.equal(writes.length, 0);
  assert.equal(ledger.flush(l, { env: { NODE_TEST_CONTEXT: 'child-v8', LINEAR_USAGE_LEDGER_FILE: '/t.jsonl' }, appendFile, log: () => {} }), true);
  assert.deepEqual(writes, ['/t.jsonl']);
});
