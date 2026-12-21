import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findProblems } = require('./node-modules-completeness.js');

function fixture(build) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nmc-'));
  for (const n of ['next', 'cheerio', 'tsx']) { fs.mkdirSync(path.join(d, 'node_modules', n, 'dist'), { recursive: true }); fs.writeFileSync(path.join(d, 'node_modules', n, 'package.json'), '{}'); fs.writeFileSync(path.join(d, 'node_modules', n, 'index.js'), ''); }
  fs.writeFileSync(path.join(d, 'node_modules/tsx/dist/a.cjs'), 'require("./chunk.cjs");');
  fs.writeFileSync(path.join(d, 'node_modules/tsx/dist/chunk.cjs'), '');
  build?.(d);
  return d;
}

test('complete install has no problems', () => assert.deepEqual(findProblems(fixture()), []));
test('missing next and cheerio are named', () => {
  const d = fixture((x) => { fs.rmSync(path.join(x, 'node_modules/next'), { recursive: true }); fs.rmSync(path.join(x, 'node_modules/cheerio'), { recursive: true }); });
  assert.deepEqual(findProblems(d), ['next not installed', 'cheerio not installed']);
});
test('a missing tsx chunk is named', () => {
  const d = fixture((x) => fs.rmSync(path.join(x, 'node_modules/tsx/dist/chunk.cjs')));
  assert.match(findProblems(d)[0], /chunk missing: tsx\/dist\/chunk\.cjs/);
});
test('a chunk missing from a nested dist dir is named, resolved against the importing file', () => {
  const d = fixture((x) => { fs.mkdirSync(path.join(x, 'node_modules/tsx/dist/cjs'), { recursive: true }); fs.writeFileSync(path.join(x, 'node_modules/tsx/dist/cjs/i.cjs'), 'require("../gone.cjs");'); });
  assert.match(findProblems(d).join(), /chunk missing: tsx\/dist\/gone\.cjs \(loaded by dist\/cjs\/i\.cjs\)/);
});
test('an empty tsx dist is a problem', () => {
  const d = fixture((x) => { fs.rmSync(path.join(x, 'node_modules/tsx/dist'), { recursive: true }); fs.mkdirSync(path.join(x, 'node_modules/tsx/dist')); });
  assert.match(findProblems(d)[0], /dist \(empty or missing\)/);
});
test('a package whose entry point does not resolve is a problem', () => {
  const d = fixture();
  const resolve = (n) => { if (n === 'next') { const e = new Error('x'); e.code = 'MODULE_NOT_FOUND'; throw e; } };
  assert.match(findProblems(d, { resolve })[0], /^next entry point does not resolve/);
});
test('the real install in this checkout is checked without crashing', (t) => {
  const root = path.join(import.meta.dirname, '..', '..');
  // A sparse job worktree has no install at all; that is not this check's
  // subject and used to block its landing (BRO-9646).
  if (!fs.existsSync(path.join(root, 'node_modules'))) return t.skip('no node_modules in this checkout');
  assert.deepEqual(findProblems(root).filter((p) => /not installed/.test(p)), []);
});
