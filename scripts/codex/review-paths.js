#!/usr/bin/env node
'use strict';

// Read-only preview of the path rules in daily-runner.js. The PR lander uses
// its own copy on main and still makes every review and release decision.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const runner = require('../lib/codex-runner.js');
const { isProtectedPath } = require('../lib/codex-trust-ladder.js');

function git(args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000,
  });
}

function commitId(output) {
  const id = output.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) throw new Error('Missing or ambiguous base revision');
  return id;
}

function changedFiles(base, read = git) {
  if (read(['ls-files', '--unmerged', '-z'])) throw new Error('Unresolved conflicts');
  let start = 'HEAD';
  if (base) {
    const tip = commitId(read(['rev-parse', '--verify', '--end-of-options', base + '^{commit}']));
    start = commitId(read(['merge-base', 'HEAD', tip]));
  }
  // Keep the staged and working copies separate so a file staged and then
  // changed back on disk cannot disappear from this conservative preview.
  const diff = ['diff', '--no-ext-diff', '--no-textconv', ...runner.NAME_LIST_FLAGS];
  return [...new Set([
    ...runner.parseNameList(read([...diff, '--cached', start, '--'])),
    ...runner.parseNameList(read([...diff, '--'])),
    ...runner.parseNameList(read(['ls-files', '--others', '--exclude-standard', '-z'])),
  ])];
}

function classify(files) {
  return {
    total: files.length,
    protected: files.filter(f => runner.neverLandBlock([f]) || isProtectedPath(f)).length,
    visual: runner.uiApprovalBlock(files, { pr: true })?.files.length || 0,
  };
}

function describe(result) {
  if (!result.total) return 'No changes found against the selected local base.';
  const lines = [`Checked ${result.total} ${result.total === 1 ? 'path' : 'paths'} for unattended runner compatibility only. Interactive sessions follow AGENTS.md and deliver through Land.`];
  if (result.protected) lines.push(`Protected paths (${result.protected}) require the maintainer path outside the unattended runner. Follow the project checks.`);
  if (result.visual) lines.push(`Visual changes (${result.visual}) require /visual-qa and any applicable design approval.`);
  if (!result.protected && !result.visual) lines.push('No protected or visual paths found. Review and other checks still apply.');
  return lines.join('\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === '--base' && args[1] && !args[1].startsWith('-'))) {
    console.error('Usage: node scripts/codex/review-paths.js [--base origin/main]');
    process.exitCode = 1;
  } else {
    try {
      const result = classify(changedFiles(args[1]));
      console.log(describe(result));
      if (result.protected || result.visual) process.exitCode = 2;
    } catch {
      // Git errors can include filenames and local paths.
      console.error('Could not check paths. Verify the base revision, Git history and unresolved conflicts.');
      process.exitCode = 1;
    }
  }
}

module.exports = { classify, changedFiles, describe };
