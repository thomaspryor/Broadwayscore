import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { matchShowId, mergeExtracted, invalidReason, shortOutlet, isActive, parseLlmJson } = require('./discover-collection-lists.js');

const SHOWS = [
  { id: 'downstate-2026', title: 'Downstate', category: 'broadway', openingDate: '2026-04-01' },
  { id: 'othello-a', title: 'Othello', category: 'off-broadway', openingDate: '2026-05-03' },
  { id: 'othello-b', title: 'Othello', category: 'off-broadway', openingDate: '2026-11-07' },
  { id: 'wild-party', title: 'Encores! The Wild Party', category: 'off-broadway', openingDate: '2026-03-18' },
  { id: 'downstate-london', title: 'Downstate', category: 'west-end', openingDate: '2026-02-01' },
  { id: 'old-show', title: 'Old Show', category: 'broadway', openingDate: '2019-01-01', closingDate: '2020-01-01' },
];

test('matches a unique New York show by title, never a London one', () => {
  assert.equal(matchShowId('Downstate', SHOWS, 2026), 'downstate-2026');
  assert.equal(matchShowId('The Wild Party', SHOWS, 2026), 'wild-party');
});

test('two productions with one title stay unmatched', () => {
  assert.equal(matchShowId('Othello', SHOWS, 2026), null);
});

test('a show that closed before the year does not match', () => {
  assert.equal(matchShowId('Old Show', SHOWS, 2026), null);
});

test('merge adds new lists, skips ones already present and invented ones', () => {
  const collection = { year: 2026, lists: [{ id: 'nyt-helen-shaw', outlet: 'The New York Times', critic: 'Helen Shaw', url: 'https://x', entries: [] }] };
  const extracted = [
    { outlet: 'New York Times', critic: 'Helen Shaw', url: 'https://x', entries: ['A', 'B', 'C'] },
    { outlet: 'Slant', critic: 'Dan Rubins', url: 'https://slant/x', ranked: true, entries: ['Downstate', 'Othello', 'Downstate', 'Gone'] },
    { outlet: 'Nobody', critic: '', url: 'https://n', entries: ['A', 'B', 'C'] },
    { outlet: 'Time Out', critic: 'Adam Feldman', url: 'https://t', entries: ['A'] },
  ];
  const { collection: out, added, skipped } = mergeExtracted(collection, extracted, SHOWS, '2026-12-12');
  assert.equal(added.length, 1);
  assert.equal(added[0].id, 'slnt-dan-rubins');
  assert.equal(added[0].entries.length, 3, 'a title named twice counts once');
  assert.deepEqual(added[0].entries.map(e => e.showId), ['downstate-2026', null, null]);
  assert.equal(out.lists.length, 2);
  assert.equal(skipped.length, 2);
});

test('validation and helpers', () => {
  assert.equal(invalidReason({ outlet: 'A', critic: 'B', url: 'ftp://x', entries: ['a', 'b', 'c'] }), 'missing url');
  assert.equal(shortOutlet('The Wall Street Journal'), 'WSJ');
  assert.equal(shortOutlet('Chicago Reader'), 'CR');
  assert.equal(isActive({ kind: 'critic-lists', autoDiscover: { activeFrom: '2026-11-20', activeUntil: '2027-01-31' } }, '2027-02-01'), false);
  assert.equal(isActive({ kind: 'critic-lists', autoDiscover: { activeFrom: '2026-11-20', activeUntil: '2027-01-31' } }, '2026-12-11'), true);
  assert.deepEqual(parseLlmJson('```json\n{"lists":[{"outlet":"x"}]}\n```'), [{ outlet: 'x' }]);
  assert.deepEqual(parseLlmJson('nope'), []);
});

test('the matcher agrees with every hand-checked match in best-of-2026', () => {
  const fs = require('fs');
  if (!fs.existsSync(new URL('../data/shows.json', import.meta.url))) return; // CI without core data
  const raw = require('../data/shows.json');
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const c = require('../data/collections.json').collections['best-of-2026'];
  for (const l of c.lists) for (const e of l.entries) {
    if (e.showId) assert.equal(matchShowId(e.title, shows, 2026), e.showId, e.title);
  }
});

test('search hits: best-of pages for the year only', () => {
  const { isListCandidate } = require('./discover-collection-lists.js');
  assert.equal(isListCandidate('https://ew.com/the-10-best-broadway-shows-of-2026-1', '', 2026), true);
  assert.equal(isListCandidate('https://x.com/a', 'Best Theater of 2025', 2026), false);
  assert.equal(isListCandidate('https://forum.broadwayworld.com/thread/2026--The-Best', '', 2026), false);
  assert.equal(isListCandidate('https://broadwayscorecard.com/guides/best-broadway-shows-2026', '', 2026), false);
});

test('cleanUrl drops tracking params; social posts are not candidates', () => {
  const { cleanUrl, isListCandidate } = require('./discover-collection-lists.js');
  assert.equal(cleanUrl('https://ew.com/a-2026?srsltid=abc#x'), 'https://ew.com/a-2026');
  assert.equal(isListCandidate('https://www.facebook.com/x/posts/best-theater-of-2026', '', 2026), false);
});
