#!/usr/bin/env node
'use strict';
/**
 * count-superseded-failed-fetches.js (BRO-9159): prints how many failed-fetches.json rows a later same-url fetch
 * already superseded on complete reviews (the rows the collector's startup prune removes).
 * Read-only. Exit 0 when the count is 0, exit 1 otherwise, exit 3 when the ledger is unreadable.
 * Needs data/review-texts (cloud: scripts/cloud-bootstrap-data.sh).
 */
const fs = require('fs');
const path = require('path');
const { splitSupersededFailures } = require('./lib/failed-fetch-prune');

const dir = path.join(__dirname, '..', 'data', 'review-texts');
let ledger;
try {
  ledger = JSON.parse(fs.readFileSync(path.join(dir, 'failed-fetches.json'), 'utf8'));
} catch (e) {
  console.error(`cannot read ledger: ${e.message}`);
  process.exit(3);
}
const { removed } = splitSupersededFailures(ledger, (id) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, id), 'utf8')); } catch { return null; }
});
console.log(`superseded failed-fetches rows: ${removed.length} of ${ledger.length}`);
process.exit(removed.length === 0 ? 0 : 1);
