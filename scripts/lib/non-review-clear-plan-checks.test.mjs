/**
 * BRO-10200: a plan that clears isNonReview but leaves what hides the review again must fail preflight.
 * Run: node --test scripts/lib/non-review-clear-plan-checks.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'fixture-show-2026', title: 'Fixture Show', category: 'broadway', openingDate: '2026-03-01' }]));
const { preflight } = require('./preflight-review-fix-plan.js');

const base = { showId: 'fixture-show-2026', outletId: 'financialtimes', criticName: 'A', url: 'https://www.ft.com/content/a', fullText: 'Fixture body. '.repeat(60), isNonReview: true };
const cvSaysNo = { wrongArticle: true, wrongProduction: false, confidence: 'high', articleType: 'review', reasoning: 'fixture' };

/** Replays `edits` ([field, oldValue, newValue]) on one review through the real preflight. */
function run(record, edits, { planFile = 'a.json', diskFile = 'a.json' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nonreview-clear-'));
  try {
    const rt = path.join(root, 'review-texts');
    fs.mkdirSync(path.join(rt, 'fixture-show-2026'), { recursive: true });
    fs.writeFileSync(path.join(rt, 'fixture-show-2026', diskFile), JSON.stringify({ ...base, ...record }));
    const plan = path.join(root, 'plan.json');
    const actions = edits.map(([field, oldValue, newValue]) => ({ type: 'review-field-edit', file: `fixture-show-2026/${planFile}`, field, oldValue, newValue }));
    fs.writeFileSync(plan, JSON.stringify({ issueNumber: 'bro-test', status: 'pending', plan: { actions } }));
    const logs = [];
    const { failed } = preflight([plan], { reviewTextsDir: rt, coreDataDir: root, log: (m) => logs.push(m) });
    return { failed, logs: logs.join('\n') };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('clearing only isNonReview fails while rejectionReason not_a_review still hides the file (FT on Cuckoo)', () => {
  const r = run({ rejectionReason: 'not_a_review' }, [['isNonReview', true, false]]);
  assert.equal(r.failed, 1, r.logs);
  assert.match(r.logs, /"rejectionReason" still hides it.*nonReviewManualClear=true/);
});

test('clearing only isNonReview fails while the stored check still hides it, now or on the next rebuild', () => {
  // High confidence hides the file outright, and nonReviewManualClear does not lift it while the review has no rating.
  const high = run({ contentVerification: cvSaysNo }, [['isNonReview', true, false], ['nonReviewManualClear', null, true]]);
  assert.equal(high.failed, 1, high.logs);
  assert.match(high.logs, /"cvWrongArticleHighConfidence" still hides it.*wrongArticleManualClear=true/);
  // With a rating the rebuild shows it (Teachout on The Glass Menagerie), so the clear holds.
  assert.equal(run({ contentVerification: cvSaysNo, originalScore: '2/5 stars' }, [['isNonReview', true, false], ['nonReviewManualClear', null, true]]).failed, 0);
  // Medium confidence shows it until the next rebuild sets the flag again.
  const medium = run({ contentVerification: { ...cvSaysNo, confidence: 'medium' } }, [['isNonReview', true, false]]);
  assert.equal(medium.failed, 1, medium.logs);
  assert.match(medium.logs, /next rebuild turns its stored/);
});

test('the same plan passes with nonReviewManualClear, in either order', () => {
  const rec = { rejectionReason: 'not_a_review', contentVerification: { ...cvSaysNo, confidence: 'medium' } };
  const a = ['isNonReview', true, false];
  const b = ['nonReviewManualClear', null, true];
  for (const edits of [[a, b], [b, a]]) {
    const r = run(rec, edits);
    assert.equal(r.failed, 0, r.logs);
  }
});

test('the other half-finished clears fail too', () => {
  // Only the lock, with the flag left on (BRO-6705).
  assert.match(run({}, [['nonReviewManualClear', null, true]]).logs, /"nonReview" still hides it.*isNonReview=false/);
  // Only the reason cleared, with a stored check that hides it again.
  assert.match(run({ isNonReview: false, rejectionReason: 'not_a_review', contentVerification: { ...cvSaysNo, confidence: 'medium' } }, [['rejectionReason', 'not_a_review', null]]).logs, /next rebuild turns its stored/);
  // The rejection stamp outlives its reason.
  assert.match(run({ rejectionReason: 'not_a_review', rejectedAt: '2026-01-01T00:00:00.000Z' }, [['isNonReview', true, false], ['rejectionReason', 'not_a_review', null]]).logs, /"rejectedAt" still hides it/);
  // Only the stamp cleared, with the flag still on.
  assert.match(run({ rejectedAt: '2026-01-01T00:00:00.000Z' }, [['rejectedAt', '2026-01-01T00:00:00.000Z', null]]).logs, /"nonReview" still hides it/);
  assert.match(run({ nonReviewFlag: true }, [['isNonReview', true, false]]).logs, /nonReviewFlag/);
});

test('an exclusion the plan is not about is a warning, not a refusal', () => {
  const r = run({ wrongProduction: true, wrongProductionReason: 'fixture' }, [['isNonReview', true, false]]);
  assert.equal(r.failed, 0, r.logs);
  assert.match(r.logs, /WARN .*"wrongProduction" still hides it/);
});

test('a renamed review is read at its new name', () => {
  const r = run({ rejectionReason: 'not_a_review', _renamedFrom: { file: 'fixture-show-2026/ft--unknown.json', url: base.url } }, [['isNonReview', true, false]],
    { planFile: 'ft--unknown.json', diskFile: 'ft--a.json' });
  assert.equal(r.failed, 1, r.logs);
  assert.match(r.logs, /"rejectionReason" still hides it/);
});

test('a clear that will hold, and a plan that marks a non-review, are left alone', () => {
  assert.equal(run({}, [['isNonReview', true, false]]).failed, 0);
  // The rebuild ignores a low-confidence check (The Notebook, Culture Sauce, held after a bare clear).
  assert.equal(run({ contentVerification: { ...cvSaysNo, confidence: 'low' } }, [['isNonReview', true, false]]).failed, 0);
  // Nor one whose text was refetched after the check.
  assert.equal(run({ textFetchedAt: '2026-02-01T00:00:00.000Z', contentVerification: { ...cvSaysNo, confidence: 'medium', verifiedAt: '2026-01-01T00:00:00.000Z' } }, [['isNonReview', true, false]]).failed, 0);
  const mark = run({ isNonReview: false, rejectionReason: 'not_a_review' }, [['isNonReviewReason', null, 'manual (not a review): fixture listing'], ['isNonReview', false, true]]);
  assert.equal(mark.failed, 0, mark.logs);
});

test('clearing wrongProduction or wrongShow without its manual-clear marker warns (BRO-10464)', () => {
  for (const [flag, marker] of [['wrongProduction', 'wrongProductionManualClear'], ['wrongShow', 'wrongShowManualClear']]) {
    const rec = { isNonReview: false, [flag]: true };
    const half = run(rec, [[flag, true, false]]);
    assert.equal(half.failed, 0, half.logs);
    assert.match(half.logs, new RegExp(`WARN .*${flag} is cleared without ${marker}=true`));
    for (const edits of [[[flag, true, false], [marker, null, true]], [[marker, null, true], [flag, true, false]]]) {
      assert.doesNotMatch(run(rec, edits).logs, /is cleared without/);
    }
    assert.doesNotMatch(run({ isNonReview: false }, [[flag, null, true]]).logs, /is cleared without/, 'a plan that sets the flag is not a clear');
  }
});
