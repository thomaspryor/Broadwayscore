import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Pill readability and the shared grid are pinned by compare-header-fit.test.mjs.
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { COMPARE_GRID } = require('../../src/components/compare/CompareShowHeader');
const page = readFileSync(new URL('../../src/app/compare/[shows]/page.tsx', import.meta.url), 'utf8');

test('comparison rows reserve space for the Performances label (BRO-10285)', () => {
  assert.match(COMPARE_GRID, /grid-cols-\[88px_/);
  assert.match(page, /label="Performances"/);
});
