// BRO-10189: a diary visit opens the page of the production it was, and never another town's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildPageMap, sameBuilding } = require('./diary-page-map.js');
const { planRefiles } = require('./diary-refile.js');
const { popularUsRunsWithoutPage } = require('./popular-us-coverage.js');

const page = (id, title, venue, category, openingDate, closingDate, extra = {}) =>
  ({ id, title, venue, category, openingDate, closingDate, status: closingDate ? 'closed' : 'open', ...extra });
const row = (id, title, venue, city, category, openingDate, audienceRatingsCount = 1) =>
  ({ id, title, venue, city, category, openingDate, audienceRatingsCount });

const shows = [
  page('piano-ob-2026', 'Hershey Felder: The Piano and Me', '59E59 Theaters', 'off-broadway', '2026-07-10', '2026-08-23'),
  page('moulin-tour', 'Moulin Rouge! The Musical', 'North American Tour', 'tour', '2022-03-19', '2026-08-02'),
  page('clue-tour', 'Clue', 'North American Tour', 'tour', '2025-10-21', null),
  page('six-2021', 'Six', 'Lena Horne Theatre', 'broadway', '2021-10-03', null, { previewsStartDate: '2021-09-17' }),
  page('hamilton-2015', 'Hamilton', 'Richard Rodgers Theatre', 'broadway', '2015-08-06', null),
  page('hamilton-we', 'Hamilton', 'Victoria Palace Theatre', 'west-end', '2017-12-21', null),
  page('juliet-2022', '& Juliet', 'Stephen Sondheim Theatre', 'broadway', '2022-11-17', null),
  page('les-mis-tour', 'Les Misérables', 'North American Tour', 'tour', '2022-10-07', '2026-06-28'),
  page('sunset-2024', 'Sunset Boulevard', 'St. James Theatre', 'broadway', '2024-10-20', '2025-07-20'),
  page('working-girl', 'Working Girl', 'La Jolla Playhouse (Mandell Weiss Theatre), La Jolla, CA', 'regional', '2025-11-09', '2025-12-14', { previewsStartDate: '2025-10-28' }),
  page('avenue-q', 'Avenue Q', 'Shaftesbury Theatre', 'west-end', '2026-03-20', '2026-08-29'),
  page('macbeth-other-town', 'Macbeth', 'Goodman Theatre, Chicago, IL', 'regional', '2026-01-10', '2026-02-20'),
];
const tours = {
  'moulin-tour': { stops: [{ city: 'Minneapolis, MN', venue: 'Orpheum Theatre', start: '2022-05-18', end: '2022-06-05' }, { city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2022-09-07', end: '2022-11-06' }] },
  'clue-tour': { stops: [{ city: 'Washington, DC', venue: 'National Theatre', start: '2026-01-27', end: '2026-02-15' }] },
  'les-mis-tour': { stops: [{ city: 'Washington, DC', venue: 'Kennedy Center', start: '2023-04-11', end: '2023-04-29' }] },
};
const map = buildPageMap({ shows, tours });
const visit = (r, date) => map.pageForVisit(r, date)?.id ?? null;

test('the same production under another spelling of its theatre', () => {
  assert.equal(visit(row('a', 'Hershey Felder: The Piano and Me', '59E59 - Theater A', 'New York', 'off-broadway', '2026-07-10'), '2026-07-31'), 'piano-ob-2026');
  assert.equal(visit(row('b', 'Working Girl', 'La Jolla Playhouse', 'San Diego', 'us-regional', '2025-10-28'), '2025-11-20'), 'working-girl');
  assert.equal(visit(row('c', 'Avenue Q', 'Judi Dench Theatre (formerly Shaftesbury Theatre)', 'London', 'west-end', '2026-03-20'), '2026-04-01'), 'avenue-q');
});

test('a tour visit opens the tour, also from a row without dates', () => {
  assert.deepEqual(map.pageForRow(row('d', 'Clue', 'National Theatre', 'Washington', 'us-regional', '2026-01-27')), { id: 'clue-tour', reason: 'tour-stop' });
  assert.equal(visit(row('e', 'Moulin Rouge! The Musical', 'Orpheum', 'Minneapolis', 'us-regional', null), '2022-09-25'), 'moulin-tour');
  // no visit date, or a theatre the tour never played: not sure, so no answer
  assert.equal(visit(row('e', 'Moulin Rouge! The Musical', 'Orpheum', 'Minneapolis', 'us-regional', null), null), null);
  assert.equal(visit(row('f', 'Les Misérables', 'Lincoln High School', 'Portland', 'us-regional', null), '2023-04-20'), null);
});

test("never another town's run of the same title", () => {
  // Every one of these moved to the wrong country in the first version, found in review.
  assert.equal(visit(row('1', 'Six', 'Arts Theatre', 'London', 'west-end', '2019-01-17'), '2020-02-20'), null);
  assert.equal(visit(row('2', 'Hamilton', 'CIBC Theatre', 'Chicago', 'us-regional', '2016-09-27'), '2018-12-06'), null);
  assert.equal(visit(row('3', '& Juliet', 'Royal Alexandra Theatre', 'Toronto', 'international', '2022-06-22'), '2023-08-11'), null);
  assert.equal(visit(row('4', 'Les Misérables', 'Gielgud Theatre', 'London', 'west-end', '2019-08-10'), '2022-11-22'), null);
  assert.equal(visit(row('5', 'Sunset Boulevard', 'Kennedy Center', 'Washington', 'us-regional', '2023-02-01'), '2025-04-01'), null);
  assert.equal(visit(row('6', 'Macbeth', 'Goodman Theatre', 'London', 'west-end', '2026-01-12'), '2026-01-20'), null);
});

test('a visit outside the run stays where the reader put it', () => {
  assert.equal(visit(row('a', 'Hershey Felder: The Piano and Me', '59E59 - Theater A', 'New York', 'off-broadway', '2026-07-10'), '2024-01-01'), null);
});

test('a local staging in a tour week, or a row that names no town, is left alone', () => {
  assert.equal(map.pageForRow(row('g', 'Clue', 'Keegan Theatre', 'Washington', 'us-regional', '2026-01-29')), null);
  assert.equal(map.pageForRow(row('h', 'Hamilton', 'Richard Rodgers Theatre', null, 'broadway', '2015-08-06')), null);
});

test('a two-part show has one page for both diary rows', () => {
  const hp = buildPageMap({ shows: [page('hp-sf', 'Harry Potter and the Cursed Child', 'Curran Theatre, San Francisco, CA', 'regional', '2019-12-01', '2020-03-11', { previewsStartDate: '2019-10-23' })] });
  for (const p of ['Part One', 'Part Two']) assert.equal(hp.pageForRow(row(p, `Harry Potter and the Cursed Child, ${p}`, 'Curran Theatre', 'San Francisco', 'us-regional', '2019-12-01'))?.id, 'hp-sf');
});

test('a row that already is a page is never moved', () => {
  assert.equal(map.pageForRow({ ...shows[0], city: 'New York' }), null);
});

test('theatres that share one word are different houses', () => {
  assert.equal(sameBuilding('Theatre Royal Haymarket', 'Theatre Royal Drury Lane'), false);
  assert.equal(sameBuilding('Citizens Bank Opera House', 'Boston Opera House'), true);
  assert.equal(sameBuilding('Huntington Theatre Company (Calderwood Pavilion)', 'BCA Calderwood - Wimberly Theatre'), true);
  assert.equal(sameBuilding('Seattle Repertory Theatre', 'Seattle Rep'), true);
  assert.equal(sameBuilding('Apollo Theatre (London)', 'London Palladium', null, 'London'), false);
  assert.equal(sameBuilding('Royal Court Theatre (Upstairs)', 'Soho Theatre (Upstairs)'), false);
});

test('planRefiles names the entry, the page and why, and skips the rest', () => {
  const diary = new Map([['e', row('e', 'Moulin Rouge! The Musical', 'Orpheum', 'Minneapolis', 'us-regional', null)], ['a', row('a', 'Hershey Felder: The Piano and Me', '59E59 - Theater A', 'New York', 'off-broadway', '2026-07-10')]]);
  const plan = planRefiles([
    { table: 'reviews', id: 'r1', show_id: 'e', date_seen: '2022-09-25' },
    { table: 'watchlist', id: 'w1', show_id: 'e' },
    { table: 'list_items', id: 'l1', show_id: 'a' },
    { table: 'reviews', id: 'r2', show_id: 'six-2021', date_seen: '2023-01-01' },
  ], diary, map);
  assert.deepEqual(plan, [
    { table: 'reviews', id: 'r1', from: 'e', to: 'moulin-tour', reason: 'tour-out-that-day', dateSeen: '2022-09-25' },
    { table: 'list_items', id: 'l1', from: 'a', to: 'piano-ob-2026', reason: 'same-run', dateSeen: null },
  ]);
});

test('popular US runs without a page are listed; covered, tiny and one-night ones are not', () => {
  const diary = [
    row('hamilton-chicago', 'Hamilton', 'CIBC Theatre', 'Chicago', 'us-regional', '2016-09-27', 675),
    row('wg', 'Working Girl', 'La Jolla Playhouse', 'San Diego', 'us-regional', '2025-10-28', 19),
    row('small', 'Rent', 'Town Hall', 'Dayton', 'us-regional', '2024-05-01', 2),
    row('gala', 'Sondheim Gala', 'Kennedy Center', 'Washington', 'us-regional', '2024-05-01', 40),
  ];
  assert.deepEqual(popularUsRunsWithoutPage(diary, shows, tours).map(d => d.id), ['hamilton-chicago']);
});

test('a subtitle only one of the two prints is the same run at the same theatre and dates, and nowhere else (BRO-10230)', () => {
  const m = buildPageMap({ shows: [
    page('csc', 'CrazySexyCool: The TLC Musical', 'Arena Stage, Washington, DC', 'regional', '2026-06-26', '2026-08-09'),
    page('caroline', 'Caroline', 'MCC Theater', 'off-broadway', '2025-09-30', '2025-11-16'),
    page('hanging-rock', 'Picnic at Hanging Rock', 'Greenwich House Theater', 'off-broadway', '2025-01-10', '2025-01-17'),
    page('death-closing', 'Death of England: Closing Time', 'Soho Place', 'west-end', '2024-08-28', '2024-09-28'),
  ] });
  const to = r => m.pageForRow(r)?.id ?? null;
  assert.equal(to(row('a', 'CrazySexyCool', 'Arena Stage', 'Washington', 'us-regional', '2026-06-26')), 'csc');
  assert.equal(to(row('b', 'Caroline (Play, 2025)', 'MCC Theater', 'New York', 'off-broadway', '2025-09-30')), 'caroline');
  assert.equal(to(row('c', 'CrazySexyCool', 'Fox Theatre', 'Atlanta', 'us-regional', '2026-07-01')), null);
  assert.equal(to(row('d', 'Picnic', 'Greenwich House Theater', 'New York', 'off-broadway', '2025-01-10')), null);
  // Two different subtitles are two shows.
  assert.equal(to(row('e', 'Death of England: Delroy', 'Soho Place', 'London', 'west-end', '2024-08-28')), null);
});

test('January 1 is an import saying only the year: the theatre that year settles it, two runs do not (BRO-10189)', () => {
  const m = buildPageMap({
    shows: [page('deh-tour-2018', 'Dear Evan Hansen', 'North American Tour', 'tour', '2018-09-25', '2023-07-02'),
      page('rent-a', 'Rent', 'Goodman Theatre, Chicago, IL', 'regional', '2018-02-01', '2018-03-01'), page('rent-b', 'Rent', 'Goodman Theatre, Chicago, IL', 'regional', '2018-10-01', '2018-11-01')],
    tours: { 'deh-tour-2018': { stops: [{ city: 'San Francisco, CA', venue: 'Curran Theater', start: '2018-12-05', end: '2018-12-30' }] } },
  });
  const deh = row('x', 'Dear Evan Hansen', 'Curran Theatre', 'San Francisco', 'us-regional', null);
  assert.deepEqual(m.pageForVisit(deh, '2018-01-01'), { id: 'deh-tour-2018', reason: 'same-theatre-that-year' });
  assert.equal(m.pageForVisit(deh, '2017-01-01'), null); // no tour yet that year
  assert.equal(m.pageForVisit(deh, '2018-03-04'), null); // a real date before the tour began
  assert.equal(m.pageForVisit(row('y', 'Rent', 'Goodman Theatre', 'Chicago', 'us-regional', null), '2018-01-01'), null);
  // Two tours at one house that year: the one open on January 1 is not a better guess than the other.
  const two = buildPageMap({
    shows: [page('h17', 'Hamilton', 'North American Tour', 'tour', '2017-03-10', '2024-07-28'), page('h24', 'Hamilton', 'North American Tour', 'tour', '2024-08-16', null)],
    tours: { h17: { stops: [{ city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2023-12-20', end: '2024-02-10' }] }, h24: { stops: [{ city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2024-11-27', end: '2025-01-05' }] } },
  });
  assert.equal(two.pageForVisit(row('z', 'Hamilton', 'Orpheum Theatre', 'San Francisco', 'us-regional', null), '2024-01-01'), null);
});
