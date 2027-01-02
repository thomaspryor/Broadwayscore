// BRO-10468: "this came back, so that fix did not hold" was claimed on topic words alone; 6 of 7 such claims were other problems.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('./inbox-review.js');
const og = require('./opening-grade.js');

const KEY = R.issueKey('opening night review gap');
const DAY = 86400e3;
const now = Date.parse('2027-01-01T08:00:00Z');
const closed = { identifier: 'BRO-1', description: `${R.KEY_PREFIX}-key: ${KEY}\n\nProblem: One show has 4 of its 7 reviews.\nIt says: "4 of 7"\n`, state: { type: 'completed' }, completedAt: new Date(now - 10 * DAY).toISOString() };
const found = { key: KEY, issue: 'Six shows ended opening week with no reviews found.', quote: '6 ended opening week', email: { subject: 'Morning digest', at: '2027-01-01T07:00:00Z', body: '' } };
const ask = (votes) => async (prompt) => { assert.match(prompt, /FIRST: One show has 4 of its 7/); return votes; };

test('a different problem on the same topic is filed as new', async () => {
  const { same, proven } = await R.sameProblemCards(found, [closed], ask(['no', 'no', 'yes']));
  const d = R.filingDecision(same, KEY, { nowMs: now });
  assert.deepEqual([d.file, d.cameBack], [true, null]);
  assert.equal(R.filedStatus(found.email, d.cameBack, proven), 'filed');
});

test('the same problem again still says the fix did not hold', async () => {
  const { same, proven } = await R.sameProblemCards(found, [closed], ask(['yes', 'yes']));
  const d = R.filingDecision(same, KEY, { nowMs: now });
  assert.equal(d.cameBack, 'BRO-1');
  assert.equal(R.filedStatus(found.email, d.cameBack, proven), 'came-back');
  assert.match(R.issueCardFor(found, { cameBack: d.cameBack, proven }).notes, /that fix did not hold/);
});

test('with no verdict the earlier card still blocks a refile, and no claim is made', async () => {
  for (const asker of [null, ask([null, 'yes'])]) {
    const { same, proven } = await R.sameProblemCards(found, [closed], asker);
    assert.equal(same.length, 1);
    assert.equal(proven, false);
    assert.equal(R.filedStatus(found.email, 'BRO-1', proven), 'filed');
    assert.doesNotMatch(R.issueCardFor(found, { cameBack: 'BRO-1', proven }).notes, /did not hold/);
  }
});

test('the opening tally names the shows that got no reviews', () => {
  const g = (title, over = {}) => ({ showId: title, title, category: 'off-broadway', verdict: 'no-reviews', windowClosed: true, ...over });
  const grades = [g('Mole Diary'), g('One Night Only'), g('Still Waiting', { windowClosed: false })];
  assert.match(og.tallyLine(og.summarize(grades), 14, grades), /2 ended opening week with no reviews found \(Mole Diary, One Night Only\)/);
  const many = Array.from({ length: 10 }, (_, i) => g(`Show ${i}`));
  assert.match(og.tallyLine(og.summarize(many), 14, many), /Show 7 and 2 more\)/);
});
