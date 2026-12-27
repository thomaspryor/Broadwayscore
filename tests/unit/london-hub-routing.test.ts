// Launch-critical: the two London hubs must route every show correctly.
// getWestEndShows() / getOffWestEndShows() in data-core map these pure predicates
// over the catalog; testing the predicates locks the routing decision without
// loading the full data pipeline. (Extracted from data-core for exactly this.)
//
// The non-theatrical exclusion is the bug this guards: dance/magic/comedy shows
// were appearing on the West End plays/musicals listing with a category-error
// critic score. The invariants below must hold for every London show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  belongsOnWestEndListing,
  belongsOnOffWestEndHub,
  belongsInLondonEvents,
  NON_THEATRICAL_GENRES,
} from '../../src/lib/genre';

// --- Per-case routing -------------------------------------------------------

test('West End theatrical show: on the West End listing, not the OWE hub', () => {
  const s = { category: 'west-end', genre: undefined };
  assert.equal(belongsOnWestEndListing(s), true);
  assert.equal(belongsOnOffWestEndHub(s), false);
});

test('Off-West End theatrical show: on BOTH hubs (by design — /west-end toggle)', () => {
  const s = { category: 'off-west-end', genre: undefined };
  assert.equal(belongsOnWestEndListing(s), true);
  assert.equal(belongsOnOffWestEndHub(s), true);
});

test('Comedy or dance in a West End theatre: events section only, never labelled Off-West End', () => {
  // Owner, 2026-12-21: "if it's West End we should label it West End, not off West End".
  const s = { category: 'west-end', genre: 'comedy' };
  assert.equal(belongsOnWestEndListing(s), false);
  assert.equal(belongsOnOffWestEndHub(s), false);
  assert.equal(belongsInLondonEvents(s), true);
});

test('Magic at an Off-West End venue: events section and the OWE hub', () => {
  const s = { category: 'off-west-end', genre: 'magic' };
  assert.equal(belongsOnWestEndListing(s), false);
  assert.equal(belongsOnOffWestEndHub(s), true);
  assert.equal(belongsInLondonEvents(s), true);
});

test('Non-London category (broadway): on neither London hub', () => {
  for (const category of ['broadway', 'off-broadway', 'regional', undefined]) {
    const s = { category, genre: undefined };
    assert.equal(belongsOnWestEndListing(s), false, `WE for ${category}`);
    assert.equal(belongsOnOffWestEndHub(s), false, `OWE for ${category}`);
    assert.equal(belongsInLondonEvents({ ...s, genre: 'comedy' }), false, `events for ${category}`);
  }
});

// --- Invariants over the full {category × genre} space ----------------------

test('INVARIANT: no non-theatrical show is ever on the West End listing', () => {
  for (const genre of NON_THEATRICAL_GENRES) {
    for (const category of ['west-end', 'off-west-end']) {
      assert.equal(
        belongsOnWestEndListing({ category, genre }),
        false,
        `${genre} @ ${category} leaked onto the West End listing`,
      );
    }
  }
});

test('INVARIANT: every non-theatrical London show is in the events section', () => {
  for (const genre of NON_THEATRICAL_GENRES) {
    for (const category of ['west-end', 'off-west-end']) {
      assert.equal(
        belongsInLondonEvents({ category, genre }),
        true,
        `${genre} @ ${category} missing from the events section`,
      );
    }
  }
});

test('INVARIANT: every London-category show lands on at least one page (no orphans)', () => {
  const genres = [undefined, 'play', 'musical', ...NON_THEATRICAL_GENRES];
  for (const category of ['west-end', 'off-west-end']) {
    for (const genre of genres) {
      const s = { category, genre: genre as string | undefined };
      assert.ok(
        belongsOnWestEndListing(s) || belongsOnOffWestEndHub(s) || belongsInLondonEvents(s),
        `${genre ?? 'no-genre'} @ ${category} is orphaned (on no London page)`,
      );
    }
  }
});

test('INVARIANT: an unknown genre is treated as theatrical (not auto-hidden)', () => {
  // A genre not in NON_THEATRICAL_GENRES (e.g. opera handled elsewhere, or a typo)
  // must NOT be excluded from the West End listing — only the explicit list hides.
  const s = { category: 'west-end', genre: 'opera' };
  assert.equal(belongsOnWestEndListing(s), true);
});

test('INVARIANT: opera (Royal Opera House) never routes to a London hub', () => {
  for (const category of ['west-end', 'off-west-end']) {
    const s = { category, genre: null, type: 'opera' };
    assert.equal(belongsInLondonEvents({ ...s, genre: 'dance' }), false);
    assert.equal(belongsOnWestEndListing(s), false);
    assert.equal(belongsOnOffWestEndHub(s), false);
  }
});
