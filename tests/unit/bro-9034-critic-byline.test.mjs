// LIVE-DATA-LANE: resolves bylines through data/critic-registry.json (untracked core data), which bot commits change
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { displayCriticName } = require('../../scripts/lib/critic-display-name.js');
const { criticProfileKey } = require('../../scripts/lib/url-slug.js');

const page = (name, outlet) => criticProfileKey(displayCriticName(name, outlet));

test('photographer credit mixed into the Laura Jones byline resolves to her page', () => {
  assert.equal(page('Harlan Laura Jones', 'BroadwayWorld'), page('Laura Jones', 'BroadwayWorld'));
});

test('outlet suffix on the Caroline Crawford byline resolves to her page', () => {
  assert.equal(page('Caroline Crawford, Bay City News', 'localnewsmatters'), page('Caroline Crawford', 'localnewsmatters'));
});
