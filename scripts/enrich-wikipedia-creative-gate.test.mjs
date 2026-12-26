import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildCreativeTeam } = require('./enrich-wikipedia-creative.js');

test('Wikipedia importer keeps real credits', () => {
  const team = buildCreativeTeam({ book: 'Joe Masteroff', music: 'John Kander', lyrics: 'Fred Ebb' }, 'musical');
  assert.deepEqual(team.map(m => m.name), ['Joe Masteroff', 'John Kander', 'Fred Ebb']);
});

test('Wikipedia importer drops sample and placeholder names (BRO-8655)', () => {
  assert.deepEqual(buildCreativeTeam({ playwright: 'John Doe' }, 'play'), []);
  assert.deepEqual(buildCreativeTeam({ book: 'TBA', music: 'Jane Smith', lyrics: 'Fred Ebb' }, 'musical').map(m => m.name), ['Fred Ebb']);
});
