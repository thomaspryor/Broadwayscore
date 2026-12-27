// BRO-8890: pin the measured data-dependent file in the existing bare-worktree guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const file = new URL('./nyt-roundup-discovery.test.mjs', import.meta.url);
const guard = new URL('../../scripts/lib/skip-file-unless-core-data.test.mjs', import.meta.url);

test('the roundup live-data tests are protected in a bare checkout', () => {
  const first = readFileSync(file, 'utf8').split('\n').find(line => /^\s*import\s/.test(line));
  assert.match(first || '', /skip-file-unless-core-data\.mjs/);
  assert.match(readFileSync(guard, 'utf8'), /'nyt-roundup-discovery\.test\.mjs'/);
});
