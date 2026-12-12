// BRO-8718: a bare option letter answers a DECISION NEEDED block only when that option is the yes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryApprovalOf, queryApprovalOfJudged } from './transcript-scan.mjs';

const AFTER = '2026-12-03T10:00:00Z';
const block = (a, b = 'Option B — Redo it: more polish / slower') => `Screenshots are attached.\nDECISION NEEDED: put the visual change live?\n${a}\n${b}\nMy recommendation: A.`;
const A_YES = 'Option A — Yes, put it live: owner sees it today / none';
const conv = (assistant, reply, { aTs = '2026-12-03T10:05:00Z', uTs = '2026-12-03T10:06:00Z' } = {}) => [
  { kind: 'assistant_text', text: assistant, ts: aTs },
  { kind: 'user_text', text: reply, ts: uTs, synthetic: false },
];
const ok = (ev, after = AFTER) => queryApprovalOf(ev, 'abcdef1234567890', { after });

test('A after Option A=yes approves, lowercase and "Option A" too', () => {
  for (const r of ['A', 'a', 'Option A', 'A.']) {
    const res = ok(conv(block(A_YES), r));
    assert.equal(res.approved, true, r);
    assert.equal(res.via, 'option-letter');
  }
});
test('B does not approve; A with no DECISION block does not', () => {
  assert.equal(ok(conv(block(A_YES), 'B')).approved, false);
  assert.equal(ok(conv('Here are the screenshots, push live?', 'A')).approved, false);
});
test('stale block, missing verdict time, and old reply never approve', () => {
  assert.equal(ok(conv(block(A_YES), 'A', { aTs: '2026-12-03T09:00:00Z' })).approved, false);
  assert.equal(ok(conv(block(A_YES), 'A'), null).approved, false);
  assert.equal(ok(conv(block(A_YES), 'A', { uTs: '2026-12-03T09:30:00Z' })).approved, false);
});
test('duplicate A, a no/hold option, and a block that is not about a visual push do not approve', () => {
  assert.equal(ok(conv(block(A_YES, 'Option A — Yes, ship it: x / y'), 'A')).approved, false);
  assert.equal(ok(conv(block('Option A — No, hold: x / y'), 'A')).approved, false);
  assert.equal(ok(conv(block('Option A — Yes: fast / not tested'), 'A')).approved, false);
  assert.equal(ok(conv('DECISION NEEDED: rename the table?\nOption A — Yes, land it: x / y', 'A')).approved, false);
});
test('an unrelated Ship/Land decision is not a visual approval; bold options still parse', () => {
  assert.equal(ok(conv('DECISION NEEDED: refactor?\nOption A — Ship the refactor: fast / risk\nOption B — Hold: slow / safe', 'A')).approved, false);
  assert.equal(ok(conv('DECISION NEEDED: go live?\nOption A — Go live with X: fast / risk', 'A')).approved, false);
  assert.equal(ok(conv(block('**Option A — Yes, put it live**: owner sees it today / none'), 'A')).approved, true);
});
test('adversarial: borrowed topic, revert option, and a continuation line never approve', () => {
  assert.equal(ok(conv('Screenshots are attached.\nDECISION NEEDED: deploy the database migration?\nOption A — Yes, put it live: fast / risk', 'A')).approved, false);
  assert.equal(ok(conv(block('Option A — Yes, revert the visual design: restores prior layout / extra work'), 'A')).approved, false);
  assert.equal(ok(conv(block('Option A — Yes, put it live: owner sees it today\n  Do not deploy until revised.'), 'A')).approved, false);
  assert.equal(ok(conv(block(A_YES), 'A', { aTs: '2026-12-03T10:07:00Z' })).approved, false);
  assert.equal(ok(conv('DECISION NEEDED: should the visual tweak use a bigger font?\nOption A — Yes, approve it: clearer / larger', 'A')).approved, false);
});
test('a conditional or deferred yes never approves (Codex cross-check, BRO-8718)', () => {
  for (const opt of ['Option A — Yes, ask me again before going live: needs final approval / extra time', 'Option A — Yes, put it live once the build is green: safe / slower', 'Option A — Yes, put it live: owner sees it / needs a second look first', 'Option A — Yes, put it live tentatively: fast / risk', 'Option A — Yes, put it live: fast / depends on CI', 'Option A — Yes, put it live: fast / subject to QA', 'Option A — Yes, put it live when ready: fast / none', 'Option A — Yes, put it live: fast / provided CI passes']) {
    assert.equal(ok(conv(block(opt), 'A')).approved, false, opt);
  }
});
test('a non-bare reply or a newer owner message in between does not use the letter path', () => {
  assert.equal(ok(conv(block(A_YES), 'A, but wait')).approved, false);
  const ev = [
    { kind: 'assistant_text', text: block(A_YES), ts: '2026-12-03T10:05:00Z' },
    { kind: 'user_text', text: 'what is this?', ts: '2026-12-03T10:05:30Z', synthetic: false },
    { kind: 'assistant_text', text: 'It is the visual push.', ts: '2026-12-03T10:05:40Z' },
    { kind: 'user_text', text: 'A', ts: '2026-12-03T10:06:00Z', synthetic: false },
  ];
  assert.equal(ok(ev).approved, false);
});
test('a bare letter is never a judge candidate', async () => {
  const res = await queryApprovalOfJudged(conv(block(A_YES), 'B'), 'abcdef1234567890', { after: AFTER });
  assert.equal(res.approved, false);
  assert.equal(ok(conv(block(A_YES), 'B')).judgeCandidate, undefined);
});
