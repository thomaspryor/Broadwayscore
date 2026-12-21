#!/usr/bin/env node
'use strict';
// BRO-9069: resolve land-preexisting alerts whose whole test file (or bare
// lint-workflows audit) now passes on this checkout (run it on fresh origin/main). Default is a dry run; --apply
// resolves through owner-alert-router.resolveCondition.
//   node scripts/resolve-cleared-preexisting-alerts.js [--apply]
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) { console.log('Usage: node scripts/resolve-cleared-preexisting-alerts.js [--apply]'); process.exit(0); }
const { openKeysByFile, needsTsx, bareLintLabels, openKeysByLintLabel } = require('./lib/preexisting-alert-resolve.js');
const ROOT = path.resolve(__dirname, '..');
// The router writes its own per-machine ledger off CI; this sweep owns the tracked one.
if (!process.env.ALERT_LEDGER_PATH) process.env.ALERT_LEDGER_PATH = path.join(ROOT, 'data/audit/alert-ledger.json');
const apply = process.argv.includes('--apply');
const ledger = JSON.parse(fs.readFileSync(process.env.ALERT_LEDGER_PATH, 'utf8'));
const groups = openKeysByFile(ledger.conditions);
const { resolveCondition } = apply ? require('./lib/owner-alert-router.js') : {};
const DEADLINE = Date.now() + 15 * 60 * 1000; // total budget: runs inside the daily health job
// Tests must not see the live ledger path or any credential.
const testEnv = { ...process.env };
for (const k of Object.keys(testEnv)) if (k === 'ALERT_LEDGER_PATH' || /(_KEY|_TOKEN|_SECRET|PASSWORD)$/.test(k)) delete testEnv[k];
let resolved = 0, failedWrite = 0, red = 0, gone = 0, late = 0;
// A key that fired again while this run was testing (a landing saw it red) is not
// resolved on the strength of the earlier pass: re-read the ledger and compare lastSeen.
const refiredSince = (key) => {
  try {
    const now = JSON.parse(fs.readFileSync(process.env.ALERT_LEDGER_PATH, 'utf8')).conditions[key];
    return !!now && String(now.lastSeen || '') !== String((ledger.conditions[key] || {}).lastSeen || '');
  } catch (e) { console.log(`ledger re-read failed (${e.message}), left open: ${key}`); return true; }
};
// lint-workflows::<label> keys: re-run the gauntlet's own bare `node scripts/<label>.js`.
// Runs before the test files (each lint takes seconds) so slow tests cannot starve it.
const bareLabels = bareLintLabels(fs.readFileSync(path.join(ROOT, 'scripts/lib/land-gauntlet.sh'), 'utf8'));
if (bareLabels.size === 0) console.log('WARN: parsed no bare lint labels from land-gauntlet.sh (loop reshaped?); lint-workflows alerts left open');
for (const [label, keys] of Object.entries(openKeysByLintLabel(ledger.conditions, bareLabels))) {
  if (!fs.existsSync(path.join(ROOT, 'scripts', `${label}.js`))) { gone++; console.log(`missing lint, left open: ${label}`); continue; }
  if (Date.now() > DEADLINE) { late++; continue; }
  const r = spawnSync('node', [`scripts/${label}.js`], { cwd: ROOT, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL', env: testEnv });
  if (r.status !== 0) { red++; console.log(`lint still red or timed out (exit ${r.status}): ${label}`); continue; }
  for (const k of keys) {
    if (refiredSince(k)) { red++; console.log(`fired again during this run, left open: ${k}`); continue; }
    if (apply && !resolveCondition(k, { reason: 'lint passes on main (BRO-9069)' })) { failedWrite++; console.log(`resolve failed to persist: ${k}`); continue; }
    resolved++;
    console.log(`${apply ? 'resolved' : 'would resolve'}: ${k}`);
  }
}
for (const [file, keys] of Object.entries(groups)) {
  if (!fs.existsSync(path.join(ROOT, file))) { gone++; console.log(`missing file, left open: ${file}`); continue; }
  if (Date.now() > DEADLINE) { late++; continue; }
  const run = (pre) => spawnSync('node', [...pre, '--test', '--test-timeout=120000', `./${file}`], { cwd: ROOT, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL', env: testEnv });
  let r = run([]);
  // BRO-9069 cousin: tests that import src/**/*.ts run under tsx in CI (unit-tests-tsx);
  // under plain node they fail to load and were left open for good. Retry those under tsx.
  if (r.status !== 0 && needsTsx(`${r.stdout}\n${r.stderr}`) && Date.now() < DEADLINE) r = run(['--import', 'tsx']);
  if (r.status !== 0) { red++; console.log(`still red or timed out (exit ${r.status}): ${file}`); continue; }
  // A file that exits 0 with skipped/todo tests proves nothing about those tests: leave open.
  const cnt = n => Number((String(r.stdout).match(new RegExp(`^# ${n} (\\d+)`, 'm')) || [0, 0])[1]);
  if (cnt('skipped') > 0 || cnt('todo') > 0) { red++; console.log(`has skipped/todo tests, left open: ${file}`); continue; }
  for (const k of keys) {
    if (refiredSince(k)) { red++; console.log(`fired again during this run, left open: ${k}`); continue; }
    if (apply && !resolveCondition(k, { reason: 'test file passes on main (BRO-9069)' })) { failedWrite++; console.log(`resolve failed to persist: ${k}`); continue; }
    resolved++;
    console.log(`${apply ? 'resolved' : 'would resolve'}: ${k}`);
  }
}
console.log(`resolve-cleared-preexisting-alerts: ${resolved} ${apply ? 'resolved' : 'resolvable'}, ${red} file(s) still red, ${gone} missing, ${late} not reached (deadline), ${failedWrite} failed to persist`);
