#!/usr/bin/env node
'use strict';
/**
 * check-mac-git-gc.js (BRO-9661): is the Mac Studio's nightly git cleanup
 * (scripts/mac-resilience-guard.js) working? Read-only. The VERIFY of the card
 * that guard files, so it must run in the Done gate's sandbox.
 *
 * Usage: node scripts/check-mac-git-gc.js
 * Exit: 0 every repo's last gc succeeded within 3 days; 1 one keeps failing or
 *       is overdue; 3 nothing recorded (not the Mac Studio, or never ran).
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const lib = require('./lib/mac-resilience.js');

const records = lib.readGcRecords();
const repos = lib.gcRepos().filter((r) => fs.existsSync(r));
if (!repos.some((r) => records[r])) {
  console.log(`no gc results in ${lib.gcRecordsPath()}`);
  process.exitCode = 3;
} else {
  for (const r of repos) {
    const rec = records[r] || { failures: 0 };
    const state = lib.gcHealthState(rec, Date.now());
    if (state !== 'ok') process.exitCode = 1;
    console.log(`${state} ${r}: last success ${rec.lastOkAt || 'not recorded'}, failures in a row ${rec.failures}${rec.lastError ? ` (${rec.lastError})` : ''}`);
  }
}
