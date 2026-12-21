// BRO-8388: the stuck-request alert (feedback-requests-stuck:*) embeds the stale
// set in its key, so once the request went live the key never fired again and
// nothing resolved it ("quiet proves nothing"). Every feedback-* family that
// verify-feedback-requests-live.js emits must resolve by absence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { absenceQuietHoursFor } = require('./owner-alert-router.js');

test('feedback-requests-stuck keys resolve by absence', () => {
  assert.equal(absenceQuietHoursFor('feedback-requests-stuck:missing-show:the way we get by:2026-10-19T05:04:34.150097+00:00'), 96);
});

test('every feedback-* family the verifier emits has an absence rule', () => {
  const src = fs.readFileSync(new URL('../verify-feedback-requests-live.js', import.meta.url), 'utf8');
  const families = [...src.matchAll(/conditionKeyFor\('(feedback-[a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(families.length >= 1);
  for (const f of families) assert.notEqual(absenceQuietHoursFor(`${f}:x`), null, `${f} never resolves by absence`);
});
