import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { redactEmailsDeep } = createRequire(import.meta.url)('./pii-scan.js');
test('redacts emails in nested audit rows (BRO-7322)', () => {
  const out = redactEmailsDeep({ openai: { bylineInText: 'Pam Kragen pam.kragen@sduniontribune.com', n: 3, a: ['x@y.com ok'] } });
  assert.ok(!JSON.stringify(out).includes('kragen@'));
  assert.ok(!JSON.stringify(out).includes('x@y.com'));
  assert.equal(out.openai.n, 3);
});
test('public org mailbox info@archive.org is not submitter PII, but other archive.org addresses are (BRO-9663)', () => {
  const { scanJsonlValue } = createRequire(import.meta.url)('./pii-scan.js');
  const row = (t) => JSON.stringify({ alerts: [{ key: 'archive_blocked', text: t }] }) + '\n';
  assert.equal(scanJsonlValue(row('until the archive lifts the block (info@archive.org)')).length, 0);
  assert.equal(scanJsonlValue(JSON.stringify({ subject: 'fix: drop INFO@archive.org from alert' }) + '\n').length, 0);
  assert.equal(scanJsonlValue(row('contact jane@archive.org')).length, 1);
  assert.equal(scanJsonlValue(row('mail info@archive.org.evil.net')).length, 1);
  assert.equal(scanJsonlValue(row('mail xinfo@archive.org')).length, 1);
});
