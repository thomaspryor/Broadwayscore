#!/usr/bin/env node
/**
 * strip-onceaweek-footer.js — cut the booking line, photo credit and tag list
 * from the end of stored onceaweektheatre review texts and re-grade the tier
 * (BRO-9933). Rule: scripts/lib/onceaweek-footer.js. No rescore: a footer holds
 * no verdict. Review texts are private, so it runs in CI:
 *   data/pending-fixes run-script action: args "--apply --expect=N"
 *
 * Usage:
 *   node scripts/strip-onceaweek-footer.js            dry run
 *   node scripts/strip-onceaweek-footer.js --apply --expect=N
 *     writes nothing unless exactly N rows would change
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { listShowDirs } = require('./lib/list-show-dirs');
const { stripRecord } = require('./lib/onceaweek-footer');
const { classifyContentTier } = require('./lib/content-quality');
const { safeWriteReview } = require('./lib/review-write-guard');

if (hasHelpFlag(process.argv)) {
  console.log('strip-onceaweek-footer.js [--apply --expect=N]  (dry run without --apply)');
  process.exit(0);
}

const DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const apply = process.argv.includes('--apply');
const expectArg = process.argv.find(a => a.startsWith('--expect='));

function main() {
  const rows = [];
  let unreadable = 0;
  const at = new Date().toISOString();
  for (const showId of listShowDirs(DIR)) {
    for (const f of fs.readdirSync(path.join(DIR, showId))) {
      if (!f.startsWith('onceaweektheatre--') || !f.endsWith('.json')) continue;
      const file = path.join(DIR, showId, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { unreadable++; console.log(`  ? ${showId}/${f}: unreadable, skipped`); continue; }
      const out = stripRecord(d, at);
      if (!out) continue;
      const tier = classifyContentTier(out);
      out.contentTier = tier.contentTier;
      out.contentTierReason = tier.tierReason;
      rows.push({ rel: `${showId}/${f}`, file, d, out });
    }
  }
  if (unreadable) console.log(`${unreadable} unreadable file(s)`);
  for (const { rel, d, out } of rows) {
    console.log(`  ${rel}: ${d.fullText.length} → ${out.fullText.length} chars, tier ${d.contentTier} → ${out.contentTier}`);
  }
  if (!apply) { console.log(`dry run: ${rows.length} row(s)`); return 0; }
  if (!expectArg || !/^--expect=\d+$/.test(expectArg) || Number(expectArg.slice(9)) !== rows.length) {
    console.log(`refused: --expect=N must equal the ${rows.length} row(s) found`);
    return 1;
  }
  let failed = 0;
  for (const { rel, file, out } of rows) {
    const res = safeWriteReview(file, out, { force: true });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((res && res.wrote === false) || after.fullText !== out.fullText) {
      failed++;
      console.log(`  ✗ ${rel}: write did not stick`);
    }
  }
  console.log(`applied: ${rows.length - failed}, failed: ${failed}`);
  return failed ? 1 : 0;
}

process.exit(main());
