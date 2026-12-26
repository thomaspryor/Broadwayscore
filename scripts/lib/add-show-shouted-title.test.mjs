// BRO-9317: a shouted add-show title ("THE FULL MONTY" from BroadwayWorld's regional listing) landed in shows.json,
// failed validate-data, and blocked every workflow that validates before pushing core data. add-show refuses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyAddShow } = require('./add-show-action.js');

const row = (title) => ({ id: 'the-full-monty-regional-2027', slug: 'the-full-monty-regional-2027', title,
  venue: 'San Jose Stage Company, San Jose, CA', status: 'upcoming', type: 'musical', category: 'regional',
  market: 'regional', openingDate: '2027-02-03', city: 'san-francisco-ca', localOnly: true });
const add = (title) => applyAddShow([], { show: row(title) }, { isRetired: () => false });

test('refuses a shouted multi-word title', () => {
  const r = add('THE FULL MONTY');
  assert.equal(r.ok, false);
  assert.match(r.reason, /looks shouted/);
});

test('accepts the cased title and genuine short all-caps titles', () => {
  assert.equal(add('The Full Monty').ok, true);
  assert.equal(add('SIX').ok, true);
  assert.equal(add('MJ').ok, true);
});
