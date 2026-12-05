// BRO-8670: session-model.js must not route or print a payload for a card a live session already holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { liveHolderOf } = createRequire(import.meta.url)('./claim-holder-guard.js');

const NOW = Date.parse('2026-12-02T12:00:00Z');
const MAC = 'local session 4f7ce9ae-32fe-467e-87bc-ff68b6818831 on Toms-Mac-Studio.local';
const iso = (ms) => new Date(ms).toISOString();
const claim = (ms) => ({ body: `Claimed by ${MAC} at ${iso(ms)}`, createdAt: iso(ms) });
const card = (comments, state = { name: 'In Progress', type: 'started' }) => ({
  identifier: 'BRO-8668', state, comments: { nodes: comments },
});

test('a card claimed by a live Mac session is held: decision names the holder', () => {
  const d = liveHolderOf(card([claim(NOW - 3600e3)]), { nowMs: NOW });
  assert.equal(d.action, 'refuse');
  assert.equal(d.holder, MAC);
});

test('a Todo card, an unclaimed started card and a long-idle holder are not held', () => {
  assert.equal(liveHolderOf(card([], { name: 'Todo', type: 'unstarted' }), { nowMs: NOW }), null);
  assert.equal(liveHolderOf(card([]), { nowMs: NOW }), null);
  assert.equal(liveHolderOf(card([claim(NOW - 72 * 3600e3)]), { nowMs: NOW }), null);
});

test('a dispatch receipt newer than the claim hands the card to its worker (not held)', () => {
  const dispatched = { body: 'Dispatched 326f67f2 to linear:BRO-8668 at x', createdAt: iso(NOW - 600e3) };
  assert.equal(liveHolderOf(card([claim(NOW - 3600e3), dispatched]), { nowMs: NOW }), null);
});

test('BRO-8814: the held message names the holder and never advises a --force flag session-model lacks', () => {
  const { heldMessage } = createRequire(import.meta.url)('./claim-holder-guard.js');
  const d = liveHolderOf(card([claim(NOW - 3600e3)]), { nowMs: NOW });
  const msg = heldMessage('BRO-8668', d);
  assert.match(msg, /already held by local session 4f7ce9ae/);
  assert.doesNotMatch(msg, /--force/);
});
