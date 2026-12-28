// BRO-10042: a Paused Mac-only card past its recheck date must reach the Mac's queue AND be taken there.
// The recheck runs on Linux, where the card's check exits 3; the Mac job reads Todo only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { decideHandoff, buildHandoffComment, HANDOFF_GRACE_DAYS, MAX_REHANDOFFS } = require('./recheck-handoff.js');
const { selectMacLaneCandidates } = require('./mac-lane-drain.js');
const { macOnlyRefusalReason } = require('./linear-drain-parked.js');
const { parseRecheckAfter } = require('./autonomous-recheck-core.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-27T09:00:00Z');
const CMD = 'node scripts/check-mac-disk-free.js';
const NOTES = `MAC-ONLY: worktrees and disk on the Mac Studio\n\nFix it.\n\nVERIFY: ${CMD}\n`;
const STAMP = 'RECHECK-AFTER: 2026-12-26';
const card = (over = {}) => ({ id: 'BRO-1', name: 'Mac Studio is low on disk', status: 'Paused', stateType: 'backlog', notes: NOTES, comments: [STAMP], ...over });
const target = { cardId: 'BRO-1', verifyCmd: CMD, skip: null, reason: null };
const cannot = (over = {}) => ({ status: 'unverifiable', cause: 'exit3', detail: 'check exited 3: not a Mac', ...over });
const issue = (description, title = 'Mac Studio is low on disk') => ({
  identifier: 'BRO-1', title, priority: 2, createdAt: '2026-12-01T00:00:00Z', description,
  state: { type: 'unstarted', name: 'Todo' }, labels: { nodes: [] }, comments: { nodes: [] },
});

test('a due Mac-only card whose check cannot answer on Linux goes to the Mac queue', () => {
  const skippedTests = cannot({ cause: null, detail: 'the check ran no passing tests (all skipped or none ran)' });
  for (const result of [cannot(), cannot({ cause: 'exit3-no-ledger' }), cannot({ cause: null, envCause: 'credential-withheld' }), skippedTests]) {
    const c = card();
    const h = decideHandoff({ card: c, target, result, nowMs: NOW });
    assert.equal(h.reason, 'needs-the-mac');
    const body = buildHandoffComment({ why: h.why, ask: h.ask, now: new Date(NOW) });
    assert.match(body, /on the Mac/);
    assert.doesNotMatch(body, /write a real VERIFY/);
    assert.equal(parseRecheckAfter(body), null, 'the hand-off comment must not read as a new date');
    // The same card, moved to Todo, is one the Mac drain takes.
    assert.deepEqual(selectMacLaneCandidates([issue(c.notes, c.name)], { nowMs: NOW }).length, 1);
  }
});

test('the Mac wording goes only where there is a real check to run', () => {
  assert.match(decideHandoff({ card: card(), target, result: { status: 'fail' }, nowMs: NOW }).ask, /on the Mac/);
  assert.equal(decideHandoff({ card: card(), target: { ...target, verifyCmd: null }, result: null, nowMs: NOW }).ask, undefined);
  assert.equal(decideHandoff({ card: card({ notes: '' }), target, result: { status: 'fail' }, nowMs: NOW }).ask, undefined);
});

test('left alone: too early, a card with no MAC-ONLY line, a card held for the owner, a Todo card', () => {
  const no = (c, r = cannot()) => assert.equal(decideHandoff({ card: c, target, result: r, nowMs: NOW }).handoff, false);
  no(card(), cannot({ detail: 'check exited 3: TOO EARLY: gone, 9 quiet days left' }));
  no(card(), cannot({ cause: 'timeout', detail: 'killed by SIGTERM after 60000ms' }));
  no(card({ notes: `VERIFY: ${CMD}` }));
  // The Mac drain refuses a reason that names nothing only the Mac has, so it is not sent there.
  const refused = `MAC-ONLY: someone should look\n\nVERIFY: ${CMD}`;
  assert.match(macOnlyRefusalReason(issue(refused, 'Renew the site login'), NOW), /nothing only the Mac/);
  no(card({ name: 'Renew the site login', notes: refused }));
  no(card({ notes: `${NOTES}\nDECISION NEEDED: which one?` }));
  no(card({ status: 'Todo' }));
});

test('parked again without a new date: handed back after the grace, at most MAX_REHANDOFFS times', () => {
  const withHandoffs = (n, ageDays) => {
    const h = buildHandoffComment({ why: 'x', now: new Date(NOW) });
    const comments = [STAMP, ...Array(n).fill(h)];
    return card({ comments, commentRecords: comments.map(() => ({ createdAt: new Date(NOW - ageDays * DAY).toISOString() })) });
  };
  const run = (c) => decideHandoff({ card: c, target, result: cannot(), nowMs: NOW });
  assert.equal(run(withHandoffs(1, 1)).handoff, false);
  const again = run(withHandoffs(1, HANDOFF_GRACE_DAYS + 1));
  assert.equal(again.reason, 'needs-the-mac');
  assert.doesNotMatch(again.why, /still fails/);
  assert.equal(run(withHandoffs(MAX_REHANDOFFS + 1, HANDOFF_GRACE_DAYS + 1)).handoff, false);
});

test('the Mac drain takes the handed-off card although its past date is still in the description', () => {
  const due = issue(`${NOTES}\n${STAMP}`);
  assert.equal(macOnlyRefusalReason(due, NOW), null);
  assert.deepEqual(selectMacLaneCandidates([due], { nowMs: NOW }).map((i) => i.identifier), ['BRO-1']);
  const later = issue(`${NOTES}\nRECHECK-AFTER: 2027-01-20`);
  assert.match(macOnlyRefusalReason(later, NOW), /ASYNC_WAIT_GATE/);
  assert.deepEqual(selectMacLaneCandidates([later], { nowMs: NOW }), []);
});
