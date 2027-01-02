import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit');
const stamp = { fixId: 'bro-10519', at: '2027-01-01T00:00:00Z' };
const edit = (record, newValue) => applyReviewFieldEdit(record, {
  field: 'designation', oldValue: record.designation ?? null, newValue,
}, stamp);

// RULE21: a successful field write must not claim to repair a badge that the
// rebuild derives from the authoritative pick list instead (feedback #1276).
test('NYT designation plans cannot claim a fix the rebuild will discard', () => {
  for (const outletId of ['nytimes', 'nytimes-theater']) {
    for (const newValue of ['Critics_Pick', null]) {
      const record = { outletId, designation: null };
      const result = edit(record, newValue);
      assert.equal(result.ok, false, `${outletId}: ${newValue}`);
      assert.match(result.reason, /nyt-critics-picks\.json/);
      assert.deepEqual(record, { outletId, designation: null });
    }
  }
});

test('Critics_Pick cannot be assigned to a different outlet', () => {
  assert.equal(edit({ outletId: 'variety' }, 'Critics_Pick').ok, false);
});

test('other designations and clearing a non-NYT false pick remain editable', () => {
  assert.equal(edit({ outletId: 'variety' }, 'Critics_Choice').ok, true);
  assert.equal(edit({ outletId: 'variety', designation: 'Critics_Pick' }, null).ok, true);
});
