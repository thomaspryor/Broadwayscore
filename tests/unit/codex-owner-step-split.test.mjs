import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const r = createRequire(import.meta.url)('../../scripts/lib/codex-runner.js');

const mac = 'On the Mac, run `node scripts/validate-data.js --strict` to confirm it passes on launchd';
const hands = 'Visual approval on the Mac';

test('one plain Mac step plus one owner-hands step files two cards', () => {
  const plans = r.ownerStepCardPlans('BRO-9690', 'Worktree gc', [mac, hands]);
  assert.equal(plans.length, 2);
  assert.ok(plans[0].args.includes('--dispatch') && plans[0].args.includes('--mac-only') && !plans[0].args.includes('--park'));
  assert.deepEqual(plans[0].items, [mac]);
  assert.ok(plans[1].args.includes('--park'));
  assert.deepEqual(plans[1].items, [hands]);
});

test('a distinct safe command gets its own Mac card; same command shares one', () => {
  const m2 = 'On the Mac, run node scripts/validate-data.js on launchd';
  const m3 = 'On the Mac, run node scripts/validate-data.js on launchd again';
  const plans = r.ownerStepCardPlans('BRO-1', 't', [mac, m2, m3]);
  assert.equal(plans.length, 2);
  assert.ok(plans.every((p) => p.args.includes('--mac-only')));
  assert.equal(plans.find((p) => p.items.length === 2).items.length, 2);
  // linear-brain reuses an open card with the same title, so distinct commands must not share one.
  assert.equal(new Set(plans.map((p) => p.args[1])).size, 2);
  assert.equal(new Set(plans.map((p) => p.args[p.args.indexOf('--notes') + 1].match(/VERIFY: .*/)[0])).size, 2);
});

test('all-hands list is one park card; all-plain same-command list is one Mac card', () => {
  assert.equal(r.ownerStepCardPlans('BRO-1', 't', [hands, 'On the Mac, sign in to Xcode']).length, 1);
  assert.ok(r.ownerStepCardPlans('BRO-1', 't', [hands])[0].args.includes('--park'));
  assert.equal(r.ownerStepCardPlans('BRO-1', 't', [mac]).length, 1);
  assert.equal(r.ownerStepCardPlans('BRO-1', 't', []).length, 0);
});
