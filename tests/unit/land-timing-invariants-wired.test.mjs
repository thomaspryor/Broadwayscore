// BRO-8395: the land-timing invariants check must stay wired into the daily data-health-check workflow.
// Reads the real workflow file and the real report script (CLAUDE.md rule 15), nothing copied.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const wf = yaml.load(fs.readFileSync(path.join(REPO, '.github/workflows/data-health-check.yml'), 'utf8'));
const RUN_RE = /land-timing-report\.js\b.*--check-invariants/;

function findStep() {
  for (const job of Object.values(wf.jobs)) {
    const hit = (job.steps || []).find((s) => typeof s.run === 'string' && RUN_RE.test(s.run));
    if (hit) return { job, step: hit };
  }
  return null;
}

test('data-health-check.yml runs land-timing-report --check-invariants', () => {
  assert.ok(findStep(), 'step running land-timing-report.js --check-invariants was removed from data-health-check.yml');
});

test('the step is advisory and carries GH_TOKEN', () => {
  const { step } = findStep();
  assert.strictEqual(step['continue-on-error'], true, 'must stay continue-on-error (CLAUDE.md rule 19)');
  assert.ok(step.env && step.env.GH_TOKEN, 'needs GH_TOKEN for the GitHub API');
  assert.match(step.run, /--days=7/);
});

test('the step runs before the digest snapshot commit step', () => {
  const { job, step } = findStep();
  const commit = job.steps.findIndex((s) => /^Commit digest \+ coverage snapshots/.test(s.name || ''));
  assert.ok(commit >= 0, 'Commit digest + coverage snapshots step not found');
  assert.ok(job.steps.indexOf(step) < commit, 'step must sit before the commit step');
});

test('the flag the step passes is still implemented by the real script', () => {
  const R = require('../../scripts/lib/land-timing-report.js');
  assert.strictEqual(R.parseArgs(['--check-invariants']).checkInvariants, true);
});

test('job timeout still clears the push-retry budget gate', () => {
  const r = spawnSync('node', ['scripts/audit-push-retry-budgets.js', '--fail-on-job-timeout'], { cwd: REPO, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, (r.stdout || '') + (r.stderr || ''));
});
