// LIVE-DATA-LANE: reads the committed pending-fix plan, which CI updates after applying it.
// BRO-9439: metadata reflects the misattached review; all body text is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const { isWrongProductionHeld } = require('../../scripts/lib/wrong-production-autoclear.js');
const plan = require('../../data/pending-fixes/bro-9439.json');
const show = {
  id: 'a-wonderful-life-regional-2026', title: 'A Wonderful Life',
  category: 'regional', venue: 'Ruskin Group Theatre, Santa Monica, CA',
  openingDate: '2026-12-10', closingDate: '2026-12-23', status: 'open',
};
const target = `${show.id}/colin-thomas--unknown.json`;
const stamp = { fixId: 'bro-9439-test', at: '2026-12-20T00:00:00Z' };

function fixture(extra = {}) {
  return {
    showId: show.id, outletId: 'colin-thomas', criticName: 'Unknown',
    url: 'https://colinthomas.ca/wonderful-life', publishDate: '2026-12-12',
    assignedScore: 54, contentTier: 'complete',
    fullText: 'A fictional theatre review used only to test production exclusions. '.repeat(40),
    ...extra,
  };
}

function applyPlan(before, file) {
  let after = before;
  for (const action of plan.plan.actions.filter(a => a.file === file)) {
    const [folder, name] = file.split('/');
    const result = applyReviewFieldEdit(after, action, stamp, { folder, file: name });
    assert.equal(result.ok, true, result.reason);
    after = result.record;
  }
  return after;
}

test('BRO-9439 excludes the Gateway review despite its misleading in-window stored date', () => {
  const before = fixture();
  assert.equal(explainExclusion(before, show, target), null);
  const after = applyPlan(before, target);
  assert.equal(explainExclusion(after, show, target), 'wrongProduction');
  assert.equal(isWrongProductionHeld(after), true, 'the approved exclusion survives automatic clearing');
  assert.equal(after.fullText, before.fullText);
  assert.equal(after.assignedScore, before.assignedScore);
  assert.equal(before.wrongProduction, undefined, 'the writer does not mutate its input');
});

test('BRO-9439 touches only the confirmed misattachment and preserves neighboring reviews', () => {
  assert.deepEqual([...new Set(plan.plan.actions.map(a => a.file))], [target]);
  for (const action of plan.plan.actions) {
    assert.equal(action.type, 'review-field-edit');
    assert.ok(['wrongProductionReason', 'wrongProduction'].includes(action.field));
  }
  const cases = [
    ['stage-raw--asa-fris.json', { outletId: 'stage-raw', criticName: 'Asa Fris', assignedScore: 86 }, null],
    ['broadwayworld--yuliya-pokhylko.json', { outletId: 'broadwayworld', wrongProduction: true }, 'wrongProduction'],
    ['stage-raw--steven-morris.json', { outletId: 'stage-raw', isNonReview: true }, 'nonReview'],
  ];
  for (const [name, extra, exclusion] of cases) {
    const file = `${show.id}/${name}`;
    const before = fixture({ url: 'https://example.org/theatre-review', ...extra });
    const after = applyPlan(before, file);
    assert.deepEqual(after, before, name);
    assert.equal(explainExclusion(after, show, file), exclusion, name);
  }
});
