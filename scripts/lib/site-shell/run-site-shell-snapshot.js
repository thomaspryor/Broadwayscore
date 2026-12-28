#!/usr/bin/env node
'use strict';
/**
 * BRO-9809: prebuild entry for the site-shell snapshot. Always exits 0: without a
 * snapshot the site computes the same numbers live, only slower on a cold server.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { SNAPSHOT_FILE } = require('./snapshot');

const ROOT = path.resolve(__dirname, '..', '..', '..');

function main() {
  fs.rmSync(path.join(ROOT, SNAPSHOT_FILE), { force: true });
  // The .env files next build loads, so feature flags set there match.
  require('@next/env').loadEnvConfig(ROOT, false);
  const res = spawnSync(process.execPath, ['--import', 'tsx', path.join(__dirname, 'build.ts')], {
    cwd: ROOT, env: { ...process.env, NODE_ENV: 'production' }, stdio: 'inherit', timeout: 180000, killSignal: 'SIGKILL',
  });
  if (res.status !== 0) throw new Error(res.error ? res.error.message : res.signal || `exit ${res.status}`);
}

if (process.argv.includes('--help')) {
  console.log(`Usage: node scripts/lib/site-shell/run-site-shell-snapshot.js\nWrites ${SNAPSHOT_FILE} (BRO-9809). Always exits 0.`);
} else {
  try { main(); } catch (e) {
    fs.rmSync(path.join(ROOT, SNAPSHOT_FILE), { force: true });
    console.warn(`::warning::[site-shell] snapshot not built (${e && e.message}); the build computes these numbers live.`);
  }
}
