/**
 * BRO-9754: app-parity-watch files one port card per website change. Four of them in 30 days is four
 * web changes, so they must never make a recurring class (and a root-cause card for it).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'a-show-west-end-2019', title: 'A Show' }]));
const rc = require('./lib/recurrence-classes.js');

const NOW = Date.parse('2026-12-22T12:00:00Z');
const mk = (n, title, description, day) => ({ identifier: `BRO-${n}`, title, description, createdAt: new Date(NOW - day * 864e5).toISOString(), state: { name: 'Done', type: 'completed' }, completedAt: new Date(NOW - day * 864e5).toISOString() });
const parity = (n, key, day) => mk(n, `App parity (BRO-${n}): bring "feat: thing ${n}" to the iPhone app`, `The website changed a screen the iPhone app copies by hand (APP-PARITY-WEB ${key}).`, day);

test('parity port cards are recognised', () => {
  assert.equal(rc.isAppParityPortCard(parity(1, 'BRO9579', 1)), true);
  assert.equal(rc.isAppParityPortCard(mk(2, 'Something else', 'no marker', 1)), false);
});

test('four parity port cards are not a recurring class', () => {
  const cards = [9636, 9637, 9638, 9734].map((n, i) => parity(n, `BRO${n}`, i + 1));
  const classes = rc.detectClasses(cards, [], { now: NOW, windowDays: 30 });
  assert.deepEqual([...classes.values()].filter((c) => c.recurring), []);
});

test('sha-keyed marker and real-title defect cards', () => {
  assert.equal(rc.isAppParityPortCard(mk(5, 'App parity (BRO-5): bring "x" to the iPhone app', 'APP-PARITY-WEB 1a2b3c4d5e', 1)), true);
  assert.equal(rc.isAppParityPortCard(mk(6, 'Crash on show page', 'quoted APP-PARITY-WEB BRO1', 1)), false);
});

test('three real cards with a similar title still recur (guard is not a blanket mute)', () => {
  const cards = [1, 2, 3].map((n) => mk(n, `App parity (BRO-${n}): bring "x" to the iPhone app`, 'a real defect report', n));
  const classes = rc.detectClasses(cards, [], { now: NOW, windowDays: 30 });
  assert.equal([...classes.values()].filter((c) => c.recurring).length, 1);
});

test('a ledger reopen on a parity card does not make a one-real-card class recurring', () => {
  const cards = [parity(10, 'BRO10', 2), mk(11, 'App parity (BRO-11): bring "z" to the iPhone app', 'real defect', 3)];
  const ledger = [{ card: 'BRO-10', reopenedAt: new Date(NOW - 864e5).toISOString() }];
  const classes = rc.detectClasses(cards, ledger, { now: NOW, windowDays: 30 });
  assert.deepEqual([...classes.values()].filter((c) => c.recurring), []);
});
