import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { findUnresolvedCallers, ALLOWLIST } = require('./alert-families-resolve-guard');

test('new alert callers include a resolution path', () => {
  assert.deepEqual(findUnresolvedCallers(path.resolve(import.meta.dirname, '../..')), []);
  for (const reason of Object.values(ALLOWLIST)) assert.ok(reason.trim());
});
