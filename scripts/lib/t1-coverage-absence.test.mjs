// BRO-5532: t1-coverage:new-gaps-24h is routed by audit-opening-night-coverage.js and
// never resolved explicitly, so without an absence rule its ledger row (and the card
// that tracks it) stays open forever even after the gaps are fixed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { absenceQuietHoursFor } = require('./owner-alert-router.js');

test('t1-coverage:new-gaps-24h resolves by absence', () => {
  assert.equal(absenceQuietHoursFor('t1-coverage:new-gaps-24h'), 336);
});

test('every conditionKey audit-opening-night-coverage routes without resolving has an absence rule', () => {
  const src = fs.readFileSync(new URL('../audit-opening-night-coverage.js', import.meta.url), 'utf8');
  const keys = [...src.matchAll(/conditionKey:\s*'(t1-coverage:new-gaps-24h)'/g)].map((m) => m[1]);
  assert.ok(keys.length >= 1);
  for (const k of keys) assert.notEqual(absenceQuietHoursFor(k), null, `${k} never resolves by absence`);
});
