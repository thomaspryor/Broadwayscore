// BRO-8797: three-level done rule for RECHECK-AFTER cards. Requires the real classifier and
// the real nightly close decision (CLAUDE.md §15), never a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyRecheckLevel, levelForCard } = require('./recheck-level.js');
const { parseRecheckLevel, recheckStampBlockFromCard } = require('./recheck-stamp.js');
const core = require('./autonomous-recheck-core.js');
const { decideHandoff } = require('./recheck-handoff.js');

const FUTURE = '2099-01-01';
const card = (comment, extra = {}) => ({ id: 'x', name: extra.name || 'Some fix', notes: extra.notes || '', comments: [comment], stateType: 'backlog', ...extra });

test('explicit LEVEL on the stamp line wins and must be on the same line', () => {
  assert.equal(parseRecheckLevel(`RECHECK-AFTER: ${FUTURE} LEVEL: L2`), 'L2');
  assert.equal(parseRecheckLevel(`RECHECK-AFTER ${FUTURE} (nightly) level: l3`), 'L3');
  assert.equal(parseRecheckLevel(`RECHECK-AFTER: ${FUTURE}\nLEVEL: L1`), null);
  // The level belongs to the first stamp (the one the date comes from), never a later one.
  assert.equal(parseRecheckLevel(`RECHECK-AFTER: ${FUTURE} wait\nold RECHECK-AFTER: 2026-01-01 LEVEL: L1`), null);
  const c = card(`Landed. RECHECK-AFTER: ${FUTURE} LEVEL: L1 the nightly ledger.\n\nVERIFY: node --test a.test.mjs`);
  assert.equal(levelForCard(c).level, 'L1');
  assert.equal(levelForCard(c).explicit, true);
});

test('stamp block follows the date precedence: newest stamped comment', () => {
  const c = { comments: [`old RECHECK-AFTER: 2026-01-01 opening night`, 'chatter', `new RECHECK-AFTER: ${FUTURE} plain`], notes: `RECHECK-AFTER: 2026-02-02` };
  assert.match(recheckStampBlockFromCard(c), /^new /);
  assert.equal(recheckStampBlockFromCard({ comments: ['none'] }), '');
});

test('scheduled-job checks are L2', () => {
  for (const cmd of [
    'node scripts/check-alert-condition-absent.js --key=x',
    'node scripts/check-health-row-absent.js --row=y',
    'node scripts/recurrence-detector.js --check-class stale-gather --quiet',
  ]) {
    const c = card(`Fix on main. RECHECK-AFTER: ${FUTURE}. VERIFY: ${cmd}`);
    assert.equal(classifyRecheckLevel(c, { cmd, isSafe: () => true }).level, 'L2', cmd);
  }
  const c = card(`Fix landed. RECHECK-AFTER: ${FUTURE} (nightly ledger answer rate >= 70%). VERIFY: node --test a.test.mjs`);
  assert.equal(levelForCard(c).level, 'L2');
});

test('live events and unfinished work are L3', () => {
  const cmd = 'node --test tests/unit/embargo-shot.test.mjs';
  assert.equal(classifyRecheckLevel(card(`only observable at the next opening. RECHECK-AFTER: ${FUTURE}`), { cmd, isSafe: () => true }).level, 'L3');
  assert.equal(classifyRecheckLevel(card(`x RECHECK-AFTER: ${FUTURE}`), { cmd: 'node scripts/recurrence-detector.js --check-class missed-at-first-pass-reviewsgate --quiet', isSafe: () => true }).level, 'L3');
  // Real shape (BRO-7495): the test passes but arming still needs a secret.
  const r = classifyRecheckLevel(card(`Phase 2 build is on main and VERIFY passes. Only arming remains. Cloud lacks the secret, so it needs a session with it. RECHECK-AFTER: ${FUTURE}`), { cmd, isSafe: () => true });
  assert.equal(r.level, 'L3');
  assert.match(r.reason, /unfinished/);
});

test('a landed code fix whose own safe test is the proof is L1; no check or unsafe check is not', () => {
  const ok = card(`Fixed on main, RED-THEN-GREEN: test fails with the old code. RECHECK-AFTER: ${FUTURE}\n\nVERIFY: node --test tests/unit/show-format-coverage.test.mjs`);
  assert.equal(levelForCard(ok).level, 'L1');
  assert.equal(classifyRecheckLevel(ok, { cmd: null }).level, 'L2');
  assert.equal(classifyRecheckLevel(ok, { cmd: 'rm -rf x', isSafe: () => false }).level, 'L2');
});

test('the nightly close decision: a stamped L1 closes before its date, L2 waits, kill switch restores the wait', () => {
  const pass = { status: 'pass', detail: null };
  const l1 = card(`Fixed on main, RED-THEN-GREEN shown. RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: node --test tests/unit/show-format-coverage.test.mjs`);
  const target = { skip: null, verifyCmd: 'node --test tests/unit/show-format-coverage.test.mjs' };
  assert.deepEqual(core.decideAutoClose({ card: l1, target, result: pass }), { close: true, reason: 'real test passed on fresh origin/main' });

  const l2 = card(`Fix landed; confirm in the nightly ledger. RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: node --test tests/unit/show-format-coverage.test.mjs`);
  assert.equal(core.decideAutoClose({ card: l2, target, result: pass }).reason, 'RECHECK-AFTER date has not arrived yet');

  process.env.RECHECK_L1_EARLY_DISABLED = 'true';
  try {
    assert.equal(core.decideAutoClose({ card: l1, target, result: pass }).reason, 'RECHECK-AFTER date has not arrived yet');
  } finally {
    delete process.env.RECHECK_L1_EARLY_DISABLED;
  }
});

test('selection: an L1 Paused card is due tonight, an L2 one is not', () => {
  const mk = (id, text) => ({ id, name: id, status: 'Paused', notes: '', comments: [text], stateType: 'backlog' });
  const targets = core.selectRecheckTargets({
    doneCards: [
      mk('a', `Fixed on main. RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: node --test tests/unit/show-format-coverage.test.mjs`),
      mk('b', `Fixed; the weekly job must run. RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: node --test tests/unit/show-format-coverage.test.mjs`),
    ],
    launchEntries: [],
  });
  assert.deepEqual(targets.map((t) => t.cardId), ['a']);
});

test('job and file names are not live events or unfinished work (hand-check misses, BRO-8612, BRO-7595)', () => {
  const cmd = 'node --test scripts/lib/board-summary.test.mjs';
  const a = classifyRecheckLevel(card(`after: mirror ok, 3 remain plus opening-night-completeness-check. RECHECK-AFTER: ${FUTURE}`), { cmd, isSafe: () => true });
  assert.notEqual(a.reason.includes('live event'), true);
  const b = classifyRecheckLevel(card(`Final close-out verified. RECHECK-AFTER: ${FUTURE} ; recheck: node --test scripts/lib/recheck-handoff.test.mjs`), { cmd, isSafe: () => true });
  assert.equal(b.level, 'L1');
  assert.equal(classifyRecheckLevel(card(`left for a hand-off. RECHECK-AFTER: ${FUTURE}`), { cmd, isSafe: () => true }).level, 'L3');
});

test('early close needs the written level: a guessed L1 waits for its date (ship-check)', () => {
  const pass = { status: 'pass', detail: null };
  const cmd = 'node --test tests/unit/show-format-coverage.test.mjs';
  const target = { skip: null, verifyCmd: cmd };
  const guessed = card(`Fixed on main. RECHECK-AFTER: ${FUTURE}\n\nVERIFY: ${cmd}`);
  assert.equal(levelForCard(guessed).level, 'L1');
  assert.equal(core.decideAutoClose({ card: guessed, target, result: pass }).reason, 'RECHECK-AFTER date has not arrived yet');
  // A written L1 next to words naming a live event, or with the reason only in the notes, still waits.
  for (const c of [
    card(`LEVEL check. RECHECK-AFTER: ${FUTURE} LEVEL: L1 after opening night of Foo\n\nVERIFY: ${cmd}`),
    card(`RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: ${cmd}`, { notes: 'Only provable once the nightly job runs on the fix.' }),
  ]) assert.equal(core.decideAutoClose({ card: c, target, result: pass }).reason, 'RECHECK-AFTER date has not arrived yet');
  // The close runs target.verifyCmd, so the level is judged on that command: an unsafe one waits.
  const l1 = card(`Fixed on main. RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: ${cmd}`);
  assert.equal(core.isEarlyL1(l1, 'rm -rf /'), false);
  assert.equal(core.isEarlyL1(l1, cmd), true);
});

test('an early check never hands off or reopens a card before its date', () => {
  const cmd = 'node --test tests/unit/show-format-coverage.test.mjs';
  const l1 = { ...card(`Fixed on main. RECHECK-AFTER: ${FUTURE} LEVEL: L1\n\nVERIFY: ${cmd}`), status: 'Paused' };
  const h = decideHandoff({ card: l1, target: { skip: null, verifyCmd: cmd }, result: { status: 'fail' } });
  assert.deepEqual(h, { handoff: false, reason: 'RECHECK-AFTER date has not arrived yet' });
  assert.equal(core.stampStillAhead(l1), true);
  const due = { ...card(`Fixed. RECHECK-AFTER: 2026-01-01 LEVEL: L1\n\nVERIFY: ${cmd}`), status: 'Paused' };
  assert.equal(core.stampStillAhead(due), false);
  assert.equal(decideHandoff({ card: due, target: { skip: null, verifyCmd: cmd }, result: { status: 'fail' } }).reason, 'test-failed');
});

// ---------------------------------------------------------------------------------------------
// BRO-8803: the level rule applied in the nightly close and hand-off, end to end through the real
// decideAutoClose / decideHandoff (shadow data 2026-12-05..12: BRO-8894 closed on a 48h-fresh job
// check while the rule said wait, and was reopened).
const rules = require('./recheck-level-rules.js');
const NOW8803 = new Date('2026-12-12T12:00:00Z');
const STRONG8803 = 'node --test scripts/lib/foo.test.mjs';
const JOB_CHECK = 'node scripts/check-health-row-absent.js --row-b64 eA';
const stamped = (body, at, over = {}) => ({ id: 'BRO-1', name: 'Fix', status: 'Paused', stateType: 'backlog', notes: '', comments: [body], commentRecords: [{ body, createdAt: at }], ...over });
const tgt = (verifyCmd) => ({ cardId: 'BRO-1', verifyCmd, skip: null, reason: null });
const passed = { status: 'pass', detail: null };
const lvFor = (card, cmd) => rules.decideLevelRule({ card, cmd, result: passed, now: NOW8803.getTime(), isSafe: () => true, runs: null });
const close = (card, cmd, mode = 'on') => core.decideAutoClose({ card, target: tgt(cmd), result: passed, now: NOW8803, levelRule: { mode, lv: lvFor(card, cmd) } });

test('BRO-8803: a job-output check passing under 48h after the stamp does not close (BRO-8894)', () => {
  const fresh = stamped('Fixed. RECHECK-AFTER: 2026-12-11', '2026-12-11T20:00:00Z');
  const v = close(fresh, JOB_CHECK);
  assert.equal(v.close, false);
  assert.match(v.reason, /^level rule: .*under 48h/);
  // Shadow mode, or no level rule passed at all: the old close path, unchanged.
  assert.equal(close(fresh, JOB_CHECK, 'shadow').close, true);
  assert.equal(core.decideAutoClose({ card: fresh, target: tgt(JOB_CHECK), result: passed, now: NOW8803 }).close, true);
  // 48h+ later the same pass read a run after the fix: it closes.
  assert.equal(close(stamped('Fixed. RECHECK-AFTER: 2026-12-11', '2026-12-09T20:00:00Z'), JOB_CHECK).close, true);
  // A fresh job check is just a wait: no hand-off.
  assert.equal(decideHandoff({ card: fresh, target: tgt(JOB_CHECK), result: passed, closeVerdict: v, nowMs: NOW8803.getTime() }).handoff, false);
});

test('BRO-8803: guessed levels never block a close; only a WRITTEN level does', () => {
  // Reads as L2 from wording ("nightly") with no workflow named: shadow says unknown, close still happens.
  const guessed = stamped('Landed; the nightly run picks it up. RECHECK-AFTER: 2026-12-10', '2026-12-08T10:00:00Z');
  assert.equal(lvFor(guessed, STRONG8803).verdict, 'unknown');
  assert.equal(close(guessed, STRONG8803).close, true);
  // Same card with LEVEL: L2 written: blocked, and handed to a worker to name the workflow.
  const written = stamped('Landed; the nightly run picks it up. RECHECK-AFTER: 2026-12-10 LEVEL: L2', '2026-12-08T10:00:00Z');
  const v = close(written, STRONG8803);
  assert.equal(v.close, false);
  assert.match(v.reason, /LEVEL: L2 is written/);
  const h = decideHandoff({ card: written, target: tgt(STRONG8803), result: passed, closeVerdict: v, nowMs: NOW8803.getTime() });
  assert.deepEqual([h.handoff, h.reason], [true, 'level-no-evidence']);
  assert.match(h.why, /Name the workflow/);
  // A written L2 whose run lookup failed (needsRuns, runs null) is blocked tonight but NOT handed off.
  const named = stamped('Needs data-health-check.yml to run. RECHECK-AFTER: 2026-12-10 LEVEL: L2', '2026-12-08T10:00:00Z');
  const lv = lvFor(named, STRONG8803);
  assert.match(lv.reason, /could not list runs/);
  const v2 = core.decideAutoClose({ card: named, target: tgt(STRONG8803), result: passed, now: NOW8803, levelRule: { mode: 'on', lv } });
  assert.equal(v2.close, false);
  assert.equal(v2.levelHandoff, undefined);
  // ...and closes when the named workflow ran green after the fix.
  const green = rules.decideLevelRule({ card: named, cmd: STRONG8803, result: passed, now: NOW8803.getTime(), isSafe: () => true, runs: [{ status: 'completed', conclusion: 'success', created_at: '2026-12-09T04:00:00Z', head_branch: 'main' }] });
  assert.equal(core.decideAutoClose({ card: named, target: tgt(STRONG8803), result: passed, now: NOW8803, levelRule: { mode: 'on', lv: green } }).close, true);
  // Level read failed (lv null) on a written level: blocked, never closed blind.
  assert.equal(core.decideAutoClose({ card: written, target: tgt(STRONG8803), result: passed, now: NOW8803, levelRule: { mode: 'on', lv: null } }).close, false);
});

test('BRO-8803: a written L3 never closes on a plain pass, is routed 7 days past its date, and a failing check keeps the old hand-off', () => {
  const recent = stamped('Needs opening night. RECHECK-AFTER: 2026-12-09 LEVEL: L3', '2026-12-01T10:00:00Z');
  const v0 = close(recent, STRONG8803);
  assert.equal(v0.close, false);
  assert.equal(v0.levelHandoff, undefined);
  // A failing check is never held back (ship-check: it may be the regression the event exposed).
  const fail = { status: 'fail', detail: 'x' };
  assert.equal(decideHandoff({ card: recent, target: tgt(STRONG8803), result: fail, nowMs: NOW8803.getTime() }).reason, 'test-failed');
  const old = stamped('Needs opening night. RECHECK-AFTER: 2026-12-01 LEVEL: L3', '2026-11-25T10:00:00Z');
  const v = close(old, STRONG8803);
  assert.equal(v.close, false);
  assert.equal(v.levelHandoff.reason, 'level-l3-no-event');
  const owner = stamped('Owner decision on the opening-night email. RECHECK-AFTER: 2026-12-01 LEVEL: L3', '2026-11-25T10:00:00Z');
  assert.equal(close(owner, STRONG8803).levelHandoff.reason, 'level-l3-owner');
});

test('BRO-8803: kill switch: shadow/off restore the old close and hand-off exactly', () => {
  const written = stamped('Landed; the nightly run picks it up. RECHECK-AFTER: 2026-12-10 LEVEL: L2', '2026-12-08T10:00:00Z');
  const fresh = stamped('Fixed. RECHECK-AFTER: 2026-12-11', '2026-12-11T20:00:00Z');
  for (const mode of ['shadow', 'off']) {
    assert.equal(close(written, STRONG8803, mode).close, true, mode);
    assert.equal(close(fresh, JOB_CHECK, mode).close, true, mode);
  }
});

test('BRO-8803: a written L2 blocked 7+ days past its date goes to a worker; a failed run listing never does', () => {
  const named = stamped('Needs data-health-check.yml to run. RECHECK-AFTER: 2026-12-01 LEVEL: L2', '2026-11-28T10:00:00Z');
  const noRun = rules.decideLevelRule({ card: named, cmd: STRONG8803, result: passed, now: NOW8803.getTime(), isSafe: () => true, runs: [] });
  assert.match(noRun.reason, /no finished run/);
  const v = core.decideAutoClose({ card: named, target: tgt(STRONG8803), result: passed, now: NOW8803, levelRule: { mode: 'on', lv: noRun } });
  assert.equal(v.close, false);
  assert.equal(v.levelHandoff.reason, 'level-no-run');
  assert.equal(decideHandoff({ card: named, target: tgt(STRONG8803), result: passed, closeVerdict: v, nowMs: NOW8803.getTime() }).reason, 'level-no-run');
  const listFail = lvFor(named, STRONG8803);
  assert.match(listFail.reason, /could not list runs/);
  assert.equal(core.decideAutoClose({ card: named, target: tgt(STRONG8803), result: passed, now: NOW8803, levelRule: { mode: 'on', lv: listFail } }).levelHandoff, undefined);
  // Under 7 days past its date: blocked, no hand-off yet.
  const recentNamed = stamped('Needs data-health-check.yml to run. RECHECK-AFTER: 2026-12-10 LEVEL: L2', '2026-12-08T10:00:00Z');
  const lvR = rules.decideLevelRule({ card: recentNamed, cmd: STRONG8803, result: passed, now: NOW8803.getTime(), isSafe: () => true, runs: [] });
  assert.equal(core.decideAutoClose({ card: recentNamed, target: tgt(STRONG8803), result: passed, now: NOW8803, levelRule: { mode: 'on', lv: lvR } }).levelHandoff, undefined);
});

test('BRO-8803: a description-only stamp still gets the 48h job-output rule (its date stands in)', () => {
  const desc = { id: 'BRO-1', name: 'Fix', status: 'Paused', stateType: 'backlog', notes: 'Fixed. RECHECK-AFTER: 2026-12-11', comments: [], commentRecords: [] };
  assert.equal(close(desc, JOB_CHECK).close, false);
  const descOld = { ...desc, notes: 'Fixed. RECHECK-AFTER: 2026-12-09' };
  assert.equal(close(descOld, JOB_CHECK).close, true);
});

test('BRO-8803: check-workflow-run-status passing says nothing about runs after the fix', () => {
  const c = stamped('Fixed. RECHECK-AFTER: 2026-12-05 LEVEL: L2', '2026-12-01T10:00:00Z');
  const cmd = 'node scripts/check-workflow-run-status.js --workflow=data-health-check';
  const before = rules.decideLevelRule({ card: c, cmd, result: passed, now: NOW8803.getTime(), isSafe: () => true, runs: [{ status: 'completed', conclusion: 'success', created_at: '2026-11-30T04:00:00Z', head_branch: 'main' }] });
  assert.equal(before.verdict, 'unknown');
  const after = rules.decideLevelRule({ card: c, cmd, result: passed, now: NOW8803.getTime(), isSafe: () => true, runs: [{ status: 'completed', conclusion: 'success', created_at: '2026-12-02T04:00:00Z', head_branch: 'main' }] });
  assert.equal(after.verdict, 'would-close');
});

test('BRO-8803: mode switch and the Done-gate advisory', () => {
  assert.equal(rules.levelRulesMode({}), 'on');
  assert.equal(rules.levelRulesMode({ RECHECK_LEVEL_RULES: 'Shadow' }), 'shadow');
  assert.equal(rules.levelRulesMode({ RECHECK_LEVEL_RULES: 'off' }), 'off');
  assert.equal(rules.levelRulesMode({ RECHECK_LEVEL_RULES: 'bogus' }), 'on');
  const { doneGateLevelWarning } = require('./recheck-level.js');
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.match(doneGateLevelWarning(card(`RECHECK-AFTER: 2026-12-20 LEVEL: L2\nVERIFY: ${STRONG8803}`), now), /L2 \(written on the stamp\): a scheduled job/);
  assert.equal(doneGateLevelWarning(card(`RECHECK-AFTER: 2026-12-01 LEVEL: L2\nVERIFY: ${STRONG8803}`), now), null); // date passed
  assert.equal(doneGateLevelWarning(card(`RECHECK-AFTER: 2026-12-20 LEVEL: L1\nVERIFY: ${STRONG8803}`), now), null);
  assert.equal(doneGateLevelWarning(card('no stamp here'), now), null);
});

test('BRO-8803: a wrap-up naming what is still empty is unfinished, not L1 (BRO-9121 wording); a bare Next: is not', () => {
  const cmd = 'node --test scripts/lib/off-off-broadway.test.mjs';
  const c = card(`Mechanism live; data/venue-rooms.json is still empty. Next: fill rooms from the official pages. RECHECK-AFTER: ${FUTURE} VERIFY: ${cmd}`);
  assert.equal(classifyRecheckLevel(c, { cmd, isSafe: () => true }).level, 'L3');
  const done = card(`Mechanism live and rows filled from official pages. Next: watch the tour stops. RECHECK-AFTER: ${FUTURE} VERIFY: ${cmd}`);
  assert.equal(classifyRecheckLevel(done, { cmd, isSafe: () => true }).level, 'L1');
});
