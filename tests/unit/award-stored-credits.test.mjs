import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { dropContradicted } = require('../../scripts/lib/award-contradictions.js');
const { fillTonyGaps } = require('../../scripts/lib/tony-gaps.js');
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
