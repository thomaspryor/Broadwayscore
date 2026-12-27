import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');
const { predictionExplanation } = require('../../scripts/lib/opening-digest-predictions.js');

// RULE21 BRO-9815: BRO-9529 changed the digest, but neither active reviewer
// stage had instructions distinguishing waiting from actionable shortfalls.
// These checks protect the model input, not the model's eventual answer.
for (const body of [
  '0 needs help. Bill Bailey: Vaudevillean: 6 days old, 3 reviews (expected ~20), T1 1/3; waiting on critics, checked 6h ago.',
  '0 needs help. Cinderella: 5 days old, 6 reviews (expected ~29), T1 2/3; waiting on critics, checked 6h ago.',
  '0 needs help. Nutcracker: 5 days old, T1 0/3; waiting on critics, checked 6h ago.',
  '0 needs help. Example play: 5 days old, 3/20 reviews. No diagnosis is available.',
  '0 needs help. Example play: 2 found reviews not scored yet; review checker last ran 4d ago.',
  '0 needs help. Example play: ready to broadcast but not sent, check the broadcast job.',
]) {
  test(`both review stages distinguish waiting from actionable gaps: ${body}`, () => {
    const email = { subject: 'Quiet week', body, at: 0 };
    for (const prompt of [R.buildIssuePrompt(email), R.buildVerifyPrompt({ issue: 'Needs-help count is wrong', email })]) {
      assert.ok(prompt.includes(body), 'retain both waiting notes and evidence of actual failures');
      assert.ok(prompt.includes(predictionExplanation), 'use the digest policy, including importance and age thresholds');
      assert.match(prompt, /Needs help counts actionable interventions, not every review shortfall/);
      assert.match(prompt, /explicitly says[^\n]*waiting on critics[^\n]*recent check[^\n]*not[^\n]*contradiction/i);
      assert.match(prompt, /T1 2\/3[^\n]*broadcast[^\n]*fewer than 2 T1/);
      assert.match(prompt, /Do not assume[^\n]*waiting[^\n]*missing[^\n]*stale[^\n]*unknown/i);
      assert.match(prompt, /Still flag[^\n]*unscored[^\n]*no text[^\n]*stale[^\n]*failed[^\n]*overdue/i);
    }
  });
}

test('a confirmed recurrence after cooldown creates a card naming BRO-9815', () => {
  const key = R.issueKey('needs-help-trigger-missing');
  const decision = R.filingDecision([
    { identifier: 'BRO-9529', description: `inbox-review-key: ${key}`, state: { type: 'completed' }, completedAt: '2026-12-19T10:00:00Z' },
    { identifier: 'BRO-9815', description: `inbox-review-key: ${key}`, state: { type: 'completed' }, completedAt: '2026-12-23T20:00:00Z' },
  ], key, { nowMs: Date.parse('2026-12-27T00:00:00Z') });
  assert.deepEqual(decision, { file: true, cameBack: 'BRO-9815' });
  const card = R.issueCardFor({ issue: 'Found reviews are unscored but needs help is zero', key, email: {} }, decision);
  assert.match(card.notes, /came back after BRO-9815 was closed/);
  assert.match(card.notes, /VERIFY: node scripts\/lib\/inbox-review-resolution.js --key=needs-help-trigger-missing/);
});
