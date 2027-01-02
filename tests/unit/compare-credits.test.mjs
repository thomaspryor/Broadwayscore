import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { creditsForRoles, relatedComparisonPairs } = require('../../scripts/lib/compare-credits.js');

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
