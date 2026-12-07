import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { decideLandDeploy, isSitePath, landedFiles } = require('./land-deploy-relevance.js');
const gate = require('./should-deploy-gate.js');

test('docs/workflow/test-only landing is skipped', () => {
  const d = decideLandDeploy({ files: ['.github/workflows/x.yml', 'docs/a.md', 'tests/unit/a.test.mjs', 'memory/m.md'] });
  assert.equal(d.dispatch, false);
});
test('any site path dispatches', () => {
  assert.equal(decideLandDeploy({ files: ['docs/a.md', 'src/a.tsx'] }).dispatch, true);
  assert.equal(decideLandDeploy({ files: ['scripts/x.js'] }).dispatch, true);
});
test('fails open on unknown, empty, disabled', () => {
  assert.equal(decideLandDeploy({ files: null }).dispatch, true);
  assert.equal(decideLandDeploy({ files: undefined }).dispatch, true);
  assert.equal(decideLandDeploy({ files: [] }).dispatch, true);
  assert.equal(decideLandDeploy({ files: ['docs/a.md'], disabled: true }).dispatch, true);
  assert.equal(decideLandDeploy({}).dispatch, true);
});
// Class guard: the matcher must agree with the gate's own SITE_PATHS, so the
// two cannot drift (a path the gate would build for must never be skipped here).
test('every gate SITE_PATHS entry counts as a site path', () => {
  for (const p of gate.SITE_PATHS) {
    const f = p.endsWith('/') ? `${p}some/file.x` : p;
    assert.equal(isSitePath(f), true, `${p} must be a site path`);
    assert.equal(decideLandDeploy({ files: ['docs/a.md', f] }).dispatch, true, p);
  }
});
test('landedFiles reads result files only for a landed+pushed result', () => {
  assert.deepEqual(landedFiles({ landed: true, pushed: true, files: ['a'] }), ['a']);
  assert.equal(landedFiles({ landed: true, pushed: false, files: [] }), null);
  assert.equal(landedFiles({ landed: false, pushed: true, files: ['a'] }), null);
  assert.equal(landedFiles(null), null);
  assert.equal(landedFiles({ landed: true, pushed: true }), null);
});
test('land.yml wires the filter fail-open and keeps the kill switches', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  assert.match(y, /id: deploy-relevance/);
  assert.match(y, /steps\.deploy-relevance\.outputs\.dispatch != 'false'/);
  assert.match(y, /LAND_DEPLOY_PATH_FILTER_DISABLED: \$\{\{ vars\.LAND_DEPLOY_PATH_FILTER_DISABLED \}\}/);
  assert.match(y, /vars\.LAND_DEPLOY_DISPATCH_DISABLED != 'true'/);
});
