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
const OPEN_HOLD = { state: 'open', title: '[Review Submission] Outlet review', labels: [{ name: 'needs-manual-review' }] };
const fakeGh = (comments = [], { live = OPEN_HOLD, failWorkflow = false } = {}) => {
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    if (args[0] === 'workflow' && failWorkflow) { const e = new Error(`Command failed: gh ${args.join(' ')}`); e.status = 1; throw e; }
    if (args[1] && String(args[1]).includes('/comments?')) return JSON.stringify(comments);
    if (args[0] === 'api' && /issues\/\d+$/.test(String(args[1]))) return JSON.stringify(live);
    return '{}';
  };
  return { calls, runGh };
};
const HOUR = 3600 * 1000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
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

test('an issue handed back in the last day is left alone (no second dispatch, no vote)', async () => {
  const { calls, runGh } = fakeGh([{ body: vote.marker('dispatched', 'hamlet-2026'), created_at: ago(2 * HOUR) }]);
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

test('a re-run that never landed is voted on again after a day, and two that never landed close the issue', async () => {
  const castVote = votesOf(['claude', 'review', 'hamlet-2026'], ['openai', 'review', 'hamlet-2026']);
  const once = fakeGh([{ body: vote.marker('dispatched', 'hamlet-2026'), created_at: ago(30 * HOUR) }]);
  assert.equal(await settleOne({ number: 12, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh: once.runGh, apply: true, closeCard: null }), 'approve');
  const twice = fakeGh([{ body: vote.marker('dispatched', 'x'), created_at: ago(60 * HOUR) }, { body: vote.marker('dispatched', 'x'), created_at: ago(30 * HOUR) }]);
  assert.equal(await settleOne({ number: 12, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh: twice.runGh, apply: true, closeCard: null }), 'close-unsettled');
});

test('a failed dispatch leaves no marker, so the next run tries again; no command line reaches the log', async () => {
  const { calls, runGh } = fakeGh([], { failWorkflow: true });
  const castVote = votesOf(['claude', 'review', 'hamlet-2026'], ['openai', 'review', 'hamlet-2026']);
  await assert.rejects(settleOne({ number: 13, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh, apply: true, closeCard: null }));
  assert.equal(flat(calls).filter((c) => c.includes('review-submission-vote')).length, 0);
});

test('a model outage does not use up an attempt', async () => {
  const { calls, runGh } = fakeGh();
  const castVote = votesOf(['claude', 'review', 'hamlet-2026'], ['openai', null], ['gemini', null]);
  assert.equal(await settleOne({ number: 14, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh, apply: true, closeCard: null }), 'retry');
  assert.equal(flat(calls).filter((c) => c.includes('-X')).length, 0, 'nothing written');
});

test('none of the listed productions asks for the title and adds the show, never the ruled-out one', async () => {
  const { calls, runGh } = fakeGh();
  let round = 0;
  const castVote = async () => (++round === 1
    ? [{ model: 'claude', verdict: { verdict: 'review', show: null } }, { model: 'openai', verdict: { verdict: 'review', show: null } }]
    : [{ model: 'claude', verdict: { verdict: 'review', show: 'Hamlet' } }, { model: 'openai', verdict: { verdict: 'review', show: 'Hamlet' } }]);
  assert.equal(await settleOne({ number: 15, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh, apply: true, closeCard: null }), 'add-show');
  assert.ok(flat(calls).some((c) => c.startsWith('workflow run add-requested-show.yml')));
});

test('an issue the validator moved on since it was listed is not closed', async () => {
  const { calls, runGh } = fakeGh([], { live: { ...OPEN_HOLD, labels: [{ name: 'needs-manual-review' }, { name: 'approved' }] } });
  const castVote = votesOf(['claude', 'not-review'], ['openai', 'not-review']);
  await settleOne({ number: 16, body: body('Hamlet') }, { voters: [], castVote, shows: SHOWS, runGh, apply: true, closeCard: null });
  assert.equal(flat(calls).filter((c) => c.includes('state=closed') || c.includes('-X POST')).length, 0);
});
