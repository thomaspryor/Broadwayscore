// BRO-9137 class guard: the page-size cap must be measured BEFORE a land, not
// only after it reaches main (BRO-7830, BRO-8416, BRO-9120 all went red on main).
// Run: node --test tests/unit/bundle-size-preland-guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { touchesBundle, WORKFLOW_PATH_GLOBS } = require('../../scripts/lib/bundle-size-relevant-paths.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('land.yml measures bundle size before landing', () => {
  const land = read('.github/workflows/land.yml');
  const i = land.indexOf('name: Check bundle size before landing');
  assert.ok(i > 0, 'land.yml lost its pre-land bundle-size step');
  const block = land.slice(i, i + 2500);
  assert.match(block, /check-bundle-size\.js --ci/);
  assert.match(block, /bundle-size-relevant-paths\.js --base/);
  assert.ok(i > land.indexOf('name: Run the gauntlet on the rebased branch'));
  // BRO-9319: off the Checks critical path. It runs in the parallel e2e-local
  // job, after every E2E step (its own build must not touch the judged tree),
  // and never in the Checks job, where it added ~6 min to every site landing.
  const e2e = land.indexOf('\n  e2e-local:\n');
  const landJob = land.indexOf('\n  land:\n');
  assert.ok(e2e > 0 && landJob > e2e, 'land.yml lost its e2e-local or land job');
  assert.ok(i > e2e && i < landJob, 'bundle-size step must live in the e2e-local job');
  assert.ok(i > land.indexOf('name: Keep the E2E report'), 'bundle-size step must run after the E2E steps');
  assert.equal(land.split('name: Check bundle size before landing').length, 2, 'exactly one bundle-size step');
  assert.match(block, /HEAD is not the rebased tip/);
});

test('check-performance.yml paths: equals the shared relevance list', () => {
  const wf = read('.github/workflows/check-performance.yml');
  const m = wf.match(/push:\s*\n\s*branches: \[main\]\s*\n\s*paths:\n((?:\s+- .+\n)+)/);
  assert.ok(m, 'could not find check-performance.yml push paths');
  const globs = [...m[1].matchAll(/- '([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(globs, WORKFLOW_PATH_GLOBS);
});

test('touchesBundle', () => {
  assert.equal(touchesBundle(['src/app/my-shows/MyShowsClient.tsx']), true);
  assert.equal(touchesBundle(['package-lock.json']), true);
  assert.equal(touchesBundle(['next.config.js']), true);
  assert.equal(touchesBundle(['data/shows.json', 'scripts/x.js', 'docs/a.md']), false);
});
