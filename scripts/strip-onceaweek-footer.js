#!/usr/bin/env node
/**
 * strip-onceaweek-footer.js — cut the booking line, photo credit and tag list
 * from the end of stored onceaweektheatre review texts and re-grade the tier
 * (BRO-9933). Rule: scripts/lib/onceaweek-footer.js. Only rows scored under a false
 * "truncated" warning are queued for a rescore; a footer holds no verdict. Review texts are private, so it runs in CI:
 *   data/pending-fixes run-script action: args "--apply --expect=N"
 *
 * BRO-10312: also cuts the tag-list footer of the outlets in
 * scripts/lib/outlet-tag-footer.js, through the same checks.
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
const { trimAndRegrade } = require('./lib/onceaweek-footer');
const { stripOutletTagFooter, OUTLET_HOSTS } = require('./lib/outlet-tag-footer');
const { sanitizeReviewRecord } = require('./lib/review-url-entity-decode');
const { safeWriteReview } = require('./lib/review-write-guard');

if (hasHelpFlag(process.argv)) {
  console.log('strip-onceaweek-footer.js [--apply --expect=N]  (dry run without --apply)');
  process.exit(0);
}

const DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const apply = process.argv.includes('--apply');
const expectArg = process.argv.find(a => a.startsWith('--expect='));

/** The trim options for a review file name, or null when no footer rule covers its outlet. */
function footerRuleFor(file) {
  const outlet = file.split('--')[0];
  if (outlet === 'onceaweektheatre') return {};
  if (!Object.values(OUTLET_HOSTS).includes(outlet)) return null;
  return { strip: (text) => stripOutletTagFooter(outlet, text), reason: 'tag list footer removed (BRO-10312)' };
}

/** Show folders, plus the ones under _pending (reviews of shows not on the site yet). */
function reviewDirs() {
  const pending = path.join(DIR, '_pending');
  return [...listShowDirs(DIR).filter(s => s !== '_pending'),
    ...(fs.existsSync(pending) ? listShowDirs(pending).map(s => `_pending/${s}`) : [])];
}

function main() {
  const rows = [];
  let unreadable = 0;
  const at = new Date().toISOString();
  for (const showId of reviewDirs()) {
    for (const f of fs.readdirSync(path.join(DIR, showId))) {
      const rule = f.endsWith('.json') ? footerRuleFor(f) : null;
      if (!rule) continue;
      const file = path.join(DIR, showId, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { unreadable++; console.log(`  ? ${showId}/${f}: unreadable, skipped`); continue; }
      const out = trimAndRegrade(d, at, rule);
      if (!out) continue;
      rows.push({ rel: `${showId}/${f}`, file, d, out });
    }
  }
  if (unreadable) console.log(`${unreadable} unreadable file(s)`);
  for (const { rel, d, out } of rows) {
    console.log(`  ${rel}: ${d.fullText.length} → ${out.fullText.length} chars, tier ${d.contentTier} → ${out.contentTier}${out.needsRescore && !d.needsRescore ? ', rescore queued' : ''}`);
  }
  if (!apply) { console.log(`dry run: ${rows.length} row(s)`); return 0; }
  if (!expectArg || !/^--expect=\d+$/.test(expectArg) || Number(expectArg.slice(9)) !== rows.length) {
    console.log(`refused: --expect=N must equal the ${rows.length} row(s) found`);
    return 1;
  }
  let failed = 0;
  for (const { rel, file, out } of rows) {
    // Every save also strips raw HTML, so compare against what a save produces.
    const expected = sanitizeReviewRecord(out).fullText;
    const res = safeWriteReview(file, { ...out, _allowTextShrink: 'BRO-9933 / BRO-10312 page footer removed' }, { force: true });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((res && res.wrote === false) || after.fullText !== expected) {
      failed++;
      console.log(`  ✗ ${rel}: write did not stick (${(res && (res.skipped || res.reason)) || 'text differs after write'})`);
    }
  }
  console.log(`applied: ${rows.length - failed}, failed: ${failed}`);
  return failed ? 1 : 0;
}

require('./lib/exit-flushed').exitFlushed(main());
