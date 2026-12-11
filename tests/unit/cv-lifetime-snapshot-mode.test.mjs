import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { shouldWriteSnapshot } = require('../../scripts/lib/cv-lifetime-snapshot-mode.js');

test('check-only and single-show runs never write a lifetime snapshot', () => {
  assert.equal(shouldWriteSnapshot(['--json', '--check-only'], null), false);
  assert.equal(shouldWriteSnapshot(['--no-snapshot'], null), false);
  assert.equal(shouldWriteSnapshot([], 'some-show'), false);
  assert.equal(shouldWriteSnapshot(['--json'], null), true);
});
