// pure-function unit tests against synthetic fixtures, no live shows.json facts asserted.
/**
 * BRO-8591: URL-year wrongProduction rules must not read a year that is part
 * of the show's own title ("1972", "1984", "Summer, 1976") as the article's
 * year. Exercises the real helper plus every rule that consumes it.
 *
 * Run: node --test scripts/lib/show-title-years.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { showTitleYears, isShowTitleYear, urlYearNoteIsShowTitleYear, urlYearsExcludingTitle } = require('./show-title-years.js');
const { shouldAutoClearWrongProductionUrlYear } = require('./wrong-production-autoclear.js');
const { evaluateUrlYearGuard } = require('./review-guards.js');

const SHOW_1972 = { id: '1972-regional-2026', title: '1972', openingDate: '2026-11-04', status: 'open' };

test('showTitleYears finds years in titles and akaTitles', () => {
  assert.deepEqual([...showTitleYears('1972')], [1972]);
  assert.deepEqual([...showTitleYears('Summer, 1976')], [1976]);
  assert.deepEqual([...showTitleYears({ title: 'The Dead, 1904', akaTitles: ['Dead 1904'] })], [1904]);
  assert.deepEqual([...showTitleYears('Hamilton')], []);
  assert.deepEqual([...showTitleYears('19721')], []); // not a 4-digit token
  assert.equal(isShowTitleYear(1972, SHOW_1972), true);
  assert.equal(isShowTitleYear(2014, SHOW_1972), false);
});

test('urlYearsExcludingTitle drops the title year from the real 1972 BWW and Culture Sauce URLs', () => {
  assert.deepEqual(
    urlYearsExcludingTitle('https://www.broadwayworld.com/boston/article/Review-American-Repertory-Theater-Rocks-Out-with-World-Premiere-of-1972-20261105', SHOW_1972),
    []
  );
  assert.deepEqual(urlYearsExcludingTitle('https://culturesauce.com/summer-1976-laura-linney-jessica-hecht-review/', { title: 'Summer, 1976' }), []);
  // Without the title, the old behaviour (1972 read as a year) is reproduced.
  assert.deepEqual(urlYearsExcludingTitle('https://x.com/World-Premiere-of-1972-20261105', null), [1972]);
  // Adjacent years are both read (old match(/g) consumed the shared separator).
  assert.deepEqual(urlYearsExcludingTitle('https://x.com/review-2019-2020-season/', null), [2019, 2020]);
  // A real date year on a title-year show is still read.
  assert.deepEqual(urlYearsExcludingTitle('https://variety.com/2014/legit/reviews/1984-review/', { title: '1984' }), [2014]);
});

test('urlYearNoteIsShowTitleYear parses the standalone-guard note', () => {
  const note = 'URL contains year 1972 but show opens in 2026 — likely review of different production';
  const bww = 'https://www.broadwayworld.com/boston/article/Review-World-Premiere-of-1972-20261105';
  assert.equal(urlYearNoteIsShowTitleYear(note, SHOW_1972, bww), true);
  // Note alone is never enough.
  assert.equal(urlYearNoteIsShowTitleYear(note, SHOW_1972), false);
  // A real old year elsewhere in the URL keeps the flag (1960 is a genuine signal).
  assert.equal(urlYearNoteIsShowTitleYear(note, SHOW_1972, 'https://x.com/1960/05/1972-review'), false);
  assert.equal(urlYearNoteIsShowTitleYear('URL contains year 2014 but show opens in 2026', SHOW_1972, 'https://x.com/2014/a'), false);
  assert.equal(urlYearNoteIsShowTitleYear(undefined, SHOW_1972, bww), false);
});

test('shouldAutoClearWrongProductionUrlYear clears a title-year flag in any market, keeps vetoes', () => {
  const data = { wrongProduction: true, wrongProductionNote: 'URL contains year 1972 but show opens in 2026 — likely review of different production' };
  assert.equal(shouldAutoClearWrongProductionUrlYear(data, { isLondonOrOffBroadway: false, urlYearIsShowTitleYear: true }), true);
  assert.equal(shouldAutoClearWrongProductionUrlYear(data, { isLondonOrOffBroadway: false, urlYearIsShowTitleYear: false }), false);
  assert.equal(shouldAutoClearWrongProductionUrlYear(data, { isLondonOrOffBroadway: false }), false);
  assert.equal(shouldAutoClearWrongProductionUrlYear(data, { isLondonOrOffBroadway: false, urlYearIsShowTitleYear: true, cvBlocksClear: true }), false);
  assert.equal(shouldAutoClearWrongProductionUrlYear({ ...data, wrongProductionReason: 'manual' }, { urlYearIsShowTitleYear: true }), false);
  assert.equal(shouldAutoClearWrongProductionUrlYear(data, { urlYearIsShowTitleYear: true, classA: true }), false);
});

test('evaluateUrlYearGuard skips a title-year path segment', () => {
  const show = { id: '1984-2017', title: '1984', openingDate: '2017-06-22', closingDate: '2017-10-08', status: 'closed' };
  const guardEntry = { showYear: 2017, siblings: [{ id: '1984-west-end-2014', year: 2014 }] };
  const r = evaluateUrlYearGuard({ url: 'https://www.newyorktheatreguide.com/reviews/1984/' }, show, guardEntry);
  assert.equal(r.detectedYear, null);
  const r2 = evaluateUrlYearGuard({ url: 'https://example.com/1984/2014/review/' }, show, guardEntry);
  assert.equal(r2.detectedYear, 2014);
});
