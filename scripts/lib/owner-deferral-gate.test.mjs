import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const link = require('../../src/lib/owner-decision-link.js');
const { commentClearsOwnerGate } = require('./headless-dispatchability.js');
const { fetchOpenBoard, fetchIssueComments } = require('./board-categories.js');

const description = 'DECISION NEEDED: When should we proceed?\nOption A: Not now\nOption B: Proceed\nPARKED: needs owner decision';
function board() {
  const issue = { id: '1', identifier: 'BRO-7', title: 'Work', description, state: { name: 'Paused', type: 'backlog' }, labels: { nodes: [{ id: 'l', name: 'awaiting-owner' }] }, team: { states: { nodes: [{ id: 'todo', name: 'Todo' }] } }, comments: { nodes: [] } };
  const updates = [];
  const graphql = async (query, vars) => {
    if (query.includes('commentCreate')) { const c = { id: 'c', body: vars.input.body.replace(/([\\`*_{}[\]()#+\-.!<>~|:])/g, '\\$1'), createdAt: '2026-12-20T00:00:00Z' }; issue.comments.nodes.push(c); return { commentCreate: { success: true, comment: c } }; }
    if (query.includes('issueUpdate')) { updates.push(vars.input); return { issueUpdate: { success: true } }; }
    return { issue };
  };
  return { issue, updates, graphql };
}
test('deferred answer and repair retain the owner hold; a real answer releases it', async () => {
  for (const [choiceKey, shouldMove] of [['a', false], ['b', true], ['own', false]]) {
    const b = board();
    const args = { graphql: b.graphql, id: 'BRO-7', hash: link.questionHash(link.markerLines(description)[0].question), secret: 'test', choiceKey, text: choiceKey === 'own' ? 'Not now' : '' };
    const result = await link.recordAnswer(args);
    assert.equal(result.moved, shouldMove);
    if (!shouldMove) { assert.equal(b.updates.length, 0); await link.recordAnswer(args); assert.equal(b.updates.length, 0); }
    else assert.equal(b.updates[0].stateId, 'todo');
  }
});
test('newest deferred decision does not clear the gate', () => {
  const answer = (choice) => `**Owner decision** (answered by the owner through the email link, 2026-12-20 UTC)\n\nChose: ${choice}`;
  assert.equal(commentClearsOwnerGate([answer('Proceed'), answer('Not now')]), false);
  assert.equal(commentClearsOwnerGate([answer('Not now'), answer('Proceed')]), true);
  assert.equal(commentClearsOwnerGate([answer('Not now')]), false);
  assert.equal(commentClearsOwnerGate(['OWNER ANSWER: Not now']), false);
  assert.equal(commentClearsOwnerGate(['OWNER ANSWER: proceed']), true);
  const escaped = answer('Not now').replace(/([\\`*_{}[\]()#+\-.!<>~|:])/g, '\\$1');
  assert.equal(commentClearsOwnerGate([escaped]), false);
});
test('board and reread follow comment pages, and refuse a missing page', async () => {
  const page = { nodes: [{ body: 'older', createdAt: '2026-01-01' }], pageInfo: { hasNextPage: true, endCursor: 'p1' } };
  const graphql = async (q, v) => q.includes('OpenBoard') ? { issues: { nodes: [{ identifier: 'BRO-7', comments: page }], pageInfo: { hasNextPage: false } } } : { issue: { comments: v.after ? { nodes: [{ body: 'Not now', createdAt: '2026-12-20' }], pageInfo: { hasNextPage: false } } : page } };
  assert.equal((await fetchOpenBoard({ graphql }))[0].comments.nodes.length, 2);
  assert.equal((await fetchIssueComments({ graphql, id: 'BRO-7' })).nodes.length, 2);
  await assert.rejects(fetchIssueComments({ graphql: async () => ({}), id: 'BRO-7' }), /Incomplete comments/);
});

// BRO-9670 review fixes: own-words replies and the headless gate ordering.
import { answerDeferral as __ad } from './card-not-before.js';
test('own-words reply: deferral on a later quoted line is read', () => {
  assert.ok(__ad('Chose: Own words\n> Thanks!\n> Not now, ask me in January'));
});
test('own-words reply: an approval that mentions "not yet" later is not a deferral', () => {
  assert.equal(__ad('Chose: Own words\n> Approved, go ahead. Items not yet shipped can wait'), null);
});
