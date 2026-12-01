#!/usr/bin/env node
'use strict';
/**
 * Standalone stall check for the gap-recovery nightly (BRO-8627).
 *   node scripts/check-gap-nightly-stall.js [--file=path] [--now=ISO] [--replay]
 * Exit 1 when stalled. --replay evaluates after every row (as the nightly does)
 * and prints each row where the stall alert is on.
 */
require('./lib/cli-help').exitOnHelp(module);
const path = require('path');
const N = require('./lib/gap-recovery-nightly');
const { stallAlert } = require('./lib/gap-nightly-stall');
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const file = arg('file') || path.join(__dirname, '..', N.NIGHTLY_REL);
const rows = N.readNightlyRows(file);
if (process.argv.includes('--replay')) {
  let on = 0;
  rows.forEach((r, i) => {
    const a = stallAlert(rows.slice(0, i + 1), Date.parse(r.ts));
    if (a) { on++; console.log(`${r.ts} ${r.status.padEnd(6)} STALL: ${a.text}`); }
  });
  console.log(`replayed ${rows.length} rows, ${on} stalled`);
  process.exit(0);
}
const now = arg('now') ? Date.parse(arg('now')) : Date.now();
const a = stallAlert(rows, now);
console.log(a ? `STALLED: ${a.text}` : 'ok: nightly not stalled');
process.exit(a ? 1 : 0);
