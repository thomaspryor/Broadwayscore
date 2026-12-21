import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerAskDecision } from '../../scripts/lib/session-fanout-guards.mjs';

const now = Date.now();
const child = 'https://claude.ai/code/session_child';
const view = { firstPrompt: 'Claim BRO-9573', events: [
  { kind: 'in', text: 'Claim BRO-9573' },
  { kind: 'in', text: "REPORT-BACK BRO-9578: held on visual-hold/bro-9578 for the owner's yes; real-site screenshots shown to the owner here." },
  { kind: 'say', text: 'Checking the remaining work.' },
] };
const cards = new Map([['BRO-9578', { identifier: 'BRO-9578', comments: { nodes: [
  { body: `Claimed by ${child} at ${new Date(now - 60000).toISOString()}`, createdAt: new Date(now - 60000).toISOString() },
] } }]]);
const decide = (closing) => ownerAskDecision({ view, closing, cards, selfRef: 'https://claude.ai/code/session_parent', nowMs: now }).decision;

test('unrelated decisions do not inherit a child status relay', () => {
  assert.equal(decide('DECISION NEEDED: BRO-9579 choose upcoming headings?\nDefault: keep current.\n\nBRO-9578: Your answer on screenshots is waiting on its card.'), 'allow');
  assert.equal(decide('DECISION NEEDED: BRO-9579 choose upcoming headings?\nDefault: keep current.'), 'allow');
});

test('a parent cannot repeat the child approval', () => {
  assert.equal(decide('DECISION NEEDED: BRO-9578 approve the screenshots?\nDefault: wait.'), 'block');
  assert.equal(decide('DECISION NEEDED: approve the screenshots?\nDefault: wait.'), 'block');
  assert.equal(decide('DECISION NEEDED: BRO-9579 choose headings?\nDefault: keep.\n\nDECISION NEEDED: approve the screenshots?\nDefault: wait.'), 'block');
});

test('a plain waiting line does not make an unrelated unnamed decision a repeat ask', () => {
  assert.equal(decide('BRO-9578: Your answer is waiting on its card.\n\nDECISION NEEDED: choose upcoming headings?\nDefault: keep.'), 'allow');
  assert.equal(decide('DECISION NEEDED: choose upcoming headings?\nDefault: keep.'), 'allow');
});
