// BRO-10124: tests that walk scripts/ or src/ are picked by rule, not by a hand list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const F = require('./land-fast-tests.js');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const fs = require('node:fs');
const GUARD = 'tests/unit/entity-decoder-range-guard.test.mjs';
const pick = (changed, scanTrees = true) => F.selectFastTests({
  changed, scanTrees, universe: F.universeFor(ROOT), invariants: [],
  readText: (f) => fs.readFileSync(path.join(ROOT, f), 'utf8'),
}).files.map((f) => f.file);

test('a diff that only adds a new script picks the tree-walking guard', () => {
  assert.ok(pick(['scripts/lib/some-new-file.js']).includes(GUARD));
  assert.ok(pick(['src/lib/some-new-file.ts']).includes(GUARD));
});

test('not picked for a diff outside the walked trees, or in the pre-push profile', () => {
  assert.ok(!pick(['docs/some-note.md']).includes(GUARD));
  assert.ok(!pick(['scripts/lib/some-new-file.js'], false).includes(GUARD));
});

test('treeScanRoots needs a real walk and the whole tree as root', () => {
  const walk = 'fs.readdirSync(d, { withFileTypes: true }); e.isDirectory();';
  assert.deepEqual(F.treeScanRoots(`const DIRS = ['scripts', 'src'];\n${walk}`), ['scripts', 'src']);
  assert.deepEqual(F.treeScanRoots("fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true })"), ['scripts']);
  // routine temp-dir cleanup is not a walk
  assert.deepEqual(F.treeScanRoots("path.join(ROOT, 'scripts'); fs.rmSync(tmp, { recursive: true })"), []);
  // one file deeper in the tree is not the tree
  assert.deepEqual(F.treeScanRoots(`path.join(ROOT, 'scripts', 'lib', 'x.js');\n${walk}`), []);
});

test('a branch edit to a data file CI overwrites is named', () => {
  const { coreOverlaidChanges } = require('./land-local-check.js');
  assert.deepEqual(coreOverlaidChanges(['data/awards.json', 'data/outlet-registry.json', 'scripts/a.js']), ['data/awards.json']);
});
