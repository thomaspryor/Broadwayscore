// grace-window.test.mjs — BRO-8520: a pre-opening mention (Coming Up, casting)
// in an earlier issue must not count as having covered a show's opening, or the
// 14-day catch-up silently drops it (Desire Under the Elms, WE 2026-11-16).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeOpeningCoveredCheck } from './grace-window.mjs';

// The real 2026-11-02 WE row linked Desire while it was still "upcoming".
const issues = [
  { weekStart: '2026-11-09', featuredShowIds: ['afronauts'] },
  { weekStart: '2026-11-02', featuredShowIds: ['desire', 'the-bridge'] },
];
const covered = makeOpeningCoveredCheck(issues, '2026-10-31');

test('mention in an issue whose week ended before opening does not count (Desire)', () => {
  assert.equal(covered({ id: 'desire', openingDate: '2026-11-14' }), false);
});

test('a show linked in the issue for its opening week stays suppressed', () => {
  assert.equal(covered({ id: 'the-bridge', openingDate: '2026-11-03' }), true);
  // last day of the issue's week is still inside it
  assert.equal(covered({ id: 'the-bridge', openingDate: '2026-11-08' }), true);
  assert.equal(covered({ id: 'the-bridge', openingDate: '2026-11-09' }), false);
});

test('later issue (after opening) still suppresses', () => {
  assert.equal(covered({ id: 'afronauts', openingDate: '2026-11-05' }), true);
});

test('never-linked show is not covered; unknown openingDate keeps old suppression', () => {
  assert.equal(covered({ id: 'nobody', openingDate: '2026-11-10' }), false);
  assert.equal(covered({ id: 'desire', openingDate: null }), true);
});

test('issues older than the cutoff are ignored', () => {
  const c = makeOpeningCoveredCheck(issues, '2026-11-05');
  assert.equal(c({ id: 'the-bridge', openingDate: '2026-11-03' }), false);
});

test('show linked in several issues uses the latest week; rows without weekStart are skipped', () => {
  const c = makeOpeningCoveredCheck([
    { weekStart: '2026-11-02', featuredShowIds: ['x'] },
    { weekStart: '2026-11-09', featuredShowIds: ['x'] },
    { featuredShowIds: ['y'] },
  ], '2026-10-31');
  assert.equal(c({ id: 'x', openingDate: '2026-11-12' }), true);
  assert.equal(c({ id: 'y', openingDate: '2026-11-01' }), false);
});
