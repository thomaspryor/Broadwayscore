import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');

// Falsettos 2016 AP and Anything Goes 2011 NorthJersey: the supplied review
// corpus contains no matching review file, and this worker cannot ingest or
// restore missing private review files. Recovery remains outstanding.
// Billy Elliot: the existing article has separate signed assessments by Frank
// Meccia and Al Bresloff. Keep one combined article with a joint credit until
// the review ingestion pipeline supports splitting the article and its scores.
test('joint credit can be applied to the combined review without changing its score', () => {
  const record = { criticName: 'Unknown', assignedScore: 73 };
  const action = { field: 'criticName', oldValue: 'Unknown', newValue: 'Frank Meccia and Al Bresloff' };
  const result = applyReviewFieldEdit(record, action, { fixId: 'bro-10051', at: '2026-12-28T00:00:00Z' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.record.criticName, 'Frank Meccia and Al Bresloff');
  assert.equal(result.record.assignedScore, 73);
  assert.equal(record.criticName, 'Unknown');
  assert.equal(applyReviewFieldEdit({ ...record, criticName: 'Someone Else' }, action, { fixId: 'bro-10051', at: '2026-12-28T00:00:00Z' }).ok, false);
});
