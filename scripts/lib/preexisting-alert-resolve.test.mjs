import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { testFileOfKey, openKeysByFile } = createRequire(import.meta.url)('./preexisting-alert-resolve.js');

test('testFileOfKey reads the test file from a land-preexisting key', () => {
  assert.equal(testFileOfKey('land-preexisting:tests/unit/a.test.mjs::some test name'), 'tests/unit/a.test.mjs');
  assert.equal(testFileOfKey('land-preexisting:lint-workflows::lint-committed-pii'), null);
  assert.equal(testFileOfKey('land-preexisting:../x.test.mjs::t'), null);
  assert.equal(testFileOfKey('land:land/x'), null);
  assert.equal(testFileOfKey('land-preexisting:--x.test.mjs::t'), null);
  assert.equal(testFileOfKey(null), null);
});

test('openKeysByFile groups only open test-file keys', () => {
  const g = openKeysByFile({
    'land-preexisting:tests/unit/a.test.mjs::one': { status: 'open' },
    'land-preexisting:tests/unit/a.test.mjs::two': { status: 'open' },
    'land-preexisting:tests/unit/b.test.mjs::x': { status: 'resolved' },
    'land-preexisting:lint-workflows::y': { status: 'open' },
  });
  assert.deepEqual(g, { 'tests/unit/a.test.mjs': ['land-preexisting:tests/unit/a.test.mjs::one', 'land-preexisting:tests/unit/a.test.mjs::two'] });
});

test('needsTsx spots a plain-node run that failed only on TypeScript imports (BRO-9069 cousin)', async () => {
  const { needsTsx } = createRequire(import.meta.url)("./preexisting-alert-resolve.js");
  assert.equal(needsTsx("# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/src/lib/market-utils' imported from /repo/tests/unit/x.test.mjs"), true);
  assert.equal(needsTsx('TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts" for /repo/src/lib/a.ts'), true);
  assert.equal(needsTsx("Error: Cannot find module 'jsdom'"), false);
  assert.equal(needsTsx('AssertionError: expected 1 to equal 2'), false);
});
