// BRO-9119: the IBDB comparison only checked IBDB's names against shows.json,
// so an invented credit IBDB does not list at all (Just in Time's Jeanine
// Tesori as Composer, a jukebox show with no composer on IBDB) read as a match.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { compareCreativeTeams } = require('./audit-creative-team.js');

const ibdbJit = [
  { name: 'Alex Timbers', role: 'Director' },
  { name: 'Warren Leight', role: 'Book' },
  { name: 'Isaac Oliver', role: 'Book' },
  { name: 'Shannon Lewis', role: 'Choreographer' },
];

test('an invented credit IBDB does not list is flagged, even with no matching IBDB role', () => {
  const show = [{ name: 'Alex Timbers', role: 'Director' }, { name: 'Jeanine Tesori', role: 'Composer' }];
  const d = compareCreativeTeams(show, ibdbJit, 'Just in Time');
  const flagged = d.filter((x) => x.type === 'not-on-ibdb').map((x) => x.showName);
  assert.deepEqual(flagged, ['Jeanine Tesori']);
});

test('an extra invented writer next to the real one is flagged', () => {
  const show = [{ name: 'Warren Leight', role: 'Book' }, { name: 'Isaac Oliver', role: 'Book' }, { name: 'Brian Crawley', role: 'Book Writer' }];
  const d = compareCreativeTeams(show, ibdbJit, 'Just in Time');
  assert.deepEqual(d.filter((x) => x.type === 'not-on-ibdb').map((x) => x.showName), ['Brian Crawley']);
});

test('the corrected team, including a combined "A, B" entry, has no not-on-ibdb flag', () => {
  const show = [{ name: 'Alex Timbers', role: 'Director' }, { name: 'Warren Leight, Isaac Oliver', role: 'Book' }, { name: 'Shannon Lewis', role: 'Choreographer' }];
  assert.deepEqual(compareCreativeTeams(show, ibdbJit, 'Just in Time'), []);
});

test('an empty IBDB extraction is inconclusive, not a match', () => {
  const d = compareCreativeTeams([{ name: 'Alex Timbers', role: 'Director' }], [], 'x');
  assert.equal(d.length, 1);
  assert.equal(d[0].type, 'ibdb-empty');
});

test('a "Name, Jr." credit is not split into a bogus "jr" name', () => {
  const d = compareCreativeTeams([{ name: 'Harry Connick, Jr.', role: 'Music' }], [{ name: 'Harry Connick Jr.', role: 'Music' }], 'x');
  assert.deepEqual(d.filter((x) => x.type === 'not-on-ibdb'), []);
});
test('an IBDB entry with an empty name does not disable the not-on-ibdb check', () => {
  const d = compareCreativeTeams([{ name: 'Jeanine Tesori', role: 'Composer' }], [{ name: 'Alex Timbers', role: 'Director' }, { name: '', role: 'Book' }], 'x');
  assert.deepEqual(d.filter((x) => x.type === 'not-on-ibdb').map((x) => x.showName), ['Jeanine Tesori']);
});
