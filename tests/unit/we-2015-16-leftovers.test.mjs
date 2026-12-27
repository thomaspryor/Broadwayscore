// LIVE-DATA-LANE: compares the committed season reference with private core data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { referenceCoverage } = require('../../scripts/lib/we-season-reference.js');
const reference = JSON.parse(readFileSync(new URL('../../data/audit/we-season-reference/2015-2016.json', import.meta.url), 'utf8')).reference;
const expected = [
  { title: 'The Rocky Horror Show', venue: 'Playhouse Theatre', start: '2015-09-11' },
  { title: 'The Secret Garden', venue: 'Ambassadors Theatre', start: '2016-07-27' },
];

test('the 2015-16 reference retains both specific productions', () => {
  for (const entry of expected) {
    assert.equal(reference.filter(r => r.title === entry.title && r.venue === entry.venue && r.start === entry.start).length, 1, entry.title);
  }
});

test('the season matcher reports the two productions against core data', t => {
  let data;
  try {
    data = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('core show data is absent');
    throw error;
  }
  const shows = Array.isArray(data) ? data : data.shows;
  assert.ok(Array.isArray(shows), 'core show data must contain a shows array');
  const entries = reference.filter(r => expected.some(e => e.title === r.title && e.venue === r.venue && e.start === r.start));
  const result = referenceCoverage({ reference: entries, shows });
  for (const entry of expected) {
    const match = [...result.present, ...result.missing].find(r => r.title === entry.title && r.venue === entry.venue && r.start === entry.start);
    assert.ok(match, `${entry.title} must be reported as present or missing`);
    if (!match.showId) t.diagnostic(`${entry.title} is still missing from the site`);
  }
});
