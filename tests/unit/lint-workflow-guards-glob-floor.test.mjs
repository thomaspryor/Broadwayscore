// BRO-9969: the eight checks below only inspect source-controlled workflows.
// Scans of live data no longer run as a side effect of this routing test.
// BRO-3688: every lint-workflow-guards.sh check that globs .github/workflows
// must fail closed on a near-empty/wrong dir instead of reporting clean after
// scanning nothing (same class as BRO-3684/3686, via bash glob expansion).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmpDir } from '../../scripts/lib/tmpdir-for-tests.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GUARD = path.join(REPO, 'scripts/lint-workflow-guards.sh');
const src = readFileSync(GUARD, 'utf8');
const CHECKS = [...src.matchAll(/workflow_yml_files_or_fail (check_[a-z_]+) \|\| return/g)].map((m) => m[1]);
const selectors = CHECKS.map(name => name.slice('check_'.length).replaceAll('_', '-')).join(',');

test('no check iterates the raw workflow glob any more', () => {
  assert.doesNotMatch(src, /^\s*for f in \.github\/workflows\/\*\.yml; do/m);
});

test('all 8 glob-scanning checks are wired to the floor helper', () => {
  assert.deepEqual([...CHECKS].sort(), [
    'check_core_data_pairing', 'check_dry_run_flag_setter', 'check_prebuild',
    'check_private_git_add', 'check_scraping_fallback', 'check_scrapingdog_pairing',
    'check_snapshot_overwrite', 'check_theatr_token',
  ]);
});

// Only the routing probe substitutes the individual outcomes. Run the
// entire no-argument dispatcher, including how it propagates a failure.
test('the no-argument command calls each glob check once and reports any refusal', () => {
  for (const failing of [null, ...CHECKS]) {
    const input = src.replace(/^(check_[a-z_]+)\(\) \{/gm, (header, name) =>
      header + '\n  echo ' + name + '\n  ' + (name === failing ? 'FAILED=1; return 1' : 'return 0') + '\n');
    const r = spawnSync('bash', [], { cwd: REPO, input, encoding: 'utf8' });
    assert.ifError(r.error);
    assert.equal(r.status, failing ? 1 : 0, failing || r.stderr);
    const called = r.stdout.trim().split('\n').filter(name => CHECKS.includes(name));
    assert.deepEqual(called.sort(), [...CHECKS].sort());
  }
});

function runGuards(dir) {
  const env = { ...process.env };
  // A parent test may override these. Exercise the production minimum.
  delete env.WF_MIN_OVERRIDE;
  delete env.WF_DIR;
  if (dir) env.WF_DIR = dir;
  const r = spawnSync('bash', [GUARD, selectors], { cwd: REPO, env, encoding: 'utf8' });
  assert.ifError(r.error);
  assert.equal(r.signal, null);
  return r;
}

test('an empty workflow dir makes every glob check refuse a verdict', t => {
  const r = runGuards(makeTmpDir(t, 'wf-empty-'));
  assert.equal(r.status, 1, r.stderr);
  const errors = [...(r.stdout + r.stderr).matchAll(/::error::(check_[a-z_]+) found only 0 workflow file/g)];
  assert.deepEqual(errors.map(m => m[1]).sort(), [...CHECKS].sort());
});

test('all eight named guards pass on the real workflow tree', () => {
  const r = runGuards();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /found only \d+ workflow file\(s\) in \.github\/workflows/);
});
