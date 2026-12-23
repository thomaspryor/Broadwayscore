#!/usr/bin/env node
'use strict';
/**
 * check-mac-disk-free.js (BRO-9627): exit 0 when this machine has at least
 * --min-gb free (default readyThresholdGiB(), 41), 1 when it has less. Read-only and spawn-free, so
 * it can be the VERIFY line of the low-disk card (scripts/lib/low-disk-card.js).
 * Anywhere but a Mac it exits 3, which the nightly acceptance re-check reads as
 * "cannot verify here" (acceptance-check-core.js), not as a failed card.
 * --app-tests (BRO-9649) asks GitHub instead, from any machine: 0 when the newest
 * app heartbeat accepted simulator builds, 1 when it refused, 3 when unreadable.
 */
const fs = require('fs');
const path = require('path');

function freeGb(p) {
  const s = fs.statfsSync(p);
  return (s.bavail * s.bsize) / 1024 ** 3;
}

function checkAppTests() {
  const { READY_STEP, readHeartbeats } = require('./lib/app-heartbeat.js');
  let newest = null;
  try { [newest] = readHeartbeats(); } catch { /* reported below */ }
  if (!newest || newest.ready === null) { console.error('newest app heartbeat unreadable'); return 3; }
  console.log(`heartbeat ${newest.at}: "${READY_STEP}" ${newest.ready ? 'ran' : 'was skipped'}`);
  return newest.ready ? 0 : 1;
}

function main(argv, platform = process.platform) {
  if (argv.includes('--app-tests')) return checkAppTests();
  const arg = argv.find((a) => a.startsWith('--min-gb='));
  const min = arg ? Number(arg.slice('--min-gb='.length)) : require('./lib/mac-storage-budget.js').readyThresholdGiB();
  if (!Number.isFinite(min) || min <= 0) { console.error('usage: check-mac-disk-free.js [--min-gb=N]'); return 2; }
  if (platform !== 'darwin') { console.error('not a Mac: this check only means something on the Mac Studio'); return 3; }
  const free = freeGb(path.resolve(__dirname, '..'));
  console.log(`${free.toFixed(1)} GiB free, ${min} needed`);
  return free >= min ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { freeGb, main };
