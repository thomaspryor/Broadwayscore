#!/usr/bin/env node
'use strict';
// BRO-8524 class audit: wrongAttribution typo-variant flags that hide the only copy of a review.
// Usage: node scripts/audit-orphaned-typo-attribution.js [--strict]   (advisory unless --strict)
const fs = require('fs');
const path = require('path');
const { findOrphanedTypoFlags } = require('./lib/orphaned-typo-attribution');
const { listShowDirs } = require('./lib/list-show-dirs');
const { isReviewTextFile } = require('./lib/review-text-sidecars');

const DIR = path.join(__dirname, '..', 'data', 'review-texts');
if (!fs.existsSync(DIR)) { console.log('orphaned-typo-attribution: no data/review-texts here (skipped)'); process.exit(0); }
let flags = 0;
const orphans = [];
for (const show of listShowDirs(DIR, { skipHolding: true })) {
  const entries = [];
  for (const f of fs.readdirSync(path.join(DIR, show)).filter((n) => isReviewTextFile(n))) {
    try { entries.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(DIR, show, f), 'utf8')) }); } catch { /* unreadable: not ours */ }
  }
  const found = findOrphanedTypoFlags(entries);
  flags += entries.filter((e) => e.data.wrongAttribution === true && (e.data._c2FixReason === 'typo-variant' || /^Typo of /i.test(String(e.data.wrongAttributionReason || '')))).length;
  for (const o of found) orphans.push(`${show}/${o.file}`);
}
console.log(`orphaned-typo-attribution: ${orphans.length} of ${flags} typo-variant wrongAttribution flag(s) hide the only copy of a review`);
for (const o of orphans) console.log(`  ${o}`);
process.exit(process.argv.includes('--strict') && orphans.length ? 1 : 0);
