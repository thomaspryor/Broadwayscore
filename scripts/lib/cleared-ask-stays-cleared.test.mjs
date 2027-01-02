// BRO-10568: a visual ask a session cleared stays off the owner's lists, and a late "waiting on the owner" report is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const link = require('../../src/lib/owner-decision-link.js');
const va = require('./visual-approval.js');
const land = require('../visual-approval-land.js');
const { visualAskOpen } = require('./headless-dispatchability.js');
const { checkClearedAskReport } = require('./cleared-ask-report-guard.js');
const { hasOwnerMarker } = require('./in-review-backlog.js');

const S = 'test-secret';
const PATCH = 'a'.repeat(40);
const VERDICT = 'b'.repeat(16);
const desc = va.buildBlock({ what: 'the awards button', patch: PATCH, verdict: VERDICT, hold: 'visual-hold/bro-7', evidence: [{ label: 'x', url: `https://raw.githubusercontent.com/thomaspryor/Broadwayscore/${'c'.repeat(40)}/x.png` }], summary: 'ok' });
const c = (createdAt, body) => ({ createdAt, body });
// The real BRO-10389 order of events.
const ASK = c('2027-01-01T23:41:24Z', "Asked the owner to look at 3 screenshot(s). Held change: visual-hold/bro-7 (patch aaaaaaaaaaaa). It ships by itself after Approve; Reject returns the card with the owner's note.");
const CLEAR = c('2027-01-02T00:25:38Z', 'OWNER-CLEARED: not an owner question as held. Keep only the label fix.');
const PAUSED = "Waiting on the owner's visual yes: change held on visual-hold/bro-10389; visual-approval-land.yml ships it on approval.";
const YES = c('2027-01-02T03:00:00Z', link.visualMarker(link.visualMac(S, 'BRO-7', PATCH, VERDICT)));
const open = (comments, d = desc) => visualAskOpen(d, comments.map((x) => x.body));
const report = (summary, comments, status = 'paused') => checkClearedAskReport({ status, summary, comments });

test('the ask is open until it is cleared, and a later pause report does not reopen it', () => {
  assert.equal(open([ASK]), true);
  assert.equal(open([ASK, CLEAR]), false);
  assert.equal(open([ASK, CLEAR, c('2027-01-02T02:46:52Z', `**Session report (paused)**\n\n${PAUSED}`)]), false);
  assert.equal(va.classifyStatus(desc, [CLEAR, ASK]), 'cleared', 'newest-first lists are ordered by date');
});

test('asking again reopens it', () => {
  const again = c('2027-01-02T05:00:00Z', ASK.body);
  assert.equal(open([ASK, CLEAR, again]), true);
  assert.equal(report(PAUSED, [ASK, CLEAR, again]).refuse, false);
});

test("the owner's own answer always beats a clearing", () => {
  assert.equal(va.classifyStatus(desc, [ASK, CLEAR, YES]), 'approved');
  assert.equal(va.classifyStatus(desc, [ASK, YES, c('2027-01-02T04:00:00Z', CLEAR.body)]), 'approved');
  assert.equal(land.planCard({ identifier: 'BRO-7', description: desc, comments: { nodes: [ASK, CLEAR, YES] } }, S, Date.parse('2027-01-02T04:00:00Z')).action, 'land');
  assert.equal(va.classifyStatus(`${link.ANSWERED_LINE}\n${desc.split('\n').slice(1).join('\n')}`, [ASK, CLEAR]), 'answered');
});

test('only a session that looked can clear a visual ask: quotes and unattended checks do not', () => {
  for (const body of ['The sweep wrote "OWNER-CLEARED: x" earlier.', 'OWNER-CLEARED: already done elsewhere, so Tom is not asked this again (BRO-9290 check, 2027-01-02).', 'OWNER-CLEARED: Claude decided this is work a worker can do (BRO-6852 owner-hold sweep 2027-01-02, scripts/owner-hold-sweep.js).']) {
    assert.equal(open([ASK, c('2027-01-02T01:00:00Z', body)]), true, body);
  }
});

test('the late pause report is refused and shown the clearing', () => {
  const r = report(PAUSED, [ASK, CLEAR]);
  assert.equal(r.refuse, true);
  assert.match(r.reason, /Keep only the label fix/);
  assert.equal(report(PAUSED, [ASK]).refuse, false);
  assert.equal(report(PAUSED, [ASK, CLEAR], 'done').refuse, false);
  assert.equal(report("Blocked: waiting on the owner's Mac for the simulator.", [ASK, CLEAR]).refuse, false);
  assert.equal(report('RECHECK-AFTER: 2027-01-05, the nightly run proves it.', [ASK, CLEAR]).refuse, false);
  assert.equal(report(`${PAUSED}\nDECISION NEEDED: Keep the new spot?`, [ASK, CLEAR]).refuse, false, 'a new question is a new question');
  assert.equal(report("Waiting on the owner's round 2 caption pick.", [CLEAR]).refuse, false, 'BRO-7244: a card with no screenshot ask has its own rules');
});

test('a report that does not wait on the owner goes through', () => {
  for (const s of ['Blocked on a missing API key; nothing is waiting on the owner.', 'No longer waiting on the owner. Blocked on the simulator.', 'Paused: waiting on the owner-hold sweep test run.']) {
    assert.equal(report(s, [ASK, CLEAR]).refuse, false, s);
  }
});

test('unrelated negations do not hide a report that waits', () => {
  for (const s of ["Not merged yet, waiting on the owner's visual yes.", "Change is not landed: pending the owner's approval", "Blocked on the owner's yes, not pushed."]) {
    assert.equal(report(s, [ASK, CLEAR]).refuse, true, s);
  }
});

test('a later question, or a clearing that only puts it off, leaves the ask open', () => {
  const later = (body) => c('2027-01-09T00:00:00Z', body);
  assert.ok(va.visualAskClearing([ASK, CLEAR]));
  assert.equal(va.visualAskClearing([ASK, CLEAR, later('Waiting on your approval: 2 visual-qa crop(s) attached above.')]), null);
  assert.equal(va.visualAskClearing([ASK, CLEAR, later('More work.\n\nDECISION NEEDED: Spend $20?')]), null);
  assert.equal(va.visualAskClearing([ASK, later('OWNER-CLEARED: not now, ask again Jan 18.')]), null);
  assert.equal(va.visualAskClearing([ASK, later('OWNER-CLEARED: later, revisit Jan 18.')]), null);
  assert.equal(va.visualAskClearing([ASK, CLEAR, later('## DECISION NEEDED: pick one')]), null);
  assert.ok(va.visualAskClearing([ASK, later('OWNER-CLEARED: engineering call; no need to ask him again.')]));
  assert.ok(va.visualAskClearing([ASK, later('OWNER-CLEARED: shipped another way. Do not ask the owner again.')]));
});

test('a cleared ask no longer uses one of the open-request slots', () => {
  const card = (nodes) => ({ description: desc, comments: { nodes } });
  assert.equal(va.openVisualRequests([card([ASK]), card([ASK, CLEAR])]).length, 1);
});

test('the awaiting-owner tag alone does not keep a cleared card on the review list', () => {
  const card = (nodes, d = desc) => ({ title: 'x', description: d, labels: { nodes: [{ name: 'awaiting-owner' }] }, comments: { nodes } });
  assert.equal(hasOwnerMarker(card([ASK])), true);
  assert.equal(hasOwnerMarker(card([ASK, CLEAR])), false);
  assert.equal(hasOwnerMarker(card([ASK, CLEAR], `${desc}\n\nDECISION NEEDED: Spend $20?`)), true, 'another question on the card still counts');
});
