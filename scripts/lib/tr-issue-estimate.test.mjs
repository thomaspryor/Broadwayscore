// LIVE-DATA-LANE: reads data/audit/we-historical-az-2012-2013.json and data/audit/we-historical-az-2013-2014.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-9310: Theatre Record search misses most 2010-13 West End productions of
 * often-revived titles, so the extractor estimates the issue that printed the
 * press-night reviews from the committed A-Z audit files. The known pages below
 * are where Theatre Record filed real 2012-13 reviews (theatreRecordUrl on
 * files held for those shows).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { issuePageSamples, estimatePages, candidateIssueLinks, loadAzSamples, isInPressWindow } = require('./tr-issue-estimate.js');

const pagesOf = (links) => links.map(u => u.match(/volume\/(\d+)\/page\/(\d+)$/)).map(m => [Number(m[1]), Number(m[2])]);

// [volume, review page, press night]
const KNOWN = [
  [33, 436, '2013-05-07'], [33, 632, '2013-07-03'], [33, 236, '2013-03-12'], [33, 14, '2013-01-22'],
  [33, 347, '2013-04-17'], [33, 992, '2013-10-23'], [33, 1165, '2013-12-19'], [33, 1152, '2013-12-10'],
  [33, 1057, '2013-11-13'], [32, 1030, '2012-09-27'], [32, 1252, '2012-11-14'], [32, 1306, '2012-12-05'],
];

test('BRO-9310: a candidate issue page lands within 50 pages of every known review page', () => {
  const samples = loadAzSamples();
  for (const [vol, page, opened] of KNOWN) {
    const got = pagesOf(candidateIssueLinks({ openingDate: opened }, samples));
    assert.ok(got.length > 0 && got.length <= 3, `${opened}: ${got.length} candidates`);
    assert.ok(got.some(([v, p]) => v === vol && Math.abs(p - page) <= 50), `${opened}: ${JSON.stringify(got)} vs ${vol}/${page}`);
  }
});

test('BRO-9310: December press nights stay in their own volume', () => {
  const samples = loadAzSamples();
  const got = pagesOf(candidateIssueLinks({ openingDate: '2012-12-05' }, samples));
  assert.equal(got[0][0], 32);
});

test('BRO-9310: no date or no samples means no candidates', () => {
  const samples = issuePageSamples([{ issues: [{ issue: '/archive/volume/33/page/425', asAt: '2013-05-21' }] }]);
  assert.deepEqual(candidateIssueLinks({}, samples), []);
  assert.deepEqual(candidateIssueLinks({ openingDate: '2019-05-07' }, samples), []);
  assert.deepEqual(candidateIssueLinks({ openingDate: '2013-05-07' }, new Map()), []);
});

test('BRO-9310: interpolation between two dated pages', () => {
  const samples = issuePageSamples([{ issues: [
    { issue: '/archive/volume/33/page/175', asAt: '2013-03-12' },
    { issue: '/archive/volume/33/page/275', asAt: '2013-04-09' },
    { issue: '/archive/volume/33/page/275', asAt: null },
  ] }]);
  const p200 = estimatePages(samples, 33).find(p => p.page === 200);
  assert.equal(new Date(p200.ms).toISOString().slice(0, 10), '2013-03-19');
});

// Offsets measured in tr-layout-diag runs 49313594767 and 49315685042: press
// reviews of Hamlet 2010, Ghost 2011, Fences 2013 and others sat -2 to +10 days
// from opening; the strays naming Old Times 2013 and Betrayal 2011 were 13 to 27
// days early.
test('BRO-9310: estimated-issue reviews must sit in the press-night window', () => {
  const oldTimes = { previewsStartDate: '2013-01-12', openingDate: '2013-01-31' };
  for (const d of ['2013-01-04', '2013-01-11', '2013-01-17', '2013-01-18']) assert.equal(isInPressWindow(d, oldTimes), false, d);
  assert.equal(isInPressWindow('2011-05-27', { openingDate: '2011-06-16' }), false);
  const hamlet = { openingDate: '2010-10-07' };
  for (const d of ['2010-10-05', '2010-10-08', '2010-10-15']) assert.equal(isInPressWindow(d, hamlet), true, d);
  assert.equal(isInPressWindow('2012-05-24', { openingDate: '2012-05-18' }), true);
  assert.equal(isInPressWindow(null, hamlet), true);
  assert.equal(isInPressWindow('2010-10-08', {}), true);
});
