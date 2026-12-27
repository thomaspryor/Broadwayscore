// BRO-8944: Plays International headlines a review `“Lear” at the Yard Theatre` (quoted title, " at <house>",
// no dash, no "review" word). Lear is 4 letters, so it needs credit context, and the dash-only
// headlineIsTitleAtVenue never saw this shape: the first pass missed the review and audit-aggregator-gap
// ingested it six days later. require()s the real matcher (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const helpers = require('./outlet-listing-helpers.js');
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const NOW = Date.parse('2026-12-07T12:00:00Z');
const find = (h, u, shows, publishDate = '2026-12-04') => helpers.findMatchingShows(h, u, shows, '', { nowMs: NOW, publishDate });

// Fields copied from the real lear-off-west-end-2026 record (no cast or creative team yet).
const lear = { id: 'lear-off-west-end-2026', title: 'Lear', venue: 'The Yard Theatre', status: 'open', market: 'west-end', openingDate: '2026-12-01' };
const ids = (m) => m.map((s) => s.id);

test('the real Plays International Lear headline matches Lear', () => {
  assert.deepEqual(ids(find('“Lear” at the Yard Theatre', '/lear-the-yard-theatre/', [lear])), [lear.id]);
  assert.deepEqual(ids(find('"Lear" at The Yard Theatre', '/lear-the-yard-theatre/', [lear])), [lear.id]);
});

test('a quoted title at a DIFFERENT house does not match', () => {
  assert.deepEqual(find('“Lear” at the Almeida Theatre', '/lear-almeida-theatre/', [lear]), []);
});

test('an unquoted or news-shaped "at" headline still does not match', () => {
  assert.deepEqual(find('Lear at the Yard Theatre', '/lear-at-the-yard/', [lear]), []);
  assert.deepEqual(find('“Lear” at the Yard Theatre extends its run', '/lear-extends/', [lear]), []);
});

test('outside the run window it does not match', () => {
  assert.deepEqual(find('“Lear” at the Yard Theatre', '/lear-the-yard-theatre/', [lear], '2027-03-01'), []);
});

test('headlineIsTitleAtVenue accepts the quoted form and keeps rejecting the bare form', () => {
  assert.equal(helpers.headlineIsTitleAtVenue('“Lear” at the Yard Theatre', lear), true);
  assert.equal(helpers.headlineIsTitleAtVenue('Lear at the Yard Theatre', lear), false);
});

test('a trailing city after a dash does not hide the quoted form, and news tails are refused', () => {
  assert.equal(helpers.headlineIsTitleAtVenue('“Lear” at the Yard Theatre – London', lear), true);
  for (const tail of ['cancelled', 'postponed', 'on sale', 'sold out']) {
    assert.equal(helpers.headlineIsTitleAtVenue(`“Lear” at the Yard Theatre ${tail}`, lear), false, tail);
  }
});

test('an apostrophe inside a quoted title is kept', () => {
  const show = { id: 'x', title: 'Don’t Look Up', venue: 'Almeida Theatre', status: 'open', openingDate: '2026-12-01' };
  assert.equal(helpers.headlineIsTitleAtVenue('“Don’t Look Up” at the Almeida Theatre', show), true);
});
