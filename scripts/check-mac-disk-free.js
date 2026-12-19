#!/usr/bin/env node
'use strict';
/**
 * check-mac-disk-free.js (BRO-9627): exit 0 when this machine has at least
 * --min-gb free (default 30), 1 when it has less. Read-only and spawn-free, so
 * it can be the VERIFY line of the low-disk card (scripts/lib/low-disk-card.js).
 * Linux (a cloud worker, CI) exits 2: its disk says nothing about the Mac's.
 */
const fs = require('fs');
const path = require('path');

function freeGb(p) {
  const s = fs.statfsSync(p);
  return (s.bavail * s.bsize) / 1024 ** 3;
}

function main(argv) {
  const arg = argv.find((a) => a.startsWith('--min-gb='));
  const min = arg ? Number(arg.slice('--min-gb='.length)) : 30;
  if (!Number.isFinite(min) || min <= 0) { console.error('usage: check-mac-disk-free.js [--min-gb=N]'); return 2; }
  if (process.platform !== 'darwin') { console.error('not a Mac: this check only means something on the Mac Studio'); return 2; }
  const free = freeGb(path.resolve(__dirname, '..'));
  console.log(`${free.toFixed(1)} GiB free, ${min} needed`);
  return free >= min ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { freeGb };
