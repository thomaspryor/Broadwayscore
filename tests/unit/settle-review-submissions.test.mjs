// BRO-9449: the settler acts on the three-model vote: re-runs an agreed show, closes a non-review, gives up after
// three unsettled votes, and never re-dispatches an issue it already handed back. Fake gh and fake voters only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { settleOne } = require('../../scripts/settle-review-submissions.js');
const vote = require('../../scripts/lib/review-submission-vote.js');

const SHOWS = [
  { id: 'human-things-off-broadway-2026', title: 'Human Things', category: 'off-broadway', status: 'open' },
  { id: 'hamlet-2026', title: 'Hamlet', category: 'broadway', status: 'open' },
];
const body = (show) => `### Review URL\n\nhttps://example.com/review\n\n### Show Name\n\n${show}\n`;
const fakeGh = (comments = []) => {
  const calls = [];
  const runGh = (args) => { calls.push(args); return args[1] && String(args[1]).includes('/comments?') ? JSON.stringify(comments) : '{}'; };
  return { calls, runGh };
};
const votesOf = (...answers) => async () => answers.map(([model, verdict, show]) => ({ model, verdict: verdict ? { verdict, show } : null }));
const flat = (calls) => calls.map((c) => c.join(' '));

test('all models naming the listed show re-runs the submission with that show, notifying the reader', async () => {
  const { calls, runGh } = fakeGh();
  const castVote = votesOf(['claude', 'review', 'human-things-off-broadway-2026'], ['openai', 'review', 'human-things-off-broadway-2026'], ['gemini', null]);
  const out = await settleOne({ number: 7, body: body('Human Things') }, { voters: [], castVote, shows: SHOWS, runGh, apply: true, closeCard: null });
  assert.equal(out, 'approve');
  const run = flat(calls).find((c) => c.startsWith('workflow run process-review-submission.yml'));
  assert.match(run, /show_id=human-things-off-broadway-2026/);
  assert.match(run, /notify=true/);
  assert.ok(flat(calls).some((c) => c.includes('review-submission-vote dispatched')), 'the dispatched marker is written');
});

test('an issue already handed back is left alone (no second dispatch, no vote)', async () => {
  const { calls, runGh } = fakeGh([{ body: vote.marker('dispatched', 'hamlet-2026') }]);
  let voted = false;
  const out = await settleOne({ number: 8, body: body('Hamlet') }, { voters: [], castVote: async () => { voted = true; return []; }, shows: SHOWS, runGh, apply: true, closeCard: null });
  assert.equal(out, 'already-dispatched');
  assert.equal(voted, false);
  assert.equal(flat(calls).filter((c) => c.startsWith('workflow')).length, 0);
});

test('a majority saying not a review closes the issue and its card', async () => {
  const { calls, runGh } = fakeGh();
  const closed = [];
  const castVote = votesOf(['claude', 'not-review'], ['openai', 'not-review'], ['gemini', 'review', 'hamlet-2026']);
  const out = await settleOne({ number: 9, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh, apply: true, closeCard: (o) => { closed.push(o.issueNumber); return { closed: true, identifier: 'BRO-1' }; } });
  assert.equal(out, 'close-not-review');
  assert.ok(flat(calls).some((c) => c.includes('state=closed')));
  assert.deepEqual(closed, [9]);
});

test('a split vote retries, and the third unsettled vote closes the issue instead of waiting for a person', async () => {
  const split = votesOf(['claude', 'review', 'hamlet-2026'], ['openai', 'not-review']);
  const first = fakeGh();
  assert.equal(await settleOne({ number: 10, body: body('Hamlet') }, { voters: [], castVote: split, shows: SHOWS, runGh: first.runGh, apply: true, closeCard: null }), 'retry');
  assert.ok(flat(first.calls).some((c) => c.includes('review-submission-vote vote 1')));
  const third = fakeGh([{ body: vote.marker('vote', '1') }, { body: vote.marker('vote', '2') }]);
  assert.equal(await settleOne({ number: 10, body: body('Hamlet') }, { voters: [], castVote: split, shows: SHOWS, runGh: third.runGh, apply: true, closeCard: null }), 'close-unsettled');
  assert.ok(flat(third.calls).some((c) => c.includes('state=closed')));
});

test('a dry run votes but writes nothing', async () => {
  const { calls, runGh } = fakeGh();
  const castVote = votesOf(['claude', 'not-review'], ['openai', 'not-review']);
  assert.equal(await settleOne({ number: 11, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh, apply: false, closeCard: null }), 'close-not-review');
  assert.deepEqual(flat(calls).filter((c) => !c.includes('/comments?')), []);
});
