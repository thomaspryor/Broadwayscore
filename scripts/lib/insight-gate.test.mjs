import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { judgeWeek, judgeAgainstDemand, isExpectedShowDrop, keepInsight } = require('./insight-gate.js');

test('a +6% week inside normal swings is normal, not green', () => {
  // New accounts, Dec 2026: 55 against recent weeks.
  assert.equal(judgeWeek(55, [42, 35, 33, 46, 93, 46, 23, 42]).verdict, 'normal');
});
test('a record week well past the range is called out', () => {
  // Ticket sales: 57 against 19-36.
  const j = judgeWeek(57, [24, 34, 23, 36, 27, 21, 19, 24]);
  assert.equal(j.verdict, 'up');
  assert.ok(j.pct > 80);
});
test('tiny counts never get a percentage', () => {
  assert.equal(judgeWeek(11, [3, 5, 2, 6]).verdict, 'too-few');
  assert.equal(judgeWeek(30, [20, 25]).verdict, 'too-few');
});
test('clicks against demand: a drop beyond the reference swing is down, a small one is normal', () => {
  const demand = [100, 100, 100, 100, 100, 100, 100];
  assert.equal(judgeAgainstDemand([100, 92, 108, 98, 104, 97, 70], demand).verdict, 'down');
  assert.equal(judgeAgainstDemand([100, 92, 108, 98, 104, 97, 95], demand).verdict, 'normal');
});
test('closed shows and shows settling after opening are expected drops', () => {
  assert.ok(isExpectedShowDrop({ status: 'closed', closingDate: '2026-11-14' }, '2026-12-20'));
  assert.ok(isExpectedShowDrop({ status: 'open', openingDate: '2026-11-20' }, '2026-12-20'));
  assert.ok(!isExpectedShowDrop({ status: 'open', openingDate: '2026-03-01' }, '2026-12-20'));
});
test('an insight needs a comparison, a real change and an action', () => {
  assert.ok(keepInsight({ comparison: 'our list pages at the same position', verdict: 'down', action: 'test a new title' }).keep);
  assert.deepEqual(keepInsight({ comparison: 'typical week', verdict: 'normal', action: 'x' }).why, ['within normal weekly swings']);
});

test('edge cases: flat or zero reference, tiny normal level, refWeeks past the end', () => {
  assert.equal(judgeAgainstDemand([50, 50, 50, 50, 50, 52], [10, 10, 10, 10, 10, 10]).verdict, 'normal');
  assert.equal(judgeAgainstDemand([0, 0, 0, 0, 0, 30], [10, 10, 10, 10, 10, 10]).verdict, 'too-few');
  assert.equal(judgeWeek(25, [1, 2, 1, 2]).verdict, 'too-few');
  const d = [100, 100, 100, 100, 100, 100, 100];
  assert.equal(judgeAgainstDemand([100, 92, 108, 98, 104, 97, 70], d, { refWeeks: [0, 99] }).verdict, 'down');
  assert.ok(isExpectedShowDrop({ status: 'open', openingDate: '2027-02-01' }, '2026-12-20'));
});
