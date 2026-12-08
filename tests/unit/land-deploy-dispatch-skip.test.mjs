import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { decideLandDeploy, isSitePath, landedFiles, newestDeploy } = require('../../scripts/lib/land-deploy-relevance.js');
const gate = require('../../scripts/lib/should-deploy-gate.js');

const fresh = { sha: 'abc12345', ageMin: 10 };
const docs = ['docs/a.md', '.github/workflows/x.yml', 'tests/unit/a.test.mjs', 'memory/m.md'];

test('docs-only landing with a fresh, current live deploy is skipped', () => {
  assert.equal(decideLandDeploy({ files: docs, deploy: fresh, pendingFiles: ['docs/old.md'] }).dispatch, false);
});
test('docs-only landing still dispatches when live is behind main on a site path (BRO-8913 replay failure)', () => {
  assert.equal(decideLandDeploy({ files: docs, deploy: fresh, pendingFiles: ['docs/old.md', 'src/app/page.tsx'] }).dispatch, true);
});
test('any site path in the landing dispatches', () => {
  assert.equal(decideLandDeploy({ files: ['docs/a.md', 'src/a.tsx'], deploy: fresh, pendingFiles: [] }).dispatch, true);
  assert.equal(decideLandDeploy({ files: ['scripts/x.js'], deploy: fresh, pendingFiles: [] }).dispatch, true);
});
test('stale deploy dispatches (core-data blind spot bound)', () => {
  assert.equal(decideLandDeploy({ files: docs, deploy: { sha: 'a', ageMin: 46 }, pendingFiles: [] }).dispatch, true);
  assert.equal(decideLandDeploy({ files: docs, deploy: { sha: 'a', ageMin: 46 }, pendingFiles: [], maxAgeMin: 90 }).dispatch, false);
});
test('fails open on every unknown', () => {
  for (const o of [
    { files: null }, { files: undefined }, { files: [] }, {},
    { files: docs, deploy: null, pendingFiles: [] },
    { files: docs, deploy: fresh, pendingFiles: null },
    { files: docs, deploy: { sha: 'a', ageMin: NaN }, pendingFiles: [] },
    { files: docs, deploy: fresh, pendingFiles: [], disabled: true },
  ]) assert.equal(decideLandDeploy(o).dispatch, true, JSON.stringify(o));
});
// Class guard: the matcher must agree with the gate's own SITE_PATHS so they cannot drift.
test('every gate SITE_PATHS entry counts as a site path', () => {
  for (const p of gate.SITE_PATHS) {
    const f = p.endsWith('/') ? `${p}some/file.x` : p;
    assert.equal(isSitePath(f), true, `${p} must be a site path`);
    assert.equal(decideLandDeploy({ files: ['docs/a.md', f], deploy: fresh, pendingFiles: [] }).dispatch, true, p);
  }
});
test('landedFiles reads only landed+pushed results', () => {
  assert.deepEqual(landedFiles({ landed: true, pushed: true, files: ['a'] }), ['a']);
  assert.equal(landedFiles({ landed: true, pushed: false, files: [] }), null);
  assert.equal(landedFiles({ landed: false, pushed: true, files: ['a'] }), null);
  assert.equal(landedFiles(null), null);
});
test('newestDeploy needs a successful deploy job, skips gate skips and pre-warm runs', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const runs = [
    { id: 1, status: 'completed', conclusion: 'success', head_sha: 'skipme', updated_at: '2026-12-08T11:59:00Z' },
    { id: 2, status: 'completed', conclusion: 'success', display_title: 'pre-warm x', head_sha: 'prewarm', updated_at: '2026-12-08T11:58:00Z' },
    { id: 3, status: 'completed', conclusion: 'success', head_sha: 'real', updated_at: '2026-12-08T11:50:00Z' },
    { id: 4, status: 'completed', conclusion: 'success', head_sha: 'superseded', updated_at: '2026-12-08T11:49:00Z' },
  ];
  const smoke = (c) => [{ name: 'Smoke test production', conclusion: c }];
  const jobs = {
    1: [{ name: 'deploy', conclusion: 'skipped', steps: [] }],
    2: [{ name: 'deploy', conclusion: 'success', steps: smoke('success') }],
    3: [{ name: 'deploy', conclusion: 'success', steps: smoke('success') }],
    4: [{ name: 'deploy', conclusion: 'success', steps: smoke('skipped') }], // superseded run
  };
  const d = newestDeploy(runs, (r) => jobs[r.id], now);
  assert.equal(d.sha, 'real');
  assert.equal(Math.round(d.ageMin), 10);
  assert.equal(newestDeploy([], () => [], now), null);
  assert.equal(newestDeploy(runs, () => { throw new Error('x'); }, now), null);
});
test('land.yml wires the filter fail-open and keeps the kill switches', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  assert.match(y, /id: deploy-relevance/);
  assert.match(y, /steps\.deploy-relevance\.outputs\.dispatch != 'false'/);
  assert.match(y, /LAND_DEPLOY_PATH_FILTER_DISABLED: \$\{\{ vars\.LAND_DEPLOY_PATH_FILTER_DISABLED \}\}/);
  assert.match(y, /vars\.LAND_DEPLOY_DISPATCH_DISABLED != 'true'/);
});
test('recency bound never exceeds the gate min interval (clocks differ, bound must stay tight)', async () => {
  const { DEFAULT_MAX_DEPLOY_AGE_MIN } = require('../../scripts/lib/land-deploy-relevance.js');
  assert.ok(DEFAULT_MAX_DEPLOY_AGE_MIN <= gate.DEFAULT_MIN_INTERVAL_MIN);
});
test('land-branch computes landed files with --no-renames so a rename shows both names', () => {
  const y = fs.readFileSync(new URL('../../scripts/lib/land-branch.js', import.meta.url), 'utf8');
  assert.equal(/'diff', '--name-only', `\$\{baseSha\}\.\.\.HEAD`/.test(y), false);
  assert.match(y, /'diff', '--name-only', '--no-renames', `\$\{baseSha\}\.\.\.HEAD`/);
});
test('relevance helper reads previous_filename from compare', () => {
  const y = fs.readFileSync(new URL('../../scripts/lib/land-deploy-relevance.js', import.meta.url), 'utf8');
  assert.match(y, /previous_filename/);
});
test('workflow passes the gate settings and the helper compares against current main', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  assert.match(y, /GATE_DISABLED: \$\{\{ vars\.DEPLOY_GATE_DISABLED \}\}/);
  assert.match(y, /GATE_MIN_INTERVAL_MIN: \$\{\{ vars\.DEPLOY_MIN_INTERVAL_MIN \}\}/);
  const h = fs.readFileSync(new URL('../../scripts/lib/land-deploy-relevance.js', import.meta.url), 'utf8');
  assert.match(h, /compare\/\$\{deploy\.sha\}\.\.\.main/);
  assert.match(h, /'identical'/);
});
test('pendingFromCompare: identical is a clean skip case, renames show both names, unusable fails open', async () => {
  const { pendingFromCompare } = require('../../scripts/lib/land-deploy-relevance.js');
  assert.deepEqual(pendingFromCompare({ status: 'identical', files: [] }), []);
  assert.deepEqual(pendingFromCompare({ status: 'ahead', files: [{ filename: 'docs/x.tsx', previous_filename: 'src/x.tsx' }] }), ['docs/x.tsx', 'src/x.tsx']);
  assert.equal(decideLandDeploy({ files: docs, deploy: fresh, pendingFiles: pendingFromCompare({ status: 'ahead', files: [{ filename: 'docs/x.tsx', previous_filename: 'src/x.tsx' }] }) }).dispatch, true);
  for (const bad of [null, {}, { status: 'diverged', files: [] }, { status: 'behind', files: [] }, { status: 'ahead' }, { status: 'ahead', files: new Array(300).fill({ filename: 'a' }) }]) assert.equal(pendingFromCompare(bad), null);
});
