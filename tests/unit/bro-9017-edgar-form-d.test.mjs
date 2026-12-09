import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const m = require('../../scripts/lib/edgar-form-d-search.js');
const { capitalizedAmountFromXml, extractXmlPath, extractXmlValue } = require('../../scripts/lib/sec-edgar-scraper.js');

const xml = fs.readFileSync(new URL('../fixtures/form-d-much-ado.xml', import.meta.url), 'utf8');
// What parseFormDFiling builds from that XML (its network fetch is the only part skipped).
const parsed = {
  companyName: extractXmlValue(xml, 'entityName'),
  totalOfferingAmount: parseInt(extractXmlPath(xml, ['offeringSalesAmounts', 'totalOfferingAmount']), 10),
  amountSold: parseInt(extractXmlPath(xml, ['offeringSalesAmounts', 'totalAmountSold']), 10),
  capitalizedAmount: capitalizedAmountFromXml(xml, 7500000),
};
const show = { id: 'much-ado-about-nothing', title: 'Much Ado About Nothing', slug: 'much-ado-about-nothing', openingDate: '2026-11-19', status: 'open' };
const filing = { filingDate: '2026-03-02', filingUrl: 'https://www.sec.gov/Archives/edgar/data/2133246/000213324626000001/primary_doc.xml', isAmendment: false };

test('fixture filing: matcher picks it and reports the offering maximum', () => {
  const hit = m.pickBestFiling(show, [{ filing, parsed }]);
  assert.ok(hit);
  assert.equal(hit.cap.amount, 7500000);
  assert.equal(hit.cap.basis, 'maximum');
});

test('pending row cites the sec.gov filing and is not a recoupment claim', () => {
  const row = m.buildPendingRow(show, m.pickBestFiling(show, [{ filing, parsed }]));
  assert.equal(row.sources[0].type, 'sec');
  assert.match(row.sources[0].url, /^https:\/\/www\.sec\.gov\/Archives\//);
  assert.equal(row.capitalizationBasis, 'maximum');
  assert.equal(row.detectedBy, 'edgar-form-d-search');
  assert.equal(row.recouped, undefined);
});

test('rejects another production, a tour entity and an out-of-window filing', () => {
  assert.equal(m.entityMatchesShow('Much Ado About Nothing Tour LLC', 'Much Ado About Nothing'), false);
  assert.equal(m.entityMatchesShow('Hamilton Broadway LLC', 'Much Ado About Nothing'), false);
  assert.equal(m.entityMatchesShow('Some Random Fund', 'Much Ado About Nothing'), false);
  assert.equal(m.pickBestFiling(show, [{ filing: { ...filing, filingDate: '2012-01-01' }, parsed }]), null);
});

test('an amount sold beats a maximum; an amendment states the raise', () => {
  const sold = { ...parsed, amountSold: 6200000 };
  const hit = m.pickBestFiling(show, [{ filing, parsed }, { filing: { ...filing, isAmendment: true }, parsed: sold }]);
  assert.equal(hit.cap.amount, 6200000);
  assert.equal(hit.cap.basis, 'sold');
});

test('needsCapitalization: missing or uncited only', () => {
  assert.equal(m.needsCapitalization(undefined), true);
  assert.equal(m.needsCapitalization({ capitalization: null }), true);
  assert.equal(m.needsCapitalization({ capitalization: 5e6 }), true);
  assert.equal(m.needsCapitalization({ capitalization: 5e6, capitalizationSource: 'Broadway Journal' }), false);
  assert.equal(m.needsCapitalization({ capitalization: 5e6, sources: [{ url: 'https://x.test' }] }), false);
});
test('an unparseable filing date is not in the window', () => {
  assert.equal(m.filingInWindow('date n/a', '2025-04-01'), false);
  assert.equal(m.filingInWindow('2025-02-01', '2025-04-01'), true);
});

test('rotateTargets starts the list at a different show each week and keeps every show', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(m.rotateTargets(list, 0), ['a', 'b', 'c', 'd']);
  assert.deepEqual(m.rotateTargets(list, 1), ['b', 'c', 'd', 'a']);
  assert.deepEqual(m.rotateTargets(list, 5), ['b', 'c', 'd', 'a']);
  assert.deepEqual(m.rotateTargets(list, -1), ['d', 'a', 'b', 'c']);
  assert.deepEqual(m.rotateTargets([], 3), []);
  // a time-boxed run of the first 2 each week covers all 4 shows within 2 weeks
  const seen = new Set([...m.rotateTargets(list, 0).slice(0, 2), ...m.rotateTargets(list, 2).slice(0, 2)]);
  assert.equal(seen.size, 4);
});
