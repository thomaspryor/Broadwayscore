// BRO-9728: a root-cause card whose fix already failed goes back to a worker at once, not at the end
// of the fix's 3 to 4 week quiet period.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const d = require('../recurrence-detector.js');
const picker = require('./cloud-worker-pick.js');
const { buildHandoffComment } = require('./recheck-handoff.js');

const DAY = 864e5;
const T0 = Date.parse('2026-12-01T12:00:00Z');
const at = (n) => new Date(T0 + n * DAY).toISOString();
const paused = 'Session report (paused)\nLanded abc1234de. RECHECK-AFTER: 2026-12-29';
const card = (id, key, comments, state = 'Paused', extra = '') => ({ identifier: id, description: `${extra}\nroot-cause-class: v1:${key}`, state: { name: state, type: state === 'Paused' ? 'backlog' : 'started' },
  comments: { nodes: comments.map(([n, body]) => ({ createdAt: at(n), body })) } });
const snap = { lastSeenByKey: { back: at(8), later: at(12), quiet: at(-3), sameday: at(0.5) }, missLastSeenByKey: {} };
const ids = (cards) => d.failedFixHandbacks(cards, snap).map((h) => h.id);

test('only paused cards whose newest fix has failed, longest wait first', () => {
  assert.deepEqual(ids([
    card('BRO-1', 'later', [[0, paused]]), card('BRO-2', 'back', [[0, paused]]), card('BRO-3', 'quiet', [[0, paused]]),
    card('BRO-4', 'sameday', [[0, paused]]), card('BRO-5', 'back', [[0, paused]], 'In Progress'), card('BRO-6', 'back', [[0, paused], [9, 'Landed fff1234ab']]),
    card('BRO-7', 'back', [[0, paused]], 'Paused', 'DECISION NEEDED: a or b'), card('BRO-8', 'back', []),
  ]), ['BRO-2', 'BRO-1']);
});

test('a case that belongs to another root card (merged class) hands back only that card', () => {
  const merged = { ...snap, classes: [{ key: 'big', rootCause: 'BRO-9', lastSeen: at(8) }] };
  assert.deepEqual(d.failedFixHandbacks([card('BRO-1', 'back', [[0, paused]])], merged), []);
  const own = { ...snap, classes: [{ key: 'back', rootCause: 'BRO-1', lastSeen: at(8) }, { key: 'big', rootCause: 'BRO-9', lastSeen: at(8) }] };
  assert.equal(d.failedFixHandbacks([card('BRO-1', 'back', [[0, paused]])], own).length, 1);
});

test('one hand-back per landed fix: a re-pause with no new fix is left to the recheck', () => {
  const handed = buildHandoffComment({ why: 'x', by: 'the recurrence detector' });
  assert.deepEqual(ids([card('BRO-1', 'back', [[0, paused], [9, handed], [10, 'Session report (paused) nothing new. RECHECK-AFTER: 2027-01-05']])]), []);
  assert.deepEqual(ids([card('BRO-1', 'later', [[0, paused], [5, handed], [6, 'Landed fff1234ab']])]), ['BRO-1']);
});

test('a worker may pick the card after the hand-back, though its RECHECK-AFTER date is ahead', () => {
  const now = T0 + 10 * DAY;
  const c = [{ createdAt: at(0), body: '**Session report (paused)**\n\nLanded abc1234de. RECHECK-AFTER: 2026-12-29' }];
  const issue = { priority: 2, state: { name: 'Todo', type: 'unstarted' }, description: '' };
  assert.equal(picker.historySkipReason(issue, c, now), 'recheck-pending');
  assert.equal(picker.historySkipReason(issue, [...c, { createdAt: at(9), body: buildHandoffComment({ why: 'x' }) }], now), null);
});

test('hands back within its limits, survives one failure, and has an off switch', async () => {
  const list = Array.from({ length: 20 }, (_, i) => ({ id: `BRO-${i}`, why: 'w' }));
  const asked = [];
  const handoffCard = async (o) => { asked.push(o); return o.identifier === 'BRO-0' ? { handedOff: false, error: 'moved' } : { handedOff: true }; };
  assert.equal((await d.handBackFailedFixes(list, { handoffCard })).length, 11);
  assert.match(asked[1].ask, /EVERY past case/);
  let t = 100;
  assert.equal((await d.handBackFailedFixes(list, { handoffCard, uptime: () => (t += 30) })).length, 1);
  process.env.FAILED_FIX_HANDBACK_DISABLED = '1';
  try { assert.deepEqual(await d.handBackFailedFixes(list, { handoffCard }), []); } finally { delete process.env.FAILED_FIX_HANDBACK_DISABLED; }
});
