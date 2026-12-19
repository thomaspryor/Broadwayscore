#!/usr/bin/env node
/**
 * verify-stranded-commit.js (BRO-2781)
 *
 * Run this on an unpushed commit you did not make BEFORE pushing it (crown loop
 * step 0b). Inspecting the diff cannot catch a 500-character workflow line;
 * running the tests that match its changed paths can.
 *
 *   node scripts/verify-stranded-commit.js <sha | base..tip> [--dry-run]
 *
 * Exit 0: every mapped test passed and no changed code path was left unmapped. Push.
 * Exit 1: a mapped test failed (do NOT push; fix or leave it for its owner).
 * Exit 2: mapped tests passed but some changed code has no mapped test; run
 *         `node scripts/lib/land-local-check.js` (or land via land/<name>) before pushing.
 * Exit 3: bad usage, git error, tip is not the checked-out HEAD, or a dirty tree (tests run on the working tree).
 * Tests are matched by filename; a mapped test is a floor, not proof of full coverage.
 */
'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
require('./lib/cli-help').exitOnHelp(module);
const { testsForPaths } = require('./lib/stranded-commit-tests');

function changedPaths(spec, run = spawnSync) {
  const args = spec.includes('..')
    ? ['diff', '--name-only', '--no-renames', spec, '--']
    : ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-m', '--root', spec, '--'];
  const r = run('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.error && r.error.message) || (r.stderr || '').trim()}`);
  return [...new Set(r.stdout.split('\n').filter(Boolean))];
}

function main() {
  const argv = process.argv.slice(2);
  const spec = argv.find((a) => !a.startsWith('-'));
  if (!spec) { console.error('usage: node scripts/verify-stranded-commit.js <sha | base..tip> [--dry-run]'); process.exit(3); }
  const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });
  const top = git('rev-parse', '--show-toplevel');
  if (top.status !== 0) { console.error('not inside a git repository'); process.exit(3); }
  process.chdir(top.stdout.trim()); // git paths are root-relative
  // The tests run against the working tree, so the tree must BE the commit being approved.
  const tip = git('rev-parse', '--verify', `${spec.includes('..') ? spec.split('..').pop() || 'HEAD' : spec}^{commit}`);
  const head = git('rev-parse', 'HEAD');
  if (tip.status !== 0) { console.error(`cannot resolve ${spec}`); process.exit(3); }
  if (tip.stdout.trim() !== head.stdout.trim() && !argv.includes('--dry-run')) { console.error(`${spec} tip is not the checked-out HEAD; check it out first, or the tests would run against different code.`); process.exit(3); }
  if (git('status', '--porcelain', '--untracked-files=no').stdout.trim() && !argv.includes('--dry-run')) { console.error('working tree has uncommitted changes; tests would not match the commit.'); process.exit(3); }
  let paths;
  try { paths = changedPaths(spec); } catch (e) { console.error(e.message); process.exit(3); }
  const { tests, unmapped } = testsForPaths(paths, {
    exists: (p) => fs.existsSync(p),
    listDir: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
  });
  if (!paths.length) { console.log(`${spec}: no changed paths; nothing to verify.`); process.exit(0); }
  console.log(`${spec}: ${paths.length} changed path(s); ${tests.length} mapped test file(s); ${unmapped.length} code path(s) without a mapped test`);
  if (argv.includes('--dry-run')) { tests.forEach((t) => console.log(`  would run ${t}`)); unmapped.forEach((u) => console.log(`  unmapped ${u}`)); process.exit(0); }
  let failed = 0;
  if (tests.length) {
    const r = spawnSync(process.execPath, ['--test', ...tests], { stdio: 'inherit' });
    if (r.status !== 0) { failed = 1; console.error('FAIL: do not push this commit.'); }
  }
  if (failed) process.exit(1);
  if (unmapped.length) {
    console.error(`UNVERIFIED: no mapped test for:\n  ${unmapped.join('\n  ')}\nRun node scripts/lib/land-local-check.js (or land via land/<name>) before pushing.`);
    process.exit(2);
  }
  console.log('OK: mapped tests passed.');
}

if (require.main === module) main();
module.exports = { changedPaths };
