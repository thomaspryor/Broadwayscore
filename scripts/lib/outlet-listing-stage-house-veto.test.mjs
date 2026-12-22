// BRO-7821: The Reviews Hub's review of Cirque Alice (Royal Festival Hall, opened 2026-12-15) was headlined
// "Cirque Alice – Southbank Centre, London". The poller's other-house veto (BRO-8216) did not know the Royal
// Festival Hall is a stage of the Southbank Centre, read the item as another production and dropped it; the
// aggregator sweep filed it four days later (1e8cc061). The same veto read "– review: Theatre Royal Stratford
// East" as the house "review theatre" and dropped a show's own house.
// Run: node --test scripts/lib/outlet-listing-stage-house-veto.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Fixture registry, not the live show registry (BRO-8107 live-data lane).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', status: 'open' }]));
require('./show-names').setPressNameShows([]);
const { findMatchingShows, preferNamedVenue, headlineNamesOtherHouse, slugNamesOtherHouse } = require('./outlet-listing-helpers.js');

// Rows as stored on 2026-12-21.
const cirque = { id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', venue: 'Royal Festival Hall', status: 'open', openingDate: '2026-12-15', previewsStartDate: '2026-12-12', closingDate: '2027-01-04', category: 'off-west-end', market: 'west-end' };
const qeh = { id: 'qeh-fixture-off-west-end-2026', title: 'Some Dance', venue: 'Queen Elizabeth Hall', status: 'open', openingDate: '2026-12-01', category: 'off-west-end', market: 'west-end' };
const linbury = { id: 'linbury-fixture-off-west-end-2026', title: 'Small Opera', venue: 'Royal Opera House', status: 'open', openingDate: '2026-12-01', category: 'off-west-end', market: 'west-end' };
const blueberries = { id: 'here-there-are-blueberries-theatre-royal-stratford-east-off-west-end-2026', title: 'Here There Are Blueberries', venue: 'Theatre Royal Stratford East', status: 'open', openingDate: '2026-10-01', category: 'off-west-end', market: 'west-end' };
const allShows = [cirque, qeh, linbury, blueberries];

const hubHeadline = 'Cirque Alice – Southbank Centre, London';
const hubSlug = '/cirque-alice-southbank-centre-london/';

test('the Reviews Hub Cirque Alice item survives the poller match + venue veto (BRO-7821)', () => {
  const m = findMatchingShows(hubHeadline, hubSlug, [cirque], '', { publishDate: '2026-12-16', nowMs: Date.parse('2026-12-16T12:00:00Z') });
  assert.deepEqual(m.map((s) => s.id), [cirque.id], 'title match');
  assert.equal(headlineNamesOtherHouse(cirque, hubHeadline), false, 'Southbank Centre is the Royal Festival Hall\'s building');
  assert.deepEqual(preferNamedVenue(m, hubHeadline, hubSlug, { allShows }).map((s) => s.id), [cirque.id]);
});

test('the other Southbank / Royal Opera House stages accept their building name', () => {
  assert.equal(headlineNamesOtherHouse(qeh, 'Some Dance – Southbank Centre, London'), false);
  assert.equal(headlineNamesOtherHouse(linbury, 'Small Opera at the Linbury Theatre'), false);
});

test('a genuinely different house still vetoes', () => {
  assert.equal(headlineNamesOtherHouse(cirque, 'Cirque Alice – Theatre Royal Glasgow'), true);
  assert.equal(headlineNamesOtherHouse(cirque, 'Cirque Alice at the Hackney Empire'), true);
});

test('a "review" label before the house is not part of the house name', () => {
  assert.equal(headlineNamesOtherHouse(blueberries, 'Here There Are Blueberries – review: Theatre Royal Stratford East'), false);
  assert.equal(headlineNamesOtherHouse(cirque, 'Cirque Alice – review: Royal Festival Hall, London'), false);
  // ...but another house after the label still vetoes,
  assert.equal(headlineNamesOtherHouse(blueberries, 'Here There Are Blueberries – review: Theatre Royal Norwich'), true);
  assert.equal(headlineNamesOtherHouse(cirque, 'Cirque Alice – review: Hackney Empire'), true);
  // and a subtitle of names after the label is not a house.
  assert.equal(headlineNamesOtherHouse(cirque, 'Cirque Alice – review: Kelsey Grammer English National Opera'), false);
});

test('the building names add no generic words to the London slug-veto set', () => {
  // Review finding: a "South Bank Centre" / "Covent Garden" name form put south, bank, garden into londonHouseWords,
  // so an Almeida item slugged "...-bank-holiday-..." was dropped as another house's.
  const almeida = { id: 'hamlet-fixture-off-west-end-2026', title: 'Hamlet', venue: 'Almeida Theatre', status: 'open', openingDate: '2026-12-01', category: 'off-west-end', market: 'west-end' };
  const all = [...allShows, almeida];
  for (const slug of ['/hamlet-review-bank-holiday/', '/hamlet-review-south-london/', '/hamlet-review-garden-party/'])
    assert.equal(slugNamesOtherHouse(almeida, slug, all), false, slug);
  assert.equal(slugNamesOtherHouse(almeida, '/hamlet-review-southbank-centre/', all), true, 'Southbank itself is still another house');
});
