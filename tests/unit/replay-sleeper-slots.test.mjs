// BRO-8908: the replay's peak arithmetic. Pure function only (the gh calls are not exercised here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { peakConcurrent, SLEEPER_WORKFLOWS } = createRequire(import.meta.url)('../../scripts/replay-sleeper-slots.js');

test('peak counts overlapping runs and treats back-to-back runs as one slot', () => {
  assert.deepEqual(peakConcurrent([[0, 10], [5, 15], [8, 9]]).peak, 3);
  assert.equal(peakConcurrent([[0, 10], [10, 20]]).peak, 1, 'an end and a start at the same instant do not overlap');
  assert.equal(peakConcurrent([]).peak, 0);
  assert.equal(peakConcurrent([[5, 5], [NaN, 9]]).peak, 0, 'empty and unparseable spans are ignored');
  assert.equal(peakConcurrent([[0, 10], [5, 15]]).at, 5);
});

test('the replay covers every workflow this card changed or named', () => {
  for (const wf of ['vercel-deploy.yml', 'morning-digest-action.yml', 'check-morning-digest-sent.yml', 'press-night-probe.yml', 'opening-night-lane-live.yml']) assert.ok(SLEEPER_WORKFLOWS.includes(wf), wf);
});
