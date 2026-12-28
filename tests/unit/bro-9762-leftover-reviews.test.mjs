import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');

// Falsettos 2016 AP: the supplied corpus has no standalone AP review or
// pending record. The AP mention in nytg--unknown.json is a roundup excerpt,
// not the missing review; its stored archive path is also absent.
// Anything Goes 2011 NorthJersey: no review or pending record matches the
// canonical outlet ID northjerseycom. This worker cannot ingest or restore
// missing private review files. Both require an authorized private-data ingest.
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
