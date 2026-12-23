// BRO-8715: the traffic and affiliate owner emails were switched off without the owner's approval.
// They must send unconditionally (no repo-variable gate).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
const step = (y, name) => {
  const i = y.indexOf(`- name: ${name}`);
  assert.ok(i >= 0, `step "${name}" not found`);
  const rest = y.slice(i + 5);
  const j = rest.search(/\n      - name: /);
  return y.slice(i, j < 0 ? undefined : i + 5 + j);
};

test('traffic report owner email has no vars.* gate', () => {
  const s = step(read('analyze-traffic-sources.yml'), 'Email the report to the owner');
  assert.doesNotMatch(s, /vars\./);
  assert.match(s, /if: always\(\) && inputs\.send_email != 'false'/);
});

// BRO-9749: the old affiliate report only stands aside for the ticket revenue email the owner
// approved (AFFILIATE_EMAIL_V2, Dec 23 2026), which the dashboard job then sends. No other gate.
test('affiliate report email: no gate except the owner-approved new email', () => {
  const y = read('weekly-affiliate-report.yml');
  for (const name of ['Generate affiliate report', 'Send email via Resend']) {
    const ifs = step(y, name).match(/\n\s+if:.*/g) || [];
    assert.deepEqual(ifs.map((l) => l.trim()), ["if: vars.AFFILIATE_EMAIL_V2 != 'true'"], name);
  }
  assert.doesNotMatch(y, /^\s*cat \/tmp\/report\.txt/m, 'the public log must not print the figures');
});

// BRO-9305: the growth brief was folded into the traffic email and retired (owner, 2026-12-14).
test('the retired growth brief stays retired: one Monday owner email', () => {
  assert.ok(!fs.existsSync(new URL('../../.github/workflows/weekly-growth-brief.yml', import.meta.url)));
  assert.ok(!fs.existsSync(new URL('../../scripts/weekly-growth-brief.js', import.meta.url)));
});

// BRO-9749: both ride the dashboard job, after the page is saved, so a late page never costs a week.
test('Monday emails: New York Monday only, after the page is saved, one failing does not stop the other, failure is red', () => {
  const y = read('ceo-dashboard.yml');
  const s = step(y, 'Send the Monday emails');
  assert.match(s, /TZ=America\/New_York date \+%u\)" != "1"/);
  assert.match(s, /"\$REVENUE" = "true" \]; then send revenue/);
  assert.match(s, /"\$APP" = "true" \]; then send app/);
  assert.match(s, /\|\| FAILED=1/); assert.match(s, /exit \$FAILED/);
  assert.doesNotMatch(s, /continue-on-error/);
  assert.ok(y.indexOf('- name: Save the page') < y.indexOf('- name: Send the Monday emails'));
});
