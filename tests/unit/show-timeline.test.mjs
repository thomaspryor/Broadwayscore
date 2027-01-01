/**
 * The show page's Timeline rows (BRO-10430). Real records where a rule came from one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildShowTimeline, formatTimelineMoney, timelineDate, tonyDatesBySeason } from '../../src/lib/show-timeline';

// The published days, copied from data/tony-ceremony-dates.json; the file itself is checked in
// tests/unit/tony-ceremony-days.test.mjs.
const ceremonies = [
  { ceremony: 50, date: '1996-06-02' },
  { ceremony: 51, date: '1997-06-01' },
  { ceremony: 52, date: '1998-06-07', nominations: '1998-05-04' },
  { ceremony: 53, date: '1999-06-06', nominations: '1999-05-03' },
  { ceremony: 54, date: '2000-06-04', nominations: '2000-05-08' },
  { ceremony: 55, date: '2001-06-03', nominations: '2001-05-07' },
  { ceremony: 56, date: '2002-06-02', nominations: '2002-05-06' },
  { ceremony: 57, date: '2003-06-08', nominations: '2003-05-12' },
  { ceremony: 58, date: '2004-06-06', nominations: '2004-05-10' },
  { ceremony: 59, date: '2005-06-05', nominations: '2005-05-10' },
  { ceremony: 60, date: '2006-06-11', nominations: '2006-05-16' },
  { ceremony: 61, date: '2007-06-10', nominations: '2007-05-15' },
  { ceremony: 62, date: '2008-06-15', nominations: '2008-05-13' },
  { ceremony: 63, date: '2009-06-07', nominations: '2009-05-05' },
  { ceremony: 64, date: '2010-06-13', nominations: '2010-05-04' },
  { ceremony: 65, date: '2011-06-12', nominations: '2011-05-03' },
  { ceremony: 66, date: '2012-06-10', nominations: '2012-05-01' },
  { ceremony: 67, date: '2013-06-09', nominations: '2013-04-30' },
  { ceremony: 68, date: '2014-06-08', nominations: '2014-04-29' },
  { ceremony: 69, date: '2015-06-07', nominations: '2015-04-28' },
  { ceremony: 70, date: '2016-06-12', nominations: '2016-05-03' },
  { ceremony: 71, date: '2017-06-11', nominations: '2017-05-02' },
  { ceremony: 72, date: '2018-06-10', nominations: '2018-05-01' },
  { ceremony: 73, date: '2019-06-09', nominations: '2019-04-30' },
  { ceremony: 74, date: '2021-09-26', nominations: '2020-10-15' },
  { ceremony: 75, date: '2022-06-12', nominations: '2022-05-09' },
  { ceremony: 76, date: '2023-06-11', nominations: '2023-05-02' },
  { ceremony: 77, date: '2024-06-16', nominations: '2024-04-30' },
  { ceremony: 78, date: '2025-06-08', nominations: '2025-05-01' },
  { ceremony: 79, date: '2026-06-07', nominations: '2026-05-05' },
];
const TONYS = tonyDatesBySeason(ceremonies);
const build = (facts) => buildShowTimeline(facts, TONYS);
const line = (r) => `${r.date} | ${r.title}${r.note ? ` | ${r.note}` : ''}`.replaceAll('\u00a0', ' ');

const schmigadoon = {
  status: 'open', category: 'broadway', previewsStartDate: '2026-04-04', openingDate: '2026-04-20', closingDate: '2027-06-13',
  closingExtensions: [
    { announcedAt: '2026-05-07', from: '2026-09-06', to: '2027-01-03', source: 'Broadway News 2026-05-07' },
    { announcedAt: '2026-09-08', from: '2027-01-03', to: '2027-04-04', source: 'BroadwayWorld 2026-09-08' },
    { announcedAt: '2026-12-08', from: '2027-04-04', to: '2027-06-13', source: 'TheaterMania 2026-12-08', isFinal: true },
  ],
  closingExtensionCount: 3,
};

test('a run with everything reads in date order, one line each', () => {
  const rows = build({
    show: schmigadoon,
    earlierRuns: [{ venue: 'Kennedy Center, Washington, DC', openingDate: '2025-01-31', href: '/show/schmigadoon-regional-2025' }],
    tony: { season: '2025-26', nominations: 12, wins: ['Best Musical', 'Best Actress in a Musical', 'Best Book of a Musical', 'Best Original Score'] },
    biggestWeek: { weekEnding: '2026-07-26', gross: 1_249_999 },
  });
  assert.deepEqual(rows.map(line), [
    'Jan 31, 2025 | Earlier run | Kennedy Center, Washington, DC',
    'Apr 4, 2026 | First preview',
    'Apr 20, 2026 | Opening night',
    'May 5, 2026 | 12 Tony nominations',
    'May 7, 2026 | Extended to Jan 3, 2027 | Was closing Sep 6, 2026',
    'Jun 7, 2026 | Won 4 Tony Awards | Including Best Musical',
    'Jul 26, 2026 | Biggest week: $1.2M | At the box office',
    'Sep 8, 2026 | Extended to Apr 4, 2027 | Was closing Jan 3, 2027',
    'Dec 8, 2026 | Extended to Jun 13, 2027 | Was closing Apr 4, 2027',
    'Jun 13, 2027 | Closes',
  ]);
  assert.equal(rows[0].href, '/show/schmigadoon-regional-2025');
});

test('a show with only its own three dates has no timeline', () => {
  assert.deepEqual(build({ show: { status: 'closed', previewsStartDate: '2024-01-01', openingDate: '2024-01-10', closingDate: '2024-02-01' } }), []);
});

test('more than three extensions fold into one line that opens to every date', () => {
  const closingExtensions = [1, 2, 3, 4, 5].map((n) => ({ announcedAt: `2026-0${n}-01`, from: `2027-0${n}-01`, to: `2027-0${n + 1}-01`, source: 'Playbill' }));
  const show = { status: 'open', openingDate: '2025-03-20', closingDate: '2027-06-01', closingExtensions, closingExtensionCount: 7 };
  const rows = build({ show });
  assert.deepEqual(rows.map((r) => r.title.replaceAll('\u00a0', ' ')), ['Opening night', '5 earlier extensions', 'Extended to May 1, 2027', 'Extended to Jun 1, 2027', 'Playing through']);
  assert.deepEqual([rows[1].at, rows[1].date, rows[1].note], ['2026-03-01', '', undefined], 'two are not listed, so the first date is unknown');
  assert.equal(build({ show: { ...show, closingExtensionCount: 5 } })[1].note, 'Announced Jan 2026 to Mar 2026');
  assert.deepEqual(rows[1].folded.map((r) => r.date), ['Jan 1, 2026', 'Feb 1, 2026', 'Mar 1, 2026']);
});

test('a one-day move is not an extension, and a date TodayTix noticed is not called the announcement', () => {
  const show = {
    status: 'closed', openingDate: '2026-11-01', closingDate: '2026-12-20',
    closingExtensions: [
      { announcedAt: '2026-11-10', from: '2026-12-06', to: '2026-12-19', source: 'TodayTix (NYC (Broadway/OB))' },
      { announcedAt: '2026-12-09', from: '2026-12-19', to: '2026-12-20', source: 'TodayTix (NYC (Broadway/OB))' },
    ],
  };
  assert.deepEqual(build({ show }).map(line), [
    'Nov 1, 2026 | Opening night',
    'Nov 10, 2026 | Extended to Dec 19, 2026 | Announced around this date · Was closing Dec 6, 2026',
    'Dec 20, 2026 | Final performance',
  ]);
});

test('an extension later taken back says so (Downstate)', () => {
  const show = {
    status: 'open', openingDate: '2026-11-15', closingDate: '2027-01-10',
    closingExtensions: [{ announcedAt: '2026-11-16', from: '2027-01-10', to: '2027-02-14', source: 'BroadwayWorld 2026-11-16' }],
  };
  assert.equal(line(build({ show }).at(-1)), 'Jan 10, 2027 | Closes | Earlier than the extension announced');
});

test('Tony rows use the real nomination and ceremony days, and leave out another run\'s awards', () => {
  const show = { status: 'open', previewsStartDate: '1996-10-23', openingDate: '1996-11-14' };
  // No nomination day on file before 1998: the count moves onto the win.
  assert.deepEqual(build({ show, tony: { season: '1996-97', nominations: 8, wins: ['Best Revival of a Musical', 'x'] } }).slice(-1).map(line), [
    'Jun 1, 1997 | Won 2 Tony Awards | Including Best Revival of a Musical, from 8 nominations',
  ]);
  // Slave Play's 2021 return carries the 2019 run's nominations; both dates were in its past.
  const back = { status: 'closed', openingDate: '2021-12-02', closingDate: '2022-01-23' };
  assert.deepEqual(build({ show: back, tony: { season: '2019-20', nominations: 12, wins: [] } }), []);
  // The delayed 74th honored 2019-20; the 75th covers both seasons since.
  assert.equal(TONYS['2019-20'].ceremony, '2021-09-26');
  assert.equal(TONYS['2020-21'].ceremony, TONYS['2021-22'].ceremony);
});

test('a prize or recoupment known only by year or month prints no invented day', () => {
  const show = { status: 'open', openingDate: '2015-08-06' };
  const rows = build({ show, pulitzer: { year: 2016, won: true }, recoupedDate: '2016-03' });
  assert.deepEqual(rows.map(line), ['Aug 6, 2015 | Opening night', 'Mar 2016 | Recouped | Paid back its investors', '2016 | Won the Pulitzer Prize for Drama']);
  assert.equal(timelineDate('soon'), null);
  assert.equal(formatTimelineMoney(1_999_999), '$1.9M');
});

test('recouped in the month a show closed reads before its last performance (Stereophonic, announced Jan 8, closed Jan 12)', () => {
  const show = { status: 'closed', category: 'broadway', openingDate: '2024-04-19', closingDate: '2025-01-12' };
  assert.deepEqual(build({ show, recoupedDate: '2025-01' }).map((r) => r.title), ['Opening night', 'Recouped', 'Final performance']);
  assert.deepEqual(build({ show, recoupedDate: '2025-02' }).map((r) => r.title), ['Opening night', 'Final performance', 'Recouped']);
});

test('a London run that is still on is not called an earlier run', () => {
  const show = { status: 'open', openingDate: '2025-03-20', closingDate: null };
  const rows = build({ show, earlierRuns: [{ venue: 'Fortune Theatre, London', openingDate: '2023-05-09', title: 'Opened in London' }, { venue: 'Riverside Studios', openingDate: '2022-05-11' }] });
  assert.deepEqual(rows.map((r) => r.title), ['Earlier run', 'Opened in London', 'Opening night']);
});

test('an opening known only from its first review prints the month (The Devil Wears Prada, London)', () => {
  const show = { status: 'open', openingDate: '2024-12-05', openingDateIsEstimate: true };
  assert.equal(line(build({ show, recoupedDate: '2025-10' })[0]), 'Dec 2024 | Opening night');
});

test('the biggest week never prints after the last performance (Cats: closed Saturday Aug 8, week ended Aug 9)', () => {
  const show = { status: 'closed', category: 'broadway', openingDate: '2026-04-07', closingDate: '2026-08-08' };
  assert.deepEqual(build({ show, biggestWeek: { weekEnding: '2026-08-09', gross: 2e6 } }).slice(1).map(line), [
    'Aug 8, 2026 | Biggest week: $2.0M | At the box office', 'Aug 8, 2026 | Final performance',
  ]);
});

test('awards from long before this run stay off it', () => {
  const show = { status: 'open', previewsStartDate: '2026-10-09', openingDate: '2026-10-20' };
  assert.deepEqual(build({ show, olivier: { season: '2016-17', nominations: 11, wins: ['Best New Play'] } }), []);
  assert.deepEqual(build({ show: { status: 'closed', openingDate: '2020-01-21' }, pulitzer: { year: 1982, won: true } }), []);
  // Won Off-Broadway the year before it moved: part of the same story (Fat Ham).
  assert.equal(build({ show: { status: 'closed', openingDate: '2023-04-12' }, pulitzer: { year: 2022, won: true } }).length, 2);
});

test('recouped this month is not shown as still to come', () => {
  const rows = build({ show: { status: 'open', openingDate: '2026-03-01' }, recoupedDate: '2027-01', today: '2027-01-09' });
  assert.deepEqual([rows[1].at, rows[1].date], ['2027-01-09', 'Jan 2027']);
});
