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

test('affiliate report email has no vars.* gate', () => {
  const s = step(read('weekly-affiliate-report.yml'), 'Send email via Resend');
  assert.doesNotMatch(s, /vars\./);
  assert.doesNotMatch(s, /\n\s+if:/);
});

// BRO-9305: the growth brief was folded into the traffic email and retired (owner, 2026-12-14).
test('the retired growth brief stays retired: one Monday owner email', () => {
  assert.ok(!fs.existsSync(new URL('../../.github/workflows/weekly-growth-brief.yml', import.meta.url)));
  assert.ok(!fs.existsSync(new URL('../../scripts/weekly-growth-brief.js', import.meta.url)));
});
