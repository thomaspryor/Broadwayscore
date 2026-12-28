import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');

// Falsettos 2016 AP: the file sat under falsettos-1992 flagged wrongProduction;
// data/pending-fixes/bro-10051-b.json clears the flag and moves it to falsettos-2016.
// Anything Goes 2011 NorthJersey: not recoverable. No file exists in review-texts or
// its history under that show, no aggregator archive page for the show names the
// outlet, and the only trace found is a three-word pull quote for Robert Feldberg on
// newyorktheatreguide.com, with no article URL and no rating. Nothing to ingest.
// Billy Elliot: the existing article has separate signed assessments by Frank
// Meccia and Al Bresloff. The collector renamed the unknown file to
// around-the-town-chicago--frank-meccia.json and credited only Meccia.
// Use a joint byline for the combined article, preserving its existing score.
test('joint credit can be applied to the combined review without changing its score', () => {
  const record = { criticName: 'Frank Meccia', assignedScore: 73 };
  const action = { field: 'criticName', oldValue: 'Frank Meccia', newValue: 'Frank Meccia and Al Bresloff' };
  const result = applyReviewFieldEdit(record, action, { fixId: 'bro-10051', at: '2026-12-28T00:00:00Z' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.record.criticName, 'Frank Meccia and Al Bresloff');
  assert.equal(result.record.assignedScore, 73);
  assert.equal(record.criticName, 'Frank Meccia');
  assert.equal(applyReviewFieldEdit({ ...record, criticName: 'Someone Else' }, action, { fixId: 'bro-10051', at: '2026-12-28T00:00:00Z' }).ok, false);
});

test('the stale Unknown precondition is refused after the collector credits Meccia', () => {
  const record = { criticName: 'Frank Meccia', assignedScore: 73 };
  const action = { field: 'criticName', oldValue: 'Unknown', newValue: 'Frank Meccia and Al Bresloff' };
  const result = applyReviewFieldEdit(record, action, { fixId: 'bro-10051', at: '2026-12-28T00:00:00Z' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /current value doesn't match expected/);
  assert.deepEqual(record, { criticName: 'Frank Meccia', assignedScore: 73 });
});
