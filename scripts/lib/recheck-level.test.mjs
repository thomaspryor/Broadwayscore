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
