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

// BRO-9017 timeout fix: the weekly search must finish inside its step, newest shows first.
test('orderTargets: never-searched shows first (newest opening first), then the one searched longest ago', () => {
  const shows = [
    { id: 'old-unsearched', openingDate: '2024-03-01' },
    { id: 'new-unsearched', openingDate: '2026-12-01' },
    { id: 'searched-last-week', openingDate: '2026-11-01' },
    { id: 'searched-a-month-ago', openingDate: '2025-01-01' },
    { id: 'bad-stamp', openingDate: '2025-06-01' },
  ];
  const searchedAt = {
    'searched-last-week': '2026-12-01T10:00:00Z',
    'searched-a-month-ago': '2026-11-08T10:00:00Z',
    'bad-stamp': 'not a date',
  };
  assert.deepEqual(m.orderTargets(shows, searchedAt).map((s) => s.id),
    ['new-unsearched', 'bad-stamp', 'old-unsearched', 'searched-a-month-ago', 'searched-last-week']);
});
test('a run cut off at the time limit resumes with the shows it did not reach', () => {
  const shows = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, openingDate: `2026-0${i + 1}-01` }));
  const week1 = m.orderTargets(shows, {}).map((s) => s.id);
  assert.deepEqual(week1, ['d', 'c', 'b', 'a']);
  const searchedAt = { d: '2026-12-01T00:00:00Z', c: '2026-12-01T00:01:00Z' }; // week 1 stopped after two
  assert.deepEqual(m.orderTargets(shows, searchedAt).map((s) => s.id).slice(0, 2), ['b', 'a']);
});
test('orderTargets does not change the list it was given', () => {
  const input = [{ id: 'a', openingDate: '2020-01-01' }, { id: 'b', openingDate: '2026-01-01' }];
  m.orderTargets(input);
  assert.deepEqual(input.map((s) => s.id), ['a', 'b']);
});
test('searchable needs a real opening date (preview-only shows can never match a filing)', () => {
  assert.equal(m.searchable({ openingDate: '2026-12-01' }), true);
  assert.equal(m.searchable({ previewsStartDate: '2026-11-01' }), false);
  assert.equal(m.searchable({ openingDate: 'TBA' }), false);
  assert.equal(m.filingInWindow('2026-10-01', undefined), false);
});
test('deadlinePassed stops at the limit and never without one', () => {
  const start = 1_000_000;
  assert.equal(m.deadlinePassed(start, 12, start + 11 * 60000), false);
  assert.equal(m.deadlinePassed(start, 12, start + 12 * 60000), true);
  assert.equal(m.deadlinePassed(start, NaN, start + 1e9), false);
});
test('the search patterns are Broadway production names only (no tour or development companies)', () => {
  const { BROADWAY_LLC_PATTERNS } = require('../../scripts/lib/sec-edgar-scraper.js');
  for (const p of m.BROADWAY_PRODUCTION_PATTERNS) assert.ok(BROADWAY_LLC_PATTERNS.includes(p), p);
  assert.ok(m.BROADWAY_PRODUCTION_PATTERNS.includes('{show} Limited Partnership'));
  for (const p of m.BROADWAY_PRODUCTION_PATTERNS) {
    assert.ok(p.includes('{show}'));
    assert.doesNotMatch(p, /tour|development|national/i);
  }
});
test('a search is complete only when nothing failed (else it is retried first and queues nothing)', () => {
  const c = m.searchCompleted;
  assert.equal(c({ filingCount: 0, loadedCount: 0 }), true, 'clean miss');
  assert.equal(c({ filingCount: 3, loadedCount: 3 }), true, 'all filings read');
  assert.equal(c({ filingCount: 9, loadedCount: m.MAX_FILINGS_READ }), true, 'only the newest MAX are read');
  assert.equal(c({ filingCount: 3, loadedCount: 0 }), false, 'every filing failed to load');
  assert.equal(c({ filingCount: 3, loadedCount: 1 }), false, 'partial read: the newest filing may be the one that failed');
  assert.equal(c({ filingCount: 9, loadedCount: m.MAX_FILINGS_READ - 1 }), false);
  assert.equal(c({ filingCount: 0, loadedCount: 0, failedRequests: 2 }), false, 'EDGAR name searches failed: not a clean miss');
  assert.equal(c({ filingCount: 2, loadedCount: 2, failedRequests: 1 }), false, 'an earlier pattern failed');
  assert.equal(c({ filingCount: 0, loadedCount: 0, disabled: true }), false, 'scraping disabled');
  assert.equal(c(), true);
});
test('searchFormDFilings reports a disabled scraper through stats (so the caller does not stamp a clean miss)', async () => {
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, ['-e', `
    const { searchFormDFilings } = require('./scripts/lib/sec-edgar-scraper');
    const stats = {};
    searchFormDFilings({ showName: 'Anything', stats }).then((r) => console.log(JSON.stringify({ n: r.length, stats })));
  `], { env: { ...process.env, SEC_EDGAR_ENABLED: 'false' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const res = JSON.parse(out.trim().split('\n').pop());
  assert.equal(res.n, 0);
  assert.equal(res.stats.disabled, true);
  assert.equal(m.searchCompleted({ filingCount: 0, loadedCount: 0, ...res.stats }), false);
});
