// BRO-9605: owner-judgment cards that already have a route are not limbo, and the ones that
// would strand are refused when written. Card shapes are the real ones that filed the health row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const guard = require('./owner-judgment-limbo-guard.js');
const { headlessUnfitReason, releasedToWorker, leaveCodexCards, takesHandedOffCard } = require('./cloud-worker-pick.js');
const ownerJudgmentLimboCards = (cards, nowMs) => guard.ownerJudgmentLimboCards(cards, nowMs, { takenByWorker: takesHandedOffCard });
const park = require('./owner-judgment-park.js');

const NOW = Date.parse('2026-12-27T12:00:00Z');
const card = (o = {}) => ({
  identifier: 'BRO-1', title: 'Fix the shelf titles', priority: 3, description: 'Problem text.',
  state: { name: 'Todo', type: 'unstarted' }, labels: { nodes: [] }, ...o,
  comments: { nodes: (o.comments || []).map((body, i) => ({ body, createdAt: `2026-12-26T0${i}:00:00Z` })) },
});
const MARK = 'VERIFY (correction): owner-judgment';
const HANDOFF = '<!-- recheck-handoff -->\nHanded to a worker by the parked-work check.';
const CLEARED = 'OWNER-CLEARED: nothing here for Tom. Filed with a "VERIFY: owner-judgment" line. A worker fixes it.';
const paused = { name: 'Paused', type: 'backlog' };

test('a marker with no date, question or worker is still limbo', () => {
  assert.equal(ownerJudgmentLimboCards([card({ comments: [MARK] })], NOW).length, 1);
});

test('Paused with a pending RECHECK-AFTER is the nightly recheck\'s, until the date is long past (BRO-9942)', () => {
  const c = card({ state: paused, comments: ['RECHECK-AFTER: 2027-01-02 LEVEL: L2\nVERIFY (correction): owner-judgment'] });
  assert.equal(ownerJudgmentLimboCards([c], NOW).length, 0);
  assert.equal(ownerJudgmentLimboCards([c], Date.parse('2027-01-09')).length, 1);
});

test('a handed-off Todo card is taken by the Claude lane only', () => {
  for (const c of [card({ comments: [MARK, HANDOFF] }), card({ description: 'VERIFY: owner-judgment', comments: [HANDOFF] })]) {
    assert.equal(releasedToWorker(c), true);
    assert.equal(headlessUnfitReason(c, { appRepo: true, nowMs: NOW }), null);
    assert.equal(headlessUnfitReason(c, { appRepo: false, nowMs: NOW }), 'owner-judgment');
    assert.equal(ownerJudgmentLimboCards([c], NOW).length, 0);
  }
});

test('a hand-off does not release a re-marked, parked, backlog or question-carrying card', () => {
  const opts = { appRepo: true, nowMs: NOW };
  assert.equal(headlessUnfitReason(card({ comments: [HANDOFF, MARK] }), opts), 'owner-judgment');
  assert.equal(headlessUnfitReason(card({ state: paused, comments: [MARK, HANDOFF] }), opts), 'owner-judgment');
  assert.equal(releasedToWorker(card({ description: 'DECISION NEEDED: which one?', comments: [MARK, HANDOFF] })), false);
});

test('a marker comment with no question, date or check is refused at write time', () => {
  const refused = (comment, extra) => park.ownerJudgmentCommentRefused({ comment, nowMs: NOW, env: {}, ...extra });
  assert.equal(refused(MARK, { description: 'RECHECK-AFTER: 2026-01-01' }), true);
  assert.equal(refused(MARK), true);
  assert.equal(refused(`Waiting.\nRECHECK-AFTER: 2027-01-02\n${MARK}`), false);
  assert.equal(refused(MARK, { comments: ['RECHECK-AFTER: 2027-01-02'] }), false);
  assert.equal(refused(MARK, { description: 'DECISION NEEDED: keep the old look or the new one?' }), false);
  assert.equal(refused(CLEARED), false);
});

test('both comment writers call the refusal', () => {
  const fs = require('fs');
  for (const f of ['../linear-session.js', '../linear-brain.js']) {
    assert.match(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /ownerJudgmentCommentRefused\(/);
  }
});

test('a handed-off card in a pause cooldown still has a route; a repeatedly paused one does not', () => {
  const pause = '**Session report (paused)**\nMac was offline.';
  assert.equal(ownerJudgmentLimboCards([card({ comments: [MARK, HANDOFF, pause] })], NOW).length, 0);
  assert.equal(ownerJudgmentLimboCards([card({ comments: [MARK, HANDOFF, pause, pause, pause, pause] })], NOW).length, 1);
});

test('the BRO-10014 sequence: a clearing comment quoting the marker does not undo the hand-off', () => {
  const c = card({ comments: [MARK, CLEARED, HANDOFF] });
  assert.equal(releasedToWorker(c), true);
  assert.equal(ownerJudgmentLimboCards([c], NOW).length, 0);
  assert.equal(releasedToWorker(card({ comments: [MARK, HANDOFF, 'DECISION NEEDED: which one?'] })), false);
});

test('a due stamp in the description does not make a handed-off card look stranded', () => {
  const c = card({ description: 'RECHECK-AFTER: 2026-12-01', comments: [MARK, HANDOFF] });
  assert.equal(ownerJudgmentLimboCards([c], NOW).length, 0);
});

test('a handed-off card is never left for Codex, which refuses it', () => {
  const issue = card({ comments: [MARK, HANDOFF] });
  assert.deepEqual(leaveCodexCards([{ issue, tier: 'p3' }], { nowMs: NOW }).left, []);
});

test('the audit passes the picker check in, and the recheck state names match', () => {
  const fs = require('fs');
  assert.match(fs.readFileSync(new URL('../audit-card-verifiability.js', import.meta.url), 'utf8'), /takenByWorker: require\('\.\/lib\/cloud-worker-pick\.js'\)\.takesHandedOffCard/);
  assert.deepEqual([...require('./recheck-handoff.js').HANDOFF_STATE_NAMES], ['Paused', 'Backlog']);
});
