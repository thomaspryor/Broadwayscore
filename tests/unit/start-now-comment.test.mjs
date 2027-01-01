// BRO-10433: a START-NOW line typed in a comment did nothing, so finished work sat behind the whole queue (7 cards in three weeks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startNowFromComment } = require('../../scripts/lib/red-escalation.js');
const { isStartNow } = require('../../scripts/lib/cloud-worker-pick.js');

const NOW = Date.parse('2026-12-31T15:00:00Z');
const card = { description: 'Fix it.\n\nVERIFY: node --test x.test.mjs', priority: 3, createdAt: '2026-12-20T00:00:00Z', state: { type: 'unstarted' } };
const run = (over = {}) => startNowFromComment({ comment: 'START-NOW: the code is finished', description: card.description, priority: 3, stateType: 'unstarted', nowIso: new Date(NOW).toISOString(), ...over });

test('the comment line makes the worker take the card, which the comment alone never did', () => {
  const at = NOW + 20 * 60_000;
  assert.equal(isStartNow(card, at), false);
  const { input } = run();
  assert.equal(isStartNow({ ...card, ...input }, at), true);
  assert.equal(input.priority, 2, 'Medium is never taken early');
  assert.match(input.description, /^START-NOW: the code is finished\n/);
  assert.match(input.description, /VERIFY: node --test x\.test\.mjs$/);
});

test('an urgent card keeps its priority, a second line replaces the first', () => {
  const first = run({ priority: 1 }).input;
  assert.equal('priority' in first, false);
  const again = run({ description: first.description, comment: 'note\nSTART-NOW: again' }).input.description;
  assert.equal(again.match(/^START-NOW:/gm).length, 1);
  assert.equal(again.match(/^START-NOW-SINCE:/gm).length, 1);
});

test('no line, a card that is not Todo, NO-DISPATCH or a held park: nothing is written', () => {
  assert.equal(run({ comment: 'the START-NOW: line is explained in the docs' }), null);
  assert.match(run({ stateType: 'started' }).warn, /--state Todo/);
  assert.match(run({ description: 'NO-DISPATCH: owner' }).warn, /NO-DISPATCH/);
  assert.match(run({ description: 'PARKED: waiting for the lawyer to call back' }).warn, /PARKED/);
  assert.match(run({ description: undefined }).warn, /could not be read/, 'never overwrite a description it did not see');
});

test('linear-brain update applies it', () => {
  const src = readFileSync(new URL('../../scripts/linear-brain.js', import.meta.url), 'utf8');
  assert.match(src, /startNowFromComment\(/);
  assert.match(src, /updateIssueFn\(issue\.id, startNow\.input\)/);
});
