// BRO-8681: Call Sheet rows carry the card link, the asking session link and the card's options.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildRows, rowId } = require('./call-sheet-rows.js');

const decisionCard = {
  identifier: 'BRO-1',
  title: 'Pick a sign-in design',
  url: 'https://linear.app/x/issue/BRO-1',
  priority: 2,
  createdAt: '2026-11-01T00:00:00Z',
  description: [
    'DECISION NEEDED: Which sign-in design should ship?',
    'Why this is your call: it is a taste call.',
    'Option A — Compact: quick / less room for benefits',
    'Option B — Benefits first: explains value / taller box',
    'My recommendation: A because it is faster.',
    'Default: A ships Friday.',
  ].join('\n'),
  labels: { nodes: [] },
  comments: { nodes: [
    { id: 'c1', createdAt: '2026-11-01T01:00:00Z', body: 'Working.\n<!-- session: https://claude.ai/code/session_01AAA -->' },
    { id: 'c2', createdAt: '2026-11-02T01:00:00Z', body: 'DECISION NEEDED: Which sign-in design should ship?\n<!-- session: https://claude.ai/code/session_01BBB -->' },
    { id: 'c3', createdAt: '2026-11-03T01:00:00Z', body: 'Emailed the owner about this.\n<!-- session: https://claude.ai/code/session_01CCC -->' },
  ] },
};

const plainCard = { identifier: 'BRO-2', title: 'Ordinary work', description: 'Just do it.', labels: { nodes: [] }, comments: { nodes: [] } };
const labelledCard = { identifier: 'BRO-3', title: 'Waiting on owner', description: 'Needs a password.', url: 'u3', labels: { nodes: [{ id: 'l', name: 'awaiting-owner' }] }, comments: { nodes: [] } };

test('only cards waiting on the owner become rows', () => {
  const rows = buildRows([decisionCard, plainCard, labelledCard]);
  assert.deepEqual(rows.map((r) => r.card).sort(), ['BRO-1', 'BRO-3']);
});

test('a row links the card and the session that asked the decision', () => {
  const [row] = buildRows([decisionCard]);
  assert.equal(row.id, 'c-bro-1');
  assert.equal(row.cardUrl, 'https://linear.app/x/issue/BRO-1');
  // The comment carrying the DECISION NEEDED block wins; batch-sender comments are skipped.
  assert.equal(row.sessionUrl, 'https://claude.ai/code/session_01BBB');
});

test('a row carries the question, options, recommendation and default', () => {
  const [row] = buildRows([decisionCard]);
  assert.match(row.question, /sign-in design/);
  assert.deepEqual(row.options.map((o) => o.key), ['A', 'B']);
  assert.equal(row.options[0].name, 'Compact');
  assert.match(row.recommendation, /^A because/);
  assert.match(row.defaultLine, /Friday/);
});

test('a card naming no session gets a null sessionUrl, not a guess', () => {
  const [row] = buildRows([labelledCard]);
  assert.equal(row.sessionUrl, null);
  assert.equal(row.cardUrl, 'u3');
});

test('row ids match the ids already on the Call Sheet', () => {
  assert.equal(rowId('BRO-8526'), 'c-bro-8526');
});
