// BRO-8815: contract for skipUnlessData, plus a guard that every call site names
// a real private core-data path (a typo would silently skip a test forever).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { skipReasonFor, REPO_ROOT } from './core-data-present.mjs';

const require = createRequire(import.meta.url);
const { getLocalCopyFiles, getLocalSymlinkFiles } = require('./core-data-files.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

function tmpRoot(t, files) {
  const root = makeTmpDir(t, 'bro8815-');
  fs.mkdirSync(path.join(root, 'data'));
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), body);
  return root;
}

test('present data runs the test', (t) => {
  const root = tmpRoot(t, { 'data/shows.json': '[]' });
  assert.equal(skipReasonFor(['data/shows.json'], { root, env: {} }), false);
});

test('missing data skips with a reason naming every missing path', (t) => {
  const root = tmpRoot(t, {});
  const reason = skipReasonFor(['data/shows.json', 'data/reviews.json'], { root, env: {} });
  assert.match(reason, /data\/shows\.json, data\/reviews\.json/);
  assert.match(reason, /setup-local-data\.sh/);
});

test('an empty (truncated) file is NOT treated as absent: the test runs and fails loudly', (t) => {
  const root = tmpRoot(t, { 'data/shows.json': '' });
  assert.equal(skipReasonFor(['data/shows.json'], { root, env: {} }), false);
});

test('a dangling symlink is absent; an unreadable file is present (runs and fails loudly)', (t) => {
  const root = tmpRoot(t, { 'data/reviews.json': 'x' });
  fs.symlinkSync(path.join(root, 'no-such-target.json'), path.join(root, 'data', 'shows.json'));
  fs.chmodSync(path.join(root, 'data', 'reviews.json'), 0);
  assert.match(skipReasonFor(['data/shows.json'], { root, env: {} }), /data\/shows\.json/);
  assert.equal(skipReasonFor(['data/reviews.json'], { root, env: {} }), false);
  assert.match(skipReasonFor(['data/reviews.json/inner'], { root, env: {} }), /inner/); // ENOTDIR
});

test('under CI a missing file never skips: absence there is a real failure', (t) => {
  const root = tmpRoot(t, {});
  assert.equal(skipReasonFor(['data/shows.json'], { root, env: { CI: 'true' } }), false);
});

test('every skipUnlessData() call names a known private core-data path', () => {
  const known = new Set([...getLocalCopyFiles(), ...getLocalSymlinkFiles()].map((n) => `data/${n}`));
  known.add('data/review-texts');
  const libDir = path.join(REPO_ROOT, 'scripts', 'lib');
  const bad = [];
  let calls = 0;
  for (const name of fs.readdirSync(libDir)) {
    if (!name.endsWith('.test.mjs') || name === 'core-data-present.test.mjs') continue;
    const src = fs.readFileSync(path.join(libDir, name), 'utf8');
    for (const m of src.matchAll(/skipUnlessData\(([^)]*)\)/g)) {
      calls++;
      const args = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((a) => a[1]);
      if (!args.length) bad.push(`${name}: skipUnlessData() with no literal path`);
      for (const a of args) if (!known.has(a)) bad.push(`${name}: ${a}`);
    }
  }
  assert.ok(calls > 0, 'expected at least one call site');
  assert.deepEqual(bad, [], `unknown data paths (not in setup-local-data.sh COPY/SYMLINK lists):\n${bad.join('\n')}`);
});
