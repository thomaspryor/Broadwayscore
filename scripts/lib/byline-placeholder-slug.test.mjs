// BRO-9049 class guard: a placeholder criticName on a person-named slug is credited
// only when the critic registry attests that person for the outlet.
import { createRequire } from 'module';
import test from 'node:test';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { nameFromPlaceholderSlug } = require('./byline-recovery');

const attests = (name, outletId) => name === 'Pete Hempstead' && outletId === 'theatermania';

test('Editorial Staff on theatermania--pete-hempstead is credited when attested', () => {
  assert.equal(nameFromPlaceholderSlug('theatermania--pete-hempstead.json', 'Editorial Staff', 'TheaterMania', 'theatermania', attests), 'Pete Hempstead');
  assert.equal(nameFromPlaceholderSlug('theatermania--pete-hempstead.json', 'Staff', 'TheaterMania', 'theatermania', attests), 'Pete Hempstead');
});
test('not credited without registry attestation or for another outlet', () => {
  assert.equal(nameFromPlaceholderSlug('theatermania--pete-hempstead.json', 'Editorial Staff', 'TheaterMania', 'theatermania', () => false), null);
  assert.equal(nameFromPlaceholderSlug('variety--pete-hempstead.json', 'Editorial Staff', 'Variety', 'variety', attests), null);
  assert.equal(nameFromPlaceholderSlug('theatermania--pete-hempstead.json', 'Editorial Staff', 'TheaterMania', 'theatermania', undefined), null);
});
test('real bylines, Unknown, desk slugs and dup-suffixed slugs are left alone', () => {
  assert.equal(nameFromPlaceholderSlug('theatermania--pete-hempstead.json', 'Jesse Green', 'TheaterMania', 'theatermania', () => true), null);
  assert.equal(nameFromPlaceholderSlug('theatermania--unknown.json', 'Unknown', 'TheaterMania', 'theatermania', () => true), null);
  assert.equal(nameFromPlaceholderSlug('theatermania--editorial-staff.json', 'Editorial Staff', 'TheaterMania', 'theatermania', () => true), null);
  assert.equal(nameFromPlaceholderSlug('theatermania--pete-hempstead-2.json', 'Editorial Staff', 'TheaterMania', 'theatermania', () => true), null);
});
