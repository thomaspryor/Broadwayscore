// BRO-9470 (Dec 17): the morning digest emailed Tom three asks that the chat-first sweep never saw: a
// decision held as "unclear" (West End 2015-16 closing dates) and an owner "Review queue" card. The sweep
// (--not-in-chat) must cover every ask the emails can show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildRows } = require('../../scripts/call-sheet-rows.js');
const { openOwnerDecisions } = require('../../scripts/lib/owner-decision-notify.js');

const now = Date.parse('2026-12-17T13:00:00Z');
const old = '2026-12-10T00:00:00Z';
const unclear = {
  identifier: 'BRO-6298', title: 'West End history 2015-16', priority: 2, url: 'https://linear.app/x/BRO-6298',
  createdAt: '2026-10-26T07:23:11Z', updatedAt: old, state: { name: 'Todo', type: 'unstarted' }, labels: { nodes: [] },
  description: fs.readFileSync(new URL('../fixtures/bro-9470/unclear-ask-description.md', import.meta.url), 'utf8'),
  comments: { nodes: [] },
};
const reviewQueue = {
  identifier: 'BRO-3235', title: 'Child claude sessions inherit the tab id', priority: 3, url: 'https://linear.app/x/BRO-3235',
  createdAt: '2026-09-13T00:00:00Z', updatedAt: old, state: { name: 'In Review', type: 'started' }, labels: { nodes: [] },
  description: 'Hook work.\n\nDECISION NEEDED: Keep "Child claude sessions" waiting for you, or close it?\nWhy this is your call: it needs the owner\'s Mac.\nOption A, keep it: it stays parked.\nOption B, close it: the board gets lighter.\nMy recommendation: B.\nDefault: it stays parked.',
  comments: { nodes: [] },
};

test('the real Dec 17 closing-dates ask is held as unclear, so the plain list skips it', () => {
  const d = openOwnerDecisions([unclear], { now }).find((x) => x.identifier === 'BRO-6298');
  assert.ok(d && d.unclear, 'fixture must reproduce the unclear hold');
  assert.equal(buildRows([unclear], { now }).length, 0);
});

test('allSources lists held-as-unclear asks and owner review-queue cards, tagged by source', () => {
  const rows = buildRows([unclear, reviewQueue], { now, allSources: true });
  const by = Object.fromEntries(rows.map((r) => [r.card, r]));
  assert.equal(by['BRO-6298'].source, 'decision-unclear');
  assert.equal(by['BRO-3235'].source, 'review-queue');
  assert.match(by['BRO-3235'].question, /waiting for you, or close it/);
  assert.equal(by['BRO-3235'].chatPostedAt, null);
});

test('a review-queue card already posted to the chat is marked, so --not-in-chat drops it', () => {
  const chatFirst = require('../../scripts/lib/owner-ask-chat-first.js');
  const [row] = buildRows([reviewQueue], { now, allSources: true });
  const posted = { ...reviewQueue, comments: { nodes: [{ createdAt: '2026-12-17T12:00:00Z', body: chatFirst.postedComment(chatFirst.revisionOf(row.question), 'https://claude.ai/x') }] } };
  const [again] = buildRows([posted], { now, allSources: true });
  assert.ok(again.chatPostedAt);
});

test('chatRevision is the hash the sweep checks, even for a question longer than the 220-char cap', () => {
  const chatFirst = require('../../scripts/lib/owner-ask-chat-first.js');
  const long = 'Should we ' + 'really '.repeat(50) + 'do it?';
  const issue = { ...reviewQueue, identifier: 'BRO-1', state: { name: 'Todo', type: 'unstarted' },
    description: `DECISION NEEDED: ${long}\nOption A - yes: it happens.\nOption B - no: it does not.\nMy recommendation: A.\nDefault: nothing.` };
  const [row] = buildRows([issue], { now, allSources: true });
  const posted = { ...issue, comments: { nodes: [{ createdAt: '2026-12-17T12:00:00Z', body: chatFirst.postedComment(row.chatRevision, 'https://claude.ai/x') }] } };
  assert.ok(buildRows([posted], { now, allSources: true })[0].chatPostedAt, 'a mark written with row.chatRevision must be seen by the sweep');
});
