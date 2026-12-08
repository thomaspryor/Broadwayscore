import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { findRelayAsk, stopDecision } from '../../scripts/lib/report-back-relay.mjs';
const require = createRequire(import.meta.url);
const { reportBackLine, buildCreateArgs } = require('../../scripts/lib/create-session-gate.js');

test('REPORT-BACK line carries the card-comment fallback and forbids relaying', () => {
  const l = reportBackLine('BRO-12');
  assert.match(l, /send_message/);
  assert.match(l, /refused, post the same line as a comment on BRO-12 and end/);
  assert.match(l, /Never ask the owner to paste or relay/);
});

test('buildCreateArgs prompt includes the fallback', () => {
  const a = buildCreateArgs({ issues: [{ identifier: 'BRO-5', title: 'x' }], model: 'claude-sonnet-5-5', modelReason: 'r' });
  assert.match(a.prompt, /comment on BRO-5 and end/);
});

test('the real incident message is blocked', () => {
  const m = 'The report to the parent session was refused twice (untrusted device).\nACTION NEEDED FROM YOU: paste the report line into the parent session.';
  assert.ok(findRelayAsk(m));
  assert.equal(stopDecision({ lastMessage: m }).block, true);
});

test('relay phrasings are caught', () => {
  for (const m of ['Please paste this into the parent session.', 'You need to relay the report to the parent session.', 'Can you forward the REPORT-BACK line to the other session?']) assert.ok(findRelayAsk(m), m);
});

test('normal final messages pass', () => {
  for (const m of ['Landed. Posted the REPORT-BACK line as a comment on BRO-9004.', 'I pasted the output into the test file and the parent directory exists.', 'Nothing needed from you.', '']) assert.equal(findRelayAsk(m), null, m);
});

test('sessions with no REPORT-BACK prompt are not checked', () => {
  assert.equal(stopDecision({ lastMessage: 'paste the report into the parent session', promptText: 'fix the bug' }).block, false);
});

test('hook is wired in verify-edits.sh', () => {
  assert.match(fs.readFileSync(new URL('../../.claude/hooks/verify-edits.sh', import.meta.url), 'utf8'), /report-back-relay\.mjs/);
});
