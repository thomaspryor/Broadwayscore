import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const R = createRequire(import.meta.url)('../../scripts/lib/inbox-review.js');

const reports = [
  {
    subject: 'Quiet week · Dec 19',
    factsNote: 'Authoritative production category: Off-West-End.',
    body: 'London: West End · Off-West-End\nThe King’s Ransom · Off-West-End\n3d ago · Wed, Dec 16 · 15 reviews\nhttps://broadwayscorecard.com/show/the-kings-ransom-west-end',
  },
  {
    subject: 'Opening digest',
    factsNote: 'Authoritative production category: Off-Broadway.',
    body: 'NYC: Broadway · Off-Broadway\nExample show · Off-Broadway\n8 reviews\nhttps://broadwayscorecard.com/show/example-broadway-2025',
  },
  {
    subject: 'Opening digest',
    factsNote: 'Authoritative production category: Off-West-End.',
    body: 'London\nExample show · West End\nCategory: Off-West-End\n12 reviews',
  },
  {
    subject: 'Opening digest',
    factsNote: 'Authoritative production category: Off-West-End.',
    body: 'West End productions only\nExample show · Off-West-End\n12 reviews',
  },
];

// RULE21 BRO-9660: the candidate reader and the independent verification panel
// must use the same evidence rules, without deleting a genuine contradiction.
for (const [index, { factsNote, ...report }] of reports.entries()) {
  test(`both reviewer stages distinguish category evidence from links and headings (${index + 1})`, () => {
    const email = { ...report, at: Date.parse('2026-12-19T12:00:00Z') };
    const candidate = { issue: 'The show has conflicting market labels.', quote: report.body.split('\n')[1], email };
    for (const prompt of [R.buildIssuePrompt(email, { factsNote }), R.buildVerifyPrompt(candidate, { factsNote })]) {
      assert.ok(prompt.includes(report.body), 'keep the original evidence, including real conflicting labels and links');
      assert.ok(prompt.includes(factsNote), 'keep authoritative facts available to check an explicit label');
      assert.match(prompt, /never infer[^\n]*metadata[^\n]*URLs?[^\n]*slugs?/i);
      assert.match(prompt, /category[^\n]*off-west-end[^\n]*market[^\n]*west-end/i);
      assert.match(prompt, /category[^\n]*off-broadway[^\n]*market[^\n]*broadway/i);
      assert.match(prompt, /(?:section|brand) headings?[^\n]*(?:not|never)[^\n]*production.category/i);
      assert.match(prompt, /exclusive category heading[^\n]*is category evidence/i);
      assert.match(prompt, /flag[^\n]*conflicting explicit[^\n]*category[^\n]*same show/i);
      assert.match(prompt, /category[^\n]*contradicts[^\n]*authoritative facts/i);
    }
  });
}

test('a confirmed recurrence still files a new card naming BRO-9660 after the existing cooldown', () => {
  const key = R.issueKey('market label mismatch');
  const prior = [{
    identifier: 'BRO-9660',
    description: `inbox-review-key: ${key}`,
    state: { type: 'completed' },
    completedAt: '2026-12-20T12:00:00Z',
  }];
  assert.deepEqual(R.knownTopics(prior), ['market label mismatch']);
  const decision = R.filingDecision(prior, key, { nowMs: Date.parse('2026-12-24T12:00:00Z') });
  assert.deepEqual(decision, { file: true, cameBack: 'BRO-9660' });
  const card = R.issueCardFor({ issue: 'Conflicting explicit production categories.', key, email: reports[2] }, decision);
  assert.match(card.notes, /This came back after BRO-9660 was closed/);
  assert.match(card.notes, /VERIFY: node scripts\/lib\/inbox-review-resolution.js --key=market-label-mismatch/);
});
