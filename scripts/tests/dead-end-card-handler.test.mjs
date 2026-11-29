// BRO-8498: the two board dead ends (paused-repeatedly cards, finished-looking cards with no runnable check)
// each get a handler. These tests require() the real functions (CLAUDE.md rule 15); with the handler
// reverted (or the board row's handler list emptied) they fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('../lib/dead-end-card-handler.js');
const pick = require('../lib/cloud-worker-pick.js');
const hd = require('../lib/headless-dispatchability.js');
const { categorizeBoard, CATEGORIES } = require('../lib/board-categories.js');
const { HANDLERS, KNOWN_GAPS } = require('../lib/board-handlers.js');

const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const NOW = Date.parse('2026-11-29T12:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString();
const pause = (body, d) => ({ body: `**Session report (paused)** ${body}`, createdAt: daysAgo(d) });

function card(over = {}) {
  return {
    id: 'id-1', identifier: 'BRO-9001', title: 'A paused card', priority: 3, description: 'Do the thing.',
    updatedAt: daysAgo(10), createdAt: daysAgo(60), state: { name: 'Paused', type: 'backlog' },
    comments: [pause('Ran out of time on step two.', 30), pause('Still blocked on step two.', 20), pause('Step two again.', 12)],
    ...over,
  };
}

test('fixture: the picker really skips this card as paused-repeatedly (the premise of the handler)', () => {
  const c = card();
  assert.equal(pick.pausedHistorySkipReason(c.comments, NOW, { priority: c.priority, pausedBacklog: true }), 'paused-repeatedly');
});

test('decidePaused: an unclassified blocker is re-scoped once', () => {
  const c = card();
  const d = H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW });
  assert.equal(d.action, 'rescope');
  assert.equal(d.pauses, 3);
});

test('decidePaused: a named blocker parks with the matching kind (a fresh DECISION NEEDED is the picker\'s awaiting-owner state, not this one)', () => {
  const cases = [
    ['DECISION NEEDED: may we estimate the closing dates?', 'decision'],
    ['The scraper keys absent in the cloud lane, needs the Mac.', 'cloud-cannot'],
    ['Needs a bulk paid scrape of hundreds of dollars.', 'paid-spend'],
  ];
  for (const [text, kind] of cases) {
    const c = card({ comments: [pause('older', 70), pause('older still', 60), pause(text, 50)] });
    const d = H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW });
    assert.deepEqual([d.action, d.kind], ['park', kind], text);
  }
});

test('decidePaused: the re-scope comment is not a machine comment, so the picker reads it as an answer', () => {
  const c = card();
  const rescope = { body: H.buildRescopeComment({ pauses: 3, lastPauseBody: 'x' }), createdAt: daysAgo(5) };
  assert.equal(pick.isMachineComment(rescope.body), false);
  const reopened = pick.pausedHistorySkipReason([rescope, ...c.comments], NOW, { priority: c.priority, pausedBacklog: true });
  assert.notEqual(reopened, 'paused-repeatedly');
});

test('decidePaused: waits while the re-scope is newer than the last pause, parks no-progress if it paused again', () => {
  const rescope = { body: H.buildRescopeComment({ pauses: 3, lastPauseBody: 'x' }), createdAt: daysAgo(10) };
  const pending = card({ comments: [rescope, ...card().comments] });
  assert.deepEqual(H.decidePaused({ issue: pending, comments: pending.comments, nowMs: NOW }), { action: 'leave', reason: 'rescope-pending' });
  const again = card({ comments: [
    pause('Paused again after the re-scope.', 2), pause('And again.', 3), pause('Third pause since.', 4), rescope, ...card().comments,
  ] });
  const d = H.decidePaused({ issue: again, comments: again.comments, nowMs: NOW });
  assert.deepEqual([d.action, d.kind], ['park', 'no-progress']);
});

test('decidePaused: idempotent and respects other holds', () => {
  const parked = card({ description: H.parkedDescription('Do the thing.', 'decision') });
  assert.equal(H.decidePaused({ issue: parked, comments: parked.comments, nowMs: NOW }).reason, 'already-parked');
  const held = card({ description: 'PARKED: waiting on the vendor contract signature.\n\nBody' });
  assert.equal(H.decidePaused({ issue: held, comments: held.comments, nowMs: NOW }).reason, 'has-park-hold');
  const fresh = card({ comments: [pause('one', 5)] });
  assert.equal(H.decidePaused({ issue: fresh, comments: fresh.comments, nowMs: NOW }).action, 'leave');
});

test('park text: never mistaken for a machine park line, never says owner, files under the intended row', () => {
  const expectRow = { decision: 'parked-owner-wording', 'cloud-cannot': 'parked-real-block', 'paid-spend': 'parked-real-block', 'no-progress': 'parked-other' };
  for (const kind of Object.keys(expectRow)) {
    const desc = H.parkedDescription('Body of the card.', kind);
    assert.equal(hd.isAutomationParked(desc), false, `${kind}: would be auto-unparked after 3 days`);
    assert.ok(!/\bowner\b/i.test(H.parkLine(kind)), `${kind}: park text says owner`);
    const issue = card({ description: desc });
    const report = categorizeBoard([issue], { now: new Date(NOW) });
    const row = report.cards[0].category;
    assert.equal(row, expectRow[kind], `${kind} filed under ${row}`);
    assert.notEqual(row, 'paused', `${kind}: still shows as a silent Paused card`);
  }
});

test('planPaused: P0/P1 first, then oldest pause; caps defer the rest', () => {
  const mk = (n, priority, ageDays, text) => card({ id: `i${n}`, identifier: `BRO-${9100 + n}`, priority, comments: [pause('a', ageDays + 20), pause('b', ageDays + 10), pause(text, ageDays)] });
  const issues = [
    mk(1, 3, 40, 'plain'), mk(2, 1, 12, 'plain'), mk(3, 3, 15, 'plain'), mk(4, 3, 30, 'plain'), mk(5, 3, 50, 'DECISION NEEDED: x'),
  ];
  const plan = H.planPaused(issues, NOW, { maxRescope: 2, maxPark: 5 });
  const ids = plan.actions.map((a) => a.issue.identifier);
  assert.equal(ids[0], 'BRO-9102', 'P1 goes first');
  assert.equal(plan.actions.filter((a) => a.action === 'rescope').length, 2);
  assert.equal(plan.deferred, 2, '4 plain cards, cap 2');
  assert.ok(ids.includes('BRO-9105'), 'the parks are not starved by re-scopes');
});

test('deriveVerifyFromOutcome: only a CLASS-GUARD/PREVENTION line naming a test that exists on main', () => {
  const exists = (p) => p === 'scripts/tests/real-guard.test.mjs';
  const outcome = (line) => ({ description: '', comments: [{ body: `Outcome\n${line}\nCOUSINS: none`, createdAt: daysAgo(1) }] });
  assert.deepEqual(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: scripts/tests/real-guard.test.mjs'), exists), { cmd: 'node --test scripts/tests/real-guard.test.mjs', path: 'scripts/tests/real-guard.test.mjs' });
  assert.ok(H.deriveVerifyFromOutcome(outcome('PREVENTION: scripts/tests/real-guard.test.mjs'), exists));
  assert.equal(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: scripts/tests/missing.test.mjs'), exists), null, 'file not on main');
  assert.equal(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: ../outside/real-guard.test.mjs'), () => true), null, 'path escape');
  assert.equal(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: src/app/page.tsx'), () => true), null, 'not a test file');
  assert.equal(H.deriveVerifyFromOutcome(outcome('Added a nice test somewhere'), () => true), null, 'prose only');
});

test('planCloseOut: derives where it can, batches the rest, skips cards already handled', () => {
  const exists = (p) => p === 'scripts/tests/real-guard.test.mjs';
  const good = { identifier: 'BRO-9201', comments: [{ body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs', createdAt: daysAgo(1) }] };
  const bad = { identifier: 'BRO-9202', comments: [{ body: 'Outcome: done, trust me', createdAt: daysAgo(1) }] };
  const done = { identifier: 'BRO-9203', comments: [{ body: `${H.VERIFY_MARKER}\nVERIFY: node --test scripts/tests/real-guard.test.mjs`, createdAt: daysAgo(1) }, ...good.comments] };
  const plan = H.planCloseOut([good, bad, done], exists);
  assert.deepEqual(plan.derive.map((d) => d.card.identifier), ['BRO-9201']);
  assert.deepEqual(plan.underivable.map((c) => c.identifier), ['BRO-9202']);
  assert.equal(plan.skipped, 1);
  const batch = H.buildCloseOutBatch(plan.underivable, new Date(NOW));
  assert.ok(batch.title.startsWith(H.BATCH_TITLE_PREFIX));
  assert.ok(batch.body.includes('BRO-9202'));
});

test('board: the paused row has the handler, the handler is registered, and the gap list no longer holds it', () => {
  const paused = CATEGORIES.find((c) => c.key === 'paused');
  assert.deepEqual(paused.handlers, ['dead-end-card-handler']);
  assert.equal(HANDLERS['dead-end-card-handler'].mode, 'apply');
  assert.ok(!KNOWN_GAPS.includes('paused'));
  const wf = fs.readFileSync(path.join(REPO, HANDLERS['dead-end-card-handler'].workflow), 'utf8');
  assert.ok(wf.split('\n').some((l) => !l.trim().startsWith('#') && l.includes('node scripts/handle-dead-end-cards.js --apply')));
});

test('deriveVerifyFromOutcome: a retracted check is never re-armed; a card listed in a batch is not listed again', () => {
  const exists = () => true;
  const retracted = { description: '', comments: [
    { body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs', createdAt: daysAgo(3) },
    { body: 'VERIFY: retracted', createdAt: daysAgo(2) },
  ] };
  assert.equal(H.deriveVerifyFromOutcome(retracted, exists), null);
  const batched = { identifier: 'BRO-9301', comments: [{ body: `${H.BATCHED_MARKER}: BRO-9400.`, createdAt: daysAgo(1) }] };
  const plan = H.planCloseOut([batched], exists);
  assert.equal(plan.skipped, 1);
  assert.equal(plan.underivable.length, 0);
});

test('planCloseOut: the verify cap applies to the remaining budget', () => {
  const exists = () => true;
  const mk = (n) => ({ identifier: `BRO-95${n}`, comments: [{ body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs', createdAt: daysAgo(1) }] });
  const plan = H.planCloseOut([mk(1), mk(2), mk(3)], exists, { maxVerify: 2 });
  assert.equal(plan.derive.length, 2);
});

test('park text: owner-hold-sweep never releases a handler park back to the picker (that would loop)', () => {
  const sweep = require('../lib/owner-hold-sweep.js');
  const old = NOW - 40 * 86400000;
  for (const kind of ['decision', 'cloud-cannot', 'paid-spend', 'no-progress']) {
    const issue = { identifier: 'BRO-9601', title: 't', priority: 3, description: H.parkedDescription('Body.', kind),
      updatedAt: new Date(old).toISOString(), createdAt: new Date(old - 1e9).toISOString(), state: { name: 'Paused', type: 'backlog' }, comments: { nodes: [] } };
    assert.notEqual(sweep.classifyHold(issue, { now: new Date(NOW) }).action, 'release', kind);
  }
});
