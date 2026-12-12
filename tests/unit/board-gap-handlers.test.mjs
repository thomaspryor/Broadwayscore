// BRO-8966: the four board rows that had no handler. Each test requires the real function (§15)
// and fails with its fix reverted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../../scripts/lib/autonomous-recheck-core.js');
const handoff = require('../../scripts/lib/recheck-handoff.js');
const Q = require('../../scripts/lib/llm-triage-queue.js');
const M = require('../../scripts/lib/mac-only-marker.js');
const { planMacLane } = require('../../scripts/mac-lane-sweep.js');
const { CATEGORIES } = require('../../scripts/lib/board-categories.js');
const { HANDLERS, KNOWN_GAPS } = require('../../scripts/lib/board-handlers.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-08T12:00:00Z');
const STAMP = 'Paused.\nRECHECK-AFTER: 2026-11-01\nVERIFY: node --test tests/unit/x.test.mjs';
const VERIFY = 'node --test tests/unit/x.test.mjs';

// ---- Gap 4: bot receipts after the stamp ------------------------------------------------------
const CLAIM = 'Claimed by cloud worker session_abc on 2026-11-03.';
const RECLAIM = 'RECLAIMED-ABANDONED: no heartbeat for 6h, back to Todo.';
const CODEX_NO_CHANGE = '<!-- codex-runner -->\n## Codex runner\nBlocked, nothing changed.\n<!-- codex-bounce-class: blocked-no-change -->';
const CODEX_CHANGED = '<!-- codex-runner -->\n## Codex runner\nBlocked after edits.\n<!-- codex-bounce-class: blocked-with-diff -->';

test('afterStampShowsNoWork: a claim that ended abandoned, or a no-change Codex bounce, did no work', () => {
  assert.equal(core.afterStampShowsNoWork([CLAIM, RECLAIM]), true);
  assert.equal(core.afterStampShowsNoWork([CLAIM, CODEX_NO_CHANGE]), true);
  assert.equal(core.afterStampShowsNoWork([]), true);
});

test('afterStampShowsNoWork: an open run, a person, a land failure or a Codex diff all mean work', () => {
  assert.equal(core.afterStampShowsNoWork([CLAIM]), false, 'run never ended');
  assert.equal(core.afterStampShowsNoWork([CLAIM, RECLAIM, 'Owner: keep this, it came back']), false);
  assert.equal(core.afterStampShowsNoWork(['LAND-FAILED-UNSEEN: land/x red']), false);
  assert.equal(core.afterStampShowsNoWork([CLAIM, CODEX_CHANGED]), false);
});

test('decideAutoClose: bot receipts block in off/shadow, close in on; shadow records the would-close', () => {
  const card = { stateType: 'backlog', notes: '', comments: [STAMP, CLAIM, RECLAIM] };
  const target = { verifyCmd: VERIFY };
  const result = { status: 'pass' };
  const now = new Date(NOW);
  const off = core.decideAutoClose({ card, target, result, now, botReceipts: 'off' });
  assert.equal(off.close, false);
  assert.equal(off.botReceiptsWouldClose, undefined);
  const shadow = core.decideAutoClose({ card, target, result, now, botReceipts: 'shadow' });
  assert.equal(shadow.close, false);
  assert.equal(shadow.botReceiptsWouldClose, true);
  assert.equal(core.decideAutoClose({ card, target, result, now, botReceipts: 'on' }).close, true);
  // A person's comment still blocks even with 'on'.
  const human = { ...card, comments: [STAMP, CLAIM, RECLAIM, 'I am still seeing this on the site'] };
  assert.equal(core.decideAutoClose({ card: human, target, result, now, botReceipts: 'on' }).close, false);
});

test('botReceiptMode defaults to shadow and accepts only off/shadow/on', () => {
  assert.equal(core.botReceiptMode({}), 'shadow');
  assert.equal(core.botReceiptMode({ RECHECK_BOT_RECEIPTS: 'ON' }), 'on');
  assert.equal(core.botReceiptMode({ RECHECK_BOT_RECEIPTS: 'yes' }), 'shadow');
});

// ---- Gap 1: dated-past-failed goes back to a worker ------------------------------------------
const HANDED = '<!-- recheck-handoff -->\nHanded to a worker.';
function failedCard(handoffAgesDays, notes = '') {
  const comments = [STAMP, ...handoffAgesDays.map(() => HANDED)];
  const commentRecords = [{ createdAt: '2026-11-01T00:00:00Z' }, ...handoffAgesDays.map((d) => ({ createdAt: new Date(NOW - d * DAY).toISOString() }))];
  return { status: 'Paused', notes, comments, commentRecords };
}
const fail = { status: 'fail' };
const tgt = { verifyCmd: VERIFY };

test('decideHandoff: a still-failing card handed off 7+ days ago goes back to a worker', () => {
  const v = handoff.decideHandoff({ card: failedCard([10]), target: tgt, result: fail, nowMs: NOW });
  assert.equal(v.handoff, true);
  assert.equal(v.reason, 'test-still-failing');
});

test('decideHandoff: inside the grace window, after the cap, on a pass or on a held card it stays put', () => {
  assert.equal(handoff.decideHandoff({ card: failedCard([3]), target: tgt, result: fail, nowMs: NOW }).handoff, false);
  const capped = failedCard(Array(handoff.MAX_REHANDOFFS + 1).fill(10));
  assert.match(handoff.decideHandoff({ card: capped, target: tgt, result: fail, nowMs: NOW }).reason, /used up/);
  assert.equal(handoff.decideHandoff({ card: failedCard([10]), target: tgt, result: { status: 'pass' }, nowMs: NOW }).handoff, false);
  assert.equal(handoff.decideHandoff({ card: failedCard([10], 'DECISION NEEDED: keep or close?'), target: tgt, result: fail, nowMs: NOW }).handoff, false);
});

test('dated-past-failed has applying handlers and is no longer a known gap', () => {
  const row = CATEGORIES.find((c) => c.key === 'dated-past-failed');
  assert.ok(row.handlers.some((h) => HANDLERS[h] && HANDLERS[h].mode === 'apply'));
  assert.equal(KNOWN_GAPS['dated-past-failed'], undefined);
});

// ---- Gap 3: aged P3/P4 cards get one "still needed?" read ------------------------------------
function issue(id, priority, createdDaysAgo, comments = []) {
  return { identifier: id, priority, createdAt: new Date(NOW - createdDaysAgo * DAY).toISOString(), state: { type: 'backlog' }, comments: { nodes: comments } };
}

test('selectAgedLowPriority: P3/P4 untouched 45+ days, oldest touch first; bots do not count as a touch', () => {
  const bot = { body: 'RECLAIMED-ABANDONED: no heartbeat', createdAt: new Date(NOW - 2 * DAY).toISOString() };
  const person = { body: 'Still want this for the spring launch', createdAt: new Date(NOW - 5 * DAY).toISOString() };
  const issues = [
    issue('BRO-1', 3, 90), issue('BRO-2', 4, 60, [bot]), issue('BRO-3', 3, 90, [person]),
    issue('BRO-4', 2, 90), issue('BRO-5', 4, 20), issue('BRO-6', 3, 100),
  ];
  const categoryOf = new Map(issues.map((i) => [i.identifier, 'scheduled-later']));
  categoryOf.set('BRO-6', 'waiting-owner');
  assert.deepEqual(Q.selectAgedLowPriority(issues, { nowMs: NOW, categoryOf }), ['BRO-1', 'BRO-2']);
});

test('selectQueue reserves up to agedPerNight aged slots and skips cooling ones; ledgerRow marks them', () => {
  const board = { cards: Array.from({ length: 12 }, (_, i) => ({ identifier: `BRO-${100 + i}`, category: 'parked-other', createdAt: '2026-10-01T00:00:00Z' })) };
  const ledger = [{ id: 'BRO-9', ts: new Date(NOW - DAY).toISOString() }];
  const q = Q.selectQueue(board, ledger, { nowMs: NOW, cap: 10, aged: ['BRO-7', 'BRO-8', 'BRO-9', 'BRO-10'] });
  assert.deepEqual(q.aged, ['BRO-7', 'BRO-8', 'BRO-10']);
  assert.equal(q.ids.length, 10);
  assert.equal(Q.ledgerRow({ id: 'BRO-7' }, { ts: 'x', source: 'cron', aged: true }).aged, true);
  assert.equal(Q.ledgerRow({ id: 'BRO-7' }, { ts: 'x', source: 'cron' }).aged, undefined);
});

// ---- Gap 2: the Mac lane, ordered, with cloud-fit cards flagged -------------------------------
test('macLaneVerdict: a reason naming Mac-only things stays on the Mac; a generic one is cloud-fit', () => {
  assert.equal(M.macLaneVerdict({ title: 'Fix hook', description: 'MAC-ONLY: edits ~/.claude/hooks on the Mac' }).verdict, 'mac-queue');
  assert.equal(M.macLaneVerdict({ title: 'Fix hook', description: 'MAC-ONLY: edits \\~/.claude/hooks' }).verdict, 'mac-queue');
  assert.equal(M.macLaneVerdict({ title: 'cmux launcher reports ok:false', description: 'MAC-ONLY: needs the Mac' }).verdict, 'mac-queue');
  assert.equal(M.macLaneVerdict({ title: 'Triage 18 cards', description: 'MAC-ONLY: Needs the Mac Studio' }).verdict, 'cloud-fit');
  assert.equal(M.macLaneVerdict({ title: 'Triage 18 cards', description: '' }).reason, 'label only, no MAC-ONLY reason written');
});

test('orderMacQueue / planMacLane: Urgent first, no priority last, then oldest; only mac-lane cards', () => {
  const cards = [
    { identifier: 'BRO-1', priority: 0, createdAt: '2026-01-01', title: 'cmux a', description: '' },
    { identifier: 'BRO-2', priority: 3, createdAt: '2026-03-01', title: 'cmux b', description: '' },
    { identifier: 'BRO-3', priority: 3, createdAt: '2026-02-01', title: 'cmux c', description: '' },
    { identifier: 'BRO-4', priority: 1, createdAt: '2026-06-01', title: 'plain', description: 'MAC-ONLY: Needs the Mac Studio' },
    { identifier: 'BRO-5', priority: 1, createdAt: '2026-01-01', title: 'cmux elsewhere', description: '' },
  ];
  assert.deepEqual(M.orderMacQueue(cards).map((c) => c.identifier), ['BRO-5', 'BRO-4', 'BRO-3', 'BRO-2', 'BRO-1']);
  const cat = new Map(cards.map((c) => [c.identifier, 'mac-lane']));
  cat.set('BRO-5', 'parked-other');
  const plan = planMacLane(cards, cat);
  assert.equal(plan.total, 4);
  assert.deepEqual(plan.macQueue.map((r) => r.identifier), ['BRO-3', 'BRO-2', 'BRO-1']);
  assert.deepEqual(plan.cloudFit.map((r) => r.identifier), ['BRO-4']);
});

test('mac-lane names the report-only sweep, which runs in the workflow with an arm-by date', () => {
  const row = CATEGORIES.find((c) => c.key === 'mac-lane');
  assert.ok(row.handlers.includes('mac-lane-sweep'));
  assert.equal(HANDLERS['mac-lane-sweep'].mode, 'report-only');
  assert.match(HANDLERS['mac-lane-sweep'].armBy, /^\d{4}-\d{2}-\d{2}$/);
});

// ---- ship-check fixes ---------------------------------------------------------------------------
test('afterStampShowsNoWork: two overlapping runs need two ends', () => {
  assert.equal(core.afterStampShowsNoWork([CLAIM, CLAIM, RECLAIM]), false, 'second run still open');
  assert.equal(core.afterStampShowsNoWork([CLAIM, CLAIM, RECLAIM, RECLAIM]), true);
});

test('decideHandoff: rehandoff=false (RECHECK_REHANDOFF_DISABLED) keeps a handed-off card put', () => {
  const v = handoff.decideHandoff({ card: failedCard([10]), target: tgt, result: fail, nowMs: NOW, rehandoff: false });
  assert.equal(v.handoff, false);
});

test('handoffCard: a hold added after the board was read stops the write', async () => {
  let wrote = false;
  const out = await handoff.handoffCard({
    identifier: 'BRO-1', why: 'x', now: new Date(NOW),
    getIssue: async () => ({ id: 'u1', state: { name: 'Paused' }, description: 'DECISION NEEDED: keep or close?' }),
    linearBrainMain: async () => { wrote = true; },
  });
  assert.equal(out.handedOff, false);
  assert.equal(wrote, false);
});

test('selectAgedLowPriority: one read per card until a person touches it; a full comment page is skipped', () => {
  const categoryOf = new Map([['BRO-1', 'scheduled-later'], ['BRO-2', 'scheduled-later'], ['BRO-3', 'scheduled-later']]);
  const full = Array.from({ length: 100 }, () => ({ body: 'Claimed by cloud worker x', createdAt: new Date(NOW - 80 * DAY).toISOString() }));
  const issues = [issue('BRO-1', 3, 90), issue('BRO-2', 3, 90), issue('BRO-3', 3, 90, full)];
  const ledgerRows = [
    { id: 'BRO-1', ts: new Date(NOW - 20 * DAY).toISOString(), aged: true }, // read after its last touch
    { id: 'BRO-2', ts: new Date(NOW - 20 * DAY).toISOString() }, // an ordinary triage row, not the aged read
  ];
  assert.deepEqual(Q.selectAgedLowPriority(issues, { nowMs: NOW, categoryOf, ledgerRows }), ['BRO-2']);
  const touchedAgain = [issue('BRO-1', 3, 200, [{ body: 'Still want this', createdAt: new Date(NOW - 60 * DAY).toISOString() }])];
  assert.deepEqual(Q.selectAgedLowPriority(touchedAgain, { nowMs: NOW, categoryOf, ledgerRows: [{ id: 'BRO-1', ts: new Date(NOW - 90 * DAY).toISOString(), aged: true }] }), ['BRO-1']);
});

test('selectQueue: aged picks go first so the run deadline cannot cut them', () => {
  const board = { cards: [{ identifier: 'BRO-100', category: 'parked-other', createdAt: '2026-10-01T00:00:00Z' }] };
  assert.deepEqual(Q.selectQueue(board, [], { nowMs: NOW, cap: 10, aged: ['BRO-7'] }).ids, ['BRO-7', 'BRO-100']);
});
