/**
 * The West End half of the Stats theater tracker (BRO-10207), against the real
 * reducers and the real theater list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { computeDiaryStats } from '../../src/lib/stats/diary-stats';
import { busierTheaterMarket, theaterMarkets } from '../../src/lib/stats/theater-completion';
import { buildHouseIndex } from '../../src/lib/stats/venue-match';
import { WEST_END_HOUSES, matchVenueToWestEndHouse, theaterKey, theaterName, westEndCapacity } from '../../src/lib/stats/west-end-match';

import { chipOrder, groupByVenue, theaterSplit } from '../../src/lib/stats-ui/format';

// The site's own West End list, through the library that labels shows with it.
const WEST_END_VENUES = [...createRequire(import.meta.url)('../../scripts/lib/venue-classification.js').WEST_END_VENUES];
const BROADWAY = {
  'Palace Theatre': { capacity: 1743, yearBuilt: 1913 },
  'Booth Theatre': { capacity: 766, yearBuilt: 1913 },
  'James Earl Jones Theatre': { capacity: 1084, yearBuilt: 1912, formerNames: ['Cort Theatre'] },
};
const INDEX = buildHouseIndex(Object.keys(BROADWAY), {}, { 'James Earl Jones Theatre': ['Cort Theatre'] });
const we = (v, c = 'west-end') => matchVenueToWestEndHouse(v, c);
const rows = (...ids) => ids.map((show_id) => ({ show_id, rating: '4.0', date_seen: '2026-01-01' }));

test('every venue the site labels West End is a theater in the tracker, and the reverse', () => {
  const missing = WEST_END_VENUES.filter((v) => !we(v));
  assert.deepEqual(missing, [], 'add these to src/lib/stats/west-end-houses.json');
  assert.ok(WEST_END_VENUES.length >= 43);
  const reached = new Set(WEST_END_VENUES.map((v) => we(v)));
  assert.deepEqual(Object.keys(WEST_END_HOUSES).filter((h) => !reached.has(h)), [], 'not in data/west-end-venues.json');
});

test('every theater has seats, a year, and resolves to itself', () => {
  for (const [name, h] of Object.entries(WEST_END_HOUSES)) {
    assert.ok(h.capacity >= 300 && h.capacity <= 2400, `${name} capacity ${h.capacity}`);
    assert.ok(h.yearBuilt >= 1800 && h.yearBuilt <= 2026, `${name} year ${h.yearBuilt}`);
    assert.equal(we(name), name);
    for (const other of h.names ?? []) assert.equal(we(other), name, other);
  }
});

test('spellings, old names and stages resolve to one theater', () => {
  assert.equal(we('Wyndham’s Theatre'), "Wyndham's Theatre");
  assert.equal(we('Noel Coward Theatre'), 'Noël Coward Theatre');
  assert.equal(we('St. Martin’s Theatre'), "St Martin's Theatre");
  assert.equal(we('Soho Place'), '@sohoplace');
  assert.equal(we("Duke of York's Theatre"), 'Tom Stoppard Theatre');
  assert.equal(we("Queen's Theatre"), 'Sondheim Theatre');
  for (const v of ['National Theatre (Olivier)', 'Olivier', 'Dorfman (Cottesloe)', 'Lyttelton Theatre (National Theatre)'])
    assert.equal(we(v), 'National Theatre', v);
  assert.equal(we('Theatre Royal, Drury Lane'), 'Theatre Royal Drury Lane');
  assert.equal(we('Theatre Royal, Haymarket, London'), 'Theatre Royal Haymarket');
  assert.equal(we('Haymarket, Theatre Royal'), 'Theatre Royal Haymarket');
  assert.equal(we('Apollo Theatre, Shaftesbury Avenue', 'off-west-end'), 'Apollo Theatre');
  assert.equal(we('Royal Court Theatre Upstairs', 'off-west-end'), 'Royal Court Theatre');
});

test('names as they really appear in imported diaries', () => {
  const real = {
    'National Theatre': ['National Theatre - Olivier', 'National Theatre - Lyttelton', 'National Theatre - Dorfman',
      'National Theatre | Dorfman Theatre', 'National Theatre | Lyttleton Theatre'],
    'Royal Court Theatre': ['Royal Court Jerwood Theatre Downstairs', 'Royal Court Jerwood Theatre Upstairs'],
    'Trafalgar Theatre': ['Trafalgar Studio 1', 'Trafalgar Studio 2', 'Trafalgar Studios'],
    'Gillian Lynne Theatre': ['Gillian Lynn Theatre'],
    'Theatre Royal Drury Lane': ['Dury Lane Theatre', 'Theatre Royal Dury Lane', 'Royal Theatre Drury Lane', 'Royal Drury Lane'],
    'Theatre Royal Haymarket': ['Royal Haymarket Theatre'],
    'Shaftesbury Theatre': ['Shaftsbury', 'The Shaftsbury Theatre', 'Judi Dench Theatre (formerly Shaftesbury Theatre)'],
    'Sondheim Theatre': ['Sondheim Theatre (Staged Concert)'],
  };
  for (const [house, venues] of Object.entries(real)) for (const v of venues) assert.equal(we(v), house, v);
  // Streams, and a real name in another town.
  for (const v of ['The Old Vic - In Camera', 'National Theatre Online', 'National Theatre At Home', 'National theatre@Home',
    'Palace Theatre (Manchester)', 'Palace Theatre, Manchester', 'Lyric Theatre (Belfast)', 'National Theatre (Bridge)', 'The Young Vic - Maria Studio'])
    assert.equal(we(v), null, v);
});

test('a smaller stage counts its own seats, not the main one', () => {
  assert.equal(westEndCapacity('National Theatre', 'National Theatre (Olivier)'), 1160);
  assert.equal(westEndCapacity('National Theatre', 'Dorfman Theatre'), 450);
  assert.equal(westEndCapacity('Royal Court Theatre', 'Royal Court Jerwood Theatre Upstairs'), 85);
  assert.equal(westEndCapacity('Trafalgar Theatre', 'Trafalgar Studios 2'), 100);
  assert.equal(westEndCapacity('Trafalgar Theatre', 'Trafalgar Theatre'), 630);
});

test('look-alikes stay out: Off-West End, other cities, Shakespeare’s Globe', () => {
  for (const v of ['Lyric Hammersmith', 'Lyric Theatre, Hammersmith', 'Theatre Royal Stratford East', 'Young Vic', 'Globe Theatre',
    "Shakespeare's Globe", 'Eventim Apollo', 'Southwark Playhouse', 'The Other Palace', 'Alexandra Palace', 'Soho Theatre', 'Palace Theatre, Watford'])
    assert.equal(we(v, 'off-west-end'), null, v);
  for (const c of ['broadway', 'off-broadway', 'regional', 'tour', null, undefined]) assert.equal(matchVenueToWestEndHouse('Palace Theatre', c), null, String(c));
});

const SHOWS = {
  nyPalace: { venue: 'Palace Theatre', category: 'broadway' },
  londonPalace: { venue: 'Palace Theatre', category: 'west-end' },
  olivier: { venue: 'Olivier Theatre', category: 'west-end' },
  dorfman: { venue: 'Dorfman Theatre', category: 'west-end' },
  cort: { venue: 'Cort Theatre', category: 'broadway' },
  jones: { venue: 'James Earl Jones Theatre', category: 'broadway' },
  almeida: { venue: 'Almeida Theatre', category: 'off-west-end' },
  public: { venue: 'Public Theater', category: 'off-broadway' },
};

test('the two cities are counted apart and London is no longer an "other" venue', () => {
  const t = theaterMarkets(rows(...Object.keys(SHOWS)), SHOWS, BROADWAY, { houseIndex: INDEX });
  assert.equal(t.broadway.visited, 2);
  assert.equal(t.westEnd.visited, 2);
  assert.equal(t.westEnd.operating, Object.keys(WEST_END_HOUSES).length);
  assert.equal(t.westEnd.records.homeTheater.name, 'National Theatre');
  assert.equal(t.westEnd.records.homeTheater.count, 2);
  assert.deepEqual(t.elsewhere.map((e) => e.venue).sort(), ['Almeida Theatre', 'Public Theater']);
});

test('the total counts a building once and same-named theaters in two cities twice', () => {
  const s = computeDiaryStats(rows(...Object.keys(SHOWS)), SHOWS, { houseIndex: INDEX });
  // NY Palace, London Palace, the National, James Earl Jones (was the Cort), Almeida, Public.
  assert.equal(s.distinctTheaters, 6);
  assert.equal(s.distinctBroadwayHouses, 2);
  assert.equal(s.distinctWestEndHouses, 2);
  assert.notEqual(theaterKey('Palace Theatre', 'broadway', INDEX), theaterKey('Palace Theatre', 'west-end', INDEX));
  assert.equal(theaterName('Palace Theatre', 'west-end', INDEX), 'Palace Theatre, London');
  assert.equal(theaterName('Dorfman Theatre', 'west-end', INDEX), 'National Theatre');
  // The two Sondheims must not share a heading either.
  assert.equal(theaterName("Queen's Theatre", 'west-end', buildHouseIndex(['Stephen Sondheim Theatre'])), 'Sondheim Theatre, London');
});

test('other venues: spellings of one place count once, two towns count twice, and every count agrees', () => {
  const shows = Object.fromEntries(
    ['The Young Vic', 'Young Vic Theatre', 'Young Vic (Main House)', 'Palace Theatre, Watford', 'Palace Theatre, Manchester',
      'Public Theater', 'Public Theater, New York'].map((venue, i) => [`s${i}`, { venue, category: i < 5 ? 'off-west-end' : 'off-broadway' }]),
  );
  const diary = rows(...Object.keys(shows));
  const { elsewhere } = theaterMarkets(diary, shows, BROADWAY, { houseIndex: INDEX });
  assert.deepEqual(elsewhere.map((e) => [e.venue, e.count]),
    [['The Young Vic', 3], ['Public Theater', 2], ['Palace Theatre, Manchester', 1], ['Palace Theatre, Watford', 1]]);
  assert.equal(computeDiaryStats(diary, shows, { houseIndex: INDEX }).distinctTheaters, 4);
  const at = (id) => shows[id];
  const groups = groupByVenue(diary, (id) => theaterName(at(id).venue, at(id).category, INDEX), (id) => theaterKey(at(id).venue, at(id).category, INDEX));
  assert.equal(new Set(groups.map((g) => g.key)).size, 4);
  assert.deepEqual(new Set(elsewhere.map((e) => e.key)), new Set(diary.map((r) => theaterKey(at(r.show_id).venue, at(r.show_id).category, INDEX))));
});

test('no home theater until somewhere has been visited twice; chips read A to Z', () => {
  assert.equal(theaterMarkets(rows('olivier'), SHOWS, BROADWAY, { houseIndex: INDEX }).westEnd.records.homeTheater, null);
  const names = chipOrder(['Theatre Royal Drury Lane', 'Duchess Theatre', 'London Palladium'].map((name) => ({ name, visited: false, count: 0 }))).map((h) => h.name);
  assert.deepEqual(names, ['Theatre Royal Drury Lane', 'Duchess Theatre', 'London Palladium']);
});

test('the tracker opens on the city with more visits, Broadway on a tie', () => {
  const open = (...ids) => busierTheaterMarket(theaterMarkets(rows(...ids), SHOWS, BROADWAY, { houseIndex: INDEX }));
  assert.equal(open(), 'broadway');
  assert.equal(open('nyPalace', 'olivier'), 'broadway');
  assert.equal(open('nyPalace', 'olivier', 'dorfman'), 'westEnd');
});

test('the Theaters tile splits its number into parts that add up', () => {
  const split = (total, b, w) => theaterSplit({ distinctTheaters: total, distinctBroadwayHouses: b, distinctWestEndHouses: w }).replace(/\u00a0/g, ' ');
  assert.equal(split(18, 18, 0), '18 Broadway');
  assert.equal(split(20, 18, 0), '18 Broadway, 2 other');
  assert.equal(split(6, 0, 6), '6 West End');
  assert.equal(split(3, 0, 0), '');
  assert.equal(split(24, 18, 6), '18 Broadway, 6 West End');
  assert.equal(split(51, 35, 9), '35 Broadway, 9 West End, 7 other');
});
