// BRO-10448: land run 53061522633 was refused by toplevel-regression (the publish-date guard, about 20 s)
// after a CLEAN local check, because the local default left that gate out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { DEFAULT_GATES, LOCAL_SKIPPED_GATES } = require('../../scripts/lib/land-local-check.js');

test('the local pre-land check runs toplevel-regression by default', () => {
  assert.ok(DEFAULT_GATES.includes('toplevel-regression'));
  assert.equal(LOCAL_SKIPPED_GATES['toplevel-regression'], undefined);
});
