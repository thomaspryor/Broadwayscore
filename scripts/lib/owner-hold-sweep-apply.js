'use strict';

// Shared write boundary for the CLI. Every action reads comments immediately
// before deciding whether its planned mutation is still permitted (BRO-9698).
const sweep = require('./owner-hold-sweep.js');
const { fetchIssueComments } = require('./board-categories.js');

async function applySweepRow({ kind, row, before, linear, graphql = linear.graphql, now = new Date(), secret = null, todoId }) {
  const fresh = await linear.getIssue(row.identifier);
  if (!fresh || !before || fresh.description !== before.description || fresh.state.type !== before.state.type) return 'changed';
  const comments = await fetchIssueComments({ graphql, id: row.identifier });
  const issue = { ...before, ...fresh, comments };
  if (kind === 'release') {
    if (sweep.classifyHold(issue, { now, secret }).action !== 'release') return 'changed';
    const input = { description: sweep.releasedView(fresh, now).description };
    if (fresh.state.type === 'backlog' || fresh.state.name === 'Paused') input.stateId = todoId;
    await linear.updateIssue(fresh.id, input);
    await linear.createComment(fresh.id, sweep.releaseComment(now));
    return 'released';
  }
  if (kind === 'real-block') {
    const again = sweep.planRealBlockQuestions([issue], { now, secret, cap: 1 });
    if (!again.questions.length) return 'changed';
    // Tag first: if the description write fails, the sweep cannot nag again.
    await linear.createComment(fresh.id, `Question written by the owner-hold sweep (${sweep.REAL_BLOCK_TAG}): this card waits on something only the owner can give, so it now asks whether to keep it or close it. It is in "Waiting on you".`);
    await linear.updateIssue(fresh.id, { description: sweep.withQuestion(fresh.description, again.questions[0].question) });
    return 'asked';
  }
  if (kind !== 'ask') throw new Error(`Unknown sweep action: ${kind}`);
  const again = sweep.planSweep([issue], { now, secret, questions: { [row.identifier]: row.question } });
  if (!again.questions.length) return 'changed';
  await linear.updateIssue(fresh.id, { description: sweep.withQuestion(fresh.description, again.questions[0].question) });
  await linear.createComment(fresh.id, `Question written by the owner-hold sweep (${sweep.SWEEP_TAG}): this card needs a call only the owner can make, so it is now in "Waiting on you".`);
  return 'asked';
}

module.exports = { applySweepRow };
