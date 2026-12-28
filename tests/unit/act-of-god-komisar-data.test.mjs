import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit');
const { classifyDateGuardBackstop } = require('../../scripts/lib/date-guard-hold');
const show = { previewsStartDate: '2016-05-28', openingDate: '2016-06-06' };
const review = {
  publishDate: '2015-07-22', dateSource: 'html-direct',
  ingestSource: 'backfill-outlet-from-sitemap',
  wrongProductionManualClear: true, humanReviewedWrongProduction: false,
  allowEarlyDate: true,
};

test('2015 review is detected and can be flagged despite automatic clears', () => {
  assert.equal(classifyDateGuardBackstop({ review, show }).kind, 'error');
  const result = applyReviewFieldEdit(review, { field: 'wrongProduction', oldValue: null, newValue: true }, '2026-12-26');
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.record.wrongProduction, true);
  for (const key of ['wrongProductionManualClear', 'humanReviewedWrongProduction', 'allowEarlyDate']) {
    assert.equal(result.record[key], undefined, key);
  }
  assert.equal(classifyDateGuardBackstop({ review: result.record, show }).kind, 'ok');
});

test('a later human-vouched clear still blocks an automated flag plan', () => {
  const result = applyReviewFieldEdit({ ...review, manuallyVerified: true }, { field: 'wrongProduction', oldValue: null, newValue: true }, '2026-12-26');
  assert.equal(result.ok, false);
  assert.match(result.reason, /human clear/);
});
