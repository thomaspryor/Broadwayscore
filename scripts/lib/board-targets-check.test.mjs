// BRO-8799: board targets standing check. Requires the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const bt = require('./board-targets.js');
const { BOARD_TARGETS, BOARD_TARGET_BASELINE } = require('./board-numbers.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const cli = require('../board-targets-check.js');

const NOW = new Date('2026-12-10T06:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400_000).toISOString();
const footer = (src) => `\n\nFiled by: ${src} (kind: x)`;

test('targets and baseline are the ones the owner said yes to', () => {
  const by = Object.fromEntries(BOARD_TARGETS.map((t) => [t.key, t]));
  assert.equal(by.open.limit, 250); assert.equal(by.open.by, '2026-12-26');
  assert.equal(by['open-30d'].limit, 150); assert.equal(by['open-30d'].by, '2027-01-09');
  assert.equal(by['never-touched'].limit, 0);
  assert.equal(by['codex-picks'].op, '>='); assert.equal(by['codex-picks'].limit, 5);
  assert.equal(by['recheck-waiting'].limit, 60);
  assert.equal(by['reopen-rate'].limit, 5);
  assert.equal(BOARD_TARGET_BASELINE.date, '2026-12-05');
  assert.equal(BOARD_TARGET_BASELINE.open, 488);
});

test('condition key survives Linear markdown escaping', () => {
  assert.equal(bt.conditionKeyOf('x\n[conditionKey:cloud-parity-drift\\]'), 'cloud-parity-drift');
  assert.equal(bt.conditionKeyOf('[conditionKey:tour\\_page:stops]'), 'tour_page:stops');
  assert.equal(bt.conditionKeyOf('Filed automatically by owner-alert-router.js (conditionKey: a:b).'), 'a:b');
  assert.equal(bt.conditionKeyOf('no key here'), null);
});

test('repeat alerts: exact key, and dated re-filings of the same automatic card', () => {
  const issues = [
    { identifier: 'BRO-1', title: 'A', description: '[conditionKey:k1]' },
    { identifier: 'BRO-2', title: 'B', description: '[conditionKey:k1\\]' },
    { identifier: 'BRO-3', title: 'Recheck 2026-12-05: 3 done claims no longer hold on main', description: footer('acceptance-recheck') },
    { identifier: 'BRO-4', title: 'Recheck 2026-11-30: 2 done claims no longer hold on main', description: footer('acceptance-recheck') },
    // a person's session cards with the same title are not alert repeats
    { identifier: 'BRO-5', title: 'Fix the thing', description: footer('session') },
    { identifier: 'BRO-6', title: 'Fix the thing', description: footer('session') },
    { identifier: 'BRO-7', title: 'Only one', description: '[conditionKey:k2]' },
  ];
  const d = bt.alertKeyDupes(issues);
  assert.deepEqual(d.map((x) => x.ids.sort()), [['BRO-1', 'BRO-2'], ['BRO-3', 'BRO-4']]);
  assert.equal(d[0].key, 'key:k1');
});

test('never touched: old, no comments, not started', () => {
  const issues = [
    { identifier: 'BRO-1', createdAt: daysAgo(20), state: { type: 'unstarted' }, comments: { nodes: [] } },
    { identifier: 'BRO-2', createdAt: daysAgo(20), state: { type: 'unstarted' }, comments: { nodes: [{ body: 'Claimed' }] } },
    { identifier: 'BRO-3', createdAt: daysAgo(3), state: { type: 'backlog' }, comments: { nodes: [] } },
    { identifier: 'BRO-4', createdAt: daysAgo(20), state: { type: 'started' }, comments: { nodes: [] } },
    { identifier: 'BRO-5', createdAt: daysAgo(20), state: { type: 'backlog' } }, // comments not read: not counted
  ];
  assert.deepEqual(bt.neverTouched(issues, { now: NOW }), ['BRO-1']);
});

test('recheck-waiting counts every card with a dated trait, even one filed under waiting-owner', () => {
  const report = { cards: [
    { category: 'dated-future', traits: ['dated-future'] },
    { category: 'waiting-owner', traits: ['waiting-owner', 'dated-past'] }, // its exclusive row is waiting-owner
    { category: 'dated-past-failed', traits: ['dated-past-failed'] },
    { category: 'ready', traits: ['ready'] },
  ] };
  assert.equal(bt.recheckWaiting(report), 3);
  assert.equal(bt.recheckWaiting(null), null);
  assert.equal(bt.recheckWaiting({ categories: [] }), null);
});

test('codex picks per day: 7-day average of the runner summary headings', () => {
  const s = (d, n) => ({ createdAt: daysAgo(d), body: `## Codex runner 2026-12-0${Math.max(1, 9 - d)}: ${n} card(s) worked in 40 min (slot 0) (lane cloud)\n- Landed and Done: none` });
  const out = bt.codexPicksPerDay([s(1, 14), s(2, 14), s(8, 99), { createdAt: daysAgo(1), body: 'not a summary' }], { now: NOW });
  assert.equal(out.worked, 28);
  assert.equal(out.perDay, 4);
  assert.equal(bt.codexPicksPerDay(null, { now: NOW }), null);
  // No summary at all in 7 days is a dead runner or a changed heading: unknown, not a measured 0.
  assert.equal(bt.codexPicksPerDay([], { now: NOW }).perDay, null);
});

test('reopen guard rail: closes 14 to 28 days ago, each with its full 14 days to come back', () => {
  const h = (d, from, to) => ({ createdAt: daysAgo(d), fromState: { type: from }, toState: { type: to } });
  const issues = [
    { identifier: 'BRO-1', history: { nodes: [h(24, 'started', 'completed'), h(15, 'completed', 'unstarted')] } }, // reopened in 9 days
    { identifier: 'BRO-2', history: { nodes: [h(17, 'started', 'completed')] } },
    { identifier: 'BRO-3', history: { nodes: [h(20, 'unstarted', 'canceled')] } },
    { identifier: 'BRO-4', history: { nodes: [h(40, 'started', 'completed'), h(30, 'completed', 'started')] } }, // closed before the cohort
    { identifier: 'BRO-5', history: { nodes: [h(3, 'started', 'completed')] } }, // too recent to judge yet
    { identifier: 'BRO-6', history: { nodes: [h(20, 'started', 'completed'), h(2, 'completed', 'started')] } }, // back after 18 days: not a quick reopen
  ];
  const r = bt.reopenStats(issues, { now: NOW });
  assert.equal(r.closes, 4);
  assert.deepEqual(r.reopened.map((x) => x.identifier), ['BRO-1']);
  assert.equal(r.pct, 25);
  // No closes in the cohort: no rate, never a 0% pass.
  assert.equal(bt.reopenStats([{ identifier: 'BRO-9', history: { nodes: [h(3, 'started', 'completed')] } }], { now: NOW }).pct, null);
});

test('reads: a busy card\'s extra history pages are read, a long runner-log thread is refused', async () => {
  const h = (d, from, to) => ({ createdAt: daysAgo(d), fromState: { type: from }, toState: { type: to } });
  const gql = async (q, v) => {
    if (q.includes('BoardTargetMoreHistory')) return { issue: { history: { pageInfo: { hasNextPage: false }, nodes: [h(15, 'completed', 'started')] } } };
    return { issues: { pageInfo: { hasNextPage: false }, nodes: [{ identifier: 'BRO-1', history: { pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: [h(24, 'started', 'completed')] } }] } };
  };
  const issues = await bt.fetchRecentHistories({ graphql: gql, now: NOW });
  assert.equal(issues[0].history.nodes.length, 2);
  assert.equal(bt.reopenStats(issues, { now: NOW }).reopened.length, 1);
  // The card list resolves to the legacy card only (no title match); its comments never end.
  const endless = async (q) => (q.includes('RunnerCards') ? { issues: { nodes: [] } } : { issue: { comments: { pageInfo: { hasNextPage: true, endCursor: 'x' }, nodes: [] } } });
  await assert.rejects(bt.readCodexSummaries({ graphql: endless, now: NOW }), /refusing a partial read/);
});

test('auto-closed: a job comment just before the close', () => {
  const closedAt = daysAgo(5);
  const before = new Date(Date.parse(closedAt) - 5 * 60_000).toISOString();
  assert.equal(bt.wasAutoClosed([{ createdAt: before, body: 'Closed automatically: alert resolved' }], closedAt), true);
  assert.equal(bt.wasAutoClosed([{ createdAt: before, body: 'Fixed it by hand' }], closedAt), false);
  assert.equal(bt.wasAutoClosed([{ createdAt: daysAgo(9), body: 'auto-closed' }], closedAt), false);
});

test('before a target date: trend only (on track / behind pace), never a miss', () => {
  const rows = bt.evaluateTargets({ open: 400, 'never-touched': 0, 'codex-picks': 2 }, { now: NOW });
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.ok(by.open.pace > 250 && by.open.pace < 488);
  assert.equal(by.open.status, 'on-track'); // 400 is below the straight line from 488 to 250
  assert.equal(by['never-touched'].status, 'on-track');
  assert.equal(by['codex-picks'].status, 'behind');
  assert.ok(rows.every((r) => r.status !== 'miss'));
});

test('past a target date: pass or miss', () => {
  const late = new Date('2026-12-27T06:00:00Z');
  const by = Object.fromEntries(bt.evaluateTargets({ open: 260, 'codex-picks': 6, 'reopen-rate': 2 }, { now: late }).map((r) => [r.key, r]));
  assert.equal(by.open.status, 'miss');
  assert.equal(by['codex-picks'].status, 'pass');
  assert.equal(by['reopen-rate'].status, 'pass');
  assert.notEqual(by['open-30d'].status, 'miss'); // its date is 2027-01-09
});

test('unknown data is never a pass: UNKNOWN row, non-zero under --strict', () => {
  const rows = bt.evaluateTargets({ open: 100 }, { now: NOW });
  assert.equal(rows.find((r) => r.key === 'codex-picks').status, 'unknown');
  assert.equal(bt.exitCodeFor(rows, { strict: true }), 3);
  assert.equal(bt.exitCodeFor(rows, { strict: false }), 0);
  const missed = bt.evaluateTargets({ open: 999 }, { now: new Date('2026-12-27T00:00:00Z') });
  assert.equal(bt.exitCodeFor(missed, { strict: true }), 1);
  assert.match(bt.renderLines({ date: '2026-12-10', baseline: BOARD_TARGET_BASELINE, rows, unknown: ['Linear down'], detail: {} }).join('\n'), /UNKNOWN.*Codex picks per day[\s\S]*UNKNOWN because: Linear down/);
});

test('escalation: two consecutive missed nights on the same target, nothing else', () => {
  const night = (date, missKeys) => ({ kind: 'nightly', date, rows: BOARD_TARGETS.map((t) => ({ key: t.key, status: missKeys.includes(t.key) ? 'miss' : 'pass' })) });
  assert.deepEqual(bt.decideEscalation([night('2026-12-27', ['open']), night('2026-12-28', ['open', 'codex-picks'])]), { escalate: true, targets: ['open'] });
  assert.equal(bt.decideEscalation([night('2026-12-27', ['open']), night('2026-12-28', [])]).escalate, false);
  assert.equal(bt.decideEscalation([night('2026-12-26', ['open']), night('2026-12-28', ['open'])]).escalate, false); // gap night
  assert.equal(bt.decideEscalation([night('2026-12-28', ['open'])]).escalate, false);
  // unknown nights are not misses
  assert.equal(bt.decideEscalation([night('2026-12-27', ['open']), { kind: 'nightly', date: '2026-12-28', rows: [{ key: 'open', status: 'unknown' }] }]).escalate, false);
});

test('cli: prints each target with value, target and date; records; escalates once per night', async (t) => {
  const dir = makeTmpDir(t, 'board-targets-');
  const ledger = path.join(dir, 'l.jsonl');
  const late = new Date('2026-12-28T06:00:00Z');
  fs.writeFileSync(ledger, `${JSON.stringify({ kind: 'nightly', date: '2026-12-27', rows: [{ key: 'open', status: 'miss' }] })}\n`);
  const measure = async ({ now }) => {
    const values = { open: 300, 'open-30d': 300, 'never-touched': 0, 'codex-picks': 6, 'alert-key-dupes': 0, 'recheck-waiting': 40, 'reopen-rate': 1 };
    return { date: '2026-12-28', generatedAt: now.toISOString(), baseline: BOARD_TARGET_BASELINE, values, rows: bt.evaluateTargets(values, { now }), unknown: [], detail: { reopened: [], autoClosedRecurred: [] } };
  };
  const lines = [];
  const calls = [];
  const escalateFn = async (result, targets) => { calls.push(targets); return { reopened: true }; };
  const args = ['--record', '--escalate', '--strict', `--ledger=${ledger}`];
  const code = await cli.main(args, { graphql: async () => ({}), now: late, log: (l) => lines.push(l), measure, escalateFn });
  assert.equal(code, 1); // open missed past its date
  const out = lines.join('\n');
  for (const t of BOARD_TARGETS) assert.match(out, new RegExp(`${t.label.replace(/[()%]/g, '.')}: \\S+ \\(target ${t.op} ${t.limit}%? by ${t.by}`));
  assert.deepEqual(calls, [['open']]);
  await cli.main(args, { graphql: async () => ({}), now: late, log: () => {}, measure, escalateFn });
  assert.equal(calls.length, 1, 'a second run the same night does not comment again');
  const rows = cli.readLedger(ledger);
  assert.equal(rows.filter((r) => r.kind === 'escalated').length, 1);
  assert.equal(await cli.main(['--bogus'], { log: () => {} }), 2);
  assert.equal(await cli.main(['--escalate'], { log: () => {} }), 2);
});

test('morning email view: latest nightly row, stale or missing is UNKNOWN', () => {
  const row = { kind: 'nightly', date: '2026-12-10', ts: '2026-12-10T02:30:00Z', values: { open: 400 }, unknown: [] };
  const older = { ...row, date: '2026-12-09', ts: '2026-12-09T02:30:00Z', values: { open: 999 } };
  // merge=union can put an older row last: the newest by timestamp wins.
  const fresh = bt.resultFromLedger([{ kind: 'baseline' }, row, older], { now: NOW });
  assert.equal(fresh.rows.find((r) => r.key === 'open').value, 400);
  assert.match(bt.renderHtml(fresh), /Open cards 400 \(was 488 on 2026-12-05/);
  assert.match(bt.renderHtml(fresh), /Measured 2026-12-10 02:30 UTC/);
  const stale = bt.resultFromLedger([row], { now: new Date('2026-12-12T12:00:00Z') });
  assert.ok(stale.rows.every((r) => r.status === 'unknown'));
  assert.match(stale.unknown[0], /last reading is from 2026-12-10/);
  assert.ok(bt.resultFromLedger([], { now: NOW }).rows.every((r) => r.status === 'unknown'));
});

test('escalate: skips when tonight is already on the card, reopens a closed card otherwise', async () => {
  const result = { date: '2026-12-28', baseline: BOARD_TARGET_BASELINE, rows: bt.evaluateTargets({ open: 300 }, { now: new Date('2026-12-28T06:00:00Z') }), unknown: [], detail: {} };
  const runs = [];
  const gql = (state, bodies) => async () => ({ issue: { state: { type: state }, comments: { nodes: bodies.map((body) => ({ body })) } } });
  assert.deepEqual(await cli.escalate(result, ['open'], { graphql: gql('started', [`### ${bt.ESCALATION_MARKER} (2026-12-28, x)`]), run: (a) => runs.push(a) }), { reopened: false, skipped: true });
  assert.equal(runs.length, 0);
  assert.deepEqual(await cli.escalate(result, ['open'], { graphql: gql('completed', []), run: (a) => runs.push(a) }), { reopened: true });
  assert.deepEqual(runs[0].slice(0, 4), ['update', 'BRO-8774', '--state', 'Todo']);
  await cli.escalate(result, ['open'], { graphql: gql('started', []), run: (a) => runs.push(a) });
  assert.ok(!runs[1].includes('--state'));
  // Comment posted but the state move failed (linear-brain comments first): the rerun only reopens.
  runs.length = 0;
  assert.deepEqual(await cli.escalate(result, ['open'], { graphql: gql('completed', [`### ${bt.ESCALATION_MARKER} (2026-12-28, x)`]), run: (a) => runs.push(a) }), { reopened: true });
  assert.deepEqual(runs, [['update', 'BRO-8774', '--state', 'Todo']]);
  // Same miss escalated last night: an open card is left alone, a re-closed one is reopened with the numbers.
  runs.length = 0;
  assert.deepEqual(await cli.escalate(result, ['open'], { graphql: gql('started', []), continuing: true, run: (a) => runs.push(a) }), { reopened: false, skipped: true });
  assert.equal(runs.length, 0);
  assert.deepEqual(await cli.escalate(result, ['open'], { graphql: gql('completed', []), continuing: true, run: (a) => runs.push(a) }), { reopened: true });
  assert.ok(runs[0].includes('--comment'));
});

test('--record without --ledger never writes the committed ledger outside the nightly job', async () => {
  // Spy on the write instead of reading the bot-owned ledger (BRO-8107 live-data lane).
  const writes = [];
  const realAppend = fs.appendFileSync;
  fs.appendFileSync = (file, ...rest) => { writes.push(String(file)); };
  const prev = process.env.GITHUB_ACTIONS; delete process.env.GITHUB_ACTIONS;
  try {
    const values = { open: 1 };
    const measure = async ({ now }) => ({ date: '2026-12-10', generatedAt: now.toISOString(), baseline: BOARD_TARGET_BASELINE, values, rows: bt.evaluateTargets(values, { now }), unknown: [], detail: {} });
    await cli.main(['--record'], { graphql: async () => ({}), now: NOW, log: () => {}, measure });
  } finally {
    fs.appendFileSync = realAppend;
    if (prev !== undefined) process.env.GITHUB_ACTIONS = prev;
  }
  assert.deepEqual(writes, []);
});
