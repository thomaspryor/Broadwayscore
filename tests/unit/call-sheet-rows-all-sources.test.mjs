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
const { postedComment } = require('../../scripts/lib/owner-ask-chat-first.js');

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

// BRO-9470 (Dec 17, second pass): cards parked "for the owner" with no question never reached Tom. The
// owner-hold sweep only logged them. Real shapes: BRO-8769 (answered in chat, still parked) and BRO-771
// (a password/money/accounts park).
const parked = (n, park, over = {}) => ({
  identifier: `BRO-${n}`, title: `Card ${n}`, priority: 3, url: `https://linear.app/x/BRO-${n}`,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: old, state: { name: 'Backlog', type: 'backlog' }, labels: { nodes: [] },
  description: `PARKED: ${park}\n\n## Acceptance criteria\nVERIFY: node --test scripts/lib/foo.test.mjs`, comments: { nodes: [] }, ...over,
});

test('allSources lists owner-held cards with no question and real-block parks, once per park reason', () => {
  const held = parked(81, 'needs the owner to run the iPhone simulator on the Mac and pick a design');
  const block = parked(771, "needs StubHub Catalog API credentials; StubHub's developer portal signup is broken");
  const rows = buildRows([held, block], { now, allSources: true });
  const by = Object.fromEntries(rows.map((r) => [r.card, r]));
  assert.equal(by['BRO-81'].source, 'held-no-question');
  assert.equal(by['BRO-771'].source, 'held-real-block');
  assert.match(by['BRO-771'].question, /^Still waiting on you\? Card 771 \(parked: needs StubHub/);
  assert.equal(buildRows([held, block], { now }).length, 0, 'the email list stays as it was');
  const marked = { ...block, comments: { nodes: [{ body: postedComment(by['BRO-771'].chatRevision, 'https://claude.ai/t'), createdAt: '2026-12-17T12:00:00Z' }] } };
  assert.ok(buildRows([marked], { now, allSources: true })[0].chatPostedAt, 'a chat mark for this park reason hides it');
  const cleared = (at) => ({ ...block, comments: { nodes: [{ body: 'OWNER-CLEARED: Tom said ask at launch.', createdAt: at }] } });
  assert.equal(buildRows([cleared('2026-12-17T12:00:00Z')], { now, allSources: true }).length, 0, 'a fresh OWNER-CLEARED settles it');
  assert.equal(buildRows([cleared('2026-10-01T00:00:00Z')], { now, allSources: true }).length, 1, 'an old one is re-checked');
});

test('a chat-recorded owner answer counts as answered, so the sweep releases the card instead of holding it', () => {
  const { classifyHold } = require('../../scripts/lib/owner-hold-sweep.js');
  const answered = parked(8769, 'Owner call: lower the billed-Mac monthly cap to stay inside the free minutes, or keep the $40/month allowance', {
    comments: { nodes: [{ createdAt: '2026-12-14T14:13:00Z', body: 'Owner decision (Dec 14, in chat with Claude): iOS tests run only on the Mac Studio.' }] },
  });
  assert.notEqual(classifyHold(answered, { now: new Date(now) }).action, 'owner-question');
  const unanswered = { ...answered, comments: { nodes: [] } };
  assert.equal(classifyHold(unanswered, { now: new Date(now) }).action, 'owner-question');
});
