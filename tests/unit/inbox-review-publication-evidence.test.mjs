import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');

// RULE21 BRO-9706: exercise the real prompt builders, including true failures.
// These assertions protect the evidence instructions, not model compliance.
for (const body of [
  'Example musical opened Friday; 4 of its 7 reviews were published this week.',
  'Example play has 12 reviews, up from 8 last week. Collection dates are unknown.',
  'Example revival: all 5 reviews published after opening night.',
  'Example play has zero reviews two weeks after opening.',
  'Collection failed: 3 published reviews are still missing from the site.',
  'A review published December 11 was first seen December 19; another review was lost.',
]) {
  test(`publication evidence in both model stages: ${body}`, () => {
    const email = { subject: 'Review coverage report', body, at: 0 };
    for (const prompt of [R.buildIssuePrompt(email), R.buildVerifyPrompt({ issue: 'Reviews arrived late', email })]) {
      assert.ok(prompt.includes(body), 'keep the original evidence');
      assert.match(prompt, /Publication timing is not collection timing/);
      assert.match(prompt, /new reviews this week use publishDate, not when the site discovered/);
      assert.match(prompt, /other 3 fall outside that week; it does not mean those 3 were late/);
      assert.match(prompt, /Do not assume all eventual reviews existed at opening/);
      assert.match(prompt, /Unknown collection timestamps are uncertainty/);
      assert.match(prompt, /Still flag[^\n]*zero reviews[^\n]*lost reviews[^\n]*failed collection[^\n]*confirmed collection delay/);
    }
  });
}

const key = R.issueKey('opening-night-review-gap');
const doneAt = Date.parse('2026-12-21T12:00:00Z');
const nowMs = doneAt + 86400e3;
const card = (identifier, completedAt = doneAt, type = 'completed') => ({
  identifier, description: `inbox-review-key: ${key}`,
  state: { type }, completedAt: new Date(completedAt).toISOString(),
});
const prior = [card('BRO-9706')];

test('a fresh report after Done immediately files a recurrence naming the closed card', () => {
  const decision = R.filingDecision(prior, key, { nowMs, reportAt: doneAt + 1 });
  assert.deepEqual(decision, { file: true, cameBack: 'BRO-9706' });
  const next = R.issueCardFor({ issue: 'Published reviews missing', key, email: {} }, decision);
  assert.match(next.notes, /came back after BRO-9706 was closed/);
});

test('fresh confirmed recurrences do not silently give up after two refiles', () => {
  const earlier = [card('BRO-1', doneAt - 86400e3), card('BRO-2', doneAt - 2 * 86400e3)];
  assert.deepEqual(R.filingDecision([...earlier, ...prior], key, { nowMs, reportAt: nowMs }),
    { file: true, cameBack: 'BRO-9706' });
});

test('replayed, undated, invalid or future mail keeps the cooldown', () => {
  for (const reportAt of [null, undefined, NaN, 'yesterday', doneAt - 1, doneAt, nowMs + 1]) {
    assert.equal(R.filingDecision(prior, key, { nowMs, reportAt }).why, 'cooling');
  }
});

test('fresh reports still deduplicate open cards and respect a later cancellation', () => {
  const opts = { nowMs, reportAt: nowMs };
  assert.equal(R.filingDecision([...prior, card('BRO-2', doneAt + 1, 'started')], key, opts).why, 'open');
  assert.equal(R.filingDecision([...prior, card('BRO-2', doneAt + 1, 'canceled')], key, opts).why, 'cooling');
});

test('the daily caller carries the newest report time through duplicate merging', async () => {
  const { findProblems } = require('../../scripts/inbox-review.js');
  const ask = async (prompt) => prompt.includes('Your job: list every problem')
    ? JSON.stringify({ issues: [{ issue: 'Published reviews missing', area: 'reviews' }] })
    : JSON.stringify({ real: 'yes', title: 'Published reviews missing', topic: 'opening night review gap',
      duplicateOf: prompt.includes('#1:') ? 1 : null });
  const panel = { voters: [{ model: 'fixture-a', ask }, { model: 'fixture-b', ask }] };
  for (const times of [[doneAt - 1, nowMs], [nowMs, doneAt - 1]]) {
    const reports = times.map(at => ({ at, subject: 'Coverage report', body: 'Published reviews missing' }));
    const found = await findProblems(reports, { panel, facts: {}, work: [] });
    assert.equal(found.length, 1);
    assert.equal(found[0].seen, 2);
    assert.equal(found[0].reportAt, nowMs);
    assert.deepEqual(R.filingDecision(prior, found[0].key, { nowMs, reportAt: found[0].reportAt }),
      { file: true, cameBack: 'BRO-9706' });
  }
});
