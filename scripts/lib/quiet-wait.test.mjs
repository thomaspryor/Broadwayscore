// BRO-10359: no ticket waits on the calendar to see whether a fix held, and none has to stay open to notice that it did not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Q = require('./quiet-wait.js');
const J = require('./parked-work-judge.js');
const R = require('./recheck-reopen.js');
const d = require('../recurrence-detector.js');
const gate = require('./linear-done-gate.js');

const DAY = 864e5;
const NOW = Date.parse('2026-12-30T12:00:00Z');
const ago = (n) => new Date(NOW - n * DAY).toISOString();

test('words that only wait for days to pass, against words that wait for something to happen', () => {
  // Verbatim shapes from the 158 dated tickets of 2026-12-30.
  for (const t of ['needs 21 quiet days', "last case 1d ago, needs 21", 'passes once 21 days go by', '21 days after the landing', '168h with no new fire', 'the soak window ends', 'It fails only on time.', 'quiet for 48h']) assert.ok(Q.isQuietWaitText(t), t);
  for (const t of ['waits for the next opening night', 'the Sunday send', 'needs 3 days of work', 'Tony dates are published in May', 'Closed 14 days ago, reviews are in']) assert.ok(!Q.isQuietWaitText(t), t);
  assert.ok(!Q.isOnlyQuietDays('Dispatch the backfill 14 days after the land'), 'work is left');
  assert.ok(!Q.isOnlyQuietDays('21 days after the landing, check the first opening'), 'an event is left');
  assert.equal(Q.isLongWait(Date.parse('2027-01-02'), NOW), false, 'three calendar days is the 48 h alert hold');
  assert.equal(Q.isLongWait(Date.parse('2027-01-03'), NOW), true);
});

const card = (body, over = {}) => ({ id: 'x', identifier: 'BRO-1', state: { name: 'Paused' }, title: 'Root cause: wrong stars', description: '', comments: [{ createdAt: ago(1), body: `**Session report (paused)**\n\n${body}` }], ...over });
const QUIET = 'Landed abc1234de.\nRECHECK-AFTER: 2027-01-20 (needs 21 quiet days)';

test('the daily sweep hands a card parked on quiet days to a worker without asking a model, and leaves real waits alone', async () => {
  const ids = (c) => J.quietWaits([c], { nowMs: NOW, env: {} }).length;
  assert.equal(ids(card(QUIET)), 1);
  assert.equal(ids(card('RECHECK-AFTER: 2027-01-20 when the first preview plays')), 0, 'an event');
  assert.equal(ids(card(QUIET.replace('2027-01-20', '2027-01-01'))), 0, 'a short wait');
  assert.equal(ids(card(`${QUIET}\nDECISION NEEDED: a or b`)), 0, 'the owner has the ball');
  assert.equal(ids(card(`${QUIET}\nFIRST-REAL: 2027-01-19`)), 0, 'a real first use');
  assert.equal(ids(card(`${QUIET}\nPROVE-NOW-BLOCKED: the critics publish on opening night, a third party`)), 0, 'an outside party');
  assert.equal(J.quietWaits([card(QUIET)], { nowMs: NOW, env: { QUIET_WAIT_ALLOWED: '1' } }).length, 0, 'off switch');
  const asks = [];
  const c = card(QUIET);
  const out = await J.sweep({ cards: [c], rowHistory: null, models: null, apply: true, nowMs: NOW, env: {},
    linear: { getIssue: async () => c, updateIssue: async () => {}, createComment: async () => {} }, handoff: async (o) => { asks.push(o); return { handedOff: true }; } });
  assert.deepEqual([out.quiet, out.moved, out.asked], [1, 1, 0]);
  assert.match(asks[0].ask, /Close it the same day[\s\S]*A past case it does not stop is work/);
});

test('BRO-8774: a card whose own check is the quiet-day counter waits on the clock, whatever its report says', () => {
  const CHECK = 'node scripts/recurrence-detector.js --check-class some-slug --quiet';
  const n = (body) => J.quietWaits([card(body)], { nowMs: NOW, env: {} }).length;
  // The shapes that were still parked on 2026-12-31 (BRO-9754, BRO-9323, BRO-8511, BRO-9605).
  for (const t of [
    `Fix live on prod.\nRECHECK-AFTER: 2027-01-20\nVERIFY: ${CHECK}`,
    `Landed.\nRECHECK-AFTER: 2027-01-20\n**VERIFY:** ${CHECK}`,
    `Landed abc1234de. RECHECK-AFTER: 2027-01-20 LEVEL: L3. Recheck: ${CHECK}`,
    `Landed. Mac logs show the spend, needs no owner approval.\nRECHECK-AFTER: 2027-01-20\nVERIFY: \`${CHECK}\``,
    `Landed. Sessions wrote "VERIFY: owner-judgment".\nFIRST-REAL: 2027-01-19\nRECHECK-AFTER: 2027-01-20\nVERIFY: ${CHECK}`,
    `Landed.\nRECHECK-AFTER: 2027-01-20\nVERIFY: node scripts/recurrence-detector.js \\--check-class some-slug --quiet`,
  ]) assert.equal(n(t), 1, t);
  // A declared block, a short wait, another check, or the command only quoted in passing: today's rules.
  for (const t of [
    `RECHECK-AFTER: 2027-01-20\nVERIFY: ${CHECK}\nDECISION NEEDED: a or b`,
    `RECHECK-AFTER: 2027-01-20\nVERIFY: ${CHECK}\nPROVE-NOW-BLOCKED: a full run spends the owner's Codex plan`,
    `Waiting for the owner's OK. RECHECK-AFTER: 2027-01-20 VERIFY: ${CHECK}`,
    `RECHECK-AFTER: 2027-01-20\nVERIFY: ${CHECK}\nVERIFY: owner-judgment`,
    `RECHECK-AFTER: 2027-01-20 when the first preview plays\nVERIFY: node scripts/recurrence-detector.js --check-class missed-at-first-pass-nytimes --quiet`,
    `Paused for the owner's visual yes. RECHECK-AFTER: 2027-01-20 VERIFY: ${CHECK}`,
    `RECHECK-AFTER: 2027-01-01\nVERIFY: ${CHECK}`,
    `RECHECK-AFTER: 2027-01-20 when the first preview plays\nVERIFY: node --test scripts/lib/x.test.mjs`,
    `RECHECK-AFTER: 2027-01-20 when the first preview plays\nRan ${CHECK}`,
    `RECHECK-AFTER: 2027-01-20 when the first preview plays\nVERIFY: ${CHECK}\nVERIFY: ./scripts/check-opening.sh`,
    `RECHECK-AFTER: 2027-01-20 when the first preview plays\nVERIFY: ${CHECK}\nVERIFY: node --test scripts/lib/x.test.mjs`,
  ]) assert.equal(n(t), 0, t);
  assert.ok(Q.isQuietWaitText('The 21-day wait restarts from the new case.'));
});

test('the nightly recheck does not reopen a card because its quiet period is still running, and does when a case came', () => {
  const row = (detail, completedAt = ago(5)) => ({ completedAt, cardId: 'BRO-1', status: 'fail', verifyCmd: 'node scripts/recurrence-detector.js --check-class x --quiet', detail, sha: 'abc123def4567' });
  assert.equal(R.decideReopen({ row: row('[check-health-row-absent] TOO EARLY: "x" is gone') }).action, 'none');
  assert.equal(R.decideReopen({ row: row('[check-health-row-absent] TOO EARLY: "x" is not listed, but the newest check did not confirm it is gone, and was') }).action, 'reopen', 'not confirmed gone is not a clock');
  assert.equal(R.decideReopen({ row: row('FAIL: last case 0d ago, needs 21 (its alert fired today)') }).action, 'reopen');
  assert.equal(R.decideReopen({ row: row('FAIL: "x" is listed again') }).action, 'reopen');
  const newest = (n) => `FAIL: last case ${Math.floor(n)}d ago, needs 21 (newest ${ago(n)})`;
  assert.deepEqual(R.decideReopen({ row: row(newest(6)) }), { action: 'none', reason: R.ONLY_CLOCK_REASON }, 'the case came before the close');
  const loud = (n) => `FAIL: "x" had a new case ${Math.floor(n)} day(s) ago (2026-12-01); needs 21 quiet days (newest ${ago(n)})`;
  assert.deepEqual([loud(6), loud(4.9)].map((t) => R.decideReopen({ row: row(t) }).action), ['none', 'reopen'], 'the same without --quiet');
  assert.equal(R.decideReopen({ row: row('FAIL: last case 3d ago, needs 21') }).action, 'reopen', 'no time printed: cannot tell, so it is a failure');
  assert.equal(R.decideReopen({ row: row(newest(6), null) }).action, 'reopen', 'close time unknown: cannot tell either');
  assert.equal(R.decideReopen({ row: row(newest(4.9)) }).action, 'reopen', 'the case came hours after the close');
  assert.equal(R.decideReopen({ row: row(newest(6)), env: { QUIET_WAIT_ALLOWED: '1' } }).action, 'reopen', 'off switch');
});

const root = (id, key, comments, over = {}) => ({ identifier: id, description: `root-cause-class: v1:${key}`, state: { name: 'Done', type: 'completed' }, completedAt: ago(9),
  comments: { nodes: [{ createdAt: ago(10), body: 'Landed abc1234de' }, ...comments] }, ...over });

test('a closed card comes back by itself on a new case: once per case, and not when an open card has the problem', async () => {
  const snap = (at) => ({ lastSeenByKey: { k: at }, missLastSeenByKey: {} });
  const back = (cards, at) => d.failedFixHandbacks(cards, snap(at)).map((h) => [h.id, h.done]);
  assert.deepEqual(back([root('BRO-1', 'k', [])], ago(2)), [['BRO-1', true]]);
  assert.deepEqual(back([root('BRO-1', 'k', [])], ago(9.5)), [], 'a case from before it was closed is what the close answered for');
  const reopened = { createdAt: ago(1), body: `${R.RECHECK_REOPEN_MARKER}\nx` };
  assert.deepEqual(back([root('BRO-1', 'k', [reopened])], ago(2)), [], 'that case already reopened it');
  assert.deepEqual(back([root('BRO-1', 'k', [reopened])], ago(0.5)), [['BRO-1', true]], 'a newer case does it again');
  const open = root('BRO-2', 'k', [], { state: { name: 'In Progress', type: 'started' } });
  assert.deepEqual(back([root('BRO-1', 'k', []), open], ago(2)), []);
  assert.deepEqual(back([root('BRO-1', 'k', [], { state: { name: 'Canceled', type: 'canceled' } })], ago(2)), []);

  // Fixed and closed at 10:00 and 10:30: a case at 18:00 the same day is new, one at 12:00 may be from a run of the old code.
  const sameDay = root('BRO-1', 'k', [], { completedAt: ago(9.98) });
  assert.deepEqual(back([sameDay], ago(9.6)), [['BRO-1', true]]);
  assert.deepEqual(back([sameDay], ago(9.9)), []);

  const moved = [];
  const reopenCard = async (o) => { moved.push(o); return { moved: true }; };
  const list = Array.from({ length: 8 }, (_, i) => ({ id: `BRO-${i}`, why: 'It came back.', done: true }));
  assert.equal((await d.handBackFailedFixes(list, { reopenCard, handoffCard: async () => assert.fail('a Done card is reopened, not handed off') })).length, 5);
  const stuck = [...Array.from({ length: 14 }, (_, i) => ({ id: `BRO-${i}`, why: 'x', done: true })), { id: 'BRO-99', why: 'x', done: false }];
  assert.deepEqual(await d.handBackFailedFixes(stuck, { reopenCard: async () => ({ moved: false, error: 'e' }), handoffCard: async () => ({ handedOff: true }) }), ['BRO-99'], 'closed cards that cannot move never keep a paused one waiting');
  assert.ok(moved[0].comment.startsWith(R.RECHECK_REOPEN_MARKER));
  assert.match(moved[0].comment, /EVERY past case/);
});

test('closing a repeat problem asks for the replay of every past case, wherever in the card the answer stands', () => {
  const description = d.rootCardDescription({ key: 'k', slug: 'k', inWindow: 3, reasons: ['3 cards in 30 days'], instances: ['BRO-101', 'BRO-102', 'BRO-103'] });
  const check = (commentText, existingComments = []) => gate.casesCoveredCloseCheck({ description, commentText, existingComments });
  assert.match(check('Landed abc123def.').message, /3 past cases/);
  assert.match(check('Outcome: done', ['Landed abc123def.']).message, /3 past cases/, 'the fix was announced earlier');
  assert.equal(check('Outcome: done', ['Landed abc123def. CASES-COVERED: 3 of 3']), null);
  assert.match(check('Landed fed456abc.', ['Landed abc123def. CASES-COVERED: 3 of 3']).message, /3 past cases/, 'the count was for an older fix');
  assert.equal(check('PR-EVIDENCE: merged deployed checked (https://github.com/o/r/commit/abc123def)', ['Landed abc123def. CASES-COVERED: 3 of 3', 'a note']), null, 'the same fix named again');
  assert.match(check('## Codex runner: landed\n\nLanded abc123def.').message, /3 past cases/, 'Codex did the fix itself');
  assert.equal(gate.casesCoveredCloseCheck({ description: 'An ordinary card', commentText: 'Landed abc123def.' }), null);
});

test('no card we file tells anyone to park a landed fix', () => {
  const text = [d.rootCardDescription({ key: 'k', slug: 'k', inWindow: 3, reasons: ['r'], instances: ['BRO-101'] }),
    d.rootCardDescription({ kind: 'first-pass-miss', key: 'missed-at-first-pass:broadway:x', slug: 's', category: 'broadway', outletId: 'x', cause: 'discovery-gap', inWindow: 2, shows: [{ title: 'A', showId: 'a-2026', openedAt: '2026-11-01' }] })];
  for (const t of text) { assert.ok(t.includes(Q.CLOSE_TODAY)); assert.doesNotMatch(t, /Pause this card/); }
});
