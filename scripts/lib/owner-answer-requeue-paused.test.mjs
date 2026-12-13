// An owner answer must put a not-started card back in the worker queue, whatever its backlog-type state is
// called. BRO-9103 sat in "Paused" (a backlog-type state) for two days after the owner approved it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { todoStateId } = require('../../src/lib/owner-decision-link.js');

const states = [
  { id: 's-todo', name: 'Todo', type: 'unstarted' }, { id: 's-paused', name: 'Paused', type: 'backlog' },
  { id: 's-backlog', name: 'Backlog', type: 'backlog' }, { id: 's-prog', name: 'In Progress', type: 'started' },
  { id: 's-done', name: 'Done', type: 'completed' },
];
const card = (name) => ({ state: states.find((s) => s.name === name), team: { states: { nodes: states } } });

test('answered Paused and Backlog cards go to Todo', () => {
  assert.equal(todoStateId(card('Paused'), false, null), 's-todo');
  assert.equal(todoStateId(card('Backlog'), false, null), 's-todo');
});

test('a card already being worked, queued or done stays put', () => {
  for (const n of ['In Progress', 'Todo', 'Done']) assert.equal(todoStateId(card(n), false, null), null, n);
});

test('an approved visual change stays where it is (the lander ships it)', () => {
  assert.equal(todoStateId(card('Paused'), true, { hold: 'x' }), null);
});

test('state without a type falls back to the name', () => {
  const c = { state: { name: 'Paused' }, team: { states: { nodes: states } } };
  assert.equal(todoStateId(c, false, null), 's-todo');
});

const { ANSWERED_LINE } = require('../../src/lib/owner-decision-link.js');
const paused = (description) => ({ ...card('Paused'), description });

test('a Paused card with another open question or a PARKED line stays Paused', () => {
  assert.equal(todoStateId(paused(`${ANSWERED_LINE}\nDECISION NEEDED: Should we also do X?`), false, null), null);
  assert.equal(todoStateId(paused(`${ANSWERED_LINE}\nPARKED: work already finished, needs a human yes/no`), false, null), null);
});

test('a Paused card whose only hold was the answered question goes to Todo', () => {
  assert.equal(todoStateId(paused(`## Problem\n${ANSWERED_LINE}\nUNPARKED (owner-answered): owner decision`), false, null), 's-todo');
});

test('the post-answer description wins over the stale one', () => {
  const c = paused('DECISION NEEDED: Approve?');
  assert.equal(todoStateId(c, false, null), null);
  assert.equal(todoStateId(c, false, null, ANSWERED_LINE), 's-todo');
});
