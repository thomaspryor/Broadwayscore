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
  assert.deepEqual(r.unmapped, ['scripts/verify-we-backfill.js']);
});
