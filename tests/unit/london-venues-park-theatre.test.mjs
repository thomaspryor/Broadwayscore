import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { venueFallbackUrl } = require('../../scripts/lib/ob-ticket-link-gaps.js');
const { OB_VENUE_CONFIGS, OWE_VENUE_CONFIGS } = require('../../scripts/lib/venue-listing-discover.js');
const fallback = venue => venueFallbackUrl({ venue, category: 'off-west-end' }, OB_VENUE_CONFIGS, OWE_VENUE_CONFIGS);

test('Park Theatre exact aliases resolve to its own box office', () => {
  for (const venue of ['Park Theatre', 'Park90', 'Park200', ' PARK THEATRE ']) {
    assert.equal(fallback(venue), 'https://parktheatre.co.uk/', venue);
  }
});

test('Park namesakes never receive the Park Theatre box office', () => {
  for (const venue of ["Regent's Park Open Air Theatre", 'Regent’s Park Open Air Theatre', 'Park Avenue Armory']) {
    assert.equal(fallback(venue), null, venue);
  }
  assert.equal(fallback('Troubadour Wembley Park Theatre'), 'https://www.troubadourtheatres.com/');
});

for (const [venues, url] of [
  [['Soho Theatre', 'Soho Theatre Upstairs', 'Soho Theatre Walthamstow'], 'https://sohotheatre.com/'],
  [['Donmar Warehouse', 'Donmar'], 'https://www.donmarwarehouse.com/'],
  [["Sadler's Wells", 'Sadler’s Wells Theatre', "Sadler's Wells East"], 'https://www.sadlerswells.com/'],
  [['Barbican', 'Barbican Theatre', 'Barbican Centre', 'Barbican Pit'], 'https://www.barbican.org.uk/'],
  [['Theatre503', 'Theatre 503'], 'https://theatre503.com/'],
  [['The Yard Theatre', 'Yard Theatre', 'The Yard'], 'https://www.theyardtheatre.co.uk/'],
  [['Battersea Arts Centre', 'BAC'], 'https://bac.org.uk/'],
]) {
  test(`${venues[0]} has an official ticket fallback, including its aliases`, () => {
    for (const venue of venues) assert.equal(fallback(venue), url, venue);
  });
}

test('London ticket aliases do not claim namesakes or cross markets', () => {
  for (const venue of ['Soho Rep', 'Soho Place', '@sohoplace', 'Battersea Power Station', 'Backyard Theatre', 'Theatre5030']) {
    assert.equal(fallback(venue), null, venue);
  }
  for (const category of ['off-broadway', 'regional']) {
    assert.equal(venueFallbackUrl({ venue: 'Soho Theatre', category }, []), null, category);
  }
});

test('all exact-only reader configs retain their scope when used for tickets', () => {
  for (const config of [...OB_VENUE_CONFIGS, ...OWE_VENUE_CONFIGS].filter(c => c.coverageExact)) {
    // Supply an official URL to exercise matching even for editorial readers.
    const exact = { ...config, officialUrl: 'https://example.org/' };
    for (const venue of config.coverageExact) {
      assert.equal(venueFallbackUrl({ venue }, [exact]), 'https://example.org/', venue);
      assert.equal(venueFallbackUrl({ venue: `Unrelated ${venue} Annex` }, [exact]), null, venue);
    }
  }
});
