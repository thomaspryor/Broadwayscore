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

// BRO-9749: the old affiliate report steps only stand aside for the redesigned email the owner
// approves (AFFILIATE_EMAIL_V2), and still send whenever that email fails. No other gate.
test('affiliate report email: no gate except the owner-approved new email, with fallback', () => {
  const y = read('weekly-affiliate-report.yml');
  const gate = "if: vars.AFFILIATE_EMAIL_V2 != 'true' || (steps.v2.outcome == 'failure' && steps.v2.outputs.attempted != 'true')";
  for (const name of ['Generate affiliate report', 'Send email via Resend']) {
    const s = step(y, name);
    const ifs = s.match(/\n\s+if:.*/g) || [];
    assert.deepEqual(ifs.map((l) => l.trim()), [gate], name);
  }
  const v2 = step(y, 'Send new affiliate email');
  assert.match(v2, /continue-on-error: true/);
  assert.match(v2, /id: v2/);
});

// BRO-9305: the growth brief was folded into the traffic email and retired (owner, 2026-12-14).
test('the retired growth brief stays retired: one Monday owner email', () => {
  assert.ok(!fs.existsSync(new URL('../../.github/workflows/weekly-growth-brief.yml', import.meta.url)));
  assert.ok(!fs.existsSync(new URL('../../scripts/weekly-growth-brief.js', import.meta.url)));
});

// BRO-9749: the app email rides the dashboard job, after the page is saved, so it never mails an old page.
test('Monday app email: off until approved, Monday only, after the page is saved, failure is red', () => {
  const y = read('ceo-dashboard.yml');
  const s = step(y, 'Send the Monday app email');
  assert.match(s, /if: vars\.APP_EMAIL_ENABLED == 'true'/);
  assert.match(s, /TZ=America\/New_York date \+%u\)" != "1"/);
  assert.doesNotMatch(s, /continue-on-error/);
  assert.ok(y.indexOf('- name: Save the page') < y.indexOf('- name: Send the Monday app email'));
});
