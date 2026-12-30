/**
 * Rule (bro-10307): a step that does `cd <subdir>` and then calls a
 * repo-relative scripts/ path exits 127. audit-cross-production.yml lost its
 * weekly audit commit that way, hidden by continue-on-error.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { findCdThenRepoScript } = require('../../scripts/audit-workflow-hygiene.js');
const wf = (...run) => `jobs:\n  j:\n    steps:\n      - name: Save\n        run: |\n${run.map((l) => `          ${l}`).join('\n')}\n      - name: Next\n        run: bash scripts/x.sh\n`;

test('flags cd into a subfolder, then a repo-relative script', () => {
  const hits = findCdThenRepoScript(wf('cd data/audit', 'echo hi', 'bash scripts/lib/push-with-retry.sh'));
  assert.deepEqual(hits.map((h) => h.dir), ['data/audit']);
});

test('flags the one-line forms', () => {
  assert.equal(findCdThenRepoScript(wf('cd data/audit && bash scripts/lib/push-with-retry.sh')).length, 1);
  assert.equal(findCdThenRepoScript('      - name: X\n        run: cd web && node scripts/y.js\n').length, 1);
  assert.equal(findCdThenRepoScript(wf('cd data && node --max-old-space-size=8192 scripts/a.js')).length, 1);
  assert.deepEqual(findCdThenRepoScript(wf('cd data/audit && ls && cd - && node scripts/a.js')), []);
});

test('returning to the root, a subshell, an absolute path and the next step all pass', () => {
  assert.deepEqual(findCdThenRepoScript(wf('cd data/audit', 'cd -', 'bash scripts/a.sh')), []);
  assert.deepEqual(findCdThenRepoScript(wf('(cd head && npm ci)', 'node scripts/a.js')), []);
  assert.deepEqual(findCdThenRepoScript(wf('cd "$GITHUB_WORKSPACE"', 'node scripts/a.js')), []);
  assert.deepEqual(findCdThenRepoScript(wf('cd data/audit', 'ls')), []);
});

test('audit-cross-production.yml saves from the repo root', () => {
  const raw = readFileSync(new URL('../../.github/workflows/audit-cross-production.yml', import.meta.url), 'utf8');
  assert.deepEqual(findCdThenRepoScript(raw), []);
});
