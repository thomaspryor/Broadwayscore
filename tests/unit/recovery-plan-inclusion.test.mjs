import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { restoredFiles, parseReviewFile, isIncluded } = require('../../scripts/lib/recovery-plan-inclusion.js');

const plan = {
  plan: {
    actions: [
      { type: 'review-field-edit', file: 'show-a/outlet-x--jane-doe.json', field: 'isNonReview', newValue: false },
      { type: 'review-field-edit', file: 'show-a/outlet-x--jane-doe.json', field: 'rejectionReason', newValue: null },
      { type: 'review-field-edit', file: 'show-b/outlet-y--unknown.json', field: 'nonReviewManualClear', newValue: true },
      { type: 'review-field-edit', file: 'show-c/outlet-z--bob.json', field: 'isNonReview', newValue: true },
      { type: 'data-edit', file: 'show-d/outlet--x.json', field: 'isNonReview', newValue: false },
    ],
  },
};

test('restoredFiles keeps only restore edits, deduped', () => {
  assert.deepEqual(restoredFiles(plan), ['show-a/outlet-x--jane-doe.json', 'show-b/outlet-y--unknown.json']);
});

test('parseReviewFile splits outlet and critic', () => {
  assert.deepEqual(parseReviewFile('s/front-row-center--kendra-jones.json'), { showId: 's', outlet: 'front-row-center', critic: 'kendra-jones' });
  assert.equal(parseReviewFile('s/x--unknown.json').critic, null);
});

test('isIncluded matches show, outlet and critic slug', () => {
  const rows = [{ showId: 'show-a', outletId: 'outlet-x', criticName: 'Jane Doe' }, { showId: 'show-b', outletId: 'outlet-y', criticName: null }];
  assert.equal(isIncluded('show-a/outlet-x--jane-doe.json', rows), true);
  assert.equal(isIncluded('show-b/outlet-y--unknown.json', rows), true);
  assert.equal(isIncluded('show-a/outlet-x--someone-else.json', rows), false);
  assert.equal(isIncluded('show-z/outlet-x--jane-doe.json', rows), false);
});
