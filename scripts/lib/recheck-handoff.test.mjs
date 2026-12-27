import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('./autonomous-recheck-core.js');
const { decideHandoff, buildHandoffComment, handoffCard } = require('./recheck-handoff.js');

const NOW = new Date('2026-11-02T10:00:00Z');
const STRONG = 'node --test scripts/lib/foo.test.mjs';
const stamp = 'RECHECK-AFTER: 2026-10-20';
const card = (comments = [stamp], over = {}) => ({ id: 'BRO-1', status: 'Paused', stateType: 'backlog', notes: '', comments, ...over });
const target = (over = {}) => ({ cardId: 'BRO-1', verifyCmd: STRONG, skip: null, reason: null, ...over });
const pass = { status: 'pass', detail: null };

test('autoclose: script-written comments after the stamp do not block a close', () => {
  for (const c of [
    core.RECHECK_HANDOFF_MARKER + '\nhanded off',
    '**Re-arm (auto) acceptance**',
    '[auto-fix-attempted:fail] x',
    '<!-- digest-autofix-refresh -->\n## Problem',
  ]) {
    const v = core.decideAutoClose({ card: card([stamp, c]), target: target(), result: pass, now: NOW });
    assert.equal(v.close, true, c);
  }
});

test('autoclose: a person, a dispatch receipt or a claim after the stamp still blocks the close', () => {
  for (const c of ['[follow-up] still broken', '[red-first follow-up] x', 'looks wrong to me', 'Dispatched abc123 to worker-1', 'Claimed by https://claude.ai/code/session_x']) {
    const v = core.decideAutoClose({ card: card([stamp, c]), target: target(), result: pass, now: NOW });
    assert.equal(v.close, false, c);
    assert.match(v.reason, /comments were added after/);
  }
});

test('handoff: fail, no test, weak test and human-comment-after-stamp go to a worker', () => {
  const weak = core.decideAutoClose({ card: card(), target: target({ verifyCmd: 'test -f x' }), result: pass, now: NOW });
  const human = core.decideAutoClose({ card: card([stamp, 'hmm']), target: target(), result: pass, now: NOW });
  assert.equal(decideHandoff({ card: card(), target: target(), result: { status: 'fail' } }).reason, 'test-failed');
  // BRO-7138: a test that cannot run on the recheck machine goes back for a VERIFY rewrite; a plain unverifiable does not.
  const envOut = decideHandoff({ card: card(), target: target(), result: { status: 'unverifiable', envCause: 'credential-withheld' } });
  assert.equal(envOut.reason, 'test-cannot-run-here');
  assert.match(envOut.why, /needs a password the recheck machine is not given/);
  assert.equal(decideHandoff({ card: card(), target: target(), result: { status: 'unverifiable' } }).handoff, false);
  assert.equal(decideHandoff({ card: card(), target: target({ verifyCmd: null, reason: 'none' }), result: null }).reason, 'no-runnable-test');
  assert.equal(decideHandoff({ card: card(), target: target({ verifyCmd: 'test -f x' }), result: pass, closeVerdict: weak }).reason, 'weak-test');
  assert.equal(decideHandoff({ card: card([stamp, 'hmm']), target: target(), result: pass, closeVerdict: human }).reason, 'human-comment-after-stamp');
});

test('handoff: leaves alone a closable pass, a claimed card, a Todo card and one already handed off', () => {
  const ok = core.decideAutoClose({ card: card(), target: target(), result: pass, now: NOW });
  assert.equal(ok.close, true);
  assert.equal(decideHandoff({ card: card(), target: target(), result: pass, closeVerdict: ok }).handoff, false);
  assert.equal(decideHandoff({ card: card(), target: target({ skip: 'busy' }), result: { status: 'fail' } }).handoff, false);
  assert.equal(decideHandoff({ card: card([stamp], { status: 'Todo' }), target: target(), result: { status: 'fail' } }).handoff, false);
  const again = decideHandoff({ card: card([stamp, buildHandoffComment({ why: 'x', now: NOW })]), target: target(), result: { status: 'fail' } });
  assert.deepEqual(again, { handoff: false, reason: 'already handed off' });
});

test('handoffCard: one linear-brain update to Todo with the marker comment; exit codes become a result', async () => {
  const calls = [];
  const okMain = async (argv) => { calls.push(argv); };
  const r = await handoffCard({ identifier: 'BRO-1', why: 'why', linearBrainMain: okMain, now: NOW, getIssue: async () => ({ state: { name: 'Paused' } }) });
  assert.equal(r.handedOff, true);
  assert.deepEqual(calls[0].slice(0, 4), ['update', 'BRO-1', '--state', 'Todo']);
  assert.ok(calls[0][5].startsWith(core.RECHECK_HANDOFF_MARKER));
  const realExit = process.exit;
  const bad = await handoffCard({ identifier: 'BRO-1', why: 'w', linearBrainMain: async () => { process.exit(5); }, getIssue: async () => ({ state: { name: 'Paused' } }) });
  const moved = await handoffCard({ identifier: 'BRO-1', why: 'w', linearBrainMain: okMain, getIssue: async () => ({ state: { name: 'In Progress' } }) });
  assert.equal(moved.handedOff, false);
  assert.match(moved.error, /In Progress/);
  assert.equal(bad.handedOff, false);
  assert.equal(process.exit, realExit, 'process.exit is restored');
});

test('handoff: a refused auto-close goes to a worker; a parked or owner-held card does not', () => {
  const ok = core.decideAutoClose({ card: card(), target: target(), result: pass, now: NOW });
  assert.equal(decideHandoff({ card: card(), target: target(), result: pass, closeVerdict: ok, closeRefused: 'exit 5' }).reason, 'close-refused');
  assert.equal(decideHandoff({ card: card([stamp], { notes: 'PARKED: needs an API key' }), target: target(), result: { status: 'fail' } }).handoff, false);
  assert.equal(decideHandoff({ card: card([stamp], { notes: 'DECISION NEEDED: x' }), target: target(), result: { status: 'fail' } }).handoff, false);
});

// BRO-7595: digest-autofix and owner-alert-router file cards with their own "PARKED: Auto-filed by ..."
// line. decideHandoff read that as a person's hold, so 19 failing rechecks sat Paused past their date.
const MACHINE = 'PARKED: Auto-filed by digest-autofix; runAutofix dispatches via linear-next separately in the same pass.';
test('BRO-7595: a failing auto-filed card is handed off; a real PARKED hold still is not', () => {
  const fail = { status: 'fail' };
  assert.equal(decideHandoff({ card: card([stamp], { notes: `${MACHINE}\n\nbody` }), target: target(), result: fail }).reason, 'test-failed');
  assert.equal(decideHandoff({ card: card([stamp], { notes: 'PARKED: Auto-filed by owner-alert-router (kind: x)\n\nbody' }), target: target(), result: fail }).reason, 'test-failed');
  assert.equal(decideHandoff({ card: card([stamp], { notes: `${MACHINE}\nPARKED: needs an API key` }), target: target(), result: fail }).handoff, false);
  assert.equal(decideHandoff({ card: card([stamp], { notes: `PARKED: needs an API key\n${MACHINE}` }), target: target(), result: fail }).handoff, false);
});

test('BRO-7595: handoffCard clears the filer PARKED line so a worker can take the card tonight', async () => {
  const updates = [];
  const issue = (description) => ({ id: 'uuid-1', state: { name: 'Paused' }, description });
  const run = (description) => handoffCard({ identifier: 'BRO-1', why: 'w', now: NOW, linearBrainMain: async () => {}, getIssue: async () => issue(description), updateIssue: async (id, input) => { updates.push({ id, input }); } });
  assert.equal((await run(`${MACHINE}\n\nbody`)).handedOff, true);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'uuid-1');
  assert.doesNotMatch(updates[0].input.description, /^\s*PARKED\s*:/m);
  assert.match(updates[0].input.description, /^UNPARKED \(BRO-7595 recheck handoff 2026-11-02\): Auto-filed by digest-autofix/);
  const hd = require('./headless-dispatchability.js');
  assert.equal(hd.hasOnlyMachinePark(updates[0].input.description), false);
  await run('plain body, no park line');
  assert.equal(updates.length, 1, 'no park line: description untouched');
});

test('BRO-7595: the PARKED line is cleared only after the move; a failed move leaves it, a failed unpark still hands off', async () => {
  const order = [];
  const issue = { id: 'uuid-1', state: { name: 'Paused' }, description: `${MACHINE}\n\nbody` };
  const base = { identifier: 'BRO-1', why: 'w', now: NOW, getIssue: async () => issue };
  const ok = await handoffCard({ ...base, linearBrainMain: async () => { order.push('move'); }, updateIssue: async () => { order.push('unpark'); } });
  assert.deepEqual(order, ['move', 'unpark']);
  assert.equal(ok.unparkError, null);

  const writes = [];
  const failedMove = await handoffCard({ ...base, linearBrainMain: async () => { throw new Error('linear down'); }, updateIssue: async () => { writes.push(1); } });
  assert.equal(failedMove.handedOff, false);
  assert.equal(writes.length, 0, 'a failed move must not clear the line');

  const failedUnpark = await handoffCard({ ...base, linearBrainMain: async () => {}, updateIssue: async () => { throw new Error('write refused'); } });
  assert.equal(failedUnpark.handedOff, true);
  assert.match(failedUnpark.unparkError, /write refused/);

  // An edit made after the first read (a person adds a real hold) is respected.
  let reads = 0;
  const raced = [];
  await handoffCard({ ...base, linearBrainMain: async () => {}, getIssue: async () => (++reads === 1 ? issue : { ...issue, description: `${MACHINE}\nPARKED: owner wants to look first` }), updateIssue: async () => { raced.push(1); } });
  assert.equal(raced.length, 0);
});

// BRO-8611: the real case. Stamped RECHECK-AFTER 2026-12-22 (21 days after the 12-01 land), but the
// first-pass miss class needs 28 quiet days from its last case (2026-11-24T21:00Z), so the check could
// not pass until 12-22 21:00Z. The 09:13Z run handed it to a 2h worker that had nothing to do.
test('handoff: a fail whose quiet window ends within 7 days of the stamp is held, not handed off (BRO-8611)', () => {
  const c = card(['RECHECK-AFTER: 2026-12-22'], { id: 'BRO-8611' });
  const t = target({ cardId: 'BRO-8611', verifyCmd: 'node scripts/recurrence-detector.js --check-class missed-at-first-pass-off-west-end-redbuslondinium --quiet' });
  const fail = { status: 'fail', earliestPass: { at: '2026-12-22T21:00:00.000Z', why: '"missed-at-first-pass:off-west-end:redbuslondinium" last had a case 2026-11-24 and needs 28 quiet days' } };
  const nowMs = Date.parse('2026-12-22T09:13:29Z');
  const h = decideHandoff({ card: c, target: t, result: fail, nowMs });
  assert.equal(h.handoff, false);
  assert.equal(h.held, true);
  assert.match(h.reason, /^quiet window not over: its check cannot pass before 2026-12-22T21:00Z/);
  // Kill switch (RECHECK_EARLY_HOLD_DISABLED=true in the caller) restores the old hand-off.
  assert.equal(decideHandoff({ card: c, target: t, result: fail, nowMs, earlyHold: false }).reason, 'test-failed');
  // The next night the window is over: a still-failing check goes to a worker.
  assert.equal(decideHandoff({ card: c, target: t, result: fail, nowMs: Date.parse('2026-12-23T09:00:00Z') }).reason, 'test-failed');
});

test('handoff: early hold is bounded by the stamp, ignores unknown windows, and covers the re-hand-off', () => {
  const c = card(['RECHECK-AFTER: 2026-12-10']);
  const nowMs = Date.parse('2026-12-12T09:00:00Z');
  const failAt = (at) => ({ status: 'fail', earliestPass: { at, why: 'w' } });
  // A new case after the fix (or a refiring alert) moves the window past stamp + 7 days: hand off.
  assert.equal(decideHandoff({ card: c, target: target(), result: failAt('2026-12-18T00:00:00Z'), nowMs }).reason, 'test-failed');
  assert.equal(decideHandoff({ card: c, target: target(), result: failAt('2026-12-16T00:00:00Z'), nowMs }).held, true);
  // Unknown window (alert needing an explicit resolve), legacy never, or a window already over: unchanged.
  assert.equal(decideHandoff({ card: c, target: target(), result: { status: 'fail', earliestPass: { at: null, never: true, why: 'w' } }, nowMs }).reason, 'test-failed');
  assert.equal(decideHandoff({ card: c, target: target(), result: failAt('2026-12-11T00:00:00Z'), nowMs }).reason, 'test-failed');
  assert.equal(decideHandoff({ card: c, target: target(), result: { status: 'fail' }, nowMs }).reason, 'test-failed');
  // Re-hand-off branch: an old hand-off after the stamp, still failing, window ending soon -> held too.
  const handed = card(['RECHECK-AFTER: 2026-12-10', core.RECHECK_HANDOFF_MARKER + '\nx'], { commentRecords: [{ createdAt: '2026-12-01T00:00:00Z' }, { createdAt: '2026-12-09T09:00:00Z' }] });
  const later = Date.parse('2026-12-16T09:00:00Z');
  assert.equal(decideHandoff({ card: handed, target: target(), result: failAt('2026-12-16T20:00:00Z'), nowMs: later }).held, true);
  assert.equal(decideHandoff({ card: handed, target: target(), result: failAt('2026-12-16T20:00:00Z'), nowMs: later, earlyHold: false }).reason, 'test-still-failing');
});
