// BRO-9720: an owner answer that defers to a date keeps the ask off every owner surface until then,
// while the dispatch gate still keeps workers off (BRO-9670). Real functions, no copies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const notify = require('./owner-decision-notify.js');
const hd = require('./headless-dispatchability.js');

const Q = 'DECISION NEEDED: Should I hand you the critic outreach note to send from your own address?\nOption A - send as written: faster / your name\nOption B - edit first: your words / slower\nMy recommendation: A because it is short.\nDefault: nothing is sent.';
const DEFER = 'Owner decision (Dec 18, tapped on a project thread card): not now. OWNER-CLEARED: kept off Tom\'s lists until about Jan 18, 2027, when the project thread asks once more.';
const card = (comments, description = Q) => ({
  id: 'u1', identifier: 'BRO-6915', title: 'DECISION NEEDED: approve these critic outreach notes', priority: 3,
  state: { name: 'Paused', type: 'backlog' }, labels: { nodes: [] }, description,
  comments: { nodes: comments.map((body, i) => ({ body, createdAt: `2026-12-1${8 + i}T00:00:00Z` })) },
});
const NOW = Date.parse('2026-12-21T12:00:00Z');
const open = (issue, now = NOW) => notify.openOwnerDecisions([issue], { now, secret: null, env: {} }).filter((d) => d.identifier === issue.identifier);

test('BRO-6915 replay: a dated deferral closes the ask until its date, then it returns', () => {
  const issue = card([DEFER, `**Session report (paused)**\n\n${Q}`]); // a worker re-posted the same question after the answer
  assert.equal(open(issue).length, 0);
  assert.ok(notify.ownerDeferredUntil(issue, NOW));
  assert.equal(notify.ownerDeferredUntil(issue, Date.parse('2027-01-19T00:00:00Z')), null);
  // Workers stay off: the deferring clear does not clear the dispatch gate.
  assert.equal(hd.commentClearsOwnerGate([DEFER], Q), false);
});

test('a NOT-BEFORE line in the description extends an undated deferral', () => {
  const undated = 'Owner decision (Dec 18, in chat): not now.';
  assert.equal(notify.ownerDeferredUntil(card([undated]), NOW), null, 'undated deferral alone stays askable');
  const held = card([undated], `NOT-BEFORE: 2027-02-01\n\n${Q}`);
  assert.equal(notify.ownerDeferredUntil(held, NOW), Date.parse('2027-02-01'));
  assert.equal(open(held).length, 0);
});

test('a real answer or no answer is unaffected', () => {
  assert.equal(notify.ownerDeferredUntil(card([]), NOW), null);
  assert.equal(notify.ownerDeferredUntil(card(['Owner decision (Dec 18, in chat): option A, send it.']), NOW), null);
});
