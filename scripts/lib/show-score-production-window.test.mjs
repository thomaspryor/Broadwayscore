// BRO-5866: Show Score page must belong to this production (date window).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  checkProductionWindow,
  checkShowScoreProduction,
  checkPageProductionWindow,
  exemptionFor,
  slugNamesVenue,
  extractPageDates,
} = require('./show-score-production-window.js');

const safeHouse2026 = {
  id: 'safe-house-off-broadway-2026',
  previewsStartDate: '2026-09-04',
  openingDate: '2026-09-18',
  venue: 'Theatre Row',
};
// The St. Ann's Warehouse 2025 page's critic dates.
const stAnns2025 = ['February 21st, 2025', 'February 24th, 2025', 'February 25th, 2025', 'March 2nd, 2025'];

test('Safe House 2026 rejects the 2025 St. Ann\'s page', () => {
  const r = checkProductionWindow(stAnns2025, safeHouse2026);
  assert.equal(r.ok, false);
  assert.match(r.reason, /predate/);
  assert.equal(r.outside, 4);
});

test('dates inside the run pass', () => {
  const r = checkProductionWindow(['Sep 20, 2026', 'Sep 21, 2026', 'September 22nd, 2026'], safeHouse2026);
  assert.equal(r.ok, true);
});

test('one stray early date cannot save a wrong page, but a mostly-in-window page passes', () => {
  const show = { previewsStartDate: '2026-01-10' };
  const mostlyIn = ['Jan 1, 2020', 'Jan 20, 2026', 'Jan 21, 2026', 'Jan 22, 2026', 'Jan 23, 2026'];
  assert.equal(checkProductionWindow(mostlyIn, show).ok, true);
});

test('page from a much later production fails the late side', () => {
  const show = { openingDate: '2007-03-29', closingDate: '2007-08-25' };
  const r = checkProductionWindow(['Nov 3, 2016', 'Dec 1, 2016', 'Jan 5, 2017'], show);
  assert.equal(r.ok, false);
  assert.match(r.reason, /after this production closed/);
});

test('later dates with no closing date are not judged (open run)', () => {
  const show = { openingDate: '2014-01-01' };
  assert.equal(checkProductionWindow(['Nov 3, 2022', 'Dec 1, 2022', 'Jan 5, 2023'], show).ok, true);
});

test('fewer than 3 dates or no start date: ok, no guess', () => {
  assert.equal(checkProductionWindow(stAnns2025.slice(0, 2), safeHouse2026).ok, true);
  assert.equal(checkProductionWindow(stAnns2025, { id: 'x' }).ok, true);
  assert.equal(checkProductionWindow(stAnns2025, null).ok, true);
});

test('venue-named slug exempts a carried-over page', () => {
  const show = { id: 'mexodus-x', previewsStartDate: '2026-01-01', venue: 'Daryl Roth Theatre' };
  const url = 'https://www.show-score.com/off-broadway-shows/mexodus-daryl-roth-theatre';
  assert.equal(slugNamesVenue(url, show.venue), true);
  const r = checkShowScoreProduction(['Jan 1, 2024', 'Feb 1, 2024', 'Mar 1, 2024'], show, url);
  assert.equal(r.ok, true);
  assert.equal(r.exempt, true);
  // Safe House's plain slug does not name Theatre Row.
  assert.equal(slugNamesVenue('https://www.show-score.com/off-broadway-shows/safe-house', 'Theatre Row'), false);
  assert.equal(exemptionFor(safeHouse2026, 'https://www.show-score.com/off-broadway-shows/safe-house'), null);
});

test('SAME_PRODUCTION list exempts reviewed continuing runs', () => {
  const show = { id: 'slave-play-2021', previewsStartDate: '2021-11-23', venue: 'August Wilson Theatre' };
  const r = checkShowScoreProduction(['Oct 6, 2019', 'Oct 7, 2019', 'Oct 8, 2019'], show, 'https://www.show-score.com/broadway-shows/slave-play');
  assert.equal(r.ok, true);
  assert.equal(r.exempt, true);
});

test('extractPageDates reads Show Score date formats from html', () => {
  const html = '<div>February 21st, 2025</div><span>Feb 24, 2025</span><p>Sept. 3, 2025</p><p>no date 2025</p>';
  assert.deepEqual(extractPageDates(html), ['February 21st, 2025', 'Feb 24, 2025', 'Sept. 3, 2025']);
  assert.deepEqual(extractPageDates(''), []);
});

test('checkPageProductionWindow works end to end on html', () => {
  const html = stAnns2025.map((d) => `<time>${d}</time>`).join('');
  assert.equal(checkPageProductionWindow(html, safeHouse2026, 'https://www.show-score.com/off-broadway-shows/safe-house').ok, false);
});

test('dates inside a declared prior run count as this production (return engagement)', () => {
  const show = { id: 'rheology-off-broadway-2026', previewsStartDate: '2026-03-01', priorRuns: [{ openingDate: '2025-04-15', closingDate: '2025-05-15', venue: 'Bushwick Starr' }] };
  const dates = ['Apr 16, 2025', 'Apr 20, 2025', 'May 1, 2025'];
  assert.equal(checkProductionWindow(dates, show).ok, true);
  // A run marked inheritReviews:false is a separate production: still rejected.
  const separate = { ...show, priorRuns: [{ ...show.priorRuns[0], inheritReviews: false }] };
  assert.equal(checkProductionWindow(dates, separate).ok, false);
});

// BRO-10153: real pages. Two dates on the page (its own run) are below MIN_DATES, so the run itself is read.
const glance = (theatre, opened, closed, extra = '') => `<dl><div><dt>Theatre</dt>
<dd>${theatre}</dd></div><div><dt>Opened</dt>
<dd>${opened}</dd></div><div><dt>Closed</dt>
<dd>${closed}</dd></div></dl>${extra}`;

test('a pre-2015 show rejects the page of a later run at another venue', () => {
  const annie = { id: 'annie-2012', status: 'closed', openingDate: '2012-11-08', closingDate: '2014-01-05', venue: 'Palace Theatre' };
  const kings = glance('Kings Theatre', 'December 15, 2015', 'December 20, 2015', 'December 18th, 2015 November 19th, 2014');
  const r = checkPageProductionWindow(kings, annie);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Kings Theatre/);
  // Its own page (same venue, or its own dates) passes, whatever the page is called.
  assert.equal(checkPageProductionWindow(glance('Palace Theatre', 'December 15, 2015', 'December 20, 2015'), annie).ok, true);
  assert.equal(checkPageProductionWindow(glance('Kings Theatre', 'November 8, 2012', 'January 5, 2014'), annie).ok, true);
});

test('the page run is not judged when the page carries reviews from our run, or the show closed after 2015', () => {
  const soulDoctor = { id: 'soul-doctor-2013', status: 'closed', openingDate: '2013-08-15', closingDate: '2013-10-13', venue: 'Circle in the Square Theatre' };
  assert.equal(checkPageProductionWindow(glance('Actors Temple Theater', 'January 5, 2015', 'January 25, 2015', 'August 16th, 2013'), soulDoctor).ok, true);
  const jerseyBoys = { id: 'jersey-boys-2005', status: 'closed', openingDate: '2005-11-06', closingDate: '2017-01-15', venue: 'August Wilson Theatre' };
  assert.equal(checkPageProductionWindow(glance('New World Stages / Stage 1', 'November 15, 2021', 'May 22, 2022'), jerseyBoys).ok, true);
  const batb = { id: 'beauty-and-the-beast-1994', status: 'closed', openingDate: '1994-04-18', closingDate: '2007-07-29', venue: 'Palace Theatre' };
  assert.equal(checkPageProductionWindow("<dt>Theatre</dt><dd>Palace Theatre</dd><dt>Closed</dt><dd>September 5, 1999</dd>", batb).ok, true);
});
