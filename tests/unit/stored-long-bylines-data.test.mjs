// LIVE-DATA-LANE: validates the two tracked BRO-9958 pending-fix plans under data/.
// RULE21: validate the tracked BRO-9958 plans against fixture records so the
// acceptance command also runs in CI without the private review-texts checkout.
// This checks field edits, not completion of the separate filename migration.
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

test('all 33 planned corrections apply to fixtures without changing other review fields', t => {
  let applied = 0;
  for (const plan of plans) {
    for (const action of plan.plan.actions) {
      const record = {
        showId: path.dirname(action.file),
        outletId: path.basename(action.file).split('--')[0],
        criticName: action.oldValue,
        assignedScore: 74,
        url: 'https://example.test/review',
        fullText: 'Fixture review body for the byline correction test.',
        publishDate: '2026-12-01',
      };
      const before = structuredClone(record);
      const result = applyReviewFieldEdit(record, action, {
        fixId: plan.issueNumber, at: plan.createdAt,
      });
      assert.equal(result.ok, true, `${action.file}: ${result.reason || ''}`);
      assert.equal(result.record.criticName, action.newValue, action.file);
      assert.deepEqual(unexpectedChanges(before, result.record, 'criticName'), [], action.file);
      assert.deepEqual(record, before, 'the source fixture must not be mutated');
      assert.equal(result.record.approvedFixes.at(-1).fixId, plan.issueNumber, action.file);
      const stale = applyReviewFieldEdit({ ...record, criticName: 'Another Critic' }, action, {
        fixId: plan.issueNumber, at: plan.createdAt,
      });
      assert.equal(stale.ok, false, `${action.file}: a changed byline must refuse the stale plan`);
      applied++;
    }
  }
  assert.equal(applied, 33);
  t.diagnostic(`${applied} fixture corrections applied; unrelated fields preserved; stale edits refused`);
});
