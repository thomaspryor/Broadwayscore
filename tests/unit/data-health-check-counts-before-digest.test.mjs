/**
 * BRO-8806 (generalises BRO-8793): any data-health-check.yml step that writes a --counts= file
 * feeds a digest row that "Run health check" (scripts/health-check.js) reads. A writer placed
 * AFTER that step makes the row a day stale (coverage-holes, url-place-included and
 * early-publish-dates all did until BRO-8806). Every such writer must run before
 * "Run health check", and its file must be staged by "Commit digest + coverage snapshots
 * (apiFallbackSafe)" so it is never left dirty across that step's push.
 * Parses the real workflow YAML; no step list is hard-coded, so a new --counts= writer is covered.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW = path.join(REPO, '.github', 'workflows', 'data-health-check.yml');
const HEALTH = 'Run health check';
const DIGEST_COMMIT = 'Commit digest + coverage snapshots (apiFallbackSafe)';

const doc = yaml.load(fs.readFileSync(WORKFLOW, 'utf8'));
const jobs = Object.entries(doc.jobs || {}).filter(([, job]) =>
  (job.steps || []).some((s) => s && s.name === HEALTH)
);

/** Every --counts=PATH a step's run script passes (quotes stripped). */
function countsPaths(step) {
  const run = typeof step?.run === 'string' ? step.run : '';
  return [...run.matchAll(/--counts=(['"]?)([^\s'"]+)\1/g)].map((m) => m[2]);
}

test('exactly one job runs the health check', () => {
  assert.equal(jobs.length, 1, `jobs with "${HEALTH}": ${jobs.map(([id]) => id).join(', ') || 'none'}`);
});

test('the job has --counts= writers (guard is not vacuous)', () => {
  const [, job] = jobs[0];
  const writers = job.steps.filter((s) => countsPaths(s).length > 0);
  assert.ok(writers.length >= 2, `expected several --counts= writers, found ${writers.length}`);
});

test('every --counts= writer runs before "Run health check" and is staged by the digest commit', () => {
  const [jobId, job] = jobs[0];
  const steps = job.steps;
  const healthIdx = steps.findIndex((s) => s.name === HEALTH);
  const commitIdx = steps.findIndex((s) => s.name === DIGEST_COMMIT);
  assert.ok(commitIdx > healthIdx, `"${DIGEST_COMMIT}" must exist after "${HEALTH}" in job ${jobId}`);
  const commitRun = String(steps[commitIdx].run || '');
  // Every path on each `git add` line (stops at a redirect, `||` or comment).
  const staged = new Set(
    [...commitRun.matchAll(/^\s*git add\s+([^\n]*)/gm)].flatMap((m) =>
      m[1].split(/\s+(?:\d?>|\|\||#)/)[0].trim().split(/\s+/).filter((a) => a && !a.startsWith('-'))
    )
  );

  const problems = [];
  steps.forEach((step, i) => {
    for (const file of countsPaths(step)) {
      if (i > healthIdx) problems.push(`"${step.name}" writes ${file} after "${HEALTH}" (digest row reads yesterday's counts)`);
      if (!staged.has(file)) problems.push(`"${step.name}" writes ${file} but "${DIGEST_COMMIT}" does not git add it`);
    }
  });
  assert.deepEqual(problems, []);
});

test('--counts= writers before the digest stay advisory (cannot fail the health check)', () => {
  const [, job] = jobs[0];
  const healthIdx = job.steps.findIndex((s) => s.name === HEALTH);
  const bad = job.steps
    .slice(0, healthIdx)
    .filter((s) => countsPaths(s).length > 0)
    .filter((s) => s['continue-on-error'] !== true || !/always\(\)/.test(String(s.if || '')))
    .map((s) => s.name);
  assert.deepEqual(bad, [], 'each writer needs if: always() and continue-on-error: true');
});
