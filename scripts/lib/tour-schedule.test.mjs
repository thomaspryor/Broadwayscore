import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseDateRange, parseTourSchedule, segmentTourRows, decideTourDates, statedClosedRanges, scheduleSlugs, duplicateScheduleOf, wikiNamesOtherLaunch, CLOSED_AFTER_QUIET_DAYS } = require('./tour-schedule.js');

const iso = d => d.toISOString().slice(0, 10);
const row = (city, venue, dates) => `<tr><td>${city}</td><td>${venue}</td><td>${dates}</td><td>2024-2025</td></tr>`;
const page = (rows, notes = '') => `<html><body><p>${notes}</p><table><tr><th>Location</th><th>Venue</th><th>Dates</th><th>Season</th></tr>${rows.join('')}</table></body></html>`;
const NOW = new Date('2026-09-28T00:00:00Z');

test('parseDateRange handles the formats on the site', () => {
  const r = (s) => { const x = parseDateRange(s); return x && [iso(x.start), iso(x.end)]; };
  assert.deepEqual(r('December 1, 2022'), ['2022-12-01', '2022-12-01']);
  assert.deepEqual(r('June 22-24, 2027'), ['2027-06-22', '2027-06-24']);
  assert.deepEqual(r('October 29–November 3, 2024'), ['2024-10-29', '2024-11-03']);
  assert.deepEqual(r('December 30, 2025&#8211;January 4, 2026'), ['2025-12-30', '2026-01-04']);
  assert.deepEqual(r('December 30&#x2013;January 4, 2026'), ['2025-12-30', '2026-01-04']);
  assert.equal(r('TBA'), null);
  // Split runs in one month (Spamalot, BRO-5066).
  assert.deepEqual(r('January 20-24 & 26-27, 2026 ℹ'), ['2026-01-20', '2026-01-27']);
  assert.deepEqual(r('May 3 & 5, 2027'), ['2027-05-03', '2027-05-05']);
});

test('rescheduled rows are skipped; New York runs split tours', () => {
  const html = page([
    row('Minneapolis, MN', 'Orpheum', 'September 13-18, 2022&nbsp;♦'),
    row('Paducah, KY', 'Carson Center', 'December 1, 2022'),
    row('Chicago, IL', 'Nederlander', 'December 6-18, 2022'),
    row('Charlotte, NC', 'Belk', 'September 9-14, 2025'),
    row('New York, NY', 'Palace Theatre', 'October 8, 2025–January 3, 2026'),
    row('Fresno, CA', 'Saroyan', 'February 13, 2026'),
    row('Sacramento, CA', 'Memorial', 'February 17-22, 2026'),
  ]);
  const rows = parseTourSchedule(html);
  assert.equal(rows.length, 6, 'the ♦ row is dropped');
  // Chicago to Charlotte is a long gap in this toy page, so it's its own segment; the point is NY never joins one.
  const segs = segmentTourRows(rows);
  assert.ok(segs.every(s => s.rows.every(r => !/New York/.test(r.city))));
  assert.equal(iso(segs[segs.length - 1].start), '2026-02-13');
});

test('footnote marks are stripped from city names (BRO-4601)', () => {
  const html = page([
    row('Chicago, IL ❖', 'CIBC Theatre', 'January 19-February 7, 2027'),
    row('Dallas, TX †', 'Music Hall', 'February 9-21, 2027'),
    row('Pueblo, CO *', 'Memorial Hall', 'February 24, 2027'),
    row('Montréal, QC §', 'Place des Arts', 'March 2-7, 2027'),
  ]);
  assert.deepEqual(parseTourSchedule(html).map(r => r.city), ['Chicago, IL', 'Dallas, TX', 'Pueblo, CO', 'Montréal, QC']);
});

test('launch needs Wikipedia; close needs a positive signal', () => {
  const html = page([
    row('Baltimore, MD', 'Hippodrome', 'December 7-14, 2024'),
    row('Washington, DC', 'Kennedy Center', 'December 17, 2024–January 5, 2025'),
    row('Fort Lauderdale, FL', 'Broward Center', 'January 21-26, 2025'),
  ]);
  const tour = { id: 'x-tour-2024', title: 'X', openingDate: null, closingDate: null };
  assert.deepEqual(decideTourDates(tour, html, '', NOW).write, {}, 'no Wikipedia, no stated range: write nothing');
  assert.deepEqual(decideTourDates(tour, html, 'The tour began on December 7, 2024 in Baltimore', NOW).write, { openingDate: '2024-12-07' });
  assert.deepEqual(
    decideTourDates(tour, html, 'The tour began on December 7, 2024 and closed on January 26, 2025', NOW).write,
    { openingDate: '2024-12-07', closingDate: '2025-01-26' },
  );
  const stated = html.replace('<p></p>', '<ul><li><span>North American Tour</span> (2024–2025)</li></ul>');
  assert.equal(decideTourDates({ ...tour, openingDate: '2024-12-07' }, stated, '', NOW).write.closingDate, '2025-01-26');
});

// BRO-4601: Tours To You keeps only recent rows, so its first listed
// engagement is a launch only for a tour launching now, and only when the
// caller opts in (create-tour-entries; never the daily date job).
test('a fresh launch takes the first engagement only when opted in and near today', () => {
  const fresh = page([
    row('Providence, RI', 'PPAC', 'September 20-27, 2026'),
    row('Boston, MA', 'Citizens Bank Opera House', 'September 29-October 11, 2026'),
    row('Hartford, CT', 'The Bushnell', 'October 13-18, 2026'),
  ]);
  const tour = { id: null, title: 'X', openingDate: null, closingDate: null };
  const on = decideTourDates(tour, fresh, '', NOW, { segmentStart: '2026-09-20', freshLaunchDays: 60 });
  assert.deepEqual(on.write, { openingDate: '2026-09-20' });
  assert.equal(on.launchSource, 'tourstoyou-fresh');
  assert.deepEqual(decideTourDates(tour, fresh, '', NOW, { segmentStart: '2026-09-20' }).write, {}, 'off unless opted in');
  const old = page([
    row('Chicago, IL', 'Cadillac Palace', 'October 27-November 21, 2021'),
    row('Detroit, MI', 'Fisher Theatre', 'November 24-December 19, 2021'),
    row('Cleveland, OH', 'Connor Palace', 'January 5-30, 2022'),
  ]);
  const ancient = decideTourDates({ ...tour, id: 'x-tour-2021', openingDate: '2021-10-27' }, old, '', new Date('2022-01-10T00:00:00Z'), { freshLaunchDays: 60 });
  assert.notEqual(ancient.launchSource, 'tourstoyou-fresh', 'stored launch is kept');
  const stale = decideTourDates(tour, old, '', NOW, { segmentStart: '2021-10-27', freshLaunchDays: 60 });
  assert.deepEqual(stale.write, {}, 'a segment that started years ago is never taken as the launch');
  const elsewhere = 'The North American tour began at the Buell Theatre in Denver in May 2026. It later played Providence.';
  assert.deepEqual(decideTourDates(tour, fresh, elsewhere, NOW, { segmentStart: '2026-09-20', freshLaunchDays: 60 }).write, {}, 'Wikipedia names another launch city: the page lost the opener');
  const same = 'The North American tour began in Providence in September 2026.';
  assert.equal(decideTourDates(tour, fresh, same, NOW, { segmentStart: '2026-09-20', freshLaunchDays: 60 }).write.openingDate, '2026-09-20');
  const two = page([row('Providence, RI', 'PPAC', 'September 20-27, 2026'), row('Boston, MA', 'Opera House', 'September 29-October 11, 2026')]);
  assert.deepEqual(decideTourDates(tour, two, '', NOW, { segmentStart: '2026-09-20', freshLaunchDays: 60 }).write, {}, 'needs at least 3 engagements');
});

test('silence never closes: an empty or unparseable page is a problem, not a closing', () => {
  const d = decideTourDates({ id: 'x-tour-2024', openingDate: '2024-12-07' }, '<html>new layout</html>', '', NOW);
  assert.deepEqual(d.write, {});
  assert.match(d.problem, /zero engagements/);
});

test('an open range is not a closing; a closed North American one is; UK and body text never count', () => {
  assert.deepEqual(statedClosedRanges('<p>North American Tour 2022–</p>'), []);
  assert.deepEqual(statedClosedRanges('<ul><li><span>First North American Tour</span> (2024–2026)<ul><li>Union</li></ul></li></ul>'), [{ from: 2024, to: 2026 }]);
  assert.deepEqual(statedClosedRanges('=== North American tour (2024–2026) ==='), [{ from: 2024, to: 2026 }]);
  assert.deepEqual(statedClosedRanges('<p>UK tour (2024–2026)</p>'), []);
  assert.deepEqual(statedClosedRanges('The national tour ran 2024–2026 in body text.'), [], 'wiki body text is not a heading');
});

test('a mid-tour date named on Wikipedia is not taken as the launch', () => {
  const html = page([
    row('Providence, RI', 'PPAC', 'October 20-27, 2024'),
    row('Richmond, VA', 'Altria', 'October 29–November 3, 2024'),
    row('Atlanta, GA', 'Fox', 'December 10-15, 2024'),
    row('Denver, CO', 'Buell', 'March 4-9, 2025'),
  ]);
  const d = decideTourDates({ id: 'x-tour-2024', openingDate: null, closingDate: null }, html, 'played the Buell on March 4, 2025', NOW);
  assert.equal(d.write.openingDate, undefined);
});

test('schedule slugs', () => {
  assert.deepEqual(scheduleSlugs({ title: "MJ" }), ['mj', 'mj-the-musical']);
  assert.deepEqual(scheduleSlugs({ title: 'Some Like It Hot', tourScheduleSlug: 'some-like-it-hot-tour' }), ['some-like-it-hot-tour']);
});

test('a stated closed range in a Wikipedia heading closes a finished tour', () => {
  const html = page([
    row('Cleveland, OH', 'Playhouse Square', 'June 6-23, 2024'),
    row('Chicago, IL', 'Cadillac Palace', 'June 25–July 14, 2024'),
    row('Dallas, TX', 'Winspear', 'December 3-15, 2024'),
    row('Houston, TX', 'Hobby Center', 'June 3-15, 2025'),
    row('Miami, FL', 'Arsht', 'October 7-19, 2025'),
    row('Tampa, FL', 'Straz', 'January 6-18, 2026'),
    row('Denver, CO', 'Buell', 'July 8-19, 2026'),
  ]);
  const wiki = '=== North American tour (2024–2026) ===\nIt opened at Playhouse Square on June 6, 2024.';
  const d = decideTourDates({ id: 'x-tour-2024', openingDate: null, closingDate: null }, html, wiki, NOW);
  assert.deepEqual(d.write, { openingDate: '2024-06-06', closingDate: '2026-07-19' });
});

test('a summer layoff is not a closing; a New York run between tours is', () => {
  const html = page([
    row('Denver, CO', 'Buell', 'November 2-19, 2021'),
    row('Seattle, WA', 'Paramount', 'May 20–June 1, 2022'),
    row('Boston, MA', 'Citizens', 'October 3-16, 2022'),
  ]);
  const d = decideTourDates({ id: 'h-tour-2021', openingDate: '2021-11-02', closingDate: null }, html, '', NOW);
  assert.equal(d.write.closingDate, undefined, 'June to October gap stays one tour, and nothing confirms a close');
});

test('a new tour is matched only near when its roundup was seen', () => {
  const html = page([
    row('Fresno, CA', 'Saroyan', 'February 13, 2026'),
    row('Sacramento, CA', 'Memorial', 'February 17-22, 2026'),
  ]);
  const wiki = 'The second tour began on February 13, 2026 in Fresno';
  assert.equal(decideTourDates({ id: null }, html, wiki, NOW, { seenAt: '2026-02-20' }).write.openingDate, '2026-02-13');
  assert.match(decideTourDates({ id: null }, html, wiki, NOW, { seenAt: '2026-09-20' }).problem, /no schedule segment/);
  assert.match(decideTourDates({ id: null }, html, wiki, NOW).problem, /no schedule segment/, 'no seenAt, no guess');
});

test('a BWW launch roundup dated near the first stop confirms the launch when Wikipedia is silent (BRO-4563)', () => {
  // Operation Mincemeat: Tours To You from 2026-09-20, BWW roundup 2026-09-30, Wikipedia silent.
  const html = page([
    row('Durham, NC', 'DPAC', 'September 20-27, 2026'),
    row('Washington, DC', 'National Theatre', 'September 29–October 11, 2026'),
    row('Boston, MA', 'Emerson Colonial', 'October 13-25, 2026'),
  ]);
  const blank = { id: null, title: 'Operation Mincemeat', openingDate: null, closingDate: null };
  // Found running on Tours To You (segmentStart), roundup carried on the row.
  const found = decideTourDates(blank, html, '', NOW, { segmentStart: '2026-09-20', roundupDate: '2026-09-30' });
  assert.deepEqual(found.write, { openingDate: '2026-09-20' });
  assert.equal(found.launchSource, 'bww-roundup');
  assert.ok(found.notes.some(n => /confirmed by the BroadwayWorld roundup dated 2026-09-30/.test(n)), found.notes.join(' | '));
  // A roundup row (seenAt = when the landing job saw it, days later).
  const seen = decideTourDates(blank, html, '', NOW, { seenAt: '2026-10-04T00:00:00Z', roundupDate: '2026-09-30' });
  assert.equal(seen.write.openingDate, '2026-09-20');
  assert.equal(seen.launchSource, 'bww-roundup');
  // No roundup date: unchanged, Wikipedia is still required.
  assert.deepEqual(decideTourDates(blank, html, '', NOW, { segmentStart: '2026-09-20' }).write, {});
  assert.equal(decideTourDates(blank, html, '', NOW, { segmentStart: '2026-09-20' }).launchSource, null);
  // A roundup far from the first stop is about something else.
  assert.deepEqual(decideTourDates(blank, html, '', NOW, { segmentStart: '2026-09-20', roundupDate: '2026-12-15' }).write, {});
  assert.deepEqual(decideTourDates(blank, html, '', NOW, { segmentStart: '2026-09-20', roundupDate: '2026-09-01' }).write, {});
  assert.match(decideTourDates(blank, html, '', NOW, { seenAt: '2026-10-04', roundupDate: '2026-12-15' }).problem, /no schedule segment/);
  // Wikipedia naming the launch still wins and is reported as such.
  const wiki = decideTourDates(blank, html, 'The North American tour began on September 20, 2026 in Durham', NOW, { segmentStart: '2026-09-20', roundupDate: '2026-09-30' });
  assert.equal(wiki.write.openingDate, '2026-09-20');
  assert.equal(wiki.launchSource, 'wikipedia');
});

test('a stray mention of the last stop date does not close a tour', () => {
  const html = page([
    row('Baltimore, MD', 'Hippodrome', 'December 7-14, 2024'),
    row('Washington, DC', 'Kennedy Center', 'December 17, 2024–January 5, 2025'),
    row('Fort Lauderdale, FL', 'Broward Center', 'January 21-26, 2025'),
  ]);
  const wiki = 'The tour began on December 7, 2024.\n\n' + 'x'.repeat(800) + ' The composer turned 50 on January 26, 2025.';
  assert.equal(decideTourDates({ id: 'x-tour-2024', openingDate: '2024-12-07', closingDate: null }, html, wiki, NOW).write.closingDate, undefined);
});

test('an ended tour closes when Wikipedia says it ends in the last stop\'s month (BRO-4325, Suffs)', () => {
  const { wikiNamesClosingMonth } = require('./tour-schedule.js');
  const html = page([
    row('Yakima, WA', 'Capitol Theatre', 'September 8-14, 2025'),
    row('Seattle, WA', 'Paramount', 'September 16-28, 2025'),
    row('Denver, CO', 'Buell', 'January 6-18, 2026'),
    row('Houston, TX', 'Hobby Center', 'April 14-26, 2026'),
    row('Fort Worth, TX', 'Bass Hall', 'July 28-August 9, 2026'),
  ]);
  const wiki = 'The production closed in January 2025, and a North American tour began in September 2025 at the Capitol Theatre in Yakima and is scheduled to end in August 2026.';
  const d = decideTourDates({ id: 'suffs-tour-2025', title: 'Suffs', openingDate: null, closingDate: null }, html, wiki, NOW);
  assert.deepEqual(d.write, { openingDate: '2025-09-08', closingDate: '2026-08-09' });
  // A different month, a UK tour, or a tour still running never closes it.
  assert.equal(wikiNamesClosingMonth('The North American tour is scheduled to end in July 2026.', new Date('2026-08-09T00:00:00Z')), false);
  assert.equal(wikiNamesClosingMonth('The UK tour will end in August 2026.', new Date('2026-08-09T00:00:00Z')), false);
  const running = decideTourDates({ id: 'suffs-tour-2025', title: 'Suffs', openingDate: null, closingDate: null }, html, wiki, new Date('2026-08-01T00:00:00Z'));
  assert.equal(running.write.closingDate, undefined);
});

// BRO-4601: the Come From Away page carried Operation Mincemeat's 2026 table.
test('duplicateScheduleOf finds another tour sharing three engagements', () => {
  const mincemeat = { stops: [
    { city: 'Providence, RI', venue: 'PPAC', start: '2026-09-20' },
    { city: 'Chicago, IL', venue: 'CIBC Theatre', start: '2026-09-29' },
    { city: 'Boston, MA', venue: 'Emerson Colonial Theatre', start: '2026-10-13' },
  ] };
  const rows = parseTourSchedule(page([
    row('Providence, RI', 'PPAC', 'September 20-26, 2026'),
    row('Chicago, IL', 'CIBC Theatre', 'September 29–October 11, 2026'),
    row('Boston, MA', 'Emerson Colonial Theatre', 'October 13-25, 2026'),
  ]));
  assert.equal(duplicateScheduleOf(rows, { 'operation-mincemeat-tour-2026': mincemeat }), 'operation-mincemeat-tour-2026');
  assert.equal(duplicateScheduleOf(rows, { 'operation-mincemeat-tour-2026': mincemeat }, { exceptId: 'operation-mincemeat-tour-2026' }), null, 'a tour never duplicates itself');
  assert.equal(duplicateScheduleOf(rows.slice(0, 2), { m: mincemeat }), null, 'two shared stops can be chance');
  assert.equal(duplicateScheduleOf(mincemeat.stops, { m: { stops: mincemeat.stops.map(s => ({ ...s, city: 'Elsewhere' })) } }), null, 'same venue name in another city is not shared');
});

test('a tour booked ahead: its first listed engagement is the launch, only when asked', () => {
  const html = page([
    row('Cerritos, CA', 'Cerritos Center', 'January 19-24, 2027'),
    row('Phoenix, AZ', 'Orpheum', 'January 26-31, 2027'),
    row('Denver, CO', 'Buell', 'February 2-14, 2027'),
  ]);
  const tour = { id: null, title: 'Legally Blonde', openingDate: null, closingDate: null };
  const asked = decideTourDates(tour, html, '', NOW, { segmentStart: '2027-01-19', freshLaunchDays: 30, upcomingDays: 270 });
  assert.equal(asked.write.openingDate, '2027-01-19');
  assert.equal(asked.launchSource, 'tourstoyou-upcoming');
  assert.equal(decideTourDates(tour, html, '', NOW, { segmentStart: '2027-01-19', freshLaunchDays: 30 }).write.openingDate, undefined, 'not without upcomingDays');
  assert.equal(decideTourDates(tour, html, '', NOW, { segmentStart: '2027-01-19', upcomingDays: 30 }).write.openingDate, undefined, 'not beyond upcomingDays');
  // Wikipedia naming another launch city means the page lacks the opener.
  const other = decideTourDates(tour, html, 'The national tour will launch in Chicago in December 2026.', NOW, { segmentStart: '2027-01-19', upcomingDays: 270 });
  assert.equal(other.write.openingDate, undefined);
});

test('wikiNamesOtherLaunch: another city this season contradicts; old tours, a clipped sentence or a matching month with no place do not', () => {
  const R = (city, d) => ({ city, start: new Date(`${d}T00:00:00Z`) });
  // Harry Potter: the page starts at Seattle, the tour began in Denver.
  assert.equal(wikiNamesOtherLaunch('The North American tour began in Denver in May 2026.', R('Seattle, WA', '2026-08-22')), true);
  assert.equal(wikiNamesOtherLaunch('The North American tour began in Denver in May 2026.', R('Seattle, WA', '2026-05-20')), true, 'same month, other city');
  assert.equal(wikiNamesOtherLaunch('The North American tour began at the Buell Theatre in Denver.', R('Seattle, WA', '2026-08-22')), true, 'no year still counts');
  assert.equal(wikiNamesOtherLaunch('The national tour will launch in Chicago in January 2027.', R('Cerritos, CA', '2027-01-19')), true);
  // Legally Blonde's 2008 tour, an infobox field, a clipped window edge, Shucked's placeless month.
  assert.equal(wikiNamesOtherLaunch('The first national tour started in San Francisco on September 23, 2008.', R('Cerritos, CA', '2027-01-19')), false);
  assert.equal(wikiNamesOtherLaunch('| premiere_location = [[Golden Gate Theatre]], [[San Francisco]] tour launched', R('Cerritos, CA', '2027-01-19')), false);
  assert.equal(wikiNamesOtherLaunch('The first non-Equity tour launched in Jackson, Mississippi, on September', R('Cerritos, CA', '2027-01-19')), false);
  assert.equal(wikiNamesOtherLaunch('In August 2026, it was announced a non-equity 2nd National tour would begin in January, 2027.', R('Fort Wayne, IN', '2027-01-12')), false);
  assert.equal(wikiNamesOtherLaunch('The tour launched in Cerritos in January 2027.', R('Cerritos, CA', '2027-01-19')), false, 'names this city');
});

// BRO-4878: a retired tour's saved schedule must be dropped, not left as an orphan.
test('pruneOrphanSchedules drops schedules for ids not in shows', async () => {
  const { createRequire } = await import('node:module');
  const { pruneOrphanSchedules } = createRequire(import.meta.url)('./tour-schedule.js');
  const tours = { 'live-tour': { stops: [1] }, 'liberation-tour-2026': { stops: [1] } };
  const dropped = pruneOrphanSchedules(tours, [{ id: 'live-tour', category: 'tour' }]);
  assert.deepEqual(dropped, ['liberation-tour-2026']);
  assert.deepEqual(Object.keys(tours), ['live-tour']);
});

test('pruneOrphanSchedules keeps everything when shows has no tours', async () => {
  const { createRequire } = await import('node:module');
  const { pruneOrphanSchedules } = createRequire(import.meta.url)('./tour-schedule.js');
  const tours = { a: { stops: [1] } };
  assert.deepEqual(pruneOrphanSchedules(tours, []), []);
  assert.deepEqual(Object.keys(tours), ['a']);
});

// BRO-5066: Hadestown's page struck Bartlesville (<del> in every cell) and
// listed Whitewater for the same night; Duluth carried a new legend mark (🜂).
test('struck rows are cancelled, new legend marks are stripped, and the same-night replacement is kept', () => {
  const { singleCompanyPath } = require('./tour-schedule.js');
  const del = s => `<del datetime="2026-09-09T16:02:15+00:00">${s}</del>`;
  const html = page([
    `<tr><td>${del('Bartlesville, OK')}</td><td>${del('<a href="x">Bartlesville Community Center</a>')}</td><td>${del('October 13, 2026')}</td><td></td></tr>`,
    row('Whitewater, WI', '<a href="y">Young Auditorium</a>', 'October 13, 2026'),
    row('Appleton, WI', 'Fox Cities PAC', 'October 16-17, 2026'),
    row('Duluth, MN', 'DECC', 'October 19, 2026 🜂'),
    `<tr><td>${del(del('Schenectady, NY'))}</td><td>${del('Proctors')}</td><td>${del(del('March 3-8, 2026'))}</td><td></td></tr>`,
    row('Pittsburgh, PA', '<span style="text-decoration: underline">Benedum Center</span>', 'October 27&#8211;November 1, 2026'),
  ]);
  const rows = parseTourSchedule(html);
  assert.deepEqual(rows.map(r => `${r.city}|${r.venue}|${iso(r.start)}`), [
    'Whitewater, WI|Young Auditorium|2026-10-13',
    'Appleton, WI|Fox Cities PAC|2026-10-16',
    'Duluth, MN|DECC|2026-10-19',
    'Pittsburgh, PA|Benedum Center|2026-10-27',
  ]);
  assert.deepEqual(rows.unparsedDates, []);
  // A strike set on the date cell itself also cancels the row.
  assert.equal(parseTourSchedule(page(['<tr><td>Erie, PA</td><td>Warner</td><td style="text-decoration: line-through">May 5, 2027</td><td></td></tr>'])).length, 0);
  // A partly edited cell keeps only its new text.
  const edited = parseTourSchedule(page([row('Tulsa, OK', `${del('Old Hall')} Tulsa PAC`, `${del('May 1, 2027')} May 2, 2027`)]));
  assert.deepEqual(edited.map(r => `${r.venue}|${iso(r.start)}`), ['Tulsa PAC|2027-05-02']);
  // A dated cell nobody can read is reported, not silently lost.
  assert.deepEqual(parseTourSchedule(page([row('Akron, OH', 'Civic', 'October 3rd-ish, 2026')])).unparsedDates, ['October 3rd-ish, 2026']);

  // Even if a page lists two cities the same night unstruck, one company plays one.
  const d = s => new Date(`${s}T00:00:00Z`);
  const r = (city, a, b = a) => ({ city, venue: 'V', start: d(a), end: d(b) });
  const { kept, dropped } = singleCompanyPath([r('A, OK', '2026-10-13'), r('B, WI', '2026-10-13'), r('C, WI', '2026-10-16', '2026-10-17')]);
  assert.deepEqual(kept.map(x => x.city), ['A, OK', 'C, WI']);
  assert.deepEqual(dropped.map(x => x.city), ['B, WI']);
  // Back-to-back in the same city (a split listing) is not an overlap.
  assert.equal(singleCompanyPath([r('A, OK', '2026-10-13'), r('A, OK', '2026-10-13', '2026-10-14')]).kept.length, 2);
});

test('BRO-5066 review: nested strikes, emoji selectors, month words, warning scope', () => {
  const { dropStruck, unparsedForTour } = require('./tour-schedule.js');
  // Text between two nested closers is struck too.
  assert.equal(dropStruck('<del><del>a</del> STRUCK-B</del> keep'), ' keep');
  assert.equal(dropStruck('<span style="text-decoration:line-through">a <span>b</span> STRUCK-C</span> keep'), ' keep');
  // Look-alike tags are not strikes; an unclosed strike is left in place.
  assert.equal(dropStruck('<s-x>k</s-x> <strong>k2</strong> <sup>1</sup>'), '<s-x>k</s-x> <strong>k2</strong> <sup>1</sup>');
  assert.equal(dropStruck('x <del>May 1, 2027'), 'x <del>May 1, 2027');
  const iso = r => r && [r.start.toISOString().slice(0, 10), r.end.toISOString().slice(0, 10)];
  assert.deepEqual(iso(parseDateRange('May 5-10, 2027 ℹ️')), ['2027-05-05', '2027-05-10']);
  assert.deepEqual(iso(parseDateRange('May 5-10, 2027 ⚠️')), ['2027-05-05', '2027-05-10']);
  const row = c => `<table><tr><td>X, NY</td><td>V</td><td>${c}</td></tr></table>`;
  assert.deepEqual(parseTourSchedule(row('Marquis Theatre 2027')).unparsedDates, []);
  assert.deepEqual(parseTourSchedule(row('Sept 2026 (TBC)')).unparsedDates, ['Sept 2026 (TBC)']);
  // Each warning once, and none from seasons before the tour's launch.
  assert.deepEqual(unparsedForTour(['March 11-12, 2020 x', 'Dec 2027 y', 'Dec 2027 y', 'TBA'], { openingDate: '2024-09-01' }), ['Dec 2027 y', 'TBA']);
  assert.deepEqual(unparsedForTour(['a 2020', 'a 2020'], {}), ['a 2020']);
});

test('trimStopsAfterClose drops stops after a closed tour closingDate (BRO-8575)', () => {
  const { trimStopsAfterClose } = require('./tour-schedule.js');
  const stop = (city, start) => ({ city, venue: 'v', start, end: start });
  const tours = { a: { stops: [stop('X', '2026-11-11'), stop('KC', '2027-09-28')] }, b: { stops: [stop('Y', '2027-01-01')] }, c: { stops: [stop('Z', '2027-01-01')] } };
  const shows = [
    { id: 'a', category: 'tour', status: 'closed', closingDate: '2026-11-15' },
    { id: 'b', category: 'tour', status: 'closed', closingDate: '2026-11-15' }, // would empty: kept
    { id: 'c', category: 'tour', status: 'open' },
  ];
  const dropped = trimStopsAfterClose(tours, shows);
  assert.deepEqual(dropped.map(d => d.city), ['KC']);
  assert.equal(tours.a.stops.length, 1);
  assert.equal(tours.b.stops.length, 1);
  assert.equal(tours.c.stops.length, 1);
});

// BRO-7118: an open tour whose fetch failed keeps its saved stops, so the trim
// covers it too; a stop running across the closing stays, as the sign of a
// tour closed by mistake (tour-closure-guards.js).
test('no saved stop starts after a closing date, whatever the status, and a mistaken closing stays visible', () => {
  const { trimStopsAfterClose } = require('./tour-schedule.js');
  const { checkTourData } = require('./tour-page-audit.js');
  for (const status of ['closed', 'open']) {
    const show = { id: 't', title: 'T', category: 'tour', status, closingDate: '2026-11-15', openingDate: '2026-11-03' };
    const tours = { t: { stops: [
      { city: 'Boston, MA', venue: 'V', start: '2026-11-10', end: '2026-11-22' },
      { city: 'Kansas City, MO', venue: 'V', start: '2027-09-28', end: '2027-10-03' },
    ] } };
    const codes = today => checkTourData({ show, parent: null, schedule: tours.t, today }).map(f => f.code).filter(c => /^(stops-after-closing|closed-tour-has-future-stops)$/.test(c));
    assert.ok(codes('2026-11-16').includes('stops-after-closing'), `${status}: untrimmed`);
    assert.deepEqual(trimStopsAfterClose(tours, [show]).map(d => d.city), ['Kansas City, MO'], status);
    assert.deepEqual(codes('2026-11-23'), [], `${status}: nothing left once Boston ends`);
    assert.deepEqual(codes('2026-11-16'), status === 'closed' ? ['closed-tour-has-future-stops'] : [], `${status}: closed in the middle of a published run`);
  }
});

// BRO-10359: Hallmark(ish) played its last stop on 2026-12-30 and has no Wikipedia page, so nothing could ever say it closed.
test('a tracked tour closes on its last stop once its page has listed nothing after it for a month', () => {
  const stops = [
    row('Omaha, NE', 'Holland Center', 'December 16, 2026'),
    row('Kansas City, MO', 'Folly Theater', 'December 17, 2026'),
    row('Milwaukee, WI', 'Pabst', 'December 29-30, 2026'),
  ];
  const tour = { id: 'h-tour-2026', title: 'H', openingDate: '2026-12-16', closingDate: null };
  const closing = (html, date, opts = { closeWhenNothingBooked: true }) => decideTourDates(tour, html, '', new Date(`${date}T00:00:00Z`), opts).write.closingDate;
  const after = (days) => iso(new Date(Date.parse('2026-12-30') + days * 86400000));
  assert.equal(closing(page(stops), after(CLOSED_AFTER_QUIET_DAYS)), '2026-12-30');
  assert.equal(decideTourDates(tour, page(stops), '', new Date('2027-03-01'), { closeWhenNothingBooked: true }).closedBy, 'nothing-listed');
  assert.equal(closing(page(stops), after(CLOSED_AFTER_QUIET_DAYS - 1)), undefined, 'new dates may still be posted');
  assert.equal(closing(page([...stops, row('Boise, ID', 'Morrison', 'November 20, 2027')]), after(60)), undefined, 'one later stop keeps it open');
  assert.equal(closing(page(stops), after(60), {}), undefined, 'only for tours we already track');
  assert.equal(closing(page([...stops, row('Reno, NV', 'Pioneer', 'Sprig 3 thru Sept 9ish 2027')]), after(60)), undefined, 'a date we could not read may be a later stop');
});
