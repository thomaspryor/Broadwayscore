#!/usr/bin/env node
/**
 * BRO-9486: exit 0 only when next, cheerio and tsx are installed and tsx/dist has all its chunks.
 *   node scripts/check-node-modules-completeness.js          check, exit 1 on problems
 *   node scripts/check-node-modules-completeness.js --fix    run `npm ci --ignore-scripts` when incomplete, then recheck
 * --hook: for the cloud SessionStart hook (.claude/hooks/session-start.sh): report on stdout, always exit 0.
 * --fix never touches a symlinked node_modules (a worktree's link to the shared install) and takes a lock so two
 * sessions do not run npm ci on one directory. npm ci is bounded to 100s, under the 120s SessionStart hook limit;
 * a killed install is repaired by the next session start. Logic: scripts/lib/node-modules-completeness.js (tested).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { findProblems } = require('./lib/node-modules-completeness.js');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('usage: node scripts/check-node-modules-completeness.js [--fix] [--hook]  (exit 0 complete, 1 incomplete)');
  process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = (() => { try { return fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink(); } catch (_) { return false; } })();

function fix() {
  const lock = path.join(require('os').tmpdir(), `nm-fix-${require('crypto').createHash('sha1').update(root).digest('hex').slice(0, 10)}.lock`);
  try { fs.mkdirSync(lock); } catch (_) {
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    if (age < 300000) { console.error('another session is repairing node_modules; not starting a second npm ci'); return; }
    fs.rmSync(lock, { recursive: true, force: true }); fs.mkdirSync(lock);
  }
  try {
    const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: root, stdio: 'inherit', timeout: 100000, killSignal: 'SIGKILL' });
    if (r.error || r.status !== 0) console.error(`npm ci failed (status ${r.status}, ${r.error ? r.error.code : r.signal || 'no signal'})`);
  } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

let problems = findProblems(root);
if (problems.length && process.argv.includes('--fix')) {
  if (shared) console.error('node_modules is a symlink (shared install): not running npm ci here');
  else { console.error(`node_modules incomplete (${problems.join('; ')}); running npm ci`); fix(); problems = findProblems(root); }
}
if (problems.length) {
  // --hook (cloud SessionStart): stdout reaches the session as context and the hook stays exit 0.
  if (process.argv.includes('--hook')) { console.log(`🔶 NODE_MODULES INCOMPLETE after repair attempt: ${problems.join('; ')}. Land preflight will fail on MODULE_NOT_FOUND: run npm ci --no-audit --no-fund --ignore-scripts in ${root}.`); process.exit(0); }
  console.error(`node_modules INCOMPLETE: ${problems.join('; ')}`); process.exit(1);
}
console.log('node_modules complete (next, cheerio, tsx)');
