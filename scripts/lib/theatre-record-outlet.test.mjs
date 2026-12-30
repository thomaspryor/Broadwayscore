// BRO-10320: Theatre Record's "Herald Tribune" is the International Herald Tribune. Its London reviews were shown on the
// site as the Sarasota Herald-Tribune's, and a blank byline there would have been credited to that paper's critic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { theatreRecordOutletId } = require('./theatre-record-outlet.js');
const { normalizeOutlet, getOutletDisplayName } = require('./review-normalization.js');
const { applyReviewFieldEdit } = require('./review-field-edit.js');

test('Herald Tribune in Theatre Record is the international paper', () => {
  for (const name of ['Herald Tribune', 'Herald-Tribune', 'International Herald Tribune', 'Int. Herald Tribune']) assert.equal(theatreRecordOutletId(name), 'international-herald-tribune', name);
  assert.equal(getOutletDisplayName('international-herald-tribune'), 'International Herald Tribune');
  assert.equal(theatreRecordOutletId('Time Out'), 'timeout-london');
  assert.equal(theatreRecordOutletId('Guardian'), 'guardian');
  assert.equal(normalizeOutlet('Herald Tribune'), 'sarasota-herald-tribune', 'everywhere else the Florida paper keeps its short name');
});

test('a plan may relabel only a Theatre Record reprint', () => {
  const rec = { outletId: 'sarasota-herald-tribune', outlet: 'Sarasota Herald-Tribune', source: 'theatre-record', criticName: 'Matt Wolf', url: null };
  const edit = (over) => applyReviewFieldEdit({ ...rec, ...over }, { field: 'outletId', oldValue: 'sarasota-herald-tribune', newValue: 'international-herald-tribune' }, { fixId: 'x', at: '2026-12-30T00:00:00Z' });
  assert.equal(edit().record.outletId, 'international-herald-tribune');
  for (const over of [{ source: 'submit-review-form' }, { url: 'https://www.heraldtribune.com/story/1' }]) {
    let refused = false;
    try { const r = edit(over); refused = !!r.error || r.ok === false; } catch { refused = true; }
    assert.equal(refused, true, JSON.stringify(over));
  }
});
