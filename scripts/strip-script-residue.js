#!/usr/bin/env node
/**
 * strip-script-residue.js — cut inline page JavaScript/CSS (and the Metro Weekly related-review
 * tail) out of stored review texts (BRO-9639). Rules: scripts/lib/script-residue.js, which every
 * fetch path now applies through stripTrailingJunk. Scored files are queued for a rescore.
 * Runs in CI only (review texts are private):
 *   data/pending-fixes run-script action: args "--apply", "--expect=N", "--files=show/file.json,..."
 *
 * Usage:
 *   node scripts/strip-script-residue.js                  dry run: rows it would change
 *   node scripts/strip-script-residue.js --apply          write through safeWriteReview
 *     --files=a/x.json,b/y.json                            only these rows (show/file)
 *     --expect=N                                           exit 1 unless exactly N rows change
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { listShowDirs } = require('./lib/list-show-dirs');
const { stripRecord } = require('./lib/script-residue-record');
const { detectMultiShowContent } = require('./lib/content-quality');
const { safeWriteReview } = require('./lib/review-write-guard');

if (hasHelpFlag(process.argv)) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 15).map(l => l.replace(/^ \* ?/, '')).join('\n'));
  process.exit(0);
}

const DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const apply = process.argv.includes('--apply');
const arg = (n) => (process.argv.find(a => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
const only = arg('files') ? new Set(arg('files').split(',').filter(Boolean)) : null;
const expect = arg('expect') ? Number(arg('expect')) : null;

function main() {
  const at = new Date().toISOString();
  // Pass 1: decide every change before writing anything, so --expect refuses before a single write.
  const plan = [];
  const locked = [];
  for (const showId of listShowDirs(DIR)) {
    const showDir = path.join(DIR, showId);
    for (const f of fs.readdirSync(showDir)) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue;
      const rel = `${showId}/${f}`;
      if (only && !only.has(rel)) continue;
      const file = path.join(showDir, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (d._locked === true) { locked.push(rel); continue; }
      const out = stripRecord(d, at, { detectMultiShow: detectMultiShowContent });
      if (out) plan.push({ rel, file, d, out });
    }
  }
  for (const { rel, d, out } of plan) {
    const flag = d.isMultiShowReview && !out.isMultiShowReview ? ' multiShow flag cleared' : '';
    console.log(`  ${apply ? '✓' : '·'} ${rel}: ${d.fullText.length} → ${out.fullText.length} chars${out.needsRescore && !d.needsRescore ? ' rescore queued' : ''}${flag}`);
  }
  if (locked.length) console.log(`  skipped ${locked.length} locked row(s): ${locked.join(', ')}`);
  console.log(`${apply ? 'applying' : 'dry run'}: ${plan.length} row(s)`);
  if (expect !== null && plan.length !== expect) { console.log(`✗ expected ${expect} rows, found ${plan.length}; nothing written`); return 1; }
  if (!apply) return 0;
  let failed = 0;
  for (const { rel, file, out } of plan) {
    const res = safeWriteReview(file, { ...out, _allowTextShrink: 'BRO-9639 script residue removed' }, { force: true });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((res && res.wrote === false) || after.fullText !== out.fullText) {
      failed++;
      console.log(`  ✗ ${rel}: write did not stick (${(res && (res.skipped || res.reason)) || 'text differs after write'})`);
    }
  }
  console.log(`applied: ${plan.length - failed} row(s), ${failed} failed`);
  return failed ? 1 : 0;
}

require("./lib/exit-flushed").exitFlushed(main());
