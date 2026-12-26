// BRO-8495: a RECHECK-AFTER stamp that is already due must stop locking a Todo card out of every
// headless worker (8 Todo cards sat blocked, BRO-5287 since 2026-10-14), while a future,
// unreadable or default-path stamp still blocks. Runs the real exported functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { recheckStampStillWaits } = require('../lib/recheck-stamp.js');
const { classifyHeadlessDispatchability, BLOCKERS } = require('../lib/headless-dispatchability.js');
const { skipReason } = require('../lib/cloud-worker-pick.js');

const NOW = Date.parse('2026-11-29T12:00:00Z');
const VERIFY = '\nVERIFY: node --test scripts/tests/tm-gap-links.test.mjs';
const asyncBlocked = (notes, opts) => classifyHeadlessDispatchability({ subject: 'x', notes }, opts)
  .blockers.some((b) => b.code === BLOCKERS.ASYNC_WAIT_GATE);

test('recheckStampStillWaits: past and today are due; future, mixed and unreadable still wait', () => {
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER: 2026-11-18', NOW), false);
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER: 2026-11-29', NOW), false, 'today is due (midnight UTC)');
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER 2026-10-01 then RECHECK-AFTER: 2026-11-02', NOW), false);
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER: 2026-12-02', NOW), true);
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER: 2026-11-01\nRECHECK-AFTER: 2026-12-05', NOW), true);
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER: next week', NOW), true, 'unreadable fails closed');
  assert.strictEqual(recheckStampStillWaits('RECHECK AFTER: 2026-11-01', NOW), true, 'spelling the parser cannot read fails closed');
  assert.strictEqual(recheckStampStillWaits('the RECHECK-AFTER rule is described here', NOW), false, 'prose is not a stamp');
});

test('classifier: opt-in drops only a due stamp; default path unchanged', () => {
  const past = 'RECHECK-AFTER: 2026-11-18' + VERIFY;
  assert.strictEqual(asyncBlocked(past, { nowMs: NOW }), true, 'default still blocks (nightly recheck population)');
  assert.strictEqual(asyncBlocked(past, { ignoreDueRecheckStamps: true, nowMs: NOW }), false);
  assert.strictEqual(asyncBlocked('RECHECK-AFTER: 2026-12-05' + VERIFY, { ignoreDueRecheckStamps: true, nowMs: NOW }), true);
  assert.strictEqual(asyncBlocked(past + '\nwaiting for the next cron', { ignoreDueRecheckStamps: true, nowMs: NOW }), true, 'other waits still block');
});

const card = (state, description) => ({
  identifier: 'BRO-1', title: 'Fix a thing', priority: 1, description,
  state: { type: state === 'Todo' ? 'unstarted' : 'backlog', name: state },
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', comments: { nodes: [] },
});

test('picker: a Todo card with only a due stamp is eligible; a future stamp still holds it', () => {
  assert.strictEqual(skipReason(card('Todo', 'Do it.\nRECHECK-AFTER: 2026-11-18' + VERIFY), NOW), null);
  assert.strictEqual(skipReason(card('Todo', 'Do it.\nRECHECK-AFTER: 2026-12-18' + VERIFY), NOW), 'blocker-ASYNC_WAIT_GATE');
});

// Ship-check findings (Codex, Claude reviewer).
test('recheckStampStillWaits: an unreadable stamp cannot borrow the next stamp\'s date', () => {
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER:\nRECHECK-AFTER: 2026-11-01', NOW), true);
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER: x\nRECHECK-AFTER: 2026-11-01', NOW), true);
  assert.strictEqual(recheckStampStillWaits('RECHECK-AFTER:\n2026-11-01', NOW), false, 'colon then newline then date is one stamp');
});

test('classifier: the "recheck ... after the next cron" wait is not the stamp entry and still blocks', () => {
  assert.strictEqual(asyncBlocked('recheck the digest after the next cron' + VERIFY, { ignoreDueRecheckStamps: true, nowMs: NOW }), true);
});

test('picker: a Backlog card keeps its due stamp as a wait (the nightly recheck owns it)', () => {
  assert.notStrictEqual(skipReason(card('Backlog', 'Do it.\nRECHECK-AFTER: 2026-11-18' + VERIFY), NOW), null);
});

test('closer: lowercase or colon-less future stamps hold the bounce; a due stamp no longer blocks it', () => {
  const { decideBounce } = require('../lib/stuck-card-closer.js');
  const DAY = 864e5;
  const iss = (description, comments = []) => ({ state: { name: 'In Review' }, priority: 1, title: 'Fix thing',
    updatedAt: new Date(NOW - 2 * DAY).toISOString(), description, comments });
  const ac = '\n## Acceptance criteria\n`node --test scripts/lib/x.test.mjs` passes';
  const d = (i) => decideBounce({ candidate: {}, issue: i, nowMs: NOW });
  assert.strictEqual(d(iss('recheck-after 2026-12-05' + ac)).reason, 'recheck-after-pending');
  assert.strictEqual(d(iss(ac, [{ body: 'RECHECK-AFTER 2026-12-05', createdAt: new Date(NOW - 3 * DAY).toISOString() }])).reason, 'recheck-after-pending');
  assert.deepStrictEqual(d(iss('RECHECK-AFTER: 2026-11-10' + ac)), { bounce: true, priorBounces: 0 });
});

test('watchdog lane: a Todo card with a due stamp is not headless-blocked; a Backlog one is', () => {
  const { ineligibleReason } = require('../lib/linear-watchdog-source.js');
  const due = card('Todo', 'Do it.\nRECHECK-AFTER: 2026-11-18' + VERIFY);
  assert.ok(!String(ineligibleReason(due, { nowMs: NOW })).startsWith('headless-blocked'), String(ineligibleReason(due, { nowMs: NOW })));
  const fut = card('Todo', 'Do it.\nRECHECK-AFTER: 2026-12-18' + VERIFY);
  assert.match(String(ineligibleReason(fut, { nowMs: NOW })), /headless-blocked: .*ASYNC_WAIT_GATE/);
});
