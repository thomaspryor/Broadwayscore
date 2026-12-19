#!/usr/bin/env node
'use strict';
/**
 * BRO-9565: no commercial.json record may hold a single weeklyRunningCost figure from a private
 * industry source (owner rule BRO-9171: ranges only). Exits 1 listing offending show ids (never the figure).
 */
const fs = require('fs');
const path = require('path');
const { PRIVATE_SOURCE_RE } = require('./lib/cost-range');

function offenders(data) {
  return Object.entries((data && data.shows) || {})
    .filter(([, r]) => r && r.weeklyRunningCost != null && PRIVATE_SOURCE_RE.test(String(r.weeklyRunningCostSource || '')))
    .map(([id]) => id);
}

if (require.main === module) {
  const file = process.argv[2] || path.join(__dirname, '..', 'data', 'commercial.json');
  const bad = offenders(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (bad.length) { console.error(`FAIL: private industry weeklyRunningCost figure on: ${bad.join(', ')}`); process.exit(1); }
  console.log('OK: no private industry weeklyRunningCost figures');
}
module.exports = { offenders };
