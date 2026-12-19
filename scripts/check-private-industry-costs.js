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
  if (!data || typeof data.shows !== 'object' || data.shows === null || Array.isArray(data.shows)) throw new Error('commercial.json has no shows object');
  return Object.entries(data.shows)
    .filter(([, r]) => r && r.weeklyRunningCost != null && PRIVATE_SOURCE_RE.test(String(r.weeklyRunningCostSource || '')))
    .map(([id]) => id);
}

if (require.main === module) {
  const file = process.argv[2] || path.join(__dirname, '..', 'data', 'commercial.json');
  let bad;
  try { bad = offenders(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) {
    // Fixed text only: a parse error message can quote the file content, which may hold a private figure.
    console.error('FAIL: could not read commercial.json as { shows: {...} }'); process.exit(2);
  }
  if (bad.length) { console.error(`FAIL: private industry weeklyRunningCost figure on: ${bad.join(', ')}`); process.exit(1); }
  console.log('OK: no private industry weeklyRunningCost figures');
}
module.exports = { offenders };
