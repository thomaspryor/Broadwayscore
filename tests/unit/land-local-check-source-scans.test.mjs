// BRO-10426: the local verdict must include the regression source scans.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseArgs, prepareLocalScope } = require('../../scripts/lib/land-local-check.js');
const { listToplevelRegressionTests } = require('../../scripts/lib/land-gauntlet-toplevel-list.js');

test('default and full local checks include the gate that runs the publish-date scan', () => {
  assert.ok(parseArgs([]).gates.includes('toplevel-regression'));
  assert.ok(parseArgs(['--all']).gates.includes('toplevel-regression'));
  assert.ok(listToplevelRegressionTests().includes('scripts/test-ordinal-publishdate-guards.js'));
});

test('default scope does not silently exclude the regression scripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-scans-'));
  try {
    prepareLocalScope('.', 'base', 'head', dir, {
      select: () => ({ files: [{ gate: 'unit-tests-node', file: 'tests/unit/example.test.mjs' }] }),
    });
    assert.equal(fs.existsSync(path.join(dir, 'toplevel-regression.files')), false);
    assert.equal(prepareLocalScope('.', 'base', 'head', dir, { full: true }).dir, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
