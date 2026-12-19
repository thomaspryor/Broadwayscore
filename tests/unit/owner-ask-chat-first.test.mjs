// BRO-9470: board asks go to the project chat first; the email is a backup after 5h unanswered there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cf = require('../../scripts/lib/owner-ask-chat-first.js');
const { lastActivityAt } = require('../../scripts/lib/owner-decision-quiet-period.js');
const { parseArgs } = require('../../scripts/mark-ask-in-chat.js');

const Q = 'Should we move the Expo build service back to the $19 a month Starter plan?';
const rev = cf.revisionOf(Q);
const NOW = Date.parse('2026-12-16T15:00:00Z');
const at = (h) => new Date(NOW - h * 3600000).toISOString();
const env = {};

test('a never-seen ask waits for the chat and asks for the seen mark', () => {
  const h = cf.chatFirstHold({ comments: [], question: Q, now: NOW, env });
  assert.equal(h.reason, 'waiting-for-chat');
  assert.equal(h.needsSeenMark, true);
});

test('seen but not posted: holds inside the grace window, emails after it (chat path down never silences an ask)', () => {
  const seen = [{ body: cf.seenComment(rev), createdAt: at(1) }];
  assert.equal(cf.chatFirstHold({ comments: seen, question: Q, now: NOW, env }).reason, 'waiting-for-chat');
  const old = [{ body: cf.seenComment(rev), createdAt: at(2.5) }];
  assert.equal(cf.chatFirstHold({ comments: old, question: Q, now: NOW, env }), null);
});

test('posted in the chat: holds 5h, then the backup email goes out', () => {
  const fresh = [{ body: cf.seenComment(rev), createdAt: at(4) }, { body: cf.postedComment(rev, 'https://claude.ai/x'), createdAt: at(3) }];
  assert.equal(cf.chatFirstHold({ comments: fresh, question: Q, now: NOW, env }).reason, 'in-chat');
  const stale = [{ body: cf.postedComment(rev, 'https://claude.ai/x'), createdAt: at(5.5) }];
  assert.equal(cf.chatFirstHold({ comments: stale, question: Q, now: NOW, env }), null);
});

test('a mark for an earlier question on the same card does not cover a new question', () => {
  const other = [{ body: cf.postedComment(cf.revisionOf('An older question?'), 'https://claude.ai/x'), createdAt: at(1) }];
  assert.equal(cf.chatFirstHold({ comments: other, question: Q, now: NOW, env }).reason, 'waiting-for-chat');
});

test('never held past grace + chat wait from the seen marker, even with a fresh post', () => {
  const c = [{ body: cf.seenComment(rev), createdAt: at(7.5) }, { body: cf.postedComment(rev, 'https://claude.ai/x'), createdAt: at(1) }];
  assert.equal(cf.chatFirstHold({ comments: c, question: Q, now: NOW, env }), null);
});

test('a full comment page (markers may be cut off) is never held', () => {
  const full = Array.from({ length: cf.COMMENT_PAGE }, (_, i) => ({ body: `note ${i}`, createdAt: at(0.1) }));
  assert.equal(cf.chatFirstHold({ comments: full, question: Q, now: NOW, env }), null);
});

test('kill switch sends at once', () => {
  assert.equal(cf.chatFirstHold({ comments: [], question: Q, now: NOW, env: { OWNER_ASK_CHAT_FIRST_DISABLED: 'true' } }), null);
});

test('chat-first markers never count as someone working the card', () => {
  const issue = { comments: { nodes: [{ body: cf.seenComment(rev), createdAt: at(1) }, { body: cf.postedComment(rev, 'https://claude.ai/x'), createdAt: at(0.5) }] } };
  assert.equal(lastActivityAt(issue), null);
});

test('mark-ask-in-chat needs a card and an https thread link', () => {
  assert.deepEqual(parseArgs(['BRO-1', '--thread', 'https://claude.ai/t']), { id: 'BRO-1', thread: 'https://claude.ai/t', dryRun: false });
  assert.throws(() => parseArgs(['BRO-1']));
  assert.throws(() => parseArgs(['--thread', 'https://claude.ai/t']));
});
