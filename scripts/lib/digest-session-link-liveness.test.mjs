// BRO-8931: the digest's "Talk to the Claude session" link must never point at an archived session or a
// 2-hourly board-worker run. Uses the real selector and both digest builders (CLAUDE.md section 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findAskingSessionUrl, askingSessionUrlOfIssue, ASKING_SESSION_MAX_AGE_MS } = require('./owner-decision-session-link.js');
const { buildDecisionsSection } = require('./owner-decision-notify.js');
const { buildAwaitingOwnerRows } = require('./owner-approval-channel.js');

const NOW = new Date('2026-12-08T12:00:00Z');
const ASKER = 'https://claude.ai/code/session_LIVEASKER';
const ARCHIVED = 'https://claude.ai/code/session_01KtPmhnVjHqZGbZURRDfW1A'; // BRO-5893, archived
const WORKER = 'https://claude.ai/code/session_BOARDWORKER';
const description = 'DECISION NEEDED: Keep the rule?\nWhy this is your call: standing rule.\nOption A - allow: unlocks shows / dates may be off\nOption B - keep: no guesses / season stays failed\nMy recommendation: A because coverage.\nDefault: nothing changes.';
const card = (id, comments) => ({
  identifier: id, title: `DECISION NEEDED: ${id}`, url: `https://linear.app/x/issue/${id}`,
  createdAt: '2026-12-06T00:00:00Z', description, labels: { nodes: [{ name: 'awaiting-owner' }] }, comments: { nodes: comments },
});
const recentAsk = { body: `DECISION NEEDED: Keep the rule?\n<!-- session: ${ASKER} -->`, createdAt: '2026-12-07T10:00:00Z' };
const oldAsk = { body: `DECISION NEEDED: Keep the rule?\n<!-- session: ${ARCHIVED} -->`, createdAt: '2026-11-01T10:00:00Z' };
const workerClaim = { body: `Claimed by ${WORKER} at 2026-12-08T01:00:00Z\nWorker model: codex`, createdAt: '2026-12-08T01:00:00Z' };
const workerReport = { body: `Board workers: Claude + Codex (fresh session, every 2 hours)\n<!-- session: ${WORKER} -->`, createdAt: '2026-12-08T02:00:00Z' };

function allThree(comments) {
  const issue = card('BRO-1', comments);
  const plain = { ...issue, labels: { nodes: [] } };
  const section = buildDecisionsSection([plain], { now: NOW, secret: '' });
  return {
    finder: findAskingSessionUrl(comments, { now: NOW }),
    decisions: section.items[0].sessionUrl,
    awaiting: buildAwaitingOwnerRows([issue], { now: NOW, secret: '' })[0]?.sessionUrl ?? null,
    ofIssue: askingSessionUrlOfIssue(issue, { now: NOW }),
  };
}

test('a recent DECISION NEEDED comment with a session marker still links (a function that always returns null fails)', () => {
  const r = allThree([recentAsk]);
  assert.equal(r.finder, ASKER);
  assert.equal(r.ofIssue, ASKER);
  assert.equal(r.awaiting, ASKER);
  assert.equal(r.decisions, ASKER);
});

test('an archived (old) asking session yields no link in every caller', () => {
  const r = allThree([oldAsk]);
  assert.deepEqual(r, { finder: null, decisions: null, awaiting: null, ofIssue: null });
});

test('board-worker comments never supply the link, even when newer than the ask', () => {
  assert.equal(findAskingSessionUrl([workerClaim, workerReport], { now: NOW }), null);
  assert.equal(findAskingSessionUrl([recentAsk, workerClaim, workerReport], { now: NOW }), ASKER, 'later worker comments do not displace the asking session');
  const r = allThree([workerClaim, workerReport]);
  assert.deepEqual(r, { finder: null, decisions: null, awaiting: null, ofIssue: null });
});

test('the age cap is the named constant: just inside links, just outside does not', () => {
  const at = (ms) => ({ body: recentAsk.body, createdAt: new Date(NOW.getTime() - ms).toISOString() });
  assert.equal(findAskingSessionUrl([at(ASKING_SESSION_MAX_AGE_MS - 1000)], { now: NOW }), ASKER);
  assert.equal(findAskingSessionUrl([at(ASKING_SESSION_MAX_AGE_MS + 1000)], { now: NOW }), null);
});

test('fails closed and ignores quotes and unmarked re-asks', () => {
  assert.equal(findAskingSessionUrl([{ body: recentAsk.body }], { now: NOW }), null, 'undated comment');
  assert.equal(findAskingSessionUrl([recentAsk], { now: 'bogus' }), null, 'unreadable clock');
  const quote = { body: `Worker note\nDECISION NEEDED: quoted\n<!-- session: ${WORKER} -->`, createdAt: '2026-12-08T03:00:00Z' };
  assert.equal(findAskingSessionUrl([recentAsk, quote], { now: NOW }), ASKER, 'mid-body quote is not an ask');
  const reask = { body: 'DECISION NEEDED: new question', createdAt: '2026-12-08T04:00:00Z' };
  assert.equal(findAskingSessionUrl([recentAsk, reask], { now: NOW }), null, 'newer unmarked ask does not borrow the older session');
});

test('a batch comment that opens with the block never clears the live ask', () => {
  const robot = { body: `<!-- decision-email -->\nDECISION NEEDED: resend`, createdAt: '2026-12-08T05:00:00Z' };
  assert.equal(findAskingSessionUrl([recentAsk, robot], { now: NOW }), ASKER);
});
