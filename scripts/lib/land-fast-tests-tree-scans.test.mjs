// BRO-10124: tests that walk scripts/ or src/ are picked by rule, not by a hand list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const F = require('./land-fast-tests.js');
const fs = require('node:fs');
const os = require('node:os');
const { fileURLToPath } = require('node:url');
const { execFileSync } = require('node:child_process');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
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
  assert.deepEqual(F.treeScanRoots("path.join(ROOT, 'scripts'); fs.mkdirSync(tmp, { recursive: true })"), []);
  // one file deeper in the tree is not the tree
  assert.deepEqual(F.treeScanRoots(`path.join(ROOT, 'scripts', 'lib', 'x.js');\n${walk}`), []);
});

test('a branch edit to a data file CI overwrites is named', () => {
  const { coreOverlaidChanges } = require('./land-local-check.js');
  assert.deepEqual(coreOverlaidChanges(['data/awards.json', 'data/outlet-registry.json', 'scripts/a.js']), ['data/awards.json']);
});

test('other ways of naming the whole tree count', () => {
  const walk = 'fs.readdirSync(d); e.isDirectory();';
  for (const src of [
    "path.join(process.cwd(), 'scripts')",
    "['ls-files', 'scripts/*.js']",
    "['scripts', 'tests'].flatMap(walk)",
    "new URL('../../scripts/', import.meta.url)",
  ]) assert.deepEqual(F.treeScanRoots(`${src};\n${walk}`), ['scripts'], src);
});

test('selectForTree turns the rule on for the ci profile only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
  fs.mkdirSync(path.join(dir, 'scripts/lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts/lib/walker.test.mjs'), "const DIRS = ['scripts'];\nfs.readdirSync(d, { recursive: true });\n");
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(dir, 'scripts/lib/zz.js'), '1;\n');
  git('add', '-A'); git('commit', '-qm', 'new file');
  const names = (profile) => F.selectForTree(dir, 'HEAD~1', 'HEAD', { profile, useGraph: false }).files.map((f) => f.file);
  assert.ok(names('ci').includes('scripts/lib/walker.test.mjs'));
  assert.ok(!names('local').includes('scripts/lib/walker.test.mjs'));
});

test('a flat listing held in scriptsDir counts, a listing inside the tree does not (BRO-10447)', () => {
  assert.deepEqual(F.treeScanRoots("const scriptsDir = path.join(here, '..', '..', 'scripts');\nfs.readdirSync(scriptsDir)"), ['scripts']);
  assert.deepEqual(F.treeScanRoots("const scriptsLib = path.join(here, '..', '..', 'scripts', 'lib');\nfs.readdirSync(scriptsLib)"), []);
  const picked = pick(['scripts/some-new-script.js']);
  assert.ok(picked.includes('tests/unit/create-or-merge-callers-sweep.test.mjs'));
  assert.ok(F.INVARIANT_TESTS.includes('tests/unit/text-fetched-at-stamp-audit.test.mjs'));
});
