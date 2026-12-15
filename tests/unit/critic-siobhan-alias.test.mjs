import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { displayCriticName } = require('../../scripts/lib/critic-display-name.js');

test('the Metro transcription typo resolves to Siobhan Murphy', () => {
  assert.equal(displayCriticName('Slobhan Murphy', 'metrolondon'), 'Siobhan Murphy');
  assert.equal(displayCriticName('Siobhan Murphy', 'metrolondon'), 'Siobhan Murphy');
  assert.equal(displayCriticName('Nick Curtis', 'metrolondon'), 'Nick Curtis');
});
