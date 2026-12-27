#!/usr/bin/env node
// BRO-9173 class guard: list review-text files whose publishDate was sourced from an
// archive.org capture of a page that is NOT the review (dateSource
// extracted-from-archive-timestamp with archiveOrgUrl != url). Exit 1 if any are
// outside the known-baseline list. Usage: node scripts/audit-archive-timestamp-dates.js [--dir=data/review-texts]
const fs = require('fs');
const path = require('path');
const { archiveCapturesReviewPage } = require('./lib/archive-date-guard');
const dirArg = process.argv.find(a => a.startsWith('--dir='));
const base = dirArg ? dirArg.slice('--dir='.length) : path.join(__dirname, '..', 'data', 'review-texts');
const baselineFile = path.join(__dirname, 'archive-timestamp-date-baseline.json');
const baseline = new Set(fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : []);
const bad = [];
if (!fs.existsSync(base)) { console.log('WARN: review texts not present at ' + base + '; audit scanned nothing (run where core data exists)'); }
if (fs.existsSync(base)) for (const d of fs.readdirSync(base)) {
  const dp = path.join(base, d);
  let st; try { st = fs.statSync(dp); } catch { continue; }
  if (!st.isDirectory()) continue;
  for (const f of fs.readdirSync(dp)) {
    if (!f.endsWith('.json')) continue;
    let j; try { j = JSON.parse(fs.readFileSync(path.join(dp, f), 'utf8')); } catch { continue; }
    if (j && j.dateSource === 'extracted-from-archive-timestamp' && !archiveCapturesReviewPage(j)) bad.push(`${d}/${f}`);
  }
}
const fresh = bad.filter(b => !baseline.has(b));
console.log(`archive-timestamp dates from a non-review capture: ${bad.length} (baseline ${baseline.size}, new ${fresh.length})`);
for (const b of fresh) console.log('  NEW ' + b);
// advisory first (CLAUDE.md section 19): only --strict fails
process.exit(fresh.length && process.argv.includes('--strict') ? 1 : 0);
