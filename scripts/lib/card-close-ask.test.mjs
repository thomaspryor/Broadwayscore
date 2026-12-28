// Pins card-close-ask.js: a closing must never hand the owner a Linear card to close (owner 2026-12-10, BRO-9044
// session: "Why do I keep getting told to close cards myself?!"). Also pins its wiring in owner-steps-stop.mjs:
// checked before the NO-OWNER-STEPS bypass, with its own block budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { stopHookDecision, main } from './owner-steps-stop.mjs';
const require = createRequire(import.meta.url);
const { findCardCloseAsk, findCardActAsk } = require('./card-close-ask.js');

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

// BRO-10056 (owner 2026-12-27): a board worker's report on the plan panel ended this way.
const ACT_INCIDENT = [
  'DECISION NEEDED: Put the faster plan panel live?',
  'Option A: Approve',
  'Approve or reject on the card: https://linear.app/broadway-scorecard/issue/BRO-9241/plan-sheet',
].join('\n');

test('sending the owner to a card to approve, answer or comment is flagged', () => {
  for (const m of [
    ACT_INCIDENT,
    'You need to: approve it on the Linear card.',
    'Please reply on the card with A or B.',
    'To answer, comment on the card with just the letter you pick.',
    'You can approve or reject this in Linear.',
    'Nothing else is running. Answer on [BRO-9241](https://linear.app/x/issue/BRO-9241).',
    'ACTION NEEDED FROM YOU \u2014 pick an option on BRO-9241',
    'Leave a comment on the card if you want it changed.',
    'Approve the card.', '**ACTION NEEDED FROM YOU** \u2014 review and approve BRO-9241', 'BRO-9241 needs your approval.',
    'You need to: open the Linear link, then tap Approve.', 'Waiting for you to reply on the card.',
    'Once you approve on the card, I will ship.', 'Approve on the Linear card linked below.',
    'You need to: approve BRO-9241.', 'Can you approve this on the Linear card?', 'Go to the Linear card and approve it.',
    'Open BRO-9241 and reply with A.', 'You need to reply to the card.', 'Please confirm on the card.',
    'Tap Approve on the Linear card.', 'I need your approval on the Linear card.', 'Drop a comment on BRO-12.',
    // Dec 26 worker report: "your decision list" is not a place the owner opens.
    'You need to: say yes or no to the lottery-link change on your decision list (nothing on the page looks different).',
    'The one open item is the visual yes or no, which is your call and is already on your decision list.',
    'Nothing changes visually; say yes on your decision list.', 'Say yes on the decision list.',
  ]) assert.ok(findCardActAsk(m), m);
});

test('reports about cards, and asks answered in the chat, pass', () => {
  for (const m of [
    'Next step (mine): comment on BRO-10056 with Outcome and Key Files.', 'FOLLOW-UPS: comment on BRO-5 (done).',
    'Reply parsing on the card is fixed.', 'Comment on BRO-9241 explains the root cause.',
    'Choose what to show on the card: title, score, venue.', 'Comment posted on BRO-1.', 'Reply sent on the card.', 'Answer recorded on BRO-9241.',
    'Vote counts on the card page were fixed.', 'Choose a filter from the card menu.',
    'I commented on the card with the results.',
    'Your answer is recorded on the card.',
    'You need to: answer the decision card in the thread',
    'ACTION NEEDED FROM YOU \u2014 decision card in the thread',
    'Tap an answer on the card above.',
    'Pick one on the one-tap card in the project chat.',
    'One question is coming in the project chat: put the faster plan panel live?',
    'You need to: reply "yes" here to ship it.',
    'You never have to comment on the card.',
    "Don't reply on the card; answer here.",
    'Closed BRO-9241. Details are on the card.',
    'Choose a credit card on the payment page.',
    'There is nothing on your decision list.', 'Fixed: visual asks no longer appear on your decision list.', 'Fixed the decision list page.', 'No questions are on your decision list right now.',
  ]) assert.equal(findCardActAsk(m), null, m);
});

test('stop check blocks the plan-panel report until it is rewritten', () => {
  const d = stopHookDecision({ lastMessage: ACT_INCIDENT, env: ENV });
  assert.equal(d.decision, 'block');
  assert.equal(d.reason, 'card-act-ask');
  assert.match(d.message, /project chat/);
  assert.equal(stopHookDecision({ lastMessage: `${ACT_INCIDENT}\nNO-OWNER-STEPS: nothing outside the site here`, env: ENV }).decision, 'block');
  assert.equal(stopHookDecision({ lastMessage: ACT_INCIDENT, env: { ...ENV, CARD_CLOSE_ASK_STOP_DISABLE: '1' } }).decision, 'allow');
});

// The class guard: every email, digest, decision page and card comment written for the owner. Comment lines are skipped.
const repo = new URL('../../', import.meta.url).pathname;
const OWNER_FACING = /^(?:scripts\/(?:lib\/)?(?:[\w-]*(?:digest|email|decision|approval)[\w-]*|owner-[\w-]+|linear-delegation-health|dead-end-card-handler)\.js|src\/(?:lib|app\/api)\/owner-[\w/-]+\.(?:js|ts|tsx))$/;
const HERE_RE = /\b(?:reply|comment) (?:here|in the issue)\b|\bcomment on the card that starts\b|\bremove the \S*(?:label|\$\{)/i;
function ownerFacingHits(source) {
  const hits = [];
  source.split('\n').forEach((line, i) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    if (/see the "Owner decision" comment on this card/.test(line)) return; // a note about where the answer is saved
    for (const piece of line.replace(/\\n/g, '\n').replace(/<[^>]+>/g, ' ').split(/["`]|(?<!\w)'|'(?!\w)/)) {
      const hit = findCardActAsk(piece) || (HERE_RE.test(piece) ? piece : null);
      if (hit) hits.push(`${i + 1}: ${hit.slice(0, 160)}`);
    }
  });
  return hits;
}

test('no owner-facing email, page or card comment tells the owner to act on a card', () => {
  const files = execFileSync('git', ['ls-files', 'scripts', 'src'], { cwd: repo, encoding: 'utf8' }).split('\n')
    .filter((f) => OWNER_FACING.test(f) && !/\.test\./.test(f));
  assert.ok(files.length > 40, `the file filter matched only ${files.length}`);
  for (const must of ['scripts/lib/linear-attach-approval.js', 'scripts/lib/owner-decision-email.js', 'src/app/api/owner-decision/route.ts']) {
    assert.ok(files.includes(must), must);
  }
  const hits = files.flatMap((f) => ownerFacingHits(readFileSync(path.join(repo, f), 'utf8')).map((h) => `${f}:${h}`));
  assert.deepEqual(hits, []);
});

test('the guard sees the wording it replaced', () => {
  for (const old of [
    "        `Reply here or remove the '${AWAITING_OWNER_LABEL}' label once you've reviewed.` +",
    "  lines.push('', 'To answer, open the card to read the options, then comment on it with just the letter you pick.');",
    "    return notice('Paused', 'Nothing was changed. Answer on the Linear card instead.', 503);",
  ]) assert.ok(ownerFacingHits(old).length, old);
});
