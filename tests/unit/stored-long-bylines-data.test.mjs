// LIVE-DATA-LANE: audits private review-texts against the BRO-9958 pending plans.
// This checks field-edit coverage, not completion of the separate filename migration.
// The existing writer/lookup regression tests cover prevention; this data backfill
// must not make the blocking unit lane depend on the changing private corpus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripOutletFromByline } = require('../../scripts/lib/critic-display-name.js');
const { applyReviewFieldEdit, unexpectedChanges } = require('../../scripts/lib/review-field-edit.js');
const { MAX_PLAN_ACTIONS } = require('../../scripts/lib/pending-fix-limits.js');
const root = fileURLToPath(new URL('../../', import.meta.url));
const reviewRoot = path.join(root, 'data/review-texts');
const plans = ['bro-9958', 'bro-9958-b'].map(id => ({
  id,
  ...JSON.parse(fs.readFileSync(path.join(root, 'data/pending-fixes', `${id}.json`), 'utf8')),
}));
const actions = plans.flatMap(p => p.plan.actions);

test('BRO-9958 covers all 33 historical bylines with bounded criticName-only plans', () => {
  assert.equal(actions.length, 33);
  assert.equal(new Set(actions.map(a => a.file)).size, 33, 'one edit per stored file');
  for (const p of plans) {
    assert.equal(p.issueNumber, p.id);
    assert.ok(p.planId);
    assert.ok(p.plan.actions.length > 0 && p.plan.actions.length <= MAX_PLAN_ACTIONS);
  }
  for (const action of actions) {
    assert.equal(action.type, 'review-field-edit', action.file);
    assert.equal(action.field, 'criticName', action.file);
    assert.equal(typeof action.oldValue, 'string', action.file);
    assert.equal(typeof action.newValue, 'string', action.file);
    assert.notEqual(action.oldValue, action.newValue, action.file);
    // Review filenames have an explicit outlet prefix; no URL metadata is used.
    const outletId = path.basename(action.file).split('--')[0];
    assert.equal(stripOutletFromByline(action.oldValue, outletId), action.newValue, action.file);
    assert.equal(stripOutletFromByline(action.newValue, outletId), action.newValue, action.file);
  }
});

test('every remaining non-duplicate long byline has an applicable pending field correction', t => {
  const pending = new Map(plans
    .filter(p => ['pending', 'partial'].includes(p.status))
    .flatMap(p => p.plan.actions.map(a => [a.file, { action: a, plan: p }])));
  const problems = [];
  let scanned = 0;
  let covered = 0;
  for (const show of fs.readdirSync(reviewRoot, { withFileTypes: true })) {
    if (!show.isDirectory() || show.name.startsWith('.')) continue;
    for (const file of fs.readdirSync(path.join(reviewRoot, show.name))) {
      if (!file.endsWith('.json') || file.startsWith('_')) continue;
      const relative = `${show.name}/${file}`;
      const record = JSON.parse(fs.readFileSync(path.join(reviewRoot, relative), 'utf8'));
      scanned++;
      if (!record.criticName || record.duplicateOf || record.duplicateTextOf || record.isSyndicatedDuplicate) continue;
      const bare = stripOutletFromByline(record.criticName, record.outletId);
      if (bare === record.criticName) continue;
      const correction = pending.get(relative);
      if (!correction) {
        problems.push(`${relative}: no pending criticName correction`);
        continue;
      }
      const { action, plan } = correction;
      assert.equal(action.newValue, bare, relative);
      const result = applyReviewFieldEdit(record, action, {
        fixId: plan.issueNumber, at: plan.createdAt,
      });
      assert.equal(result.ok, true, `${relative}: ${result.reason || ''}`);
      assert.equal(result.record.criticName, bare, relative);
      assert.deepEqual(unexpectedChanges(record, result.record, 'criticName'), [], relative);
      covered++;
    }
  }
  assert.ok(scanned > 0, 'the private review-texts checkout is required');
  t.diagnostic(`${scanned} records scanned; ${covered} long bylines covered; ${problems.length} uncovered`);
  assert.deepEqual(problems, []);
});
