// BRO-2781: path -> test mapping the crown loop uses before pushing a stranded commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { testsForPaths } = require('./stranded-commit-tests.js');

const fsx = {
  exists: (p) => fs.existsSync(p),
  listDir: (d) => fs.readdirSync(d),
};

test('the BRO-2771 stranded commit (workflow rewrite + scripts) maps to the line-length test that failed', () => {
  const r = testsForPaths(['.github/workflows/check-cron-health.yml', '.github/workflows/vercel-deploy.yml', 'scripts/ci-health-check.sh'], fsx);
  assert.ok(r.tests.includes('tests/unit/workflow-line-length.test.mjs'));
  assert.deepEqual(r.unmapped, ['scripts/ci-health-check.sh']); // a shell script has no mapped test: reported, not silently verified
});

test('a scripts/lib change runs its colocated test; data-only commits need none', () => {
  const r = testsForPaths(['scripts/lib/stranded-commit-tests.js', 'data/shows.json', 'memory/x.md'], fsx);
  assert.deepEqual(r.tests, ['scripts/lib/stranded-commit-tests.test.mjs']);
  assert.deepEqual(r.unmapped, []);
});

test('code with no matching test is reported unmapped, never silently verified', () => {
  const r = testsForPaths(['src/components/Foo.tsx', 'scripts/zz-no-such-script.js'], fsx);
  assert.deepEqual(r.tests, []);
  assert.deepEqual(r.unmapped, ['src/components/Foo.tsx', 'scripts/zz-no-such-script.js']);
});

test('a changed test file runs itself; a deleted one is not unmapped code', () => {
  const r = testsForPaths(['tests/unit/workflow-line-length.test.mjs', 'tests/unit/gone.test.mjs'], fsx);
  assert.deepEqual(r.tests, ['tests/unit/workflow-line-length.test.mjs']);
  assert.deepEqual(r.unmapped, []);
});

test('live-world probe tests are never mapped (red by design); their script reads as unmapped', () => {
  const r = testsForPaths(['scripts/verify-we-backfill.js', 'scripts/_skip-verify-we-backfill.test.mjs'], { exists: () => true, listDir: () => [] });
  assert.deepEqual(r.tests, []);
  assert.deepEqual(r.unmapped.sort(), ['scripts/_skip-verify-we-backfill.test.mjs', 'scripts/verify-we-backfill.js']);
});

test('unknown config paths read as unverified, not silently fine; docs and data are skipped', () => {
  const r = testsForPaths(['tailwind.config.ts', '.github/actions/x/action.yml', 'README.md', 'data/shows.json'], { exists: () => false, listDir: () => [] });
  assert.deepEqual(r.unmapped, ['tailwind.config.ts', '.github/actions/x/action.yml']);
});

test('a quarantined tests/unit test is never mapped to a lib file', () => {
  const { TESTS_UNIT_QUARANTINE } = require('./unit-test-collection');
  const q = [...TESTS_UNIT_QUARANTINE.keys()].find((k) => /^tests\/unit\//.test(k));
  assert.ok(q, 'fixture: a quarantined tests/unit entry exists');
  const base = q.split('/').pop().replace(/\.test\..*$/, '');
  const r = testsForPaths([`scripts/lib/${base}.js`], { exists: () => false, listDir: (d) => (d === 'tests/unit' ? [q.split('/').pop()] : []) });
  assert.deepEqual(r.tests, []);
});

test('CLI exits 3 on no spec, an unresolvable spec, and a tip that is not the checked-out HEAD', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (...a) => spawnSync(process.execPath, ['scripts/verify-stranded-commit.js', ...a], { encoding: 'utf8' }).status;
  assert.equal(run(), 3);
  assert.equal(run('definitely-not-a-ref-zz'), 3);
  assert.equal(run('HEAD~1'), 3);
});
