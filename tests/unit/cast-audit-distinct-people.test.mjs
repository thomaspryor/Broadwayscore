// One performer listed in both the opening and the current cast was counted twice, which turned
// Data Validation red for every push (2026-12-29, "Morgan Paulson").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { swappedNamePeople, distinctCastRows, validateCastExtraction } = require('../../scripts/lib/cast-extraction-guards.js');
const morgan = { name: 'Morgan Paulson', role: 'Midge' };

test('one performer listed twice is one person; two swapped names are two', () => {
  assert.equal(swappedNamePeople([morgan, { ...morgan }, { ...morgan, role: 'Caroler' }]).length, 1);
  assert.equal(swappedNamePeople([morgan, { name: 'Smith Anna' }, { name: 'Eric Fletcher' }, {}]).length, 2);
});

test('a repeated row counts once; the same singer in two roles still counts twice', () => {
  assert.equal(distinctCastRows([morgan, { ...morgan }]).length, 1);
  assert.equal(distinctCastRows([morgan, { ...morgan, role: 'Tosca' }]).length, 2);
});

test('the scraper check: a repeat passes, real swapped names and opera roles are still refused', () => {
  assert.equal(validateCastExtraction([morgan, { ...morgan }], 'A Christmas Carol').ok, true);
  assert.equal(validateCastExtraction([morgan, { name: 'Smith Anna', role: 'Fan' }], 'A Christmas Carol').ok, false);
  assert.equal(validateCastExtraction([{ name: 'A B', role: 'Tosca' }, { name: 'C D', role: 'La Traviata' }], 'A Christmas Carol').ok, false);
});

test('the corpus audit counts through the shared helpers, not raw rows', () => {
  const src = fs.readFileSync(new URL('../../scripts/audit-cast-contamination.js', import.meta.url), 'utf8');
  assert.match(src, /swappedNamePeople\(orphans\)/);
  assert.match(src, /distinctCastRows\(orphans\)/);
});
