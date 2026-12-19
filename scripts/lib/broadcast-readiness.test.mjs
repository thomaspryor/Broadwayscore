import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateBroadcastReadiness, BROADWAY_MIN, WEST_END_MIN } = require('./broadcast-readiness.js');

// Helpers to build review fixtures.
const scored = (n, extra = {}) => Array.from({ length: n }, () => ({ assignedScore: 80, ...extra }));
const unscored = (n) => Array.from({ length: n }, () => ({ assignedScore: null }));

test('West End: 12+ scored reviews is ready WITHOUT any aggregator (the core fix)', () => {
  // Beetlejuice-shaped: lots of LLM-scored reviews, zero DTLI/BWW thumbs.
  const v = evaluateBroadcastReadiness(scored(29), 'west-end');
  assert.equal(v.ready, true);
  assert.equal(v.count, 29);
});

test('West End: exactly WEST_END_MIN passes, one below fails', () => {
  assert.equal(evaluateBroadcastReadiness(scored(WEST_END_MIN), 'west-end').ready, true);
  assert.equal(evaluateBroadcastReadiness(scored(WEST_END_MIN - 1), 'west-end').ready, false);
});

test('West End: unscored reviews do not count toward the threshold', () => {
  const v = evaluateBroadcastReadiness([...scored(WEST_END_MIN - 1), ...unscored(10)], 'west-end');
  assert.equal(v.ready, false);
  assert.equal(v.count, WEST_END_MIN - 1);
});

test('Broadway: meets count but lacks aggregator → NOT ready', () => {
  const v = evaluateBroadcastReadiness(scored(BROADWAY_MIN), 'broadway');
  assert.equal(v.ready, false);
  assert.match(v.reason, /aggregator/i);
});

test('Broadway: count + at least one aggregator (DTLI or BWW) → ready', () => {
  assert.equal(evaluateBroadcastReadiness(scored(BROADWAY_MIN, { dtliThumb: 'up' }), 'broadway').ready, true);
  assert.equal(evaluateBroadcastReadiness(scored(BROADWAY_MIN, { bwwThumb: 'up' }), 'broadway').ready, true);
});

test('Broadway: below BROADWAY_MIN fails even with an aggregator', () => {
  const v = evaluateBroadcastReadiness(scored(BROADWAY_MIN - 1, { dtliThumb: 'up' }), 'broadway');
  assert.equal(v.ready, false);
  assert.match(v.reason, /scored reviews/);
});

test('Broadway floor is 10 (BRO-8658, owner 2026-12-02): a 10-review lane night with one aggregator row is ready', () => {
  assert.equal(BROADWAY_MIN, 10);
  assert.equal(evaluateBroadcastReadiness(scored(10, { dtliThumb: 'up' }), 'broadway').ready, true);
  assert.equal(evaluateBroadcastReadiness(scored(9, { dtliThumb: 'up' }), 'broadway').ready, false);
  // Inter Alia 2026-12-01 shape: lane rows only, one carries the lane aggregator stamp.
  const lane = scored(10).map((r, i) => (i === 0 ? { ...r, laneSource: 'aggregator' } : r));
  assert.equal(evaluateBroadcastReadiness(lane, 'broadway').ready, true);
  // Ten rows and no aggregator signal still waits.
  assert.equal(evaluateBroadcastReadiness(scored(10), 'broadway').ready, false);
});

test('Off-West-End is NOT treated as West End — must not slip through on the WE threshold', () => {
  // OWE shows never broadcast. The lib must use exact 'west-end', not
  // isLondonMarket() (which is true for off-west-end). An OWE show with 12
  // LLM-scored reviews and no aggregator falls to the Broadway branch and fails.
  const v = evaluateBroadcastReadiness(scored(12), 'off-west-end');
  assert.equal(v.ready, false);
  // Same for off-broadway / regional / null — anything that isn't exactly Broadway/WE.
  assert.equal(evaluateBroadcastReadiness(scored(20), 'off-broadway').ready, false);
});

test('Defaults: null/empty reviews → not ready, never throws', () => {
  assert.equal(evaluateBroadcastReadiness(null, 'west-end').ready, false);
  assert.equal(evaluateBroadcastReadiness([], 'broadway').ready, false);
});
