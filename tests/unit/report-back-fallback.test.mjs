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
  assert.equal(stopDecision({ lastMessage: m, promptText: 'REPORT-BACK: x' }).block, true);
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

test('bare "forward to the parent" is caught; "parent directory" is not', () => {
  assert.ok(findRelayAsk('Please forward this report to the parent.'));
  assert.equal(findRelayAsk('I pasted the report into the parent directory listing.'), null);
});

test('child-stall guard accepts a REPORT-BACK card comment after a refused send', () => {
  const { childStallDecision } = require('../../scripts/lib/child-session-wait-guard.js');
  const base = { firstPrompt: 'x', env: { CLAUDE_PARENT_SESSION_ID: 'session_p' }, reportBack: true, anchor: -1, parentIds: [] };
  const refused = { idx: 1, name: 'mcp__claude-code-remote__send_message', ok: false, input: { session_id: '@parent', message: 'REPORT-BACK BRO-1: done' } };
  const comment = { idx: 2, name: 'Bash', ok: true, input: { command: 'node scripts/linear-brain.js update BRO-1 --comment "REPORT-BACK BRO-1: done"' } };
  const without = childStallDecision({ ...base, tools: [refused] });
  const withCard = childStallDecision({ ...base, tools: [refused, comment] });
  assert.equal(without.block, true);
  assert.equal(withCard.block, false, withCard.reason);
});

test('worker narrating its own send passes; owner asks with share/bare parent are caught', () => {
  assert.equal(findRelayAsk('I will send the REPORT-BACK line to the parent session via send_message.'), null);
  assert.equal(findRelayAsk('Posted the report to the card; the parent session can read it.'), null);
  assert.ok(findRelayAsk('Please share the report with the parent session.'));
  assert.ok(findRelayAsk('Please paste it into the parent.'));
});

test('no readable prompt means no block', () => {
  assert.equal(stopDecision({ lastMessage: 'paste the report into the parent session' }).block, false);
});

test('BRO-9004 cousins: handoff and restart-recovery texts carry the card-comment fallback', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { buildHandoff } = req('../../scripts/lib/handoff-to-parent.js');
  const h = buildHandoff({ card: 'BRO-1', name: 'x', branch: 'b', sha: 'abc' });
  assert.match(h, /post this same text as a comment on BRO-1/);
  assert.match(h, /Never ask the owner to relay/);
  const fs = await import('node:fs');
  const rr = fs.readFileSync(new URL('../../scripts/lib/restart-recovery.js', import.meta.url), 'utf8');
  assert.match(rr, /post it as a card comment; never ask the owner to relay it/);
});
