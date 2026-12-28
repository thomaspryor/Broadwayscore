import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');

const email = {
  subject: 'Broadway tracker updated',
  body: 'Example Show has a missing return estimate.',
  at: Date.parse('2026-12-18T12:00:00Z'),
};
const found = {
  email,
  issue: 'Example Show has a missing return estimate.',
  quote: 'Confidential source detail',
  key: R.issueKey('investment tracker field missing'),
};

function assertPrivateLocation(notes) {
  assert.match(notes, /Fix location: the private tracker that produced this report/);
  assert.match(notes, /missing entry in .*commercial\.json.*does not establish the cause/i);
  assert.match(notes, /Verify the stored field and the next generated tracker report/);
  assert.match(notes, /Keep producers' private figures out of public data/);
  assert.doesNotMatch(notes, /Confidential source detail/);
}

test('RULE21 BRO-9559: tracker field cards require verification in the originating tracker', () => {
  const card = R.issueCardFor(found);
  assertPrivateLocation(card.notes);
  assert.match(card.notes, /Example Show has a missing return estimate/);
  assert.match(card.notes, /VERIFY: node scripts\/lib\/inbox-review-resolution\.js --key=investment-tracker-field-missing/);
  assert.equal(R.isReport(email), true, 'the unresolved finding must still be reviewed');
});

test('a recurring tracker finding names the closed card and retains its fix location', () => {
  const prior = [{
    identifier: 'BRO-9559',
    description: `inbox-review-key: ${found.key}`,
    state: { type: 'completed' },
    completedAt: '2026-12-19T00:00:00Z',
  }];
  const decision = R.filingDecision(prior, found.key, { nowMs: Date.parse('2027-01-20T00:00:00Z') });
  assert.equal(decision.file, true);
  assert.equal(decision.cameBack, 'BRO-9559');
  const card = R.issueCardFor(found, decision);
  assert.match(card.notes, /came back after BRO-9559 was closed/);
  assert.match(card.notes, /matched by topic words only/);
  assert.doesNotMatch(card.notes, /that fix did not hold/);
  assertPrivateLocation(card.notes);
});

test('the legacy wording-card writer preserves the same private source boundary', () => {
  const card = R.cardFor({
    key: R.conditionKey('private-tracker', 'stale-or-wrong'),
    generator: R.generatorFor(email),
    rule: 'stale-or-wrong',
    examples: [{ subject: email.subject, at: email.at, quote: found.quote }],
  });
  assertPrivateLocation(card.notes);
});

test('public money reports and unknown senders are not assigned to the private tracker', () => {
  for (const subject of ['Money Scorecard, December 2026', 'Affiliate Report', 'Unknown automated report']) {
    const card = R.issueCardFor({ ...found, email: { ...email, subject } });
    assert.doesNotMatch(card.notes, /Fix location: the private tracker/);
    assert.match(card.notes, /Example Show has a missing return estimate/);
  }
});

test('a topic-only tracker match is not reported to the owner as came back', () => {
  assert.equal(R.filedStatus({ subject: 'Broadway tracker updated: weekly' }, 'BRO-9559'), 'filed');
  assert.equal(R.filedStatus({ subject: 'Morning digest' }, 'BRO-9704'), 'came-back');
});
