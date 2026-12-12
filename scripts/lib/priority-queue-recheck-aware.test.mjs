// BRO-8825: paused cards with a future RECHECK-AFTER are waiting, not overdue.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assessPriorityQueue, formatSummary } = require('./priority-queue-health.js');

const NOW = Date.parse('2026-12-06T12:00:00Z');
const day = (n) => new Date(NOW - n * 86400000).toISOString();
const card = (identifier, title, createdDaysAgo, stateName = 'Paused') => ({
  identifier, title, priority: 0, createdAt: day(createdDaysAgo), state: { name: stateName, type: stateName === 'Paused' ? 'backlog' : 'started' },
});
const stamp = (d) => Date.parse(`${d}T00:00:00Z`);

test('paused P0 with a future RECHECK-AFTER is not overdue', () => {
  const r = assessPriorityQueue([card('BRO-1', 'P0: x', 10)], NOW, { recheckAfterById: new Map([['BRO-1', stamp('2026-12-10')]]) });
  assert.equal(r.p0Overdue, 0);
  assert.equal(r.waitingOnRecheck, 1);
  assert.equal(r.healthy, true);
  assert.match(formatSummary(r), /waiting on a future RECHECK-AFTER/);
});

test('paused P1 with a passed RECHECK-AFTER stays overdue', () => {
  const r = assessPriorityQueue([card('BRO-2', 'P1: y', 30)], NOW, { recheckAfterById: { 'BRO-2': stamp('2026-12-02') } });
  assert.equal(r.p1Overdue, 1);
  assert.equal(r.waitingOnRecheck, 0);
  assert.equal(r.healthy, false);
});

test('old unpaused P0 is overdue even with a future stamp in the map', () => {
  const r = assessPriorityQueue([card('BRO-3', 'P0: z', 5, 'In Progress')], NOW, { recheckAfterById: new Map([['BRO-3', stamp('2026-12-20')]]) });
  assert.equal(r.p0Overdue, 1);
});

test('paused card with no stamp, or no stamp map at all, is overdue (old behaviour)', () => {
  const issues = [card('BRO-4', 'P0: w', 9)];
  assert.equal(assessPriorityQueue(issues, NOW).p0Overdue, 1);
  assert.equal(assessPriorityQueue(issues, NOW, { recheckAfterById: new Map() }).p0Overdue, 1);
});

test('a far-future stamp (typo, 2099) does not hide a card forever', () => {
  const r = assessPriorityQueue([card('BRO-5', 'P0: v', 9)], NOW, { recheckAfterById: new Map([['BRO-5', stamp('2099-01-01')]]) });
  assert.equal(r.p0Overdue, 1);
});
