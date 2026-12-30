// BRO-9340 class guard: an unrelated validate-data failure must not fail the
// reverse-discovery audit job (Spring Awakening post-mortem, BRO-9320), but it
// must still block the core-data push and raise an alert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const yml = fs.readFileSync(path.join(root, '.github/workflows/audit-reverse-discovery.yml'), 'utf8');

// Split the audit job's steps on "      - " (6-space list items).
const jobBody = yml.slice(yml.indexOf('\n  audit:'));
const steps = jobBody.split(/\n      - (?=name:|uses:)/).slice(1).map((b) => {
  const name = (b.match(/^name:\s*(.+)$/m) || [, ''])[1].trim();
  return { name, body: b };
});
const idx = (n) => steps.findIndex((s) => s.name === n);
const step = (n) => steps[idx(n)];

test('audit and commit steps run before validate (writes before pushes)', () => {
  const v = idx('Validate core data');
  assert.ok(v > 0, 'Validate core data step exists');
  assert.ok(idx('Run reverse discovery audit') < v);
  assert.ok(idx('Commit and push') < v);
});

test('validate is non-fatal for the job but has an id the push can gate on', () => {
  const b = step('Validate core data').body;
  assert.match(b, /^\s+id:\s*validate\s*$/m);
  assert.match(b, /^\s+continue-on-error:\s*true\s*$/m);
});

test('push-core-data is gated on validate success', () => {
  const b = step('Push core data').body;
  assert.match(b, /if:\s*inputs\.dry_run != true && steps\.validate\.outcome == 'success'\s*$/m);
});

test('a validate failure raises an alert (not a silent skip), and a pass clears it', () => {
  const b = step('Raise or clear the core-data validation alert').body;
  assert.match(b, /steps\.validate\.outcome == 'failure'/);
  // notify-failure only acts on severity 'critical' (action.yml policy step),
  // and this run is green, so only the owner-alert-router digest path alerts.
  assert.doesNotMatch(b, /notify-failure/);
  assert.match(b, /routeAlert/);
  assert.match(b, /disposition:'digest'/);
  assert.match(b, /alert-ledger\.json/);
  // BRO-10243: with no resolve on a passing run, the alert (and its card) stayed open for good.
  assert.match(b, /steps\.validate\.outcome == 'success'/);
  assert.match(b, /resolve-open-conditions\.js audit-reverse-discovery:validate-failed /);
});
