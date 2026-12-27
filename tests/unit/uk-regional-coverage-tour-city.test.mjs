// BRO-10073: a UK tour has no single town, so one that opened in Dublin or New Wimbledon has no city slug.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { coverage } = require('../../scripts/uk-regional-coverage.js');

test('a tour without a city counts as uk-tour; a resident house without one stays unknown', () => {
  const row = (id, venue, city) => ({ id, title: id, category: 'regional', venue, city, type: 'play' });
  const { cities, belowBar } = coverage([
    row('annie-uk-tour-regional-2026', 'New Wimbledon Theatre, London (UK and Ireland Tour)'),
    row('hamilton-uk-tour-regional-2023', 'Palace Theatre, Manchester (UK and Ireland Tour)', 'manchester-uk'),
    row('some-play-regional-2026', 'Royal Exchange Theatre, Manchester'),
  ], [], {});
  assert.deepEqual(Object.keys(cities).sort(), ['manchester-uk', 'uk-tour', 'unknown']);
  assert.equal(belowBar.find((b) => b.id.startsWith('annie')).city, 'uk-tour');
});
