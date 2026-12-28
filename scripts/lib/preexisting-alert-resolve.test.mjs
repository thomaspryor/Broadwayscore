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
  assert.equal(testFileOfKey('land-preexisting:tests/unit/box-office-status.test.ts::real data#0fff222ecc'), 'tests/unit/box-office-status.test.ts');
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

test('lint-workflows keys resolve only for bare gauntlet lints (BRO-9069 lint-committed-pii)', () => {
  const req = createRequire(import.meta.url);
  const { bareLintLabels, lintLabelOfKey, openKeysByLintLabel } = req('./preexisting-alert-resolve.js');
  const fs = req('fs');
  const real = bareLintLabels(fs.readFileSync(new URL('./land-gauntlet.sh', import.meta.url), 'utf8'));
  // Fails if the gauntlet's bare-lint loop changes shape and the parser silently finds nothing.
  assert.ok(real.size >= 20, `parsed ${real.size} bare lint labels from land-gauntlet.sh`);
  assert.ok(real.has('lint-committed-pii'));
  assert.ok(!real.has('actionlint') && !real.has('decayed-exemptions'));
  assert.equal(lintLabelOfKey('land-preexisting:lint-workflows::lint-committed-pii', real), 'lint-committed-pii');
  assert.equal(lintLabelOfKey('land-preexisting:lint-workflows::gitleaks-code-paths scanner-missing', real), null);
  assert.equal(lintLabelOfKey('land-preexisting:lint-workflows::../evil', new Set(['../evil'])), null);
  assert.equal(lintLabelOfKey('land-preexisting:lint-workflows::not-in-loop', real), null);
  assert.deepEqual(openKeysByLintLabel({
    'land-preexisting:lint-workflows::lint-committed-pii': { status: 'open' },
    'land-preexisting:lint-workflows::lint-resend-calls': { status: 'resolved' },
    'land-preexisting:tests/unit/a.test.mjs::x': { status: 'open' },
  }, real), { 'lint-committed-pii': ['land-preexisting:lint-workflows::lint-committed-pii'] });
});
