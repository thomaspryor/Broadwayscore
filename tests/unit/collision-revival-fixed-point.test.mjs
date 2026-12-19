import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chooseCatchAllRevival } = require('../../scripts/lib/collision-revival');
const { shouldAutoClearWrongProductionUkDualMarket } = require('../../scripts/lib/wrong-production-autoclear');

const productions = [
  { showId: 'show-2016', openingDate: '2016-08-16', closingDate: '2017-01-07', publishDate: '2016-08-19' },
  { showId: 'show-2023', openingDate: '2023-05-25', closingDate: '2023-08-19', publishDate: null },
];
test('dated collision chooses the matching production and keeps its decision across two passes', () => {
  const winner = chooseCatchAllRevival(productions);
  assert.equal(winner.showId, 'show-2016');
  let record = { url: 'https://example.co.uk/review' };
  for (let i = 0; i < 2; i++) {
    if (!record.wrongProduction) record = { ...record, wrongProduction: true, wrongProductionNote: winner.note };
    if (shouldAutoClearWrongProductionUkDualMarket(record, { isLondonMarketShow: true, isUkUrl: true })) record = { url: record.url };
    assert.equal(record.wrongProduction, true);
  }
});
test('dateless collision defaults to newest and remains flagged', () => {
  const winner = chooseCatchAllRevival(productions.map(p => ({ ...p, publishDate: null })));
  assert.equal(winner.showId, 'show-2023');
  assert.equal(shouldAutoClearWrongProductionUkDualMarket({ url: 'https://example.co.uk/review', wrongProduction: true, wrongProductionNote: winner.note }, { isLondonMarketShow: true, isUkUrl: true }), false);
});
test('conflicting, unmatched, overlapping, and incomplete dates do not guess', () => {
  assert.equal(chooseCatchAllRevival([productions[0], { ...productions[1], publishDate: '2023-06-01' }]), null);
  assert.equal(chooseCatchAllRevival(productions.map(p => ({ ...p, publishDate: '2020-01-01' }))), null);
  assert.equal(chooseCatchAllRevival([productions[0], { ...productions[1], openingDate: '2016-08-01', closingDate: '2016-09-01' }]), null);
  assert.equal(chooseCatchAllRevival([productions[0], { ...productions[1], closingDate: null }]), null);
});
