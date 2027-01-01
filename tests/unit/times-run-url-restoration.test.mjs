// BRO-10511: checked Times reviews repointed at another run must be restorable, and only those.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');
const T = 'https://www.thetimes.com/culture/theatre-dance/article/';
const stamp = { fixId: 'bro-10511', at: '2027-01-01T00:00:00.000Z' };

function record(extra = {}) {
  const from = `${T}twelfth-night-review-royal-shakespeare-theatre-stratford-upon-avon-5tpstvkpp`;
  const to = `${T}twelfth-night-review-rsc-samuel-west-p7r6dp2l7`;
  return { showId: 'twelfth-night-royal-shakespeare-regional-2025', outletId: 'times-uk', criticName: 'Clive Davis',
    url: to, urlUpdatedFrom: from, _urlChangedClear: { from, to }, fullText: 'x', ...extra };
}
const edit = (r, v) => applyReviewFieldEdit(r, { field: 'url', oldValue: r.url, newValue: v }, stamp);

test('a checked swap can be undone', () => {
  const r = record();
  assert.equal(edit(r, r.urlUpdatedFrom).ok, true);
});

test('another critic, another url or a human lock is refused', () => {
  assert.equal(edit(record({ criticName: 'Ann Treneman' }), record().urlUpdatedFrom).ok, false);
  assert.equal(edit(record(), `${T}some-other-page`).ok, false);
  assert.equal(edit(record({ urlManualOverride: true }), record().urlUpdatedFrom).ok, false);
});

test('a stored text fetched from the replaced url survives a later host rewrite', () => {
  const opening = `${T}amelie-review-charming-west-end-adaptation-hsxcdnvsh`;
  const now = `${T}amelie-the-musical-review-dm7gw9gsq`;
  const base = { showId: 'amelie-west-end-2021', outletId: 'times-uk', criticName: 'Clive Davis', url: now,
    urlUpdatedFrom: opening, _urlChangedClear: { from: now.replace('.com', '.co.uk'), to: now },
    fullText: 'x', fetchMethod: 'archive', archiveOrgUrl: `http://web.archive.org/web/20250522040244/${opening}` };
  assert.equal(edit(base, opening).ok, true);
  assert.equal(edit({ ...base, archiveOrgUrl: `http://web.archive.org/web/20250522040244/${now}` }, opening).ok, false);
  assert.equal(edit({ ...base, fullText: '' }, opening).ok, false);
});
