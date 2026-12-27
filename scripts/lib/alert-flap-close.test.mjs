import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { flapCloseCheck, flapHold, isFlapRefusal, VERDICT } = require('./alert-flap-close.js');
const { checkLinearDoneTransition } = require('./linear-done-gate.js');
const { classifyDeferral } = require('./prove-now-gate.js');

const at = (s) => Date.parse(s);
// The filer's real note shapes (BRO-9069, linear-issue-create.js applyConditionKey).
const reopened = 'Filed again on 2026-12-21T12:31Z as "BSC Daily: Test red": the condition this card closed on 2026-12-20 came back (ALERT-KEY: ak46e985ab91be), so it is reopened in Todo instead of a new card.';
const stillFiring = 'Filed again on 2026-12-22T12:31Z as "BSC Daily: Test red" (same alert condition, ALERT-KEY: ak46e985ab91be); added here instead of opening a duplicate card.';
const env = {};

test('a card that came back is held for 48h after its newest firing', () => {
  const hold = flapHold([reopened, stillFiring], at('2026-12-23T12:00:00Z'));
  assert.equal(hold.recheckDay, '2026-12-25', 'rounded up: midnight of the 24th is still inside the window');
  assert.equal(flapHold([reopened, stillFiring], at('2026-12-24T12:31:00Z')), null);
});

test('a first close, or a card that only fires while open, is not held', () => {
  assert.equal(flapHold([stillFiring], at('2026-12-22T13:00:00Z')), null);
  assert.equal(flapHold(['Outcome: fixed'], at('2026-12-22T13:00:00Z')), null);
  // "came back" quoted in the alert body below the first line is not the filer's reopen note.
  assert.equal(flapHold([`${stillFiring}\n\nit came back (ALERT-KEY: x)`], at('2026-12-22T13:00:00Z')), null);
});

test('off and advisory switches', () => {
  const args = { existingComments: [reopened], nowMs: at('2026-12-21T13:00:00Z') };
  assert.equal(flapCloseCheck({ ...args, env: { ALERT_FLAP_CLOSE_GATE: 'off' } }), null);
  assert.equal(flapCloseCheck({ ...args, env: { ALERT_FLAP_CLOSE_GATE: 'advisory' } }).blocking, false);
  assert.equal(flapCloseCheck({ ...args, env }).blocking, true);
});

test('the Done gate refuses the close, and closers can recognise the refusal', () => {
  const gate = checkLinearDoneTransition({
    targetStateType: 'completed',
    description: '## Acceptance criteria\nVERIFY: node --test scripts/lib/alert-flap-close.test.mjs',
    existingComments: [reopened],
    verifyCmdEvidence: () => ({ allowed: true }),
    nowMs: at('2026-12-21T13:00:00Z'),
    env,
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.verdict, VERDICT);
  assert.equal(isFlapRefusal(`\n❌ REFUSED (${gate.verdict}) — BRO-1 not moved to Done\n`), true);
});

test('the lines the refusal prints pass the pause gate', () => {
  const msg = flapCloseCheck({ existingComments: [reopened], nowMs: at('2026-12-21T13:00:00Z'), env }).message;
  const now = at('2026-12-21T13:00:00Z');
  assert.equal(classifyDeferral({ text: msg, nowMs: now }).wouldRefuse, false);
  assert.equal(classifyDeferral({ text: 'RECHECK-AFTER: 2026-12-25', nowMs: now }).wouldRefuse, true, 'a bare stamp is refused, so the second line matters');
});

test('the nightly re-check holds a refused card instead of handing it to a worker', () => {
  const { decideHandoff } = require('./recheck-handoff.js');
  const args = {
    card: { status: 'Paused', notes: '', comments: ['RECHECK-AFTER: 2026-12-20'] },
    target: { verifyCmd: 'node --test x.test.mjs' },
    result: { status: 'pass' },
    nowMs: at('2026-12-21T13:00:00Z'),
  };
  assert.equal(decideHandoff({ ...args, closeRefused: 'linear-brain update exited 5 (locked-verify-changed)' }).handoff, true);
  assert.equal(decideHandoff({ ...args, closeRefused: `linear-brain update exited 5 (${VERDICT})` }).handoff, false);
});

test('every automated closer treats the refusal as a wait', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const f of ['../close-stuck-verified-cards.js', '../codex/daily-runner.js', '../sweep-recovered-alert-cards.js']) {
    const src = fs.readFileSync(path.join(import.meta.dirname, f), 'utf8');
    assert.match(src, /isFlapRefusal\(r\.(out|stderr)\)/, f);
  }
});
