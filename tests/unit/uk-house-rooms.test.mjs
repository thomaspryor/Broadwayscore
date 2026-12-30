// BRO-7976: a house with several theatres (RSC, Chichester, Bath) kept only its main one, so 42 shows named the wrong theatre.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { UK_HOUSES: venues } = require('../../scripts/lib/uk-house-rooms.js');
const { buildAction, canonicalVenue } = require('../../scripts/lib/uk-regional-add-plan.js');
const { resolveMetroInfo } = require('../../scripts/lib/venue-metro.js');
const { ukFlagshipVenueFor, isUkFlagshipVenue, ukVenueEntry, stageUkRegionalCandidates, isSameProduction } = require('../../scripts/lib/uk-regional-guardian.js');
const { feederVenueCity } = require('../../scripts/lib/aggregator-candidate-extract.js');
const { venueAliases } = require('../../scripts/lib/show-names.js');
const { VENUE_ADDRESSES } = require('../../scripts/lib/venue-addresses.js');

const { venueHostForShow } = require('../../scripts/lib/ticket-link-discovery.js');

const ROOMS = [
  ['Swan theatre, Stratford-upon-Avon', 'Swan Theatre, Stratford-upon-Avon'],
  ['The Other Place, Stratford-upon-Avon', 'The Other Place, Stratford-upon-Avon'],
  ['Minerva theatre, Chichester', 'Minerva Theatre, Chichester'],
  ['Ustinov Studio, Bath', 'Ustinov, Bath'],
  ['The Egg, Bath', 'Egg Theatre, Bath'],
];

test('a review at a house\'s second theatre is stored there, and the house still owns it', () => {
  for (const [raw, want] of ROOMS) {
    const { venue } = canonicalVenue(raw, resolveMetroInfo(raw));
    assert.equal(venue, want);
    assert.ok(isUkFlagshipVenue(venue), `${venue} still belongs to its house`);
    assert.ok(feederVenueCity(venue), `${venue} still routes to its town`);
    assert.ok(venueAliases(venue).includes(ukVenueEntry(venue).venue), `${venue} is known by its house's name too`);
  }
  assert.equal(canonicalVenue('Royal Shakespeare theatre, Stratford-upon-Avon', resolveMetroInfo('Royal Shakespeare theatre, Stratford-upon-Avon')).venue, 'Royal Shakespeare Theatre, Stratford-upon-Avon');
  // The town is part of the name: High Wycombe has a Swan of its own.
  assert.equal(isUkFlagshipVenue('Swan Theatre, High Wycombe'), false);
  assert.ok(isUkFlagshipVenue('The Egg, Bath') && isUkFlagshipVenue('The Swan Theatre, Stratford-upon-Avon'));
  for (const [, venue] of ROOMS) assert.ok(VENUE_ADDRESSES[venue], `${venue} has a street address`);
});

test('the Guardian trigger reads the theatre from the review, not only the house', () => {
  assert.equal(ukFlagshipVenueFor({ tags: ['Royal Shakespeare Company'], slug: 'titus-andronicus-review-simon-russell-beale-swan-theatre-stratford' }).venue, 'Swan Theatre, Stratford-upon-Avon');
  assert.equal(ukFlagshipVenueFor({ tags: ['Chichester Festival theatre'], slug: 'antigone-exits-review-minerva-theatre-chichester' }).venue, 'Minerva Theatre, Chichester');
  assert.equal(ukFlagshipVenueFor({ tags: ['Royal Shakespeare Company'], slug: 'hamlet-review' }).venue, 'Royal Shakespeare Theatre');
  assert.equal(ukFlagshipVenueFor({ tags: ['Royal Shakespeare Company'], slug: 'the-other-place-review-royal-shakespeare-theatre' }).venue, 'Royal Shakespeare Theatre');
  const [row] = stageUkRegionalCandidates([{ title: 'Fat Ham', source: 'guardian-review', url: 'https://g/1', date: '2025-08-21', market: 'uk-regional', venue: 'Swan Theatre, Stratford-upon-Avon' }]);
  assert.equal(row.slug, 'fat-ham-rsc');
  // Correcting a stored theatre must not make the Guardian feed add the show again.
  assert.ok(isSameProduction({ title: 'Fat Ham', venue: 'Royal Shakespeare Theatre', date: '2025-08-22' }, { title: 'Fat Ham', venue: 'Swan Theatre, Stratford-upon-Avon', openingDate: '2025-08-21' }));
});

test('every alias of a UK house either shares its name or is listed as a separate theatre', () => {
  // Renamed or company names of the same building.
  const SAME_BUILDING = new Set(['factory international', 'studio, sheffield', 'oran mor', 'birmingham repertory theatre', 'dundee repertory theatre']);
  const GENERIC = new Set(['theatre', 'the', 'of', 'and']);
  const words = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !GENERIC.has(w));
  for (const h of venues) {
    const own = new Set(words(h.venue).filter((w) => !words(h.city).includes(w)));
    for (const a of h.aliases) {
      if (SAME_BUILDING.has(a) || words(a).some((w) => own.has(w))) continue;
      if (own.size === 0) continue;
      assert.ok(Object.keys(h.rooms || {}).some((r) => a.includes(r)), `"${a}" is stored as ${h.venue}: add it to that house's "rooms", or to SAME_BUILDING if it is the same building`);
    }
  }
});

test('moving a show to its real theatre keeps its ticket site and its place in the duplicate check', () => {
  assert.equal(venueHostForShow({ venue: 'Swan Theatre, Stratford-upon-Avon' }), 'rsc.org.uk');
  assert.equal(venueHostForShow({ venue: 'Minerva Theatre, Chichester' }), 'cft.org.uk');
  assert.equal(venueHostForShow({ venue: 'Swan Theatre, High Wycombe' }), null);
  const stored = [{ id: 'tristan-and-yseult-rsc-regional-2025', title: 'Tristan and Yseult', category: 'regional', venue: 'Swan Theatre, Stratford-upon-Avon', city: 'stratford-upon-avon-uk', openingDate: '2025-12-20' }];
  const again = { title: 'Tristan + Yseult', venue: 'Royal Shakespeare theatre, Stratford-upon-Avon', hub: 'midlands', date: '2026-01-03', guardianUrl: 'https://www.theguardian.com/stage/2026/jan/03/tristan-yseult-review' };
  assert.match(buildAction(again, stored).skip, /exists/);
  // The house itself gains no words from its rooms, so another company's headline is still caught.
  assert.deepEqual(venueAliases('Royal Shakespeare Theatre, Stratford-upon-Avon').filter((v) => /other place|swan/i.test(v)), []);
});
