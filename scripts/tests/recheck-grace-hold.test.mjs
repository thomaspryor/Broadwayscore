// BRO-8496: a Paused card's RECHECK-AFTER stamp is the nightly recheck's to settle. The picker used
// to release it at midnight UTC (hours before the recheck runs, ~10:00-21:00 UTC) and whenever the
// pausing session's own wrap-up posts landed after the stamp; a worker then claimed it, which also
// blocked the auto-close, and the recheck handed it to yet another worker. 266 re-attempts in 30 days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pausedHistorySkipReason, RECHECK_DUE_GRACE_MS, isMachineComment } = require('../lib/cloud-worker-pick.js');
const core = require('../lib/autonomous-recheck-core.js');

const H = 3_600_000;
const DAY = '2026-11-20';
const MIDNIGHT = Date.parse(`${DAY}T00:00:00Z`);
const at = (ms) => new Date(ms).toISOString();
const stampAt = MIDNIGHT - 30 * H; // the pausing session wrote the stamp a day earlier
const stampComment = { body: `## Outcome\nLanded; the fix shows after a day of runs.\nRECHECK-AFTER: ${DAY}`, createdAt: at(stampAt) };
const ownReport = { body: '**Session report (paused)**\n\nWaiting on the nightly recheck.', createdAt: at(stampAt + 60_000) };
// A real Paused card carries the pausing session's report (without one it is backlog-unexplained).
const paused = (extra = [], nowMs) => pausedHistorySkipReason([stampComment, ownReport, ...extra], nowMs, { pausedBacklog: true });

test('a Paused card stays with the recheck after midnight of the stamp day, until the grace runs out', () => {
  assert.equal(RECHECK_DUE_GRACE_MS, 48 * H);
  assert.equal(paused([], MIDNIGHT - H), 'recheck-pending', 'before the date');
  assert.equal(paused([], MIDNIGHT + 3 * H), 'recheck-pending', '03:00 on the stamp day, before the recheck ran');
  assert.equal(paused([], MIDNIGHT + 21 * H), 'recheck-pending', 'latest observed recheck run, 21:09');
  assert.equal(paused([], MIDNIGHT + 34 * H), 'recheck-pending', 'the next day\'s run may still be working it');
  assert.notEqual(paused([], MIDNIGHT + 49 * H), 'recheck-pending', 'two runs missed it: workers may take it');
});

test("the pausing session's own posts after the stamp do not release the hold", () => {
  const closeOut = { body: 'Close-out after the final landing (abc123): EFFECT: 0 leaks', createdAt: at(stampAt + 90 * 60_000) };
  const audit = { body: 'Landed-change proof audit 3 (2026-11-19): 2 code changes proven', createdAt: at(stampAt + 5 * H) };
  const status = { body: 'recurrence-detector-status: BRO-9001', createdAt: at(stampAt + 6 * H) };
  for (const c of [ownReport, closeOut, audit, status]) {
    assert.equal(paused([c], MIDNIGHT - H), 'recheck-pending', c.body.slice(0, 30));
    assert.equal(paused([c], MIDNIGHT + 3 * H), 'recheck-pending', c.body.slice(0, 30));
  }
});

test("the recheck's handoff and a recorded owner answer release the hold at once", () => {
  const handoff = { body: `${core.RECHECK_HANDOFF_MARKER}\nHanded to a worker by the nightly acceptance re-check.`, createdAt: at(MIDNIGHT + 11 * H) };
  assert.notEqual(paused([ownReport, handoff], MIDNIGHT + 12 * H), 'recheck-pending');
  const answer = { body: 'Owner answered: approved, by replying yes on 2026-11-19.', createdAt: at(stampAt + 2 * H) };
  assert.notEqual(paused([answer], MIDNIGHT - H), 'recheck-pending');
  const decision = { body: '**Owner decision** (answered by the owner 2026-11-19): ship it', createdAt: at(stampAt + 2 * H) };
  assert.notEqual(paused([decision], MIDNIGHT - H), 'recheck-pending');
});

test('a newer stamp supersedes an older one under the grace', () => {
  const later = { body: 'RECHECK-AFTER: 2026-11-25', createdAt: at(stampAt + 2 * H) };
  assert.equal(paused([later], MIDNIGHT + 60 * H), 'recheck-pending', 'the newest stamp (11-25) is the one that counts');
});

test('a Todo card keeps the midnight rule (the recheck only works Paused and Backlog cards)', () => {
  const todo = (extra, nowMs) => pausedHistorySkipReason([stampComment, ...extra], nowMs, { pausedBacklog: false });
  assert.equal(todo([], MIDNIGHT - H), 'recheck-pending');
  assert.equal(todo([], MIDNIGHT + 3 * H), null);
});

test('recurrence-detector status lines are machine comments', () => {
  assert.equal(isMachineComment('recurrence-detector-status: BRO-1, BRO-2'), true);
  assert.equal(isMachineComment('the recurrence-detector-status: line is noise'), false);
});

const NOW = new Date(MIDNIGHT + 11 * H);
const STRONG = 'node --test scripts/lib/foo.test.mjs';
const card = (comments) => ({ id: 'BRO-1', status: 'Paused', stateType: 'backlog', notes: '', comments });
const close = (comments) => core.decideAutoClose({ card: card(comments), target: { cardId: 'BRO-1', verifyCmd: STRONG, skip: null }, result: { status: 'pass', detail: null }, now: NOW });

test('auto-close: a recurrence-detector status line after the stamp still blocks (it can say the fix did not hold)', () => {
  // Live check 2026-11-29: the stamp is usually inside the paused report itself, and what blocks the
  // close is a worker's claim (23 of 46 blocked cards), which the picker hold above now prevents.
  assert.equal(close([stampComment.body]).close, true);
  assert.equal(close([stampComment.body, 'recurrence-detector-status: BRO-9001\nThe fix did not hold. Reopen this card.']).close, false);
  assert.equal(close([stampComment.body, 'Claimed by cloud session x']).close, false);
  assert.equal(close([stampComment.body, 'Checked by hand, still broken.']).close, false);
});

test('grace boundary: held 1ms before the grace ends, released at exactly the end', () => {
  assert.equal(paused([], MIDNIGHT + RECHECK_DUE_GRACE_MS - 1), 'recheck-pending');
  assert.notEqual(paused([], MIDNIGHT + RECHECK_DUE_GRACE_MS), 'recheck-pending');
});

test('free text after the stamp does not release (every Linear comment is under the owner account, so authorship cannot tell owner from session)', () => {
  const note = { body: 'Checked this again, still waiting on the data.', createdAt: at(stampAt + 3 * H) };
  assert.equal(paused([note], MIDNIGHT + 3 * H), 'recheck-pending');
});

test('a stamp comment with an unparseable createdAt fails open (no hold)', () => {
  const bad = { ...stampComment, createdAt: 'not-a-date' };
  assert.notEqual(pausedHistorySkipReason([bad, ownReport], MIDNIGHT + 3 * H, { pausedBacklog: true }), 'recheck-pending');
});

test('the handoff marker comes from the leaf stamp module, so the picker never loads the recheck core', () => {
  const stamp = require('../lib/recheck-stamp.js');
  assert.equal(stamp.RECHECK_HANDOFF_MARKER, core.RECHECK_HANDOFF_MARKER);
  const src = require('node:fs').readFileSync(new URL('../lib/cloud-worker-pick.js', import.meta.url), 'utf8');
  assert.equal(/require\(['"]\.\/autonomous-recheck-core\.js['"]\)/.test(src), false);
});

test('a Paused card stamped only in its description is held the same way', () => {
  const desc = `Fix landed.\nRECHECK-AFTER: ${DAY}`;
  const run = (comments, nowMs) => pausedHistorySkipReason(comments, nowMs, { pausedBacklog: true, description: desc });
  assert.equal(run([ownReport], MIDNIGHT + 3 * H), 'recheck-pending');
  const handoff = { body: `${core.RECHECK_HANDOFF_MARKER}\nHanded off.`, createdAt: at(MIDNIGHT + 11 * H) };
  assert.notEqual(run([ownReport, handoff], MIDNIGHT + 12 * H), 'recheck-pending');
  assert.notEqual(run([ownReport], MIDNIGHT + 49 * H), 'recheck-pending');
  // Todo cards are untouched: the description stamp is BRO-8495's dispatchability rule, not this hold.
  assert.notEqual(pausedHistorySkipReason([ownReport], MIDNIGHT + 3 * H, { pausedBacklog: false, description: desc }), 'recheck-pending');
});
