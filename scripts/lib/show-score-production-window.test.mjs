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

// BRO-10168 (reader feedback #1262, Suffs): real pages Show Score served at another production's address.
const PUTNAM_2005 = glance('Circle in the Square', 'May 2, 2005', 'January 20, 2008');

test('a show rejects the page of a production that closed years earlier at another venue', () => {
  const putnam = { id: 'the-25th-annual-putnam-county-spelling-bee-off-broadway-2025', category: 'off-broadway', status: 'closed', openingDate: '2025-11-17', closingDate: '2026-10-11', venue: 'New World Stages' };
  const r = checkPageProductionWindow(PUTNAM_2005, putnam);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Circle in the Square/);
  assert.equal(checkPageProductionWindow(glance('New World Stages', 'November 17, 2025', 'October 11, 2026'), putnam).ok, true, 'its own page');
  assert.equal(checkPageProductionWindow(glance('New World Stages', 'May 2, 2005', 'January 20, 2008'), putnam).ok, true, 'same venue is not judged');
  assert.equal(checkPageProductionWindow(PUTNAM_2005, { ...putnam, venue: 'Circle in the Square, New York, NY' }).ok, true, 'same venue, our row adds the city');
  assert.equal(checkPageProductionWindow(`${PUTNAM_2005}<p>November 20th, 2025</p>`, putnam).ok, true, 'a review from our run');
  assert.equal(checkPageProductionWindow(`${PUTNAM_2005}<aside>January 2, 2030</aside>`, putnam).ok, false, 'a date long after our run is not ours');
  assert.equal(checkPageProductionWindow(PUTNAM_2005, { ...putnam, priorRuns: [{ openingDate: '2005-05-02', closingDate: '2008-01-20' }] }).ok, true, 'declared earlier run');
  const hair = { id: 'hair-2011', category: 'broadway', status: 'closed', openingDate: '2011-07-13', closingDate: '2011-09-10', venue: 'St. James Theatre' };
  assert.equal(checkPageProductionWindow(glance('Al Hirschfeld Theatre', 'March 31, 2009', 'June 27, 2010'), hair).ok, true, 'a return engagement shares the page');
});

test('a London show rejects a New York page, however recent', () => {
  const canon = (u) => `<link rel="canonical" href="https://www.show-score.com/${u}">`;
  const london = { id: 'fences-off-west-end-2026', category: 'off-west-end', status: 'closed', openingDate: '2026-10-10', closingDate: '2026-10-31', venue: 'Lyric Hammersmith' };
  for (const u of ['broadway-shows/fences', 'off-broadway-shows/fences', 'off-off-broadway-shows/fences']) {
    assert.equal(checkPageProductionWindow(canon(u), london).ok, false, u);
  }
  assert.equal(checkPageProductionWindow(canon('uk/london/off-west-end-shows/fences'), london).ok, true);
  // A page named for our venue is exempt from the run checks, not from this one.
  assert.equal(checkPageProductionWindow(canon('broadway-shows/fences'), london, 'https://www.show-score.com/uk/london/west-end-shows/fences-lyric-hammersmith').ok, false);
  assert.equal(checkPageProductionWindow(canon('broadway-shows/fences'), { ...london, id: 'fences-2010', category: 'broadway' }).ok, true);
});

test("Suffs: Broadway refuses the 2022 Public Theater page served at /broadway-shows/suffs", () => {
  const page = glance('Public Theater / Newman Theater', 'April 12, 2022', 'May 29, 2022', 'April 17th, 2022 April 30th, 2022');
  const suffs = { id: 'suffs-2024', category: 'broadway', status: 'closed', previewsStartDate: '2024-03-26', openingDate: '2024-04-18', closingDate: '2025-01-05', venue: 'Music Box Theatre' };
  assert.equal(checkPageProductionWindow(page, suffs).ok, false);
  assert.equal(checkPageProductionWindow(page, { ...suffs, id: 'suffs-off-broadway-2022', category: 'off-broadway', previewsStartDate: '2022-03-13', openingDate: '2022-04-06', closingDate: '2022-05-29', venue: 'Public Theater/Newman Theater' }).ok, true);
});

// The eight shows of BRO-10185, with the facts their old and corrected pages stated on 2026-12-30.
const CORRECTED = [
  [{ id: 'the-25th-annual-putnam-county-spelling-bee-off-broadway-2025', category: 'off-broadway', status: 'closed', previewsStartDate: '2025-11-07', openingDate: '2025-11-17', closingDate: '2026-10-11', venue: 'New World Stages' },
    ['off-broadway-shows/the-25th-annual-putnam-county-spelling-bee', 'Circle in the Square', 'May 2, 2005', 'January 20, 2008'],
    ['off-broadway-shows/the-25th-annual-putnam-county-spelling-bee-new-world-stages', 'New World Stages', 'November 17, 2025', 'October 11, 2026']],
  [{ id: 'a-christmas-carol-off-broadway-2026', category: 'off-broadway', status: 'open', previewsStartDate: '2026-11-20', openingDate: '2026-12-03', closingDate: '2027-01-03', venue: 'Perelman Performing Arts Center (PAC NYC)' },
    ['off-broadway-shows/a-christmas-carol-a-new-musical', 'The Davenport Theatre / Mainstage', 'December 4, 2015', 'December 13, 2015'],
    ['off-broadway-shows/a-christmas-carol-pac-nyc', 'PAC NYC', 'December 3, 2026', '']],
  [{ id: 'the-last-ship-west-end-2026', category: 'west-end', status: 'closed', previewsStartDate: '2026-09-22', openingDate: '2026-09-23', closingDate: '2026-10-03', venue: 'Theatre Royal Drury Lane' },
    ['uk/london/west-end-shows/the-last-ship', 'Neil Simon Theatre', 'October 26, 2014', 'January 24, 2015'],
    ['uk/london/west-end-shows/the-last-ship-west-end', 'Theatre Royal Drury Lane', 'September 22, 2026', 'October 3, 2026']],
  [{ id: 'cabaret-2024', category: 'broadway', status: 'closed', previewsStartDate: '2024-04-01', openingDate: '2024-04-21', closingDate: '2025-09-21', venue: 'August Wilson Theatre' },
    null, ['broadway-shows/cabaret-at-the-kit-kat-club-broadway', 'August Wilson Theatre', 'April 21, 2024', 'September 21, 2025']],
  [{ id: 'suffs-off-broadway-2022', category: 'off-broadway', status: 'closed', previewsStartDate: '2022-03-13', openingDate: '2022-04-06', closingDate: '2022-05-29', venue: 'Public Theater/Newman Theater' },
    null, ['off-broadway-shows/suffs', 'Public Theater / Newman Theater', 'April 12, 2022', 'May 29, 2022']],
  [{ id: 'fences-off-west-end-2026', category: 'off-west-end', status: 'closed', previewsStartDate: '2026-10-06', openingDate: '2026-10-09', closingDate: '2026-10-31', venue: 'Lyric Hammersmith' },
    ['uk/london/west-end-shows/fences', 'James Earl Jones Theatre', 'April 26, 2010', 'July 11, 2010'], null],
  [{ id: 'jack-and-the-beanstalk-off-west-end-2026', category: 'off-west-end', status: 'open', previewsStartDate: '2026-11-21', openingDate: '2026-12-03', closingDate: '2027-01-10', venue: 'Hackney Empire' },
    ['uk/london/west-end-shows/jack-and-the-beanstalk-west-end', 'London Palladium', 'December 10, 2022', 'January 15, 2023'], null],
  [{ id: 'the-rise-and-fall-of-little-voice-west-end-2026', category: 'west-end', status: 'open', previewsStartDate: '2026-12-02', openingDate: '2026-12-10', closingDate: '2027-01-23', venue: 'Dorfman Theatre' },
    ['uk/london/west-end-shows/the-rise-and-fall-of-little-voice-london', 'Richmond Theatre', 'June 27, 2022', 'July 2, 2022'], null],
];

test('each corrected show refuses its old page for good and accepts its new one (BRO-10185)', () => {
  const { isProductionMismatch, recordProductionMismatch } = require('./show-score-url-map.js');
  for (const [show, old, right] of CORRECTED) {
    const url = ([path]) => `https://www.show-score.com/${path}`;
    const judge = (p) => checkPageProductionWindow(glance(...p.slice(1)), show, url(p)).ok;
    if (right) assert.equal(judge(right), true, `${show.id}: own page`);
    if (!old) continue;
    assert.equal(judge(old), false, `${show.id}: other production's page`);
    // Recorded, the old address cannot be mapped back; the corrected one can. The live map is audited daily (audit-show-score-urls.js).
    const urlData = { shows: {} };
    recordProductionMismatch(urlData, show.id, url(old));
    assert.equal(isProductionMismatch(urlData, show.id, url(old)), true, show.id);
    if (right) assert.equal(isProductionMismatch(urlData, show.id, url(right)), false, `${show.id}: corrected page stays usable`);
  }
});
