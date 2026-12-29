import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { dropContradicted } = require('../../scripts/lib/award-contradictions.js');
const { fillTonyGaps, seasonOfDate } = require('../../scripts/lib/tony-gaps.js');
const { canonicalizeAwardCategory } = require('../../scripts/lib/award-category-canonical.js');

const none = () => false;

test('drops a win the source gives to another show, keeping the nomination', () => {
  const shows = { sweeney: { outerCriticsCircle: { season: '2022-23', wins: ['Outstanding New Broadway Musical'], nominatedFor: ['Outstanding New Broadway Musical'] } } };
  const source = { 'Outstanding New Broadway Musical': [{ year: 2023, winner: 'Some Like It Hot' }] };
  dropContradicted(shows, 'outerCriticsCircle', source, { credited: new Set(), won: new Set(), otherProductions: none });
  assert.deepEqual(shows.sweeney.outerCriticsCircle.wins, []);
  assert.deepEqual(shows.sweeney.outerCriticsCircle.nominatedFor, ['Outstanding New Broadway Musical']);
});

test('keeps a win the source supports, and one it says nothing about', () => {
  const wins = ['Outstanding New Broadway Musical', 'Outstanding Scenic Design'];
  const shows = { wicked: { outerCriticsCircle: { season: '2003-04', wins: [...wins], nominatedFor: [] } } };
  const source = { 'Outstanding New Broadway Musical': [{ year: 2004, winner: 'Wicked' }], 'Outstanding Scenic Design': [{ year: 2004, winner: null }] };
  dropContradicted(shows, 'outerCriticsCircle', source, { credited: new Set(), won: new Set(['wicked|Outstanding New Broadway Musical']), otherProductions: none });
  assert.deepEqual(shows.wicked.outerCriticsCircle.wins, wins);
});

test("drops a node that belongs to another production of the show", () => {
  const shows = { 'hair-2011': { dramadesk: { season: '2008-09', wins: [], nominatedFor: ['Outstanding Choreography'] }, tony: {} } };
  dropContradicted(shows, 'dramadesk', {}, { credited: new Set(), won: new Set(), otherProductions: () => true });
  assert.equal(shows['hair-2011'].dramadesk, undefined);
});

test('second names of one award become one name', () => {
  assert.equal(canonicalizeAwardCategory('dramadesk', 'Outstanding Lighting Design for a Musical'), canonicalizeAwardCategory('dramadesk', 'Outstanding Lighting Design of a Musical'));
  assert.equal(canonicalizeAwardCategory('outerCriticsCircle', 'Outstanding Set Design'), 'Outstanding Scenic Design');
  assert.equal(canonicalizeAwardCategory('outerCriticsCircle', 'Outstanding Broadway Musical'), 'Outstanding New Broadway Musical');
});

test('an Olivier printed on two Wikipedia pages is one award', () => {
  const { attributeOliviers } = require('../../scripts/lib/olivier-attribution.js');
  const entries = [{ show: 'Oklahoma!', people: 'Anthony Ward', won: true }];
  const shows = [{ id: 'ok', title: 'Oklahoma!', category: 'west-end', openingDate: '1998-07-15' }];
  const honors = attributeOliviers({ 'Best Set Design': [{ year: 1999, entries }], 'Best Set Designer': [{ year: 1999, entries }] }, shows);
  assert.deepEqual(honors.get('ok').wins, ['Best Set Design']);
});

test('Tony gaps: adds the missing award once, whatever name it was printed under', () => {
  const shows = { ag: { tony: { season: '1987-88', nominations: 1, nominatedFor: ['Best Choreography'], wins: [], shutOut: true } } };
  const row = (category, name, won) => ({ season: '1987-88', showId: 'ag', category, name, won });
  const rows = [row('Best Revival of a Musical', 'A', true), row('Best Revival', 'B', true), row('Best Featured Actor in a Musical', 'C', false), row('Best Featured Actor in a Musical', 'D', false)];
  fillTonyGaps(shows, rows, () => '1987-88');
  assert.deepEqual(shows.ag.tony, {
    season: '1987-88', nominations: 4, wins: ['Best Revival'],
    nominatedFor: ['Best Choreography', 'Best Revival', 'Best Featured Actor in a Musical', 'Best Featured Actor in a Musical'],
  });
  assert.deepEqual(fillTonyGaps(shows, rows, () => '1987-88'), []);
});

test("Tony gaps: never gives a show another production's nominations", () => {
  const shows = { purlie: {} };
  fillTonyGaps(shows, [{ season: '1969-70', showId: 'purlie', category: 'Best Musical', name: 'X', won: false }], () => '1972-73');
  assert.deepEqual(shows, { purlie: {} });
});

// BRO-10182: shows opening around the ceremony sat in the wrong Tony season, and two productions held each other's.
const noms = (showId, season, ...categories) => categories.map((category) => ({ season, ceremony: 26, showId, category, name: 'A', won: false }));

test('a Tony record a year off its nominations moves to the season they were made in', () => {
  const shows = { 'late-1971': { tony: { season: '1970-71', ceremony: '25th', nominations: 1, nominatedFor: ['Best Actress in a Musical'], wins: [] } } };
  const rows = noms('late-1971', '1971-72', 'Best Actress in a Musical');
  assert.deepEqual(fillTonyGaps(shows, rows, () => '1970-71'), ['late-1971 moved from 1970-71 to 1971-72']);
  assert.equal(shows['late-1971'].tony.season, '1971-72');
  assert.equal(shows['late-1971'].tony.ceremony, '26th');
  assert.deepEqual(fillTonyGaps(shows, rows, () => '1970-71'), []);
});

test('nominations made years later belong to another production, and leave the page', () => {
  const shows = { 'concert-1993': { tony: { season: '1992-93', nominatedFor: ['Best Revival'], wins: [] } } };
  assert.equal(fillTonyGaps(shows, noms('concert-1993', '1989-90', 'Best Revival of a Musical'), () => '1992-93').length, 1);
  assert.equal(shows['concert-1993'].tony, undefined);
  assert.deepEqual(fillTonyGaps(shows, noms('concert-1993', '1989-90', 'Best Revival of a Musical'), () => '1992-93'), []);
});

test('a record is left alone when its season has rows of its own, or holds a category the other season lacks', () => {
  const tony = () => ({ season: '1975-76', nominatedFor: ['Best Actor in a Musical'], wins: [] });
  let shows = { x: { tony: tony() } };
  fillTonyGaps(shows, [...noms('x', '1975-76', 'Best Actor in a Musical'), ...noms('x', '1976-77', 'Best Actor in a Musical')], () => '1976-77');
  assert.equal(shows.x.tony.season, '1975-76');
  shows = { x: { tony: tony() } };
  fillTonyGaps(shows, noms('x', '1976-77', 'Best Choreography'), () => '1976-77');
  assert.deepEqual(shows.x.tony, tony());
});

test('a May opening takes the nominations of the season then ending; a revival years later does not', () => {
  const rows = noms('may-1994', '1993-94', 'Best Choreography');
  const shows = {};
  assert.deepEqual(fillTonyGaps(shows, rows, () => '1994-95', () => '1994-05-11'), ['may-1994 nominated Best Choreography']);
  assert.deepEqual(fillTonyGaps({}, rows, () => '1994-95', () => '1994-09-11'), []);
  assert.deepEqual(fillTonyGaps({}, rows, () => '2010-11', () => '2011-05-11'), []);
});

test('the shared revival award counts as the split one it is listed under', () => {
  const shows = { r: { tony: { season: '1987-88', nominatedFor: ['Best Revival of a Play'], wins: [] } } };
  assert.deepEqual(fillTonyGaps(shows, noms('r', '1988-89', 'Best Revival of a Play'), () => '1987-88'), ['r moved from 1987-88 to 1988-89']);
});

test('a season runs May to April by the calendar', () => {
  assert.deepEqual(['1994-05-11', '1994-04-30', '1999-12', '', null, 'TBA'].map(seasonOfDate), ['1994-95', '1993-94', '1999-00', null, null, null]);
});
