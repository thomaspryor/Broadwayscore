// BRO-8858: `owner-gated-no-question` must mean "held for the owner AND no question written".
// It used to stick on cards that already carried a real DECISION NEEDED (15 of the 31 "Waiting on you"
// cards), so the board claimed the owner was never asked. Real functions only, nothing copied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bc = require('./board-categories.js');
const stale = require('./stale-awaiting-owner.js');

const NOW = new Date('2026-12-06T12:00:00Z');
const VERIFY = '## Acceptance criteria\nVERIFY: node --test scripts/lib/foo.test.mjs';
let seq = 0;
const card = (extra, over = {}) => {
  seq++;
  return {
    identifier: `BRO-${9000 + seq}`, title: `Card ${seq}`, priority: 3, url: `u${seq}`,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    state: { name: 'Todo', type: 'unstarted' }, labels: { nodes: [] }, comments: { nodes: [] },
    description: `${VERIFY}\n${extra}`, ...over,
  };
};
const traitsOf = (c) => bc.cardTraits(c, { nowMs: NOW.getTime() }).traits;
const ASK = 'DECISION NEEDED: Ship the new homepage or keep the old one?\nWhy this is your call: it is a taste call.\nOption A - Ship: new look live / old look gone.\nOption B - Keep: no change / new work waits.\nMy recommendation: A because it tests better.\nDefault: nothing ships.';

test('a gated card with no question carries the trait', () => {
  const t = traitsOf(card('Owner must decide whether to keep this.'));
  assert.ok(t.has('owner-gated-no-question'));
  assert.ok(!t.has('waiting-owner'));
});

test('a gated card WITH a real question is waiting-owner and carries no "no question" trait', () => {
  const c = card(`Owner must decide whether to keep this.\n${ASK}`);
  const t = traitsOf(c);
  assert.ok(t.has('waiting-owner'));
  assert.ok(!t.has('owner-gated-no-question'));
});

test('a gated card that waits on a future recheck date is dated-future, not "no question written"', () => {
  const c = card('Owner must decide whether to keep this.\nRECHECK-AFTER: 2027-01-01', { state: { name: 'Paused', type: 'backlog' } });
  const t = traitsOf(c);
  assert.ok(t.has('dated-future'));
  assert.ok(!t.has('owner-gated-no-question'));
});

test('a board of asked and unasked gated cards counts only the unasked ones', () => {
  const board = [card('Owner must decide whether to keep this.'), card(`Owner must decide whether to keep this.\n${ASK}`), card(`Owner must decide.\n${ASK}`)];
  const rep = bc.categorizeBoard(board, { now: NOW });
  const withTrait = rep.cards.filter((x) => x.traits.includes('owner-gated-no-question'));
  assert.equal(withTrait.length, 1);
  assert.equal(bc.ownerGatedNoQuestion(rep), 1);
});

test('closed cards lose awaiting-owner; open ones and other labels are untouched', () => {
  const lab = (...names) => ({ nodes: names.map((n) => ({ id: `id-${n}`, name: n })) });
  const issues = [
    { id: 'a', identifier: 'BRO-1', title: 'done', state: { name: 'Done', type: 'completed' }, labels: lab('awaiting-owner', 'bug') },
    { id: 'b', identifier: 'BRO-2', title: 'open', state: { name: 'Todo', type: 'unstarted' }, labels: lab('awaiting-owner') },
    { id: 'c', identifier: 'BRO-3', title: 'cancelled', state: { name: 'Canceled', type: 'canceled' }, labels: lab('awaiting-owner') },
    { id: 'd', identifier: 'BRO-4', title: 'done no label', state: { name: 'Done', type: 'completed' }, labels: lab('bug') },
  ];
  const plan = stale.planStaleLabelClears(issues);
  assert.deepEqual(plan.map((p) => p.identifier), ['BRO-1', 'BRO-3']);
  assert.deepEqual(plan[0].labelIds, ['id-bug']);
  assert.deepEqual(plan[1].labelIds, []);
});
