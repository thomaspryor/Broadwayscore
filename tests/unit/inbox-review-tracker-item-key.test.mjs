// BRO-10169: unrelated private-tracker findings shared one topic-word key, so the second was never filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const R = createRequire(import.meta.url)('../../scripts/lib/inbox-review.js');
const day = (n, body) => ({ id: `msg-${n}`, subject: 'Broadway tracker updated: sample', at: n * 86400e3, body });
const report = (n) => day(n, `Alpha Song: deposit of $${n},000 is not confirmed.\nThe Beta Play: return estimate is blank.`);
const key = (email, over) => R.findingKey({ email, topic: 'missing payment', quote: '', ...over });

test('different items get different keys under the same topic words', () => {
  assert.notEqual(key(report(1), { item: 'Alpha Song' }), key(report(1), { item: 'The Beta Play' }));
});

test('the same item on two days keeps one key, however the model words it', () => {
  const first = key(report(1), { item: 'Alpha Song' });
  assert.equal(key(report(2), { item: 'alpha song (tour)', topic: 'unconfirmed deposit' }), first);
  assert.equal(key(report(3), { item: 'The Alpha Song' }), first);
  assert.doesNotMatch(first, /alpha|song/);
});

test('with no item the quoted line is the key, ignoring the figures that change daily', () => {
  const a = key(report(1), { quote: 'deposit of $1,000 is not confirmed' });
  assert.equal(key(report(2), { quote: 'deposit of $2,000 is not confirmed', topic: 'other words' }), a);
  assert.notEqual(key(report(1), { quote: 'return estimate is blank' }), a);
});

test('a name or line the report does not print never makes a new key each day', () => {
  for (const n of [1, 2]) assert.equal(key(report(n), { item: 'Gamma Invented', quote: 'not in the report at all' }), R.issueKey('missing payment'));
});

test('other emails keep the topic key', () => {
  const email = { subject: 'Affiliate Report', body: 'Alpha Song' };
  assert.equal(key(email, { item: 'Alpha Song' }), R.issueKey('missing payment'));
});

test('a second item gets its own card, is not merged as a duplicate, and is not offered as a topic', () => {
  const a = key(report(1), { item: 'Alpha Song' });
  const b = key(report(1), { item: 'The Beta Play' });
  const card = R.issueCardFor({ key: a, issue: 'x', title: 't', email: report(1) });
  const open = [{ identifier: 'BRO-1', description: card.notes, state: { type: 'started' } }];
  assert.equal(R.filingDecision(open, a).file, false);
  assert.equal(R.filingDecision(open, b).file, true);
  assert.equal(R.sameFinding(a, b), false);
  assert.equal(R.sameFinding(a, a), true);
  assert.deepEqual(R.knownTopics(open), []);
});

test('the tracker prompt asks for the item and the parser keeps it', () => {
  assert.match(R.buildIssuePrompt(report(1)), /"item"/);
  assert.doesNotMatch(R.buildIssuePrompt({ subject: 'Affiliate Report', body: 'x' }), /"item"/);
  assert.equal(R.parseIssues('{"issues":[{"issue":"x","item":" Alpha Song "}]}')[0].item, 'Alpha Song');
});

test('the daily reviewer keys findings with findingKey', () => {
  const src = readFileSync(new URL('../../scripts/inbox-review.js', import.meta.url), 'utf8');
  assert.match(src, /R\.findingKey\(\{ email: c\.email/);
  assert.match(src, /R\.sameFinding\(first\.key, key\)/);
});
