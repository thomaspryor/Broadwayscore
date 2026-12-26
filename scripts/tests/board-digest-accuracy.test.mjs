// BRO-8499: the board report and the digest must not misreport the queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bc = require('../lib/board-categories.js');
const { boardWaitingFallback } = require('../send-morning-digest.js');

const NOW = new Date('2026-11-29T12:00:00Z');
const day = (n) => new Date(NOW.getTime() + n * 86400000).toISOString().slice(0, 10);
const VERIFY = '## Acceptance criteria\nVERIFY: node --test scripts/tests/x.test.mjs';
const inReview = (comments) => ({
  identifier: 'BRO-9001', title: 't', priority: 3, url: 'u',
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z',
  state: { name: 'In Review', type: 'started' }, labels: { nodes: [] },
  description: VERIFY, comments: { nodes: comments },
});
const outcome = (body, createdAt = '2026-11-20T00:00:00Z') => ({ body, createdAt });
const catOf = (issue) => bc.categorizeBoard([issue], { now: NOW }).cards[0].category;

test('idle In Review card with a FUTURE RECHECK-AFTER stamp waits on the recheck, not started-idle', () => {
  assert.equal(catOf(inReview([outcome(`## Outcome\nRECHECK-AFTER ${day(3)}`)])), 'dated-future');
});
test('idle In Review card with a PAST stamp or no stamp is still started-idle', () => {
  assert.equal(catOf(inReview([outcome(`## Outcome\nRECHECK-AFTER ${day(-3)}`)])), 'started-idle');
  assert.equal(catOf(inReview([outcome('## Outcome\nshipped')])), 'started-idle');
});
test('a later human comment re-opens a future-stamped card to started-idle', () => {
  const c = [outcome(`## Outcome\nRECHECK-AFTER ${day(3)}`), outcome('looks wrong, please look again', '2026-11-21T00:00:00Z')];
  assert.equal(catOf(inReview([c[0]])), 'dated-future'); // same stamp alone holds it, so the human comment is what re-opens it
  assert.equal(catOf(inReview(c)), 'started-idle');
});

test('Waiting on you tile: falls back to loaded decisions when the board table is missing', () => {
  assert.equal(boardWaitingFallback(null, 17), 17);
  assert.equal(boardWaitingFallback(undefined, 3), 3);
});
test('Waiting on you tile: stays n/a (null) when nothing loaded at all, never a fake 0', () => {
  assert.equal(boardWaitingFallback(null, 0), null);
});
test('Waiting on you tile: board table count wins when present, never below decisions', () => {
  const report = { categories: [{ key: 'waiting-owner', exclusive: 17 }] };
  assert.equal(boardWaitingFallback(report, 2), 17);
  assert.equal(boardWaitingFallback(report, 20), 20);
});
