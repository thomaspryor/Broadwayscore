// BRO-9540: enrich-todaytix-data matchers must skip rows that rejected the listing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);
const { matchShow, directIdMatch } = require_('./enrich-todaytix-data.js');

const tt = { id: 46954, displayName: 'Cinderella Panto' };
const mk = (extra) => [{ id: 'a', title: 'Cinderella Panto', status: 'open', category: 'broadway', ...extra }];

test('slug match skipped when id rejected', () => {
  assert.equal(matchShow(tt, mk({ todaytixRejectedIds: [46954] }), 'broadway'), null);
  assert.equal(matchShow(tt, mk({}), 'broadway').id, 'a');
});
test('direct id match skipped when id rejected', () => {
  assert.equal(matchShow(tt, mk({ title: 'Different', todaytixId: 46954, todaytixRejectedIds: ['46954'] }), 'broadway'), null);
  assert.equal(matchShow(tt, mk({ title: 'Different', todaytixId: 46954 }), 'broadway').id, 'a');
});

test('directIdMatch (Pass 0) skips rejected id and finds later non-rejected holder', () => {
  const rows = [
    { id: 'r', status: 'open', todaytixId: 46954, todaytixRejectedIds: [46954] },
    { id: 'ok', status: 'open', todaytixId: 46954 },
  ];
  assert.equal(directIdMatch(rows, 46954).id, 'ok');
});
