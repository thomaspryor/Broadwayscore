// LIVE-DATA-LANE: reads data/shows.json (the private catalogue CI commits without a code change).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// BRO-9371: users searched "fairview" and found nothing. The New York premiere (Soho Rep, 2018,
// Off-Broadway) is checked against Playbill; the Chicago run is a separate regional row.
test('the New York premiere of Fairview is in the catalogue with its checked venue and dates', () => {
  const doc = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  const row = doc.shows.find((s) => s.id === 'fairview-off-broadway-2018');
  assert.ok(row, 'fairview-off-broadway-2018 is missing');
  assert.equal(row.title, 'Fairview');
  assert.equal(row.venue, 'Soho Rep');
  assert.equal(row.category, 'off-broadway');
  assert.equal(row.openingDate, '2018-06-17');
});
