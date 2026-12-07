// BRO-8890: a static data-core import is resolved before file-level skips run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '../..');
const { collectNodeUnitTests, readOtherRunnerEntries } = require('../../scripts/lib/unit-test-collection.js');

test('direct TypeScript source imports are assigned to a compatible runner', () => {
  const other = new Set(readOtherRunnerEntries(root));
  const node = new Set(collectNodeUnitTests(root));
  const offenders = [];
  for (const name of fs.readdirSync(path.join(root, 'tests/unit'))) {
    if (!name.endsWith('.test.mjs')) continue;
    const rel = `tests/unit/${name}`;
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    const imports = [...source.matchAll(/(?:from\s*|import\s*\(\s*)['"](\.\.\/\.\.\/src\/[^'"]+)['"]/g)];
    if (imports.some(([, spec]) => !/\.(?:js|mjs|cjs|json)$/.test(spec)) && !other.has(rel)) offenders.push(rel);
    if (other.has(rel)) assert.ok(!node.has(rel), `${rel} also collected by plain node`);
  }
  assert.deepEqual(offenders, [], `source imports need a compatible runner: ${offenders.join(', ')}`);
});

test('London live-data test defers the data-core import until after its data skip', () => {
  const source = fs.readFileSync(path.join(root, 'tests/unit/london-seo-title-live-data.test.mjs'), 'utf8');
  assert.doesNotMatch(source, /from\s*['"]\.\.\/\.\.\/src\/lib\/data-core['"]/);
  assert.match(source, /skip:\s*skipUnlessData\(/);
  assert.match(source, /await import\(['"]\.\.\/\.\.\/src\/lib\/data-core['"]\)/);
});
