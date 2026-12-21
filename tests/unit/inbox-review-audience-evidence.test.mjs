import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');
const { minReviews } = require('../../src/config/audience-grade.json');

// RULE21 BRO-9704: absent audience data alone must not become a collection
// failure in either the candidate reader or its verification panel.
for (const body of [
  'Creation Story: 3 critic reviews. Audience: no data.',
  'Example show is open: 12 critic reviews, 4 audience ratings, no audience grade.',
  'Example show: Audience A. Another open show: Audience no data.',
  'Collection failed: 50 verified audience ratings could not be imported.',
  'The audience score disappeared after yesterday, when 100 ratings were available.',
]) {
  test(`both reviewer stages require audience evidence: ${body}`, () => {
    const email = { subject: 'Opening digest', body, at: 0 };
    for (const prompt of [R.buildIssuePrompt(email), R.buildVerifyPrompt({ issue: 'Audience score missing', email })]) {
      assert.ok(prompt.includes(body), 'retain evidence of both normal omissions and real failures');
      assert.match(prompt, /critic review counts?[^\n]*(?:not|independent)[^\n]*audience/i);
      assert.ok(prompt.includes(`at least ${minReviews} eligible audience reviews`));
      assert.match(prompt, /missing audience (?:score|grade)[^\n]*alone[^\n]*not evidence/i);
      assert.match(prompt, /(?:other|every) open(?:ed)? shows?[^\n]*audience/i);
      assert.match(prompt, /flag[^\n]*failed collection[^\n]*lost[^\n]*unlinked/i);
      assert.match(prompt, /do not infer[^\n]*source ratings[^\n]*absent/i);
    }
  });
}

test('confirmed recurrence after cooldown names BRO-9704', () => {
  const key = R.issueKey('audience-score-missing');
  const prior = [{ identifier: 'BRO-9704', description: `inbox-review-key: ${key}`,
    state: { type: 'completed' }, completedAt: '2026-12-21T00:00:00Z' }];
  const decision = R.filingDecision(prior, key, { nowMs: Date.parse('2026-12-25T00:00:00Z') });
  assert.deepEqual(decision, { file: true, cameBack: 'BRO-9704' });
  const card = R.issueCardFor({ issue: 'Audience collection failed', key, email: {} }, decision);
  assert.match(card.notes, /came back after BRO-9704 was closed/);
  assert.match(card.notes, /VERIFY: node scripts\/lib\/inbox-review-resolution.js --key=audience-score-missing/);
});
