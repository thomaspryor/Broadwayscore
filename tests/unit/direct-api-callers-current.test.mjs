// BRO-9875: make the legacy callers visible and prevent new unreviewed uses.
// Remove each "Pending" exception after its caller has passed the old/new comparison.
// "Not a migration item:" entries are callers with no request shape to migrate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { legacyPins, inventory } = require('../../scripts/lib/direct-api-callers-current.js');
const exceptions = require('../../scripts/lib/direct-api-callers-exceptions.json');
const root = fileURLToPath(new URL('../..', import.meta.url));

test('legacy direct API pins have a listed reason', () => {
  const found = inventory(root);
  const unlisted = found.filter(key => !exceptions[key] || !exceptions[key].trim());
  const stale = Object.keys(exceptions).filter(key => !found.includes(key));
  assert.deepEqual(unlisted, [], `Unlisted legacy pins: ${unlisted.join(', ')}`);
  assert.deepEqual(stale, [], `Remove stale exceptions: ${stale.join(', ')}`);
});

test('inventory catches import forms and ignores comments and scoring pins', () => {
  assert.deepEqual(legacyPins(`
    // const { CLAUDE_OPUS } = require('./models');
    const { CLAUDE_HAIKU: old, SCORING_OPUS } = require('./models.js');
    const { CLAUDE_SONNET } = _require('../lib/models');
    import { CLAUDE_OPUS as opus } from './models';
    const other = MODELS['CLAUDE_HAIKU'];
  `), ['CLAUDE_HAIKU', 'CLAUDE_OPUS', 'CLAUDE_SONNET']);
  assert.deepEqual(legacyPins("const x = require('./models').SCORING_SONNET;"), []);
});
