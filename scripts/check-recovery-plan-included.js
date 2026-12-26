#!/usr/bin/env node
'use strict';
/**
 * Read-only acceptance check for review-recovery pending-fix plans (BRO-6705).
 * For every file a plan meant to restore (cleared isNonReview / wrongShow /
 * rejectionReason, or set a manual-clear lock), asserts data/reviews.json has the
 * review. Exit 0 all included, 1 any missing, 2 bad input.
 *
 *   node scripts/check-recovery-plan-included.js --plan=bro-6705,bro-6705-b
 */
const fs = require('fs');
const path = require('path');
const { restoredFiles, isIncluded } = require('./lib/recovery-plan-inclusion');

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node scripts/check-recovery-plan-included.js --plan=<id>[,<id>...]\n'
    + 'Read-only. Exit 0 when every file the plan(s) restored is in data/reviews.json, 1 when any is missing, 2 on bad input.');
  process.exit(0);
}
const planArg = args.find((a) => a.startsWith('--plan='));
const ids = planArg ? planArg.slice('--plan='.length).split(',').map((s) => s.trim()).filter(Boolean) : [];
if (!ids.length || ids.some((id) => !/^[a-z0-9-]+$/.test(id))) {
  console.error('--plan=<id>[,<id>...] required (plan ids like bro-6705-b)');
  process.exit(2);
}

const root = path.join(__dirname, '..');
let rows;
try {
  const r = JSON.parse(fs.readFileSync(path.join(root, 'data/reviews.json'), 'utf8'));
  rows = Array.isArray(r) ? r : r && r.reviews;
  if (!Array.isArray(rows)) throw new Error('no reviews array');
} catch (e) {
  console.error(`cannot read data/reviews.json: ${e.message}`);
  process.exit(2);
}

const files = [];
for (const id of ids) {
  const p = path.join(root, 'data/pending-fixes', `${id}.json`);
  if (!fs.existsSync(p)) { console.error(`no plan ${p}`); process.exit(2); }
  for (const f of restoredFiles(JSON.parse(fs.readFileSync(p, 'utf8')))) if (!files.includes(f)) files.push(f);
}
if (!files.length) { console.error('the plan(s) restore no review files'); process.exit(2); }

const missing = files.filter((f) => !isIncluded(f, rows));
for (const f of files) console.log(`${missing.includes(f) ? 'MISSING ' : 'included'} ${f}`);
console.log(`${files.length - missing.length}/${files.length} restored review(s) in reviews.json`);
process.exit(missing.length ? 1 : 0);
