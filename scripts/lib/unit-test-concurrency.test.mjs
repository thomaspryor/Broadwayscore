import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { unitTestConcurrency, DEFAULT_CAP } = require('./unit-test-concurrency.js');

test('a many-core machine is capped, not left at cores - 1', () => {
  assert.equal(unitTestConcurrency({ env: {}, cpus: 24 }), DEFAULT_CAP);
  assert.equal(unitTestConcurrency({ env: {}, cpus: 64 }), DEFAULT_CAP);
});

test('a small machine keeps cores - 1, never below 1', () => {
  assert.equal(unitTestConcurrency({ env: {}, cpus: 4 }), 3);
  assert.equal(unitTestConcurrency({ env: {}, cpus: 2 }), 1);
  assert.equal(unitTestConcurrency({ env: {}, cpus: 1 }), 1);
  assert.equal(unitTestConcurrency({ env: {}, cpus: NaN }), 1);
});

test('UNIT_TEST_CONCURRENCY overrides when valid and is ignored when not', () => {
  assert.equal(unitTestConcurrency({ env: { UNIT_TEST_CONCURRENCY: '2' }, cpus: 24 }), 2);
  assert.equal(unitTestConcurrency({ env: { UNIT_TEST_CONCURRENCY: '0' }, cpus: 24 }), DEFAULT_CAP);
  assert.equal(unitTestConcurrency({ env: { UNIT_TEST_CONCURRENCY: 'lots' }, cpus: 24 }), DEFAULT_CAP);
  assert.equal(unitTestConcurrency({ env: { UNIT_TEST_CONCURRENCY: '' }, cpus: 24 }), DEFAULT_CAP);
});

test('run-unit-tests.js passes the cap to both batches', () => {
  const src = readFileSync(new URL('../run-unit-tests.js', import.meta.url), 'utf8');
  assert.match(src, /unitTestConcurrency\(/);
  assert.equal((src.match(/--test-concurrency=/g) || []).length, 2, 'node and tsx batches both capped');
});
