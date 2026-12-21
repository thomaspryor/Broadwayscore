import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { escalationReminder, THREAD_ASK } = require('./project-thread.js');
const { holdReason } = require('./owner-decision-quiet-period.js');
const link = require('../../src/lib/owner-decision-link.js');

test('thread escalation warns the session to record the matching answer', () => {
  const env = { CLAUDE_CODE_ENTRYPOINT: 'remote_projects' };
  assert.match(escalationReminder('BRO-123', env), /record-owner-answer\.js BRO-123/);
  assert.match(escalationReminder('BRO-123', env), /verify the question and choice/);
  assert.match(THREAD_ASK, /record-owner-answer\.js/);
  assert.equal(escalationReminder('BRO-123', {}), '');
  assert.equal(escalationReminder('BRO-1; echo bad', env), '');
});

test('decision email holds a recorded answer for its question, not another question', () => {
  const secret = 'test-secret';
  const question = 'Approve the test?';
  const decision = { identifier: 'BRO-123', question };
  const marker = link.answerMarker(link.decisionRef(secret, decision.identifier, link.questionHash(question)));
  const issue = { identifier: decision.identifier, comments: { nodes: [{ body: marker, createdAt: '2026-12-01T00:00:00Z' }] } };
  const opts = { secret, now: Date.parse('2026-12-15T00:00:00Z'), env: {} };
  assert.equal(holdReason(issue, decision, opts).reason, 'answered');
  assert.equal(holdReason(issue, { ...decision, question: 'Another question?' }, opts), null);
});
