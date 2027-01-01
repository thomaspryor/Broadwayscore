/** BRO-10450: which open Codex PR heads the sweep dispatches. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { prSweepDue, headJudged, parseRunTitle } = require('../../scripts/lib/codex-pr-sweep.js');
const R = require('../../scripts/lib/codex-runner.js');

const repo = 'thomaspryor/Broadwayscore';
const sha = 'a'.repeat(40);
const pr = (over = {}) => ({ number: 7, state: 'open', head: { ref: 'codex/x', sha, repo: { full_name: repo } }, base: { ref: 'main' }, user: { login: 'thomaspryor', type: 'User' }, ...over });
const run = (over = {}) => ({ display_title: `Codex PR lander pr=7 sha=${sha}`, status: 'completed', conclusion: 'failure', created_at: '2027-01-01T10:00:00Z', ...over });
const comment = (outcome, login = 'github-actions[bot]') => ({ user: { login }, updated_at: '2027-01-01T10:30:00Z', body: R.prLanderComment({ outcome, sha }) });
const due = (over = {}) => prSweepDue({ pr: pr(), repo, ...over }).dispatch;

test('a new Codex head is dispatched; forks and other branches are not', () => {
  assert.equal(due(), true);
  assert.equal(due({ pr: pr({ head: { ref: 'codex/x', sha, repo: { full_name: 'someone/else' } } }) }), false);
  assert.equal(due({ pr: pr({ head: { ref: 'fix/x', sha, repo: { full_name: repo } } }) }), false);
});

test('once per head: queued, succeeded and judged heads are left alone', () => {
  assert.equal(due({ runs: [run({ status: 'queued', conclusion: null })] }), false);
  assert.equal(due({ runs: [run({ conclusion: 'success' })] }), false);
  assert.equal(due({ comments: [comment('rejected')] }), false);
  assert.equal(due({ runs: [run({ conclusion: 'success', display_title: `Codex PR lander pr=7 sha=${'b'.repeat(40)}` })] }), true);
  // A manual run (no sha) still going holds the sweep back; a finished one does not.
  assert.equal(due({ runs: [run({ status: 'in_progress', display_title: 'Codex PR lander pr=7 sha=' })] }), false);
});

test('a run that died without a verdict is retried once', () => {
  assert.equal(due({ runs: [run()] }), true);
  assert.equal(due({ runs: [run(), run()] }), false);
  assert.equal(due({ comments: [comment('error')] }), true);
});

test('only the lander\'s own comments count', () => {
  assert.equal(due({ comments: [comment('rejected', 'stranger')] }), true);
});

test('closing and reopening asks again', () => {
  const events = [{ event: 'reopened', created_at: '2027-01-01T11:00:00Z' }];
  assert.equal(due({ runs: [run({ conclusion: 'success' })], comments: [comment('rejected')], events }), true);
  // The runner asks the same question, so the dispatched run does not skip the head.
  assert.equal(headJudged({ comments: [comment('rejected')], events, sha }), false);
  assert.equal(headJudged({ comments: [comment('rejected')], sha }), true);
});

test('the workflow run-name is what the sweep parses, and the sweep passes head_sha', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/codex-pr-lander.yml', import.meta.url), 'utf8');
  const fmt = /run-name: .*format\('([^']+)', inputs\.pr, inputs\.head_sha\)/.exec(yml)[1];
  assert.deepEqual(parseRunTitle(fmt.replace('{0}', '7').replace('{1}', sha)), { pr: 7, sha });
  assert.match(yml, /HEAD_SHA: \$\{\{ inputs\.head_sha \}\}/);
});

test('the runner uses the shared judged test and fails a run that reached no verdict', () => {
  const src = fs.readFileSync(new URL('../../scripts/codex/daily-runner.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('async function runPr('), src.indexOf('module.exports = { newLandFailures'));
  assert.match(fn, /\.headJudged\(\{ comments: list\('comments'\), events: list\('events'\), sha \}\)/);
  assert.match(fn, /if \(outcome === 'error'\) process\.exitCode = 1;/);
});
