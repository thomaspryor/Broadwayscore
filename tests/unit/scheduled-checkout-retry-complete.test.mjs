// BRO-10272: every scheduled workflow bounds its root checkout and retries it once.
// A hung git fetch otherwise eats the whole job, which ends "cancelled" with no alert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { scheduledCheckoutAdvisory } = require('../../scripts/lib/root-checkout-retry.js');
const directory = new URL('../../.github/workflows/', import.meta.url);

test('no scheduled workflow has an unbounded root checkout', () => {
  const files = readdirSync(directory).filter(name => /\.ya?ml$/.test(name));
  assert.ok(files.length > 100);
  const rows = files.flatMap(file => scheduledCheckoutAdvisory(file, readFileSync(new URL(file, directory), 'utf8')));
  assert.deepEqual(rows, [], `add the retry (.github/workflows/CLAUDE.md, "Root checkout retry"):\n${rows.join('\n')}`);
});
