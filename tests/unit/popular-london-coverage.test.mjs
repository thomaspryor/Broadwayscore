import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { popularLondonRunsWithoutPage, sameTitle } = createRequire(import.meta.url)('../../scripts/lib/popular-london-coverage.js');

const diary = [
  { id: 'gd', title: 'Guys & Dolls', city: 'London', venue: 'The Bridge Theatre', openingDate: '2023-03-14', audienceRatingsCount: 900 },
  { id: 'small', title: 'Tiny Show', city: 'London', openingDate: '2023-03-14', audienceRatingsCount: 3 },
  { id: 'ny', title: 'Elsewhere', city: 'New York', openingDate: '2023-03-14', audienceRatingsCount: 900 },
];
const older = { title: 'Guys and Dolls', category: 'west-end', openingDate: '2015-12-19', closingDate: '2016-04-10' };
const bridge = { title: 'Guys and Dolls', category: 'off-west-end', previewsStartDate: '2023-02-27', closingDate: '2025-01-04' };

test('a popular London run with only an older run on file is reported (BRO-9879)', () => {
  assert.deepEqual(popularLondonRunsWithoutPage(diary, [older]).map(d => d.id), ['gd']);
  assert.deepEqual(popularLondonRunsWithoutPage(diary, [older, { ...bridge, category: 'broadway' }]).map(d => d.id), ['gd']);
});
test('the matching run clears it, as does the allowlist', () => {
  assert.deepEqual(popularLondonRunsWithoutPage(diary, [older, bridge]), []);
  assert.deepEqual(popularLondonRunsWithoutPage(diary, [older], { allow: { gd: 'x' } }), []);
});
test('titles that differ only by credit or subtitle match; different shows do not', () => {
  assert.ok(sameTitle('Cinderella (Andrew Lloyd Webber)', 'Cinderella'));
  assert.ok(sameTitle('Get Up, Stand Up! The Bob Marley Musical', 'Get Up Stand Up! The Bob Marley Story'));
  assert.ok(!sameTitle('Company', 'Chicago'));
});
