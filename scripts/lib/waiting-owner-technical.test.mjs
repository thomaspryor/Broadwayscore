// BRO-8861 (follow-up to BRO-8858): a card only counts as "Waiting on your answer" when the owner can actually
// receive its question. 7 of 24 waiting cards carried a one-line or half-written DECISION NEEDED (no options, no
// "why this is your call", no recommendation), which the owner emailer refuses to send, so the owner was never
// asked. They sat there whatever their paused / parked-owner-wording / parked-no-reason traits said.
// Real functions only (cardTraits, categorizeBoard, clarityHold), nothing copied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bc = require('./board-categories.js');
const { clarityHold } = require('./owner-decision-email.js');

const NOW = new Date('2026-12-07T12:00:00Z');
const VERIFY = '## Acceptance criteria\nVERIFY: node --test scripts/lib/foo.test.mjs';
let seq = 0;
const card = (desc, over = {}) => {
  seq++;
  return {
    identifier: `BRO-${9500 + seq}`, title: `Card ${seq}`, priority: 3, url: `u${seq}`,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    state: { name: 'Paused', type: 'backlog' }, labels: { nodes: [] }, comments: { nodes: [] },
    description: `${VERIFY}\n${desc}`, ...over,
  };
};
const FULL = 'DECISION NEEDED: Should the site show the new rating editor?\nWhy this is your call: it changes how the site looks.\nOption A - Yes: it ships / the old editor is gone.\nOption B - No: nothing changes / the work waits.\nMy recommendation: A because it is faster.\nDefault: nothing ships.';
const THIN = 'DECISION NEEDED: approve roughly 2,800 SERP queries, or restrict the sweep to open and recent shows first.';
const HALF = 'DECISION NEEDED: Should reviews published during previews count?\nWhy this is your call: it changes public scores.\nOption A, keep counting them: no score changes.';
const traits = (c) => bc.cardTraits(c, { nowMs: NOW.getTime() }).traits;
const cat = (c) => bc.categorizeBoard([c], { now: NOW }).cards[0].category;

test('a thin or half-written question is not "waiting on your answer", whatever its parked or paused traits', () => {
  for (const [name, c] of [
    ['paused, one line', card(THIN)],
    ['paused + parked-owner-wording, half block', card(`PARKED: owner decision: product policy\n${HALF}`)],
    ['backlog, no reason, one line', card(THIN, { state: { name: 'Backlog', type: 'backlog' } })],
    ['todo, one line', card(THIN, { state: { name: 'Todo', type: 'unstarted' } })],
  ]) {
    assert.equal(cat(c), 'owner-question-unclear', name);
    assert.ok(!traits(c).has('waiting-owner'), name);
    assert.ok(clarityHold({ question: 'x', description: c.description }), `${name}: the emailer would refuse it`);
  }
});

test('a full DECISION NEEDED block stays waiting-owner for the same card shapes', () => {
  for (const c of [card(FULL), card(`PARKED: owner decision: product policy\n${FULL}`), card(FULL, { state: { name: 'Backlog', type: 'backlog' } }), card(FULL, { state: { name: 'Todo', type: 'unstarted' } })]) {
    assert.equal(cat(c), 'waiting-owner');
  }
});

test('a label-only card (no written question) is untouched here: the no-question rows own it', () => {
  const c = card('Owner must decide.', { labels: { nodes: [{ id: 'l1', name: 'awaiting-owner' }] } });
  assert.ok(!traits(c).has('owner-question-unclear'));
  assert.notEqual(cat(c), 'owner-question-unclear');
});

test('a thin question on a card with an owner-gated reason is not also counted as no-question', () => {
  const c = card(`PARKED: owner decision: product policy\n${THIN}`);
  const t = traits(c);
  assert.ok(t.has('owner-question-unclear'));
  assert.ok(!t.has('owner-gated-no-question'));
});

test('an unclear question is counted in the stuck group, so the table still adds up', () => {
  const board = [card(FULL), card(THIN), card(HALF)];
  const rep = bc.categorizeBoard(board, { now: NOW });
  const by = Object.fromEntries(rep.categories.map((r) => [r.key, r.exclusive]));
  assert.equal(by['waiting-owner'], 1);
  assert.equal(by['owner-question-unclear'], 2);
  const groups = bc.groupBoard(rep);
  assert.equal(groups.reduce((n, g) => n + g.exclusive, 0), 3);
  assert.equal(groups.find((g) => g.key === 'stuck').exclusive, 2);
  assert.ok(!groups.some((g) => g.key === 'unsorted'), 'the new row is placed under a heading');
  assert.match(bc.formatMarkdown(rep), /question needs rewording/);
});
