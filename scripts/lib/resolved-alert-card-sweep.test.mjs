// BRO-4487: which auto-filed alert cards may be cancelled once their condition clears.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ledgerCandidates, skipReason, cancelReason, canceledBySweep, AUTO_FILED_LINE } = require('./resolved-alert-card-sweep.js');

const ledger = {
  conditions: {
    'gap:a': { status: 'resolved', linearIdentifier: 'BRO-1' },
    'gap:b': { status: 'open', linearIdentifier: 'BRO-2' },
    'design:x': { status: 'resolved', linearIdentifier: 'BRO-3030' },
    'design:y': { status: 'open', linearIdentifier: 'BRO-3030' },
    'two:a': { status: 'resolved', linearIdentifier: 'BRO-9' },
    'two:b': { status: 'resolved', linearIdentifier: 'BRO-9' },
    'no-card': { status: 'resolved' },
  },
};

test('ledgerCandidates: only cards whose single linked condition is resolved', () => {
  assert.deepEqual(ledgerCandidates(ledger), [{ identifier: 'BRO-1', conditionKey: 'gap:a' }]);
});

const issue = (over = {}) => ({
  state: { type: 'backlog' },
  description: `PARKED: ${AUTO_FILED_LINE}gap:a); parked for triage.`,
  comments: { nodes: [] },
  ...over,
});

test('skipReason: an untouched backlog card filed for exactly this condition is eligible', () => {
  assert.equal(skipReason(issue(), 'gap:a'), null);
  assert.equal(skipReason(issue({ state: { type: 'unstarted' } }), 'gap:a'), null);
});

test('skipReason: a START-NOW router card (BRO-5168) is eligible for its own condition only', () => {
  const d = 'START-NOW: x\nFiled by owner-alert-router (START-NOW; condition: health-check:Images: posters).\n\nbody';
  assert.equal(skipReason(issue({ state: { type: 'unstarted' }, description: d }), 'health-check:Images: posters'), null);
  assert.equal(skipReason(issue({ state: { type: 'unstarted' }, description: d }), 'health-check:Images'), 'not-filed-for-this-condition');
});

test('skipReason: started, closed, commented or foreign cards are never cancelled', () => {
  assert.equal(skipReason(issue({ state: { type: 'started' } }), 'gap:a'), 'state-started');
  assert.equal(skipReason(issue({ state: { type: 'completed' } }), 'gap:a'), 'state-completed');
  assert.equal(skipReason(issue({ comments: { nodes: [{ body: 'looking into it' }] } }), 'gap:a'), 'has-comments');
  assert.equal(skipReason(issue({ description: 'Human-filed design card mentioning gap:a' }), 'gap:a'), 'not-filed-for-this-condition');
  assert.equal(skipReason(issue(), 'gap:ab'), 'not-filed-for-this-condition', 'a key that is a prefix of another must not match');
  assert.equal(skipReason(null, 'gap:a'), 'issue-not-found');
});

test('cancelReason satisfies the 20-character cancel gate and names the condition', () => {
  const r = cancelReason('gap:a');
  assert.ok(r.length >= 20);
  assert.match(r, /gap:a/);
});

test('routine log cards close once the night and the last touch are 3+ days old (BRO-4956)', () => {
  const { routineLogCancelReason } = require('./resolved-alert-card-sweep.js');
  const now = Date.parse('2026-10-10T12:00:00Z');
  const card = (title, updatedAt, type = 'backlog') => ({ title, updatedAt, state: { type } });
  assert.match(routineLogCancelReason(card('Opening-night watch 2026-10-05', '2026-10-06T08:00:00Z'), now), /night is over/);
  assert.equal(routineLogCancelReason(card('Opening-night audit 2026-10-09', '2026-10-09T08:00:00Z'), now), null);
  assert.equal(routineLogCancelReason(card('Opening-night watch 2026-10-01', '2026-10-09T08:00:00Z'), now), null, 'touched recently');
  assert.equal(routineLogCancelReason(card('Opening-night watch 2026-10-01', '2026-10-02T08:00:00Z', 'started'), now), null);
  assert.equal(routineLogCancelReason(card('Opening-night watch notes', '2026-10-02T08:00:00Z'), now), null);
});

test('BRO-8774: a daily dispatch probe card closes once its day is over, whoever never ran it', () => {
  const { canaryCancelReason } = require('./resolved-alert-card-sweep.js');
  const { canaryCardTitle } = require('./autofix-canary.js'); // the filer's own title, so a rename there fails here
  const now = Date.parse('2026-12-31T13:00:00Z');
  const card = (day, type, updatedAt = '2026-12-30T16:43:00Z') => ({ title: canaryCardTitle(day), updatedAt, state: { type } });
  // The four open on 2026-12-31: BRO-9990 paused, BRO-10160 and BRO-10239 never claimed, BRO-10345 in review.
  for (const [day, type, touched] of [['2026-12-26', 'backlog', '2026-12-26T21:16:38Z'], ['2026-12-28', 'unstarted', '2026-12-28T19:36:41Z'], ['2026-12-29', 'unstarted', '2026-12-29T12:36:00Z']]) {
    assert.match(canaryCancelReason(card(day, type, touched), now), /its day is over/);
  }
  assert.equal(canaryCancelReason(card('2026-12-30', 'started'), now), null, 'a started one has a day more');
  assert.ok(canaryCancelReason(card('2026-12-30', 'started'), now + 86400000));
  assert.ok(canaryCancelReason(card('2026-12-30', 'unstarted'), now));
  assert.equal(canaryCancelReason(card('2026-12-31', 'unstarted', '2026-12-31T02:00:00Z'), now), null, 'today is still running');
  assert.equal(canaryCancelReason(card('2026-12-30', 'unstarted', '2026-12-31T12:00:00Z'), now), null, 'touched an hour ago');
  assert.equal(canaryCancelReason(card('2026-12-28', 'completed'), now), null);
  assert.equal(canaryCancelReason({ ...card('2026-12-28', 'unstarted'), title: 'Fix CANARY: touch data/audit/canary-2026-12-28.marker' }, now), null);
});

test('a repeat-filing note does not count as activity on an alert card (BRO-4956)', () => {
  const { skipReason, AUTO_FILED_LINE } = require('./resolved-alert-card-sweep.js');
  const issue = { state: { type: 'backlog' }, description: `PARKED: ${AUTO_FILED_LINE}k)`, comments: { nodes: [{ body: 'Filed again on 2026-10-10T10:00Z with the same title; added here' }] } };
  assert.equal(skipReason(issue, 'k'), null);
});

test('canceledBySweep: only the sweep cancel comment for this condition counts (BRO-5261)', () => {
  const key = 'sd-circuit-breaker';
  const card = (type, bodies) => ({ state: { type }, comments: { nodes: bodies.map((body) => ({ body })) } });
  assert.equal(canceledBySweep(card('canceled', [`Canceled: ${cancelReason(key)}`]), key), true);
  assert.equal(canceledBySweep(card('canceled', [`Canceled: ${cancelReason('other-key')}`]), key), false);
  assert.equal(canceledBySweep(card('canceled', ['Canceled: Board triage (owner approved): won\'t fix']), key), false, 'a person\'s cancel is a decision');
  assert.equal(canceledBySweep(card('completed', [`Canceled: ${cancelReason(key)}`]), key), false);
  assert.equal(canceledBySweep(null, key), false);
});

test('skipReason: an untouched dispatch-at-filing card is eligible for its own condition only (BRO-5480)', () => {
  const { DISPATCH_AT_FILING_MARKER } = require('./linear-drain-parked.js');
  const d = `${DISPATCH_AT_FILING_MARKER} (BRO-4054; condition: tour-page:broken:x). The Mac-side red-first pass dispatches it headless.\n\nbody`;
  assert.equal(skipReason(issue({ state: { type: 'unstarted' }, description: d }), 'tour-page:broken:x'), null);
  assert.equal(skipReason(issue({ state: { type: 'unstarted' }, description: d }), 'tour-page:broken'), 'not-filed-for-this-condition');
  // a worker picked it up (comment) or started it: never cancelled
  assert.equal(skipReason(issue({ state: { type: 'started' }, description: d }), 'tour-page:broken:x'), 'state-started');
  assert.equal(skipReason(issue({ state: { type: 'unstarted' }, description: d, comments: { nodes: [{ body: 'dispatched' }] } }), 'tour-page:broken:x'), 'has-comments');
});
