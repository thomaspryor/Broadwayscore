// LIVE-DATA-LANE: reads the committed pending-fix plan, whose status CI updates after applying it.
// BRO-9046: article metadata identified two other houses despite a low-confidence
// temporal override. All review body text below is synthetic, never private text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const { isWrongProductionHeld } = require('../../scripts/lib/wrong-production-autoclear.js');
const plan = require('../../data/pending-fixes/bro-9046.json');
const stamp = { fixId: 'bro-9046-test', at: '2026-12-09T00:00:00Z' };

const cases = [
  {
    show: { id: 'cinderella-west-end-2026', title: 'Cinderella', venue: 'London Palladium',
      category: 'west-end', openingDate: '2026-12-17', previewsStartDate: '2026-12-05' },
    file: 'fairypoweredproductions--marcus-richardson.json',
    outletId: 'fairypoweredproductions', reviewedVenue: 'Glasgow Citizens Theatre', publishDate: '2026-12-08',
    validFiles: ['monstagigz--unknown.json'],
  },
  {
    show: { id: 'jack-and-the-beanstalk-off-west-end-2026', title: 'Jack and the Beanstalk', venue: 'Hackney Empire',
      category: 'off-west-end', openingDate: '2026-12-03', previewsStartDate: '2026-11-21' },
    file: 'south-london--michael-holland.json',
    outletId: 'south-london', reviewedVenue: 'Greenwich Theatre', publishDate: '2026-12-05',
    validFiles: ['theatreandtonic--cathie.json', 'thereviewshub--clare-doyle.json'],
  },
];

function fixture(c, correctVenue = false) {
  return {
    showId: c.show.id, outletId: c.outletId, publishDate: c.publishDate,
    url: `https://example.org/review/${c.show.id}`,
    fullText: 'A fictional pantomime review used only to test exclusions. '.repeat(40),
    contentTier: 'complete', assignedScore: 80,
    contentVerification: {
      isValid: correctVenue, wrongProduction: !correctVenue,
      confidence: correctVenue ? 'high' : 'low',
      reviewedVenue: correctVenue ? c.show.venue : c.reviewedVenue,
    },
  };
}

for (const c of cases) {
  test(`BRO-9046 excludes ${c.reviewedVenue} from ${c.show.venue}`, () => {
    const before = fixture(c);
    assert.equal(explainExclusion(before, c.show), null, 'reproduce the previously includable record');
    let after = before;
    for (const action of plan.plan.actions.filter(a => a.file === `${c.show.id}/${c.file}`)) {
      const result = applyReviewFieldEdit(after, action, stamp, { folder: c.show.id, file: c.file });
      assert.equal(result.ok, true, result.reason);
      after = result.record;
    }
    assert.equal(explainExclusion(after, c.show), 'wrongProduction');
    assert.equal(isWrongProductionHeld(after), true, 'the approved flag must survive automated clearing');
    assert.equal(before.wrongProduction, undefined, 'the original record is not mutated');
    assert.equal(after.fullText, before.fullText);
    assert.equal(after.assignedScore, before.assignedScore);
  });
}

test('BRO-9046 changes only the two remaining wrong productions and preserves legitimate reviews', () => {
  const targets = cases.map(c => `${c.show.id}/${c.file}`).sort();
  assert.deepEqual([...new Set(plan.plan.actions.map(a => a.file))].sort(), targets);
  for (const action of plan.plan.actions) {
    assert.equal(action.type, 'review-field-edit');
    assert.ok(['wrongProductionReason', 'wrongProduction'].includes(action.field));
  }
  for (const c of cases) {
    for (const file of c.validFiles) {
      const before = fixture(c, true);
      let after = before;
      for (const action of plan.plan.actions.filter(a => a.file === `${c.show.id}/${file}`)) {
        const result = applyReviewFieldEdit(after, action, stamp, { folder: c.show.id, file });
        assert.equal(result.ok, true, result.reason);
        after = result.record;
      }
      assert.deepEqual(after, before, file);
      assert.equal(explainExclusion(after, c.show), null, file);
    }
  }
});
