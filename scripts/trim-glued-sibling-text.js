#!/usr/bin/env node
/**
 * trim-glued-sibling-text.js — keep only a scanned review's own text when another
 * critic's review is glued in front of it (BRO-10362). The cut is a character
 * offset read by a person, so no review text ever goes into a public fix plan.
 * Runs in CI only (review texts are private):
 *   data/pending-fixes run-script action: args "--apply --cuts=show/file.json@OFFSET@SHA12,..."
 *
 * Usage:
 *   node scripts/trim-glued-sibling-text.js --cuts=...           dry run
 *   node scripts/trim-glued-sibling-text.js --apply --cuts=...   write and queue a rescore
 * SHA12 = first 12 hex of sha256(fullText) when the offset was read. Any row
 * that is missing, locked or changed since refuses the whole run.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { planGluedCut } = require('./lib/glued-cut');
const { safeWriteReview } = require('./lib/review-write-guard');

if (hasHelpFlag(process.argv)) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 15).map(l => l.replace(/^ \* ?/, '')).join('\n'));
  process.exit(0);
}

const DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const apply = process.argv.includes('--apply');
const cuts = (process.argv.find(a => a.startsWith('--cuts=')) || '').slice(7).split(',').filter(Boolean);

function main() {
  if (!cuts.length) { console.log('✗ --cuts is required'); return 1; }
  const at = new Date().toISOString();
  // Decide every row before writing any.
  const plan = [];
  let refused = 0;
  for (const spec of cuts) {
    const [rel, offset, sha] = spec.split('@');
    const file = path.join(DIR, rel || '');
    let record = null;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* reported below */ }
    const res = planGluedCut(record, Number(offset), sha, at);
    if (res.done) console.log(`  = ${rel}: already trimmed`);
    else if (!res.ok) { refused++; console.log(`  ✗ ${rel}: ${res.reason}`); }
    else plan.push({ rel, file, record, out: res.record });
  }
  if (refused) { console.log(`✗ ${refused} row(s) refused; nothing written`); return 1; }
  let failed = 0;
  for (const { rel, file, record, out } of plan) {
    console.log(`  ${apply ? '✓' : '·'} ${rel}: ${record.fullText.length} → ${out.fullText.length} chars`);
    if (!apply) continue;
    const res = safeWriteReview(file, { ...out, _allowTextShrink: 'glued-sibling-trim (BRO-10362)' }, { force: true });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((res && res.wrote === false) || after.fullText !== out.fullText) { failed++; console.log(`  ✗ ${rel}: write did not stick`); }
  }
  console.log(`${apply ? 'applied' : 'dry run'}: ${plan.length - failed} row(s), ${failed} failed`);
  return failed ? 1 : 0;
}

require('./lib/exit-flushed').exitFlushed(main());
