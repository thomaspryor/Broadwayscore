import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { findPlanIssueById, planMismatchMessage, planFamily } = createRequire(import.meta.url)('../../scripts/lib/plan-resolution.js');

function dirWith(plans) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-'));
  for (const [name, planId] of Object.entries(plans)) fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ planId }));
  return d;
}

test('BRO-9047: plan_id of a sibling -b plan resolves to the sibling issue_number', () => {
  const d = dirWith({ 'bro-7842': '99afc26a', 'bro-7842-b': '1f8c3ad4', 'bro-7000': 'zzz' });
  assert.equal(findPlanIssueById(d, 'bro-7842', '1f8c3ad4'), 'bro-7842-b');
  assert.equal(findPlanIssueById(d, 'bro-7842-b', '99afc26a'), 'bro-7842');
});

test('BRO-9047: no match, own file, other cards, and a missing dir give null', () => {
  const d = dirWith({ 'bro-7842': '99afc26a', 'bro-7842-b': '1f8c3ad4', 'bro-7000': 'zzz' });
  assert.equal(findPlanIssueById(d, 'bro-7842', 'nope'), null);
  assert.equal(findPlanIssueById(d, 'bro-7842', '99afc26a'), null, 'never names itself');
  assert.equal(findPlanIssueById(d, 'bro-7842', 'zzz'), null, 'a different card is not a sibling');
  assert.equal(findPlanIssueById('/nonexistent-dir', 'bro-7842', 'x'), null);
  assert.equal(findPlanIssueById(d, 'bro-7842', null), null);
});

test('BRO-9047: the refusal names the issue_number to dispatch', () => {
  const d = dirWith({ 'bro-7842': '99afc26a', 'bro-7842-b': '1f8c3ad4' });
  const msg = planMismatchMessage({ expectedPlanId: '1f8c3ad4', planData: { planId: '99afc26a' }, issue: 'bro-7842', dir: d });
  assert.match(msg, /issue_number=bro-7842-b/);
  assert.match(planMismatchMessage({ expectedPlanId: 'old', planData: { planId: '99afc26a' }, issue: 'bro-7842', dir: d }), /Plan ID mismatch.*Refusing/s);
});

test('BRO-9047: plan families (github-issue style ids too)', () => {
  assert.equal(planFamily('bro-7842-b'), 'bro-7842');
  assert.equal(planFamily('504-systematic'), '504');
  assert.equal(planFamily('bro-7842'), 'bro-7842');
});

test('BRO-9047: execute-approved-fix.js uses the helper for the mismatch refusal', () => {
  const src = fs.readFileSync(new URL('../../scripts/execute-approved-fix.js', import.meta.url), 'utf8');
  assert.match(src, /plan-resolution'\)\.planMismatchMessage/);
});
