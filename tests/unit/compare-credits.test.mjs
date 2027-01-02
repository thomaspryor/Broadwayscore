import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { creditsForRoles, writerCredits, relatedComparisonPairs } = require('../../scripts/lib/compare-credits.js');

test('every credit for a role is returned, once each (Lion King book)', () => {
  const team = [
    { name: 'Roger Allers', role: 'Book' },
    { name: 'Irene Mecchi', role: 'Book' },
    { name: 'Roger Allers', role: 'Writer' },
    { name: 'Julie Taymor', role: 'Director' },
  ];
  assert.deepEqual(creditsForRoles(team, ['Book', 'Writer']).map((m) => m.name), ['Roger Allers', 'Irene Mecchi']);
  assert.deepEqual(creditsForRoles(undefined, ['Book']), []);
});

test('combined credits count for each role; music direction is not music', () => {
  const team = [
    { name: 'Trey Parker', role: 'Director' },
    { name: 'Casey Nicholaw', role: 'Director & Choreographer' },
    { name: 'Matt Cowart', role: 'Co-Director' },
    { name: 'Fred Ebb', role: 'Book & Lyrics' },
    { name: 'MD', role: 'Music Direction' },
    { name: 'Mover', role: 'Movement Director' },
  ];
  assert.deepEqual(creditsForRoles(team, ['Director']).map((m) => m.name), ['Trey Parker', 'Casey Nicholaw', 'Matt Cowart']);
  assert.deepEqual(creditsForRoles(team, ['Book']).map((m) => m.name), ['Fred Ebb']);
  assert.deepEqual(creditsForRoles(team, ['Music']), []);
});

test('related comparisons: shared show first, never the current pair, filled to the limit', () => {
  const pairs = [['a', 'b'], ['c', 'd'], ['b', 'c'], ['e', 'f']];
  assert.deepEqual(relatedComparisonPairs(pairs, ['b', 'a'], 2), [['b', 'c'], ['c', 'd']]);
  assert.deepEqual(relatedComparisonPairs(pairs, ['x', 'y'], 1), [['a', 'b']]);
});

test('compare page and show structured data use the shared helpers', () => {
  const page = readFileSync(new URL('../../src/app/compare/[shows]/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /creditsForRoles\(show\.creativeTeam, roles\)/);
  assert.doesNotMatch(page, /creativeTeam\?\.find\(/);
  assert.match(page, /relatedComparisonPairs\(/);
  const seo = readFileSync(new URL('../../src/lib/seo.ts', import.meta.url), 'utf8');
  assert.match(seo, /creditsForRoles\(show\.creativeTeam, \['Director'\]\)/);
});

test('a musical trusts its Book credit, a play its Playwright', () => {
  const names = (team, type) => writerCredits(team, type).map((m) => m.name);
  // Moulin Rouge!: the film's writers are filed as Playwright.
  assert.deepEqual(names([{ name: 'Baz Luhrmann', role: 'Playwright' }, { name: 'John Logan', role: 'Book' }], 'musical'), ['John Logan']);
  // The Lifespan of a Fact: Book is the source book's author.
  assert.deepEqual(names([{ name: "John D'Agata", role: 'Book' }, { name: 'Jeremy Kareken', role: 'Playwright' }], 'play'), ['Jeremy Kareken']);
  assert.deepEqual(names([{ name: 'A', role: 'Book' }, { name: 'B', role: 'Writer' }], 'musical'), ['A', 'B']);
  assert.deepEqual(names([{ name: 'Only Book', role: 'Book' }], 'play'), ['Only Book']);
  assert.deepEqual(names(undefined, 'play'), []);
});

test('"X and Friends" is dropped only when X is credited too', () => {
  const both = [{ name: 'Max Martin and Friends', role: 'Music & Lyrics' }, { name: 'Max Martin', role: 'Music & Lyrics' }];
  assert.deepEqual(creditsForRoles(both, ['Music']).map((m) => m.name), ['Max Martin']);
  assert.equal(creditsForRoles(both.slice(0, 1), ['Music']).length, 1);
  // X credited only for another job does not remove the Music credit.
  const other = [both[0], { name: 'Max Martin', role: 'Orchestrations' }];
  assert.deepEqual(creditsForRoles(other, ['Music']).map((m) => m.name), ['Max Martin and Friends']);
});
