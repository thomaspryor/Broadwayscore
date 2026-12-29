/**
 * The West End half of the Stats theater tracker (BRO-10207), against the real
 * reducers and the real theater list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeDiaryStats } from '../../src/lib/stats/diary-stats';
import { busierTheaterMarket, theaterMarkets } from '../../src/lib/stats/theater-completion';
import { buildHouseIndex } from '../../src/lib/stats/venue-match';
import { WEST_END_HOUSES, matchVenueToWestEndHouse, theaterKey, theaterName } from '../../src/lib/stats/west-end-match';

import { theaterSplit } from '../../src/lib/stats-ui/format';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEST_END_VENUES = JSON.parse(readFileSync(join(ROOT, 'data/west-end-venues.json'), 'utf8'));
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
});

test('the tracker opens on the city with more visits, Broadway on a tie', () => {
  const open = (...ids) => busierTheaterMarket(theaterMarkets(rows(...ids), SHOWS, BROADWAY, { houseIndex: INDEX }));
  assert.equal(open(), 'broadway');
  assert.equal(open('nyPalace', 'olivier'), 'broadway');
  assert.equal(open('nyPalace', 'olivier', 'dorfman'), 'westEnd');
});

test('the Theaters tile names only the cities you have been to', () => {
  const split = (b, w) => theaterSplit({ distinctBroadwayHouses: b, distinctWestEndHouses: w }).replace(/\u00a0/g, ' ');
  assert.equal(split(18, 0), '18 Broadway');
  assert.equal(split(0, 0), '0 Broadway');
  assert.equal(split(0, 6), '6 West End');
  assert.equal(split(18, 6), '18 Broadway, 6 West End');
});
