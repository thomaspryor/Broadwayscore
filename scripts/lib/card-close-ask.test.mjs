// Pins card-close-ask.js: a closing must never hand the owner a Linear card to close (owner 2026-12-10, BRO-9044
// session: "Why do I keep getting told to close cards myself?!"). Also pins its wiring in owner-steps-stop.mjs:
// checked before the NO-OWNER-STEPS bypass, with its own block budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { stopHookDecision, main } from './owner-steps-stop.mjs';
const require = createRequire(import.meta.url);
const { findCardCloseAsk } = require('./card-close-ask.js');

const ENV = { CLAUDE_CODE_REMOTE: 'true' };
// The incident closing, verbatim in shape.
const INCIDENT = [
  'Four of the ten review pairs that could be fixed are now repaired on the live site.',
  'Still running: nothing.',
  'You need to: close BRO-9044 yourself (or re-run the close with a force override).',
  '',
  'ACTION NEEDED FROM YOU — close BRO-9044 (the Done gate runs an unrelated old check and a forced close was denied to this session).',
].join('\n');

test('the incident closing is flagged', () => {
  assert.ok(findCardCloseAsk(INCIDENT));
});

test('other phrasings of the same ask are flagged', () => {
  for (const m of [
    'You need to: close the card for this fix, because its automatic close check can\'t pass.',
    'You need to:\n1. Close BRO-9044 in Linear.',
    'ACTION NEEDED FROM YOU — mark BRO-9044 as Done',
    'You need to: move the card to Done.',
    'You need to: tell me to try the force override again.',
    'ACTION NEEDED FROM YOU — re-run the close with --force',
    'You need to: mark it Done in Linear.',
    'You need to: put BRO-9044 in Done.',
    'You need to: take BRO-9044 off the board.',
    'You need to: check Linear and close BRO-9044.',
    'You need to: close it yourself.',
    'You need to: close the card yourself, or tell me to try the override again.',
  ]) assert.ok(findCardCloseAsk(m), m);
});

test('ordinary closings pass', () => {
  for (const m of [
    'I closed BRO-9044.\nYou need to: nothing.',
    'Nothing needed from you.\nSAFE TO ARCHIVE — closed BRO-9044',
    'You need to: reply "yes" to close BRO-9044 on the preview.',
    'You need to: approve the screenshots above.',
    'You need to: resolve the DNS record at the registrar.',
    'You need to: move the preview link to your phone.',
    'ACTION NEEDED FROM YOU — none',
    'The card stays open; it will close by itself once its check passes.',
    'You need to: set up the card reader.',
    'You need to: complete the ticket form at https://example.com/form',
    'You need to: cancel the card on file in Stripe.',
    'You need to: move the credit card to the new account.',
    'You need to: mark the card as reviewed in the app.',
    'You need to: approve the override of the visual gate.',
    'You need to: override the DNS record at the registrar.',
    'You need to: close the browser tab.',
    "You need to: don't close the card, it closes by itself.",
  ]) assert.equal(findCardCloseAsk(m), null, m);
});

test('stop check blocks it, and the owner-steps bypass does not silence it', () => {
  const d = stopHookDecision({ lastMessage: INCIDENT, env: ENV });
  assert.equal(d.decision, 'block');
  assert.equal(d.reason, 'card-close-ask');
  assert.match(d.message, /never closes cards/);
  const bypassed = stopHookDecision({ lastMessage: `${INCIDENT}\nNO-OWNER-STEPS: Google gives no direct page for this setting`, env: ENV });
  assert.equal(bypassed.decision, 'block');
  assert.equal(stopHookDecision({ lastMessage: INCIDENT, env: { ...ENV, OWNER_STEPS_STOP_DISABLE: '1' } }).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: INCIDENT, env: { ...ENV, CARD_CLOSE_ASK_STOP_DISABLE: '1' } }).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: INCIDENT, env: {} }).decision, 'allow');
});

test('main: the card-close ask keeps blocking past the owner-steps nudge budget', () => {
  const stdin = JSON.stringify({ last_assistant_message: INCIDENT, transcript_path: `/tmp/cca-test-${process.pid}-${Date.now()}` });
  const now = new Date('2026-12-10T12:00:00Z');
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try {
    for (let i = 0; i < 4; i++) assert.equal(main(['--stop-hook'], { env: ENV, now, stdin }), 2, `stop ${i + 1}`);
  } finally { process.stderr.write = err; }
});
