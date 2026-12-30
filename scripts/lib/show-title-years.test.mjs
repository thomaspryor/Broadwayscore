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
const { showTitleYears, isShowTitleYear, urlYearNoteIsShowTitleYear, urlYearsExcludingTitle, urlYearFarFromShow, firstPathYearExcludingTitle, compactDateYear } = require('./show-title-years.js');
const { isUrlYearOutsideWindow } = require('./content-filters.js');
const { urlPathYear } = require('./other-production-signal.js');
const fs = require('node:fs');
const path = require('node:path');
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
    [2026] // title year skipped; the YYYYMMDD suffix (2026 = show year) is read instead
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

test('a title year followed by a month segment is a real date and is kept', () => {
  assert.deepEqual(urlYearsExcludingTitle('https://x.com/1984/06/1984-review/', { title: '1984' }), [1984]);
  assert.equal(firstPathYearExcludingTitle('https://x.com/1984/06/review/', { title: '1984' }), 1984);
  assert.equal(firstPathYearExcludingTitle('https://x.com/shows/1984/2014/review/', { title: '1984' }), 2014);
  assert.equal(firstPathYearExcludingTitle('https://x.com/shows/1984/review/', { title: '1984' }), null);
  // Non-title shows: identical to the old first-segment read.
  assert.equal(firstPathYearExcludingTitle('https://x.com/1985/2019/review/', 'Hamilton'), 1985);
});

test('self-heal keeps the flag when a YYYYMMDD suffix shows an old date', () => {
  const note = 'URL contains year 1972 but show opens in 2026 — likely review of different production';
  assert.equal(compactDateYear('https://www.broadwayworld.com/article/Review-1972-20141105'), 2014);
  assert.equal(urlYearNoteIsShowTitleYear(note, SHOW_1972, 'https://www.broadwayworld.com/article/Review-1972-20141105'), false);
  assert.equal(urlYearNoteIsShowTitleYear(note, SHOW_1972, 'https://www.broadwayworld.com/article/Review-1972-20261105'), true);
});

test('ingest-time isUrlYearOutsideWindow skips a bare title-year segment', () => {
  const show = { title: '1984' };
  // Old behaviour (no titles): /1984/ on a 2017 show is "outside the window".
  assert.equal(isUrlYearOutsideWindow('https://www.newyorktheatreguide.com/reviews/1984/', 2017, 2017), true);
  assert.equal(isUrlYearOutsideWindow('https://www.newyorktheatreguide.com/reviews/1984/', 2017, 2017, show), false);
  assert.equal(isUrlYearOutsideWindow('https://x.com/2012/03/1984-review/', 2017, 2017, show), true);
});

test('other-production-signal urlPathYear skips a bare title-year segment', () => {
  assert.equal(urlPathYear('https://x.com/reviews/1984/', { title: '1984' }), null);
  assert.equal(urlPathYear('https://x.com/reviews/1984/'), 1984);
  assert.equal(urlPathYear('https://x.com/2023/06/1984-review/', { title: '1984' }), 2023);
});

// Class guard (BRO-8591): a bare "/YYYY/" URL-year read (no month after it)
// must go through show-title-years, or a show titled with a year is read as
// another production. New readers fail here until they use the helper or are
// listed with a reason.
test('class guard: bare /YYYY/ URL-year readers use show-title-years', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const ALLOW = new Map([
    // Log line only, after isUrlYearOutsideWindow (title-aware) already decided.
    ['scrape-playbill-verdict.js', 'log line after title-aware isUrlYearOutsideWindow'],
    ['scrape-bww-reviews.js', 'log line + "any year signal" presence check; decision is title-aware isUrlYearOutsideWindow'],
    // Theatre Record /archive/YYYY/ is the archive year, never a show-title slug.
    ['pending-triage.js', 'theatreRecordUrl /archive/YYYY/ year'],
    // The trade-outlet clear treats an old URL year as a reason NOT to clear, so a
    // title year can only make it more conservative, never set a flag.
    ['wrong-production-autoclear.js', 'URL year can only block a clear'],
  ]);
  const BARE = /\\\/\(\(\?:19\|20\)\\d(?:\{2\}|\\d)\)\\\/(?!\((?:\?:)?0\[1-9\]|\(\\d\{1,2\}\))/;
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['node_modules', 'one-off', 'archive'].includes(e.name)) walk(p); continue; }
      if (!/\.(c?js|mjs)$/.test(e.name) || /\.test\./.test(e.name)) continue;
      const src = fs.readFileSync(p, 'utf8');
      if (!BARE.test(src)) continue;
      if (src.includes('show-title-years') || ALLOW.has(e.name)) continue;
      offenders.push(path.relative(root, p));
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], `bare URL-year readers without show-title-years: ${offenders.join(', ')}`);
});

test('numeric-unpadded and named months after a title year are real dates', () => {
  const T = 'Twilight: Los Angeles, 1992';
  assert.equal(firstPathYearExcludingTitle('https://x.com/stage/1992/jun/18/review/', T), 1992);
  assert.equal(firstPathYearExcludingTitle('https://x.com/1992/6/18/review/', T), 1992);
  assert.deepEqual(urlYearsExcludingTitle('https://x.com/1992/jun/18/review/', T), [1992]);
});

test('standalone-guard years: a skipped title year falls back to the YYYYMMDD suffix', () => {
  assert.deepEqual(urlYearsExcludingTitle('https://www.broadwayworld.com/article/Review-1972-20141105', SHOW_1972), [2014]);
  // Non-title shows: suffix still not read (unchanged behaviour).
  assert.deepEqual(urlYearsExcludingTitle('https://www.broadwayworld.com/article/Review-Hamilton-20141105', 'Hamilton'), []);
});

test('datedPathYear: only a year/month/day path is a date (BRO-8648)', () => {
  const { datedPathYear } = require('./show-title-years.js');
  assert.equal(datedPathYear('https://www.theguardian.com/stage/2024/dec/17/natasha-review'), 2024);
  assert.equal(datedPathYear('https://www.washingtonpost.com/entertainment/x/2013/01/31'), 2013);
  assert.equal(datedPathYear('https://e.com/2021/sept/13/x'), 2021);
  assert.equal(datedPathYear('https://e.com/archive/2021/09/x'), null, 'no day segment');
  assert.equal(datedPathYear('https://e.com/1984/review'), null, 'title year');
  assert.equal(datedPathYear('https://e.com/r?from=/2021/09/13/'), null, 'query string is not the path');
  assert.equal(datedPathYear('not a url'), null);
});

// BRO-10189: 2020 reviews of the 2017 to 2020 Aladdin tour were hidden as another production.
test('a national tour owns every year it was on the road; other shows keep the opening-year rule', () => {
  const tour = { from: 2017, to: 2020 };
  assert.equal(urlYearFarFromShow([2020], 2017, tour), null);
  assert.equal(urlYearFarFromShow([2020], 2017), 2020);
  assert.equal(urlYearFarFromShow([2014], 2017, tour), 2014);
  assert.equal(urlYearFarFromShow([2024], 2017, tour), 2024);
  assert.equal(urlYearFarFromShow([2018], 2017), null);
  assert.equal(urlYearFarFromShow([], 2017, tour), null);
});

test('the rebuild passes the run only for national tours', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'rebuild-all-reviews.js'), 'utf8');
  assert.match(src, /market === 'tour' \? showRunYears\(showById\[showId\]\) : null;\s*const closestYear = urlYearFarFromShow\(urlYears, showYear, tourRun\)/);
});
