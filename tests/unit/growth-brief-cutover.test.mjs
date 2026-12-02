// BRO-8688: the old owner report emails stay off unless GROWTH_BRIEF_KEEP_OLD_EMAILS=true,
// and only the email steps are gated (data jobs and artifacts keep running).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');

test('traffic report owner email is gated on the cutover variable', () => {
  const y = read('analyze-traffic-sources.yml');
  assert.match(y, /Email the report to the owner[\s\S]{0,600}if: always\(\) && inputs\.send_email != 'false' && vars\.GROWTH_BRIEF_KEEP_OLD_EMAILS == 'true'/);
  assert.match(y, /Save visit history/, 'history save must stay ungated');
});

test('affiliate report email is gated on the cutover variable', () => {
  const y = read('weekly-affiliate-report.yml');
  assert.match(y, /Send email via Resend\n[^\n]*\n\s+if: vars\.GROWTH_BRIEF_KEEP_OLD_EMAILS == 'true'/);
});
