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
 * Exit 3: bad usage or git error.
 */
'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const { testsForPaths } = require('./lib/stranded-commit-tests');

function changedPaths(spec, run = spawnSync) {
  const args = spec.includes('..')
    ? ['diff', '--name-only', spec]
    : ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--root', spec];
  const r = run('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.error && r.error.message) || (r.stderr || '').trim()}`);
  return r.stdout.split('\n').filter(Boolean);
}

function main() {
  const argv = process.argv.slice(2);
  const spec = argv.find((a) => !a.startsWith('--'));
  if (!spec) { console.error('usage: node scripts/verify-stranded-commit.js <sha | base..tip> [--dry-run]'); process.exit(3); }
  let paths;
  try { paths = changedPaths(spec); } catch (e) { console.error(e.message); process.exit(3); }
  const { tests, unmapped } = testsForPaths(paths, {
    exists: (p) => fs.existsSync(p),
    listDir: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
  });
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
