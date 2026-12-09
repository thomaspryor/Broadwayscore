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
  const [row] = buildRows([decisionCard], { now: Date.parse('2026-11-05T00:00:00Z') });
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

const { revisionOf, deepenComments, fetchOpenIssues } = require('./call-sheet-rows.js');

test('a short owner reply after the question flags the row as maybe answered', () => {
  const now = Date.parse('2026-11-02T03:00:00Z');
  const answered = { ...decisionCard, comments: { nodes: [
    ...decisionCard.comments.nodes.slice(0, 2),
    { id: 'c9', createdAt: '2026-11-02T02:00:00Z', body: 'A' },
  ] } };
  assert.equal(buildRows([answered], { now })[0].maybeAnswered, true);
  assert.equal(buildRows([decisionCard], { now })[0].maybeAnswered, false);
});

test('the revision changes when the card asks a new question', () => {
  const [a] = buildRows([decisionCard]);
  const changed = { ...decisionCard, description: decisionCard.description.replace('Which sign-in design', 'Which colour') };
  const [b] = buildRows([changed]);
  assert.equal(a.revision, revisionOf({ question: a.question }));
  assert.notEqual(a.revision, b.revision);
});

test('a decision card with a full comment page is re-read whole; other cards are left alone', async () => {
  const many = Array.from({ length: 100 }, (_, n) => ({ id: `x${n}`, createdAt: '2026-11-05T00:00:00Z', body: 'noise' }));
  const busy = { ...decisionCard, comments: { nodes: many } };
  const busyPlain = { ...plainCard, comments: { nodes: many } };
  const asked = [];
  const out = await deepenComments([busy, busyPlain], async (ids) => { asked.push(...ids); return new Map([['BRO-1', decisionCard.comments.nodes]]); }, 'BRO');
  assert.deepEqual(asked, ['BRO-1']);
  assert.equal(buildRows(out, { now: Date.parse('2026-11-05T00:00:00Z') })[0].sessionUrl, 'https://claude.ai/code/session_01BBB');
});

test('open issues are read across pages, and a runaway list is refused rather than cut short', async () => {
  let call = 0;
  const two = await fetchOpenIssues(async () => ({ issues: { nodes: [{ identifier: `BRO-${++call}` }], pageInfo: { hasNextPage: call < 2, endCursor: 'c' } } }), 'BRO');
  assert.deepEqual(two.map((i) => i.identifier), ['BRO-1', 'BRO-2']);
  await assert.rejects(fetchOpenIssues(async () => ({ issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'c' } } }), 'BRO'), /too many open issues/);
});
