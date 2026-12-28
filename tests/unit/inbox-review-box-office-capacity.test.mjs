import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const R = createRequire(import.meta.url)('../../scripts/lib/inbox-review.js');

test('both report review stages understand box office capacity without suppressing evidence of errors', () => {
  for (const body of [
    'Hamilton: attendance 10,655, seats offered 10,592, capacity 100.59%.',
    'A sold-out show: attendance 1,010, seats offered 1,000, capacity 101%.',
    'A report shows attendance 900, seats offered 1,000, capacity 120%.',
  ]) {
    const email = { subject: 'Box office', body, at: 0 };
    for (const prompt of [R.buildIssuePrompt(email), R.buildVerifyPrompt({ issue: 'Capacity figure', email })]) {
      assert.ok(prompt.includes(body));
      assert.match(prompt, /standing room/i);
      assert.match(prompt, /above 100%[^\n]*alone[^\n]*(?:error|problem)/i);
      assert.match(prompt, /(?:arithmetic|calculation)[^\n]*(?:disagree|inconsistent)/i);
    }
  }
});

test('a confirmed recurrence after cooldown references the earlier card', () => {
  const key = R.issueKey('box-office-capacity-figure-error');
  const prior = [{ identifier: 'BRO-9705', description: `inbox-review-key: ${key}`, state: { type: 'completed' }, completedAt: '2026-12-21T00:00:00Z' }];
  const decision = R.filingDecision(prior, key, { nowMs: Date.parse('2026-12-25T00:00:00Z') });
  assert.deepEqual(decision, { file: true, cameBack: 'BRO-9705' });
  assert.match(R.issueCardFor({ issue: 'Capacity calculation is inconsistent', key, email: {} }, decision).notes, /came back after BRO-9705 was closed/);
});
