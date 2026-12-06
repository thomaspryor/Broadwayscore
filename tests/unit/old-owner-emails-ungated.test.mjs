// BRO-8715: the traffic and affiliate owner emails were switched off without the owner's approval.
// They must send unconditionally (no repo-variable gate), and the growth brief must not know about a cutover.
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

test('growth brief workflow and script carry no cutover switch', () => {
  assert.doesNotMatch(read('weekly-growth-brief.yml'), /KEEP_OLD|--cutover/);
  const js = fs.readFileSync(new URL('../../scripts/weekly-growth-brief.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /args\.cutover/);
});
