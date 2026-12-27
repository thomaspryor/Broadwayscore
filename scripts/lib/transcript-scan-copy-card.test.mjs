// BRO-9818: replay the copy approval that was refused on BRO-9814.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ownerWakeText, walkTranscript, queryApprovalOf } from './transcript-scan.mjs';

const QUESTION = 'Put the new "Was it worth seeing?" wording live on closed shows?';
const HASH = 'abcdef1234567890';
const AFTER = '2026-12-23T10:00:00Z';
function card(question = QUESTION, label = 'Make it live') {
  const body = `Chose "${label}" on the decision card asking "${question}"`;
  return {
    type: 'user', timestamp: '2026-12-23T10:05:00Z',
    origin: { kind: 'human' }, projectsUserTurn: true,
    message: { role: 'user', content: `<wake reason="decision-chosen"><message trigger="true" from="human" trust="principal">${body.replaceAll('"', '&quot;')}</message></wake>` },
  };
}
function approval(record, after = AFTER) {
  const dir = mkdtempSync(join(tmpdir(), 'copy-card-'));
  try {
    const path = join(dir, 'transcript.jsonl');
    writeFileSync(path, JSON.stringify(record) + '\n');
    return queryApprovalOf(walkTranscript(path), HASH, { after });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('BRO-9814 exact wording question exposes the tapped label and approves', () => {
  const record = card();
  assert.equal(ownerWakeText(record, record.message.content), 'Make it live');
  const result = approval(record);
  assert.equal(result.approved, true);
  assert.equal(result.via, 'plain-affirmative');
  assert.equal(result.judgeCandidate, undefined);
});

test('copy nouns all count when the owner approves putting them live', () => {
  for (const noun of ['wording', 'text', 'answer', 'answers', 'copy']) {
    const record = card(`Put the revised ${noun} live?`, 'Yes, ship it');
    assert.equal(ownerWakeText(record, record.message.content), 'Yes, ship it', noun);
    assert.equal(approval(record).approved, true, noun);
  }
});

test('curly-quoted copy and existing quoted UI names retain their intent', () => {
  for (const question of ['Put the new “Was it worth seeing?” wording live on closed shows?', 'Ship the "footer"?', 'Does the "design" look ready?']) {
    assert.equal(approval(card(question)).approved, true, question);
  }
});

test('the exact copy approval also works as a mid-turn queued card tap', () => {
  const record = card();
  assert.equal(approval({
    type: 'attachment', timestamp: record.timestamp,
    attachment: { type: 'queued_command', commandMode: 'prompt', origin: record.origin,
      projectsUserTurn: true, prompt: record.message.content },
  }).approved, true);
});

test('copy cards still reject holds, conditions, questions and stale approval', () => {
  for (const label of ['Change something first', 'Do not make it live', 'Make it live, but wait', 'Make it live once CI passes', 'Make it live?', 'Should I make it live?']) {
    assert.equal(approval(card(QUESTION, label)).approved, false, label);
  }
  assert.equal(approval(card(), '2026-12-23T11:00:00Z').approved, false);
});

test('unrelated or nonshipping copy decisions never become visual approval', () => {
  for (const question of ['Put the database copy live?', 'Ship the broadcast text?', 'Put the pricing wording live?', 'Put the "migration" wording live?', 'Use this answer?', 'Is this wording accurate?', 'Discuss the wording. Put a migration live?']) {
    const record = card(question, 'Yes, ship it');
    assert.notEqual(ownerWakeText(record, record.message.content), 'Yes, ship it', question);
    const result = approval(record);
    assert.equal(result.approved, false, question);
    assert.equal(result.judgeCandidate, undefined, question);
  }
});

test('an untrusted copy-card wake cannot approve', () => {
  const record = card();
  record.origin = { kind: 'task-notification' };
  assert.equal(ownerWakeText(record, record.message.content), null);
  assert.equal(approval(record).approved, false);
});
