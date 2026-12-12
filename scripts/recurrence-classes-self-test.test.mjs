/**
 * BRO-9216: "LIVE-API TEST (ignore, auto-closes)" cards (the plan-health check's own live test) must
 * never count as cases of a recurring class. Four of them plus one real card made the detector file
 * "Expo free plan is struggling keeps coming back (5 cards in 30 days)".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'a-show-west-end-2019', title: 'A Show' }]));
const rc = require('./lib/recurrence-classes.js');

const NOW = Date.parse('2026-12-11T12:00:00Z');
const card = (n, title, day) => ({ identifier: `BRO-${n}`, title, description: '', createdAt: new Date(NOW - day * 864e5).toISOString(), state: { name: 'Done', type: 'completed' }, completedAt: new Date(NOW - day * 864e5).toISOString() });
const T = 'Expo free plan is struggling, move back to Starter?';
const cards = [
  card(1, `LIVE-API TEST (ignore, auto-closes): ${T}`, 4),
  card(2, `LIVE-API TEST (ignore, auto-closes): ${T}`, 4),
  card(3, `LIVE-API TEST (ignore, auto-closes): Expo free plan is struggling v2, move back to Starter?`, 4),
  card(4, `LIVE-API TEST (ignore, auto-closes): Expo free plan is struggling v2, move back to Starter?`, 4),
  card(5, `DECISION NEEDED: ${T}`, 0),
];

test('self-test cards are recognised', () => {
  assert.equal(rc.isSelfTestCard(cards[0]), true);
  assert.equal(rc.isSelfTestCard(cards[4]), false);
});

test('4 test cards plus 1 real card is not a recurring class', () => {
  const classes = rc.detectClasses(cards, [], { now: NOW, windowDays: 30 });
  const recurring = [...classes.values()].filter((c) => c.recurring);
  assert.deepEqual(recurring.map((c) => c.key), []);
  const all = [...classes.values()].flatMap((c) => c.instances.map((i) => i.identifier));
  assert.deepEqual(all, ['BRO-5']);
});

test('three real cards still make a recurring class', () => {
  const real = [5, 6, 7].map((n) => card(n, `DECISION NEEDED: ${T}`, n));
  const classes = rc.detectClasses(real, [], { now: NOW, windowDays: 30 });
  assert.equal([...classes.values()].filter((c) => c.recurring).length, 1);
});

test('a Done self-test card does not count toward the root-cause share', () => {
  const classes = rc.detectClasses(cards, [], { now: NOW, windowDays: 30 });
  const r = rc.rootCauseShare(cards, classes, { from: NOW - 30 * 864e5, to: NOW + 864e5, ledgerCards: new Set(), commentsById: {} });
  assert.equal(r.total, 1);
});
