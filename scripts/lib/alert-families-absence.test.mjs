// BRO-9574: alert families with no absence rule kept their cards open forever (same class as BRO-5532).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { absenceQuietHoursFor } = require('./owner-alert-router.js');

const AUDITED = [
  'coverage-holes:fences-off-west-end-2026',
  'broadcast:deadline-draft:downstate-2026',
  'land-preexisting:lint-workflows::lint-committed-pii',
  'auto-fix-first:escalation:BRO-5494',
  'lane-live-timeout:wanted-2022:2026-11-08',
  'press-night:preflight:to-the-playground-off-broadway-2026:2026-12-04:pf3',
  'ux-walkthrough:high-priority',
];

test('each audited family resolves by absence', () => {
  for (const k of AUDITED) assert.ok(absenceQuietHoursFor(k) > 0, `${k} never resolves by absence`);
});

test('push-ledger-revert stays explicit-green only', () => {
  assert.equal(absenceQuietHoursFor('push-ledger-revert:some-branch:abc123'), null);
});
