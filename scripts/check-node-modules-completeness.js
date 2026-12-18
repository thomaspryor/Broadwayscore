#!/usr/bin/env node
/**
 * BRO-9486: exit 0 only when next, cheerio and tsx are installed and tsx/dist has all its chunks.
 *   node scripts/check-node-modules-completeness.js          check, exit 1 on problems
 *   node scripts/check-node-modules-completeness.js --fix    run `npm ci --ignore-scripts` when incomplete, then recheck
 * Logic: scripts/lib/node-modules-completeness.js (tested).
 */
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { findProblems } = require('./lib/node-modules-completeness.js');

const root = path.join(__dirname, '..');
let problems = findProblems(root);
// A worktree's node_modules is often a symlink to the shared main-checkout install: npm ci would rebuild it under every other session.
const shared = (() => { try { return require('fs').lstatSync(path.join(root, 'node_modules')).isSymbolicLink(); } catch (_) { return false; } })();
if (problems.length && process.argv.includes('--fix') && shared) console.error('node_modules is a symlink (shared install): not running npm ci here');
else if (problems.length && process.argv.includes('--fix')) {
  console.error(`node_modules incomplete (${problems.join('; ')}); running npm ci`);
  spawnSync('npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: root, stdio: 'inherit' });
  problems = findProblems(root);
}
if (problems.length) { console.error(`node_modules INCOMPLETE: ${problems.join('; ')}`); process.exit(1); }
console.log('node_modules complete (next, cheerio, tsx)');
