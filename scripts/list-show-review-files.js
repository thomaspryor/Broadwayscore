#!/usr/bin/env node
/**
 * Read-only listing of review-text file names for given shows (BRO-8467).
 * Prints file name, outlet id and whether publishDate is set. Never prints
 * review text. Used through cloud-run-script.js --review-texts so a cloud
 * session can build exact review-file-op delete plans.
 * Usage: node scripts/list-show-review-files.js show-id [show-id ...]
 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'data', 'review-texts');
for (const id of process.argv.slice(2)) {
  const d = path.join(dir, id);
  if (!fs.existsSync(d)) { console.log(`${id}: no review-texts dir`); continue; }
  const files = fs.readdirSync(d).filter(f => f.endsWith('.json'));
  console.log(`${id}: ${files.length} file(s)`);
  for (const f of files) {
    let j = {};
    try { j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch { console.log(`  ${f} UNPARSEABLE`); continue; }
    console.log(`  ${f} outlet=${j.outletId || '?'} publishDate=${j.publishDate ? 'yes' : 'no'}`);
  }
}
