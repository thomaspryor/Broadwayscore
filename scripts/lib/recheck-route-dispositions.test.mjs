// BRO-7138: every real failure the router does not route gets a named reason (no silent drop).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildRouteBatch } = require('./recheck-route.js');
const NOW = Date.parse('2026-11-29T12:00:00Z');
const row = (n) => ({ cardId: `BRO-${n}`, name: 'n', status: 'fail', verifyCmd: 'node --test x.test.mjs', detail: 'AssertionError' });
const build = (opts) => buildRouteBatch({ rows: [1, 2].map(row), ledgerEntries: [], handedOff: [], now: NOW, tsxTests: new Set(), ...opts });

test('handed-off failures are named, and nothing routes', () => {
  const b = build({ handedOff: ['BRO-1', 'BRO-2'] });
  assert.equal(b.title, null);
  assert.deepEqual(b.skipped.cards, { 'BRO-1': 'handedOff', 'BRO-2': 'handedOff' });
});

test('held cards are named; a routed card has no skip reason', () => {
  const b = build({ held: ['BRO-1'] });
  assert.equal(b.skipped.cards['BRO-1'], 'held');
  assert.equal(b.skipped.cards['BRO-2'], undefined);
  assert.deepEqual(b.cards.map((c) => c.cardId), ['BRO-2']);
});

test('covered-by-open-card failures are named coveredOpen', () => {
  const coverIndex = new Map([['BRO-1', [{ identifier: 'BRO-9' }]]]);
  const b = build({ coverIndex });
  assert.equal(b.skipped.cards['BRO-1'], 'coveredOpen');
});
