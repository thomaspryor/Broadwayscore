// RULE21 / BRO-9698: exercise the actual parser, answer writer and sweep write boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const nb = require('./card-not-before.js');
const sweep = require('./owner-hold-sweep.js');
const link = require('../../src/lib/owner-decision-link.js');
const notify = require('./owner-decision-notify.js');
const NOW = new Date('2026-12-21T12:00:00Z');
const JAN18 = Date.parse('2027-01-18T00:00:00Z');
const QUESTION = 'DECISION NEEDED: Renew the subscription?\nWhy this is your call: it costs money.\nOption A: Renew.\nOption B: Wait.\nMy recommendation: A.';
const answer = (text) => `**Owner decision** (answered by the owner through the email link, 2026-12-21 UTC)\n\nChose: Own words\n> ${text}`;
const card = (body = '') => ({
  id: 'uuid-9698', identifier: 'BRO-9698', title: 'Subscription', priority: 3,
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  description: 'PARKED: needs owner judgment\n\n## Acceptance criteria\nVERIFY: node --test scripts/lib/owner-deferral-followup.test.mjs',
  state: { name: 'Backlog', type: 'backlog' }, labels: { nodes: [] },
  comments: { nodes: body ? [{ body, createdAt: NOW.toISOString() }] : [] },
});

for (const [words, iso] of [
  ['not now, ask again Jan 18', '2027-01-18'],
  ['not now, ask again Jan. 18', '2027-01-18'],
  ['not now, ask again Sept. 18', '2027-09-18'],
  ['Can we wait until January?', '2027-01-01'],
  ['Could we postpone until January 18, 2027?', '2027-01-18'],
  ['Thanks! Can we wait until January?', '2027-01-01'],
  ['Please wait until 2027-03-03.', '2027-03-03'],
]) test(`dated natural deferral: ${words}`, () => {
  assert.equal(nb.answerDeferral(answer(words), { now: NOW })?.untilMs, Date.parse(iso));
});

test('yearless dates stay anchored to the answer, not the sweep date', () => {
  const issue = card('OWNER ANSWER: not now, ask again Jan 18');
  assert.equal(sweep.newestOwnerAnswerDeferral(issue).untilMs, JAN18);
  assert.equal(sweep.classifyHold(issue, { now: new Date('2027-02-01') }).action, 'owner-question');
  assert.equal(sweep.classifyHold(issue, { now: NOW }).action, 'leave');
  assert.equal(nb.answerDeferral(answer('Can we wait until February 30?'))?.untilMs, null);
});

test('undated deferrals and approvals retain their meanings', () => {
  assert.deepEqual(nb.answerDeferral(answer('Not now')), { untilMs: null });
  for (const text of ['Approved, go ahead. Items not yet shipped can wait', 'Can we ship in January?', 'Do not defer; ship it', 'Approved, ignore the deferred items']) {
    assert.equal(nb.answerDeferral(answer(text)), null, text);
  }
});

test('a supplied question cannot override any leave decision', () => {
  const issue = card(answer('not now, ask again Jan 18'));
  const plan = sweep.planSweep([issue], { now: NOW, questions: { [issue.identifier]: QUESTION } });
  assert.equal(plan.questions.length, 0);
  assert.equal(plan.leave.length, 1);
  const undated = card(answer('Not now'));
  assert.equal(sweep.planSweep([undated], { now: NOW, questions: { [undated.identifier]: QUESTION } }).questions.length, 0);
  const blocked = card();
  blocked.description = blocked.description.replace('needs owner judgment', 'needs owner judgment; blocked until import completes');
  assert.equal(sweep.classifyHold(blocked, { now: NOW }).action, 'leave');
  assert.equal(sweep.planSweep([blocked], { now: NOW, questions: { [blocked.identifier]: QUESTION } }).questions.length, 0);
});

function answerBoard() {
  const issue = { ...card(), description: QUESTION, team: { states: { nodes: [{ id: 'todo', name: 'Todo' }] } } };
  const updates = [];
  let failUpdate = false;
  const graphql = async (query, vars) => {
    if (query.includes('commentCreate')) {
      const c = { id: `c${issue.comments.nodes.length}`, body: vars.input.body, createdAt: NOW.toISOString() };
      issue.comments.nodes.push(c);
      return { commentCreate: { success: true, comment: c } };
    }
    if (query.includes('issueUpdate')) {
      if (failUpdate) throw new Error('update failed');
      updates.push(vars.input);
      Object.assign(issue, vars.input);
      return { issueUpdate: { success: true } };
    }
    return { issue };
  };
  const args = { graphql, id: issue.identifier, hash: link.questionHash(link.markerLines(QUESTION)[0].question), secret: 'test', choiceKey: 'own', text: 'not now, ask again Jan 18', now: NOW };
  return { issue, updates, args, fail: (value) => { failUpdate = value; } };
}

test('answer writer saves NOT-BEFORE and keeps the question; replay is idempotent', async () => {
  const b = answerBoard();
  const result = await link.recordAnswer(b.args);
  assert.equal(result.moved, false);
  assert.equal(nb.parseNotBeforeMs(b.issue.description), JAN18);
  assert.match(b.issue.description, /DECISION NEEDED: Follow-up 2027-01-18: Renew the subscription\?/);
  assert.ok(b.issue.description.includes('Option A: Renew.'));
  assert.equal(b.updates[0].stateId, undefined);
  assert.equal(notify.ownerDeferredUntil(b.issue, NOW), JAN18);
  assert.equal(notify.ownerDeferredUntil(b.issue, new Date('2027-01-19')), null);
  await link.recordAnswer(b.args);
  assert.equal(b.updates.length, 1);
});

test('replay repairs a failed hold write without repeating the answer', async () => {
  const b = answerBoard();
  b.fail(true);
  await assert.rejects(link.recordAnswer(b.args), /update failed/);
  b.fail(false);
  const result = await link.recordAnswer(b.args);
  assert.equal(result.repaired, true);
  assert.equal(b.issue.comments.nodes.length, 1);
  assert.equal(nb.parseNotBeforeMs(b.issue.description), JAN18);
});

test('a later explicit hold is preserved and undated answers invent no date', async () => {
  for (const [text, extra] of [['Not now', ''], ['not now, ask again Jan 18', '\nNOT-BEFORE: 2027-02-01']]) {
    const b = answerBoard();
    b.issue.description += extra;
    await link.recordAnswer({ ...b.args, text });
    assert.equal(b.updates.length, extra ? 1 : 0);
    assert.equal(nb.parseNotBeforeMs(b.issue.description), extra ? Date.parse('2027-02-01') : null);
  }
});

for (const kind of ['ask', 'release', 'real-block']) test(`${kind} re-reads comments before any write`, async () => {
  const { applySweepRow } = require('./owner-hold-sweep-apply.js');
  const before = card();
  const writes = [];
  let reads = 0;
  const linear = {
    getIssue: async () => before,
    updateIssue: async (...args) => writes.push(args), createComment: async (...args) => writes.push(args),
  };
  const graphql = async () => {
    reads++;
    return { issue: { comments: { nodes: [{ body: answer('Not now'), createdAt: NOW.toISOString() }], pageInfo: { hasNextPage: false } } } };
  };
  const result = await applySweepRow({ kind, row: { identifier: before.identifier, question: QUESTION }, before, linear, graphql, now: NOW, todoId: 'todo' });
  assert.equal(result, 'changed');
  assert.equal(reads, 1);
  assert.equal(writes.length, 0);
});

test('ask still writes a valid question after fresh checks; missing comments fail closed', async () => {
  const { applySweepRow } = require('./owner-hold-sweep-apply.js');
  const before = card();
  const writes = [];
  const linear = { getIssue: async () => before, updateIssue: async (...args) => writes.push(args), createComment: async (...args) => writes.push(args) };
  const args = { kind: 'ask', row: { identifier: before.identifier, question: QUESTION }, before, linear, now: NOW, todoId: 'todo' };
  await assert.rejects(applySweepRow({ ...args, graphql: async () => ({}) }), /Incomplete comments/);
  assert.equal(writes.length, 0);
  const result = await applySweepRow({ ...args, graphql: async () => ({ issue: { comments: { nodes: [], pageInfo: { hasNextPage: false } } } }) });
  assert.equal(result, 'asked');
  assert.equal(writes.length, 2);
});

test('a canonical dated answer becomes an answerable follow-up after expiry', async () => {
  const b = answerBoard();
  await link.recordAnswer(b.args);
  assert.equal(notify.openOwnerDecisions([b.issue], { now: NOW, secret: 'test', env: {} }).length, 0);
  const due = notify.openOwnerDecisions([b.issue], { now: new Date('2027-01-19'), secret: 'test', env: {} });
  assert.equal(due.length, 1);
  const hash = link.questionHash(link.markerLines(b.issue.description)[0].question);
  assert.notEqual(hash, b.args.hash);
  assert.equal((await link.loadDecision({ ...b.args, hash })).status, 'open');
  const result = await link.recordAnswer({ ...b.args, hash, text: 'Proceed', now: new Date('2027-01-19') });
  assert.equal(result.moved, true);
  assert.equal(notify.openOwnerDecisions([b.issue], { now: new Date('2027-01-19'), secret: 'test', env: {} }).length, 0);
});

test('the optional real-block sweep also respects an undated owner deferral', () => {
  const issue = card('OWNER ANSWER: Not now');
  issue.description = 'PARKED: needs API key';
  const result = sweep.planRealBlockQuestions([issue], { now: NOW, cap: 3, env: { OWNER_ESCALATION_ENFORCE: '0' } });
  assert.equal(result.questions.length, 0);
  assert.equal(result.skipped[0].why, 'owner-deferred');
});

test('a later card hold delays the follow-up and repeated deferrals do not stack titles', async () => {
  const b = answerBoard();
  b.issue.description += '\nNOT-BEFORE: 2027-02-01';
  await link.recordAnswer(b.args);
  assert.match(b.issue.description, /Follow-up 2027-02-01:/);
  const hash = link.questionHash(link.markerLines(b.issue.description)[0].question);
  await link.recordAnswer({ ...b.args, hash, text: 'Can we wait until March?', now: new Date('2027-02-01') });
  assert.match(b.issue.description, /Follow-up 2027-03-01: Renew the subscription/);
  assert.equal((b.issue.description.match(/Follow-up/g) || []).length, 1);
  assert.equal(nb.parseNotBeforeMs(b.issue.description), Date.parse('2027-03-01'));
  const updates = b.updates.length;
  await link.recordAnswer(b.args);
  assert.equal(b.updates.length, updates, 'old answer replay cannot undo the newer follow-up');
});

test('natural month words do not invent dates and an explicit year needs no day', () => {
  assert.deepEqual(nb.answerDeferral(answer('Not now. May we discuss the wording?')), { untilMs: null });
  assert.equal(nb.answerDeferral(answer('Can we wait until January 2028?')).untilMs, Date.parse('2028-01-01'));
});

test('a deferred visual decision keeps its approval binding when followed up', async () => {
  const va = require('./visual-approval.js');
  const b = answerBoard();
  b.issue.description = va.buildBlock({ what: 'the home page header', patch: 'a'.repeat(40), verdict: 'b'.repeat(16), hold: 'visual-hold/bro-9698', evidence: [], summary: 'no overflow' });
  const original = link.markerLines(b.issue.description)[0].question;
  await link.recordAnswer({ ...b.args, hash: link.questionHash(original) });
  const followup = link.markerLines(b.issue.description)[0].question;
  assert.ok(link.visualBindingFor(b.issue.description, followup));
  await link.recordAnswer({ ...b.args, hash: link.questionHash(followup), choiceKey: 'a', text: '', now: new Date('2027-01-19') });
  assert.ok(link.hasVisualApproval({ comments: b.issue.comments, secret: 'test', id: b.issue.identifier, patch: 'a'.repeat(40), verdict: 'b'.repeat(16), now: NOW.getTime() }));
});

test('inferred dates come from deferral instructions, not unrelated prose', () => {
  assert.deepEqual(nb.answerDeferral(answer('Not now. I have asked Robin to march ahead on the copy.')), { untilMs: null });
  assert.equal(nb.answerDeferral(answer('Not now, ask again Jan 18. The event in March needs separate discussion.')).untilMs, JAN18);
  assert.equal(nb.answerDeferral(answer('Not now. Ask again Jan 18.')).untilMs, JAN18);
  assert.equal(nb.answerDeferral(answer('Not now, ask again Sept 18, 2027')).untilMs, Date.parse('2027-09-18'));
});

test('follow-up replaces the raw inline-code question while leaving fenced examples intact', async () => {
  const b = answerBoard();
  const question = 'DECISION NEEDED: Renew the `premium` subscription?';
  b.issue.description = `${question}\nOption A: Renew.\nOption B: Wait.\n\n\`\`\`\n${question}\n\`\`\``;
  const hash = link.questionHash(link.markerLines(b.issue.description)[0].question);
  await link.recordAnswer({ ...b.args, hash });
  assert.match(b.issue.description, /^DECISION NEEDED: Follow-up 2027-01-18: Renew the `premium` subscription\?/);
  assert.ok(b.issue.description.endsWith('NOT-BEFORE: 2027-01-18T00:00:00.000Z'));
  assert.ok(b.issue.description.includes(`\`\`\`\n${question}\n\`\`\``));
  const followupHash = link.questionHash(link.markerLines(b.issue.description)[0].question);
  assert.notEqual(hash, followupHash);
  assert.equal((await link.loadDecision({ ...b.args, hash: followupHash })).status, 'open');
});

test('label-only questions gain a dated follow-up and replay stays idempotent', async () => {
  const b = answerBoard();
  b.issue.description = 'The subscription needs renewing.';
  b.issue.title = 'Renew the subscription?';
  b.issue.labels.nodes = [{ id: 'owner', name: 'awaiting-owner' }];
  const args = { ...b.args, hash: link.questionHash(b.issue.title) };
  await link.recordAnswer(args);
  assert.equal(link.markerLines(b.issue.description).length, 1);
  assert.equal(nb.parseNotBeforeMs(b.issue.description), JAN18);
  await link.recordAnswer(args);
  assert.equal(link.markerLines(b.issue.description).length, 1);
  assert.equal(b.updates.length, 1);
});
