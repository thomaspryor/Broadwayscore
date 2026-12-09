// BRO-2593 acceptance helper: parses the published DMARC record shape (offline).
// The live check is: node scripts/check-dmarc-policy.js --expect=reject
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { parseDmarc } = createRequire(import.meta.url)('../../scripts/lib/dmarc-policy.js');

test('parses the current production record shape', () => {
  const r = parseDmarc('"v=DMARC1; p=reject; rua=mailto:a@example.com"');
  assert.equal(r.policy, 'reject');
  assert.equal(r.pct, 100);
  assert.equal(r.rua, 'mailto:a@example.com');
});
test('reads a ramp record and ignores non-DMARC TXT', () => {
  assert.equal(parseDmarc('v=DMARC1; p=reject; pct=25; sp=quarantine').pct, 25);
  assert.equal(parseDmarc('v=spf1 include:x ~all'), null);
  assert.equal(parseDmarc(''), null);
});
test('joins multi-string TXT answers', () => {
  const r = parseDmarc('"v=DMARC1; p=reject; ru" "a=mailto:a@example.com"');
  assert.equal(r.rua, 'mailto:a@example.com');
});
