// BRO-8432: Arcola's box office lists "2026: Quartet in Autumn" (7 May to 20 June) beside
// "2027: Quartet in Autumn" (4 March to 10 April). Joined by title they became one show that the
// site called "now playing" from May 2026 to April 2027.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseSpektrixEvents, parseTribeEvents, mergeByTitle } = require('./ob-listing-platforms.js');
const { parseLondonEvidence, validateLondonShow, rowOwningPlaybillPage } = require('./london-venue-validation.js');

const QUARTET = [
  { id: 'a', name: '2026: Quartet in Autumn', firstInstanceDateTime: '2026-05-07T19:30:00', lastInstanceDateTime: '2026-06-20T19:30:00' },
  { id: 'b', name: '2027: Quartet in Autumn', firstInstanceDateTime: '2027-03-04T19:30:00', lastInstanceDateTime: '2027-04-10T19:00:00' },
];
const dates = rows => rows.map(r => [r.title, r.firstDate, r.lastDate]);

test('two bookings of one title months apart stay separate runs', () => {
  assert.deepEqual(dates(parseSpektrixEvents(QUARTET, { todayIso: '2026-12-03' })), [['Quartet in Autumn', '2027-03-04', '2027-04-10']]);
  assert.deepEqual(dates(parseSpektrixEvents(QUARTET, { todayIso: '2026-06-01' })), [['Quartet in Autumn', '2026-05-07', '2026-06-20']]);
  // Order in the feed does not matter, and when every run is over the latest one is kept.
  assert.deepEqual(dates(parseSpektrixEvents([...QUARTET].reverse(), { todayIso: '2028-01-01' })), [['Quartet in Autumn', '2027-03-04', '2027-04-10']]);
});

test('one-performance rows of a single run still fold into one run', () => {
  const events = ['2026-10-01', '2026-10-09', '2026-10-20'].map(d => ({ title: 'Our Town', start_date: d, end_date: d, url: `u/${d}` }));
  assert.deepEqual(parseTribeEvents({ events }, { todayIso: '2026-09-01' }),
    [{ title: 'Our Town', firstDate: '2026-10-01', lastDate: '2026-10-20', performanceCount: 3, url: 'u/2026-10-01' }]);
});

test('half-dated rows and sparse single performances are not split', () => {
  const until = [{ title: 'X', firstDate: null, lastDate: '2027-06-01' }, { title: 'X', firstDate: '2026-12-01', lastDate: '2026-12-31' }];
  assert.deepEqual(dates(mergeByTitle(until, { todayIso: '2026-12-05' })), [['X', '2026-12-01', '2027-06-01']]);
  const monthly = ['2026-10-01', '2026-11-15', '2027-01-05'].map(d => ({ title: 'X', firstDate: d, lastDate: d, performanceCount: 1 }));
  assert.deepEqual(mergeByTitle(monthly, { todayIso: '2026-10-01' }), [{ title: 'X', firstDate: '2026-10-01', lastDate: '2027-01-05', performanceCount: 3 }]);
  const rows = [{ title: 'Long Run', firstDate: '2020-01-01', lastDate: null }, { title: 'Long Run', firstDate: '2026-01-01', lastDate: '2027-01-01' }];
  assert.deepEqual(dates(mergeByTitle(rows, { todayIso: '2026-12-01' })), [['Long Run', '2020-01-01', '2027-01-01']]);
});

test('a one-night event does not hide the run after it', () => {
  const rows = [{ title: 'X', firstDate: '2027-01-10', lastDate: '2027-01-10' }, { title: 'X', firstDate: '2027-04-01', lastDate: '2027-05-01' }];
  assert.deepEqual(dates(mergeByTitle(rows, { todayIso: '2026-12-05' })), [['X', '2027-04-01', '2027-05-01']]);
});

test('Official London Theatre: the venue is location.title, never the link in location.name', () => {
  const ev = location => `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'TheaterEvent', name: 'Birdcatcher', startDate: '2027-03-02T00:28:30+00:00', endDate: '2027-03-27T00:28:30+00:00', location })}</script>`;
  const show = { title: 'Birdcatcher', venue: 'Park Theatre' };
  const venue = location => parseLondonEvidence(ev(location), show).titleParse.venue;
  const url = 'https://officiallondontheatre.com/venue/park-theatre/';
  assert.equal(venue({ title: 'Park Theatre', name: url }), 'Park Theatre');
  assert.equal(venue({ name: url }), null);
  assert.equal(venue({ name: 'Park Theatre' }), 'Park Theatre');
  assert.equal(venue('Park Theatre'), 'Park Theatre');
});

const RUN_2026 = { id: 'quartet-in-autumn-off-west-end-2026', title: 'Quartet in Autumn', venue: 'Arcola Theatre', category: 'off-west-end', previewsStartDate: '2026-05-07', openingDate: '2026-05-21', closingDate: '2026-06-20' };
const RUN_2027 = { ...RUN_2026, id: 'quartet-in-autumn-off-west-end-2027', previewsStartDate: '2027-03-04', openingDate: null, closingDate: '2027-04-10', priorRuns: [{ id: RUN_2026.id, openingDate: '2026-05-21' }] };
const PAGE = 'https://www.arcolatheatre.com/event/quartet-in-autumn-2027/';
const validate = (show, catalogue) => validateLondonShow({ ...show, officialUrl: PAGE }, {
  fetchPage: async () => ({ content: '<main><h1>Quartet in Autumn</h1><p>4 Mar - 10 Apr 2027</p></main>' }),
  serpQuery: async () => [], catalogue,
});

test("a return run's page is not held against the earlier run", async () => {
  const both = [RUN_2026, RUN_2027];
  const earlier = await validate(RUN_2026, both);
  assert.equal(earlier.result, 'no-london-url');
  assert.equal(earlier.rejectedWrongPage.reason, 'run of quartet-in-autumn-off-west-end-2027');
  assert.deepEqual((await validate(RUN_2027, both)).mismatches, []);
});

test('without a linked row for the other run the wrong dates still fail', async () => {
  assert.equal((await validate(RUN_2026, [RUN_2026, { ...RUN_2027, priorRuns: undefined }])).result, 'mismatch');
  assert.equal((await validate(RUN_2026, [RUN_2026])).result, 'mismatch');
  // The defect this check caught: one row stretched over both runs.
  assert.equal((await validate({ ...RUN_2026, closingDate: '2027-04-10' }, [RUN_2026])).result, 'mismatch');
});

test('a page listing both runs is matched to the run that has only a previews date', () => {
  const ev = (startDate, endDate) => ({ '@context': 'https://schema.org', '@type': 'TheaterEvent', name: 'Quartet in Autumn', startDate, endDate, location: { name: 'Arcola Theatre' } });
  const html = `<script type="application/ld+json">${JSON.stringify([ev('2026-05-07', '2026-06-20'), ev('2027-03-04', '2027-04-10')])}</script>`;
  assert.equal(parseLondonEvidence(html, RUN_2027).dates.openingDate, '2027-03-04');
});

// BRO-8432, Dec 28 2026: two false "wrong production" failures in the nightly venue audit.
const DR2 = { title: 'The Very Hungry Caterpillar Show', venue: 'DR2 Theatre', category: 'off-broadway' };
const DR2_2023 = { ...DR2, id: 'the-very-hungry-caterpillar-show-off-broadway-2023', previewsStartDate: '2023-02-10', openingDate: '2023-02-27', closingDate: '2023-05-28' };
const DR2_2026 = { ...DR2, id: 'the-very-hungry-caterpillar-show-off-broadway-2026', previewsStartDate: '2026-06-27', openingDate: '2026-06-27', closingDate: '2027-01-10' };
const DR2_PAGE = { titleParse: { venue: 'DR2 Theatre', year: 2023 }, dates: { openingDate: '2023-02-27', closingDate: '2023-05-28' } };
const URL_2023 = 'https://playbill.com/production/the-very-hungry-caterpillar-show-off-broadway-dr2-theatre-2023';
const pinned = { [DR2_2023.id]: URL_2023 };
const owning = (show, rows, over = {}) => rowOwningPlaybillPage(show, DR2_PAGE, rows, { url: URL_2023, pinned, ...over })?.id ?? null;

test("a return to the same house is not held to the page the earlier run's row owns", () => {
  const rows = [DR2_2023, DR2_2026];
  assert.equal(owning(DR2_2026, rows), DR2_2023.id);
  assert.equal(owning(DR2_2023, rows), null, 'its own page stays its own');
  assert.equal(owning(DR2_2026, rows, { pinned: {} }), null, 'a shared title alone is not a link');
  const linked = { ...DR2_2026, priorRuns: [{ id: DR2_2023.id }] };
  assert.equal(owning(linked, [DR2_2023, linked], { pinned: {} }), null, 'priorRuns stay with compareShow');
  assert.equal(owning(DR2_2026, [{ ...DR2_2023, title: 'Another Show' }]), null, 'another title');
  const duplicate = { ...DR2_2026, previewsStartDate: '2023-04-20', openingDate: '2023-04-20', closingDate: '2023-09-01' };
  assert.equal(owning(duplicate, [DR2_2023, duplicate]), null, 'overlapping rows still fail');
});

const PARTY = { id: 'mamma-mia-the-party-off-west-end-2019', title: 'Mamma Mia! The Party', venue: 'The O2 Arena', category: 'off-west-end', status: 'open', previewsStartDate: '2019-08-29', openingDate: null, closingDate: null, officialUrl: 'https://www.theo2.co.uk/' };
const party = (over, startDate, endDate, house = 'The O2 arena') => validateLondonShow({ ...PARTY, evidenceUrls: [], ...over }, {
  fetchPage: async () => ({ content: `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Event', name: PARTY.title, startDate, endDate, location: { name: house } })}</script>` }),
  serpQuery: async () => [],
});

test('the next night of an open-ended run is not its opening year', async () => {
  assert.equal((await party({}, '2026-12-31', '2026-12-31')).result, 'match');
  const year = r => r.mismatches.map(m => m.field);
  assert.deepEqual(year(await party({}, '2026-12-01', '2026-12-31')), ['opening-year'], 'a span is a run and still counts');
  assert.deepEqual(year(await party({ previewsStartDate: null }, '2026-12-31', '2026-12-31')), ['opening-year'], 'no recorded start');
  assert.deepEqual(year(await party({ status: 'closed' }, '2026-12-31', '2026-12-31')), ['opening-year'], 'not running');
  const elsewhere = await party({}, '2026-12-31', '2026-12-31', 'Skeppsholmen, Stockholm');
  assert.deepEqual(year(elsewhere), ['venue', 'opening-year'], 'another house keeps its dates');
});
