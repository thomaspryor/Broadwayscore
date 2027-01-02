// BRO-9183: a review that gets its critic's name may be a copy of that critic's review at another outlet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { flagCopiesAfterNaming } = require('./flag-copies-after-naming.js');
const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('checks each touched show once, in one run, and reports what it flagged', () => {
  const calls = [];
  const n = flagCopiesAfterNaming(['a', 'b', 'a'], (ids) => { calls.push(ids); return { status: 0, stdout: 'New syndicated duplicates found: 1\n' }; });
  assert.equal(n, 1);
  assert.deepEqual(calls, [['a', 'b']]);
});

test('nothing named, nothing run; a check that broke says so instead of reading as clean', () => {
  assert.equal(flagCopiesAfterNaming([], () => { throw new Error('must not run'); }), 0);
  assert.equal(flagCopiesAfterNaming(['a'], () => ({ status: 1, stdout: '', stderr: 'boom' })), null);
  assert.equal(flagCopiesAfterNaming(['a'], () => ({ status: 0, stdout: '' })), null);
});

test('every job that puts a page byline on a review looks for copies afterwards', () => {
  const jobs = fs.readdirSync(scripts).filter((f) => f.endsWith('.js') && /\bapplyPageByline\(/.test(fs.readFileSync(path.join(scripts, f), 'utf8')));
  assert.ok(jobs.length >= 4, `found only ${jobs}`);
  const missing = jobs.filter((f) => !/flagCopiesAfterNaming\(/.test(fs.readFileSync(path.join(scripts, f), 'utf8')));
  assert.deepEqual(missing, []);
});
