// BRO-9403: --emailed-since lets the project coordinator post every newly emailed owner ask to the project chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { emailedAt, sinceMs } = require('../../scripts/call-sheet-rows.js');

test('emailedAt is the newest decision-email mark on the card', () => {
  assert.equal(emailedAt([
    { createdAt: '2026-12-14T01:00:00Z', body: 'Emailed the owner this decision with answer buttons.\n\nDecision email ref ODEaaa' },
    { createdAt: '2026-12-15T05:17:49Z', body: 'Emailed the owner this decision with answer buttons.' },
    { createdAt: '2026-12-15T06:00:00Z', body: 'Claimed by someone' },
  ]), '2026-12-15T05:17:49Z');
  assert.equal(emailedAt([{ createdAt: '2026-12-15T06:00:00Z', body: 'DECISION NEEDED: x?' }]), null);
  // An older ask's email, answered since, is not the new ask's.
  assert.equal(emailedAt([
    { createdAt: '2026-12-15T01:00:00Z', body: 'Emailed the owner this decision with answer buttons.' },
    { createdAt: '2026-12-15T02:00:00Z', body: '**Owner decision** (answered 2026-12-15 via email): A' },
  ]), null);
});

test('sinceMs reads hours or an ISO time, NaN on junk, null when absent', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(sinceMs(['--emailed-since=6h'], now), Date.parse('2026-12-15T06:00:00Z'));
  assert.equal(sinceMs(['--emailed-since=2026-12-15T00:00:00Z'], now), Date.parse('2026-12-15T00:00:00Z'));
  assert.ok(Number.isNaN(sinceMs(['--emailed-since=soon'], now)));
  assert.equal(sinceMs(['--json'], now), null);
  assert.equal(sinceMs(['--emailed-since', '6h'], now), Date.parse('2026-12-15T06:00:00Z'));
  assert.ok(Number.isNaN(sinceMs(['--emailed-since'], now)));
  assert.ok(Number.isNaN(sinceMs(['--emailed-since=6'], now)));
  assert.ok(Number.isNaN(sinceMs(['--emailed-since=2026-12-15T00:00:00'], now)));
});
