#!/usr/bin/env node
/**
 * strip-leaked-img-markup.js — cut leaked <img> markup (srcset=, data-attachment-id, raw <img ...>)
 * out of stored review texts, in place (BRO-9418). Rules: scripts/lib/leaked-img-markup.js, which
 * every save now applies. Everything else on the record stays, and no rescore is queued.
 * Runs in CI only (review texts are private): data/pending-fixes run-script action,
 *   args "--apply --max=N". Undo: revert the private-repo commit.
 *
 * Usage:
 *   node scripts/strip-leaked-img-markup.js                   dry run: rows it would change
 *   node scripts/strip-leaked-img-markup.js --apply --max=N   write; refuses when more than N rows match
 *   add --html to also cut other raw HTML tags and comments (BRO-10109, lib/leaked-html-tags.js)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { listShowDirs } = require('./lib/list-show-dirs');
const { stripLeakedImgRecord, hasLeakedImgMarkup } = require('./lib/leaked-img-markup');
const { stripLeakedMarkupRecord, hasLeakedHtmlTags } = require('./lib/leaked-html-tags');
const { sanitizeReviewRecord } = require('./lib/review-url-entity-decode');
const { hasCodedText } = require('./lib/stored-entity-decode');
const { safeWriteReview } = require('./lib/review-write-guard');

if (hasHelpFlag(process.argv)) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 13).map(l => l.replace(/^ \* ?/, '')).join('\n'));
  process.exit(0);
}

const DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const apply = process.argv.includes('--apply');
const maxArg = process.argv.find(a => a.startsWith('--max='));
const max = maxArg ? Number(maxArg.slice(6)) : NaN;
const html = process.argv.includes('--html');
const hasMarkup = html ? (t) => hasLeakedImgMarkup(t) || hasLeakedHtmlTags(t) || hasCodedText(t) : hasLeakedImgMarkup;
const stripRecord = html ? stripLeakedMarkupRecord : stripLeakedImgRecord;
const SHRINK_REASON = html ? 'BRO-10109 leaked HTML removed' : 'BRO-9418 leaked img markup removed';

/** Show folders, plus the ones under _pending (reviews of shows not on the site yet). */
function reviewDirs() {
  const dirs = [...listShowDirs(DIR)];
  const pending = path.join(DIR, '_pending');
  if (fs.existsSync(pending)) {
    for (const e of fs.readdirSync(pending, { withFileTypes: true })) if (e.isDirectory()) dirs.push(`_pending/${e.name}`);
  }
  return dirs;
}

function main() {
  if (apply && !(Number.isInteger(max) && max > 0)) { console.log('✗ --apply needs --max=N'); return 1; }
  const at = new Date().toISOString();
  // Pass 1: decide every change before writing anything, so --max refuses before a single write.
  const plan = [];
  const left = [];
  for (const dir of reviewDirs()) {
    for (const f of fs.readdirSync(path.join(DIR, dir))) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue;
      const file = path.join(DIR, dir, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (!d || !hasMarkup(d.fullText)) continue;
      const out = stripRecord(d, at);
      if (out !== d) plan.push({ rel: `${dir}/${f}`, file, d, out });
      if (hasMarkup(out.fullText)) left.push(`${dir}/${f}${d._locked === true ? ' (locked)' : ''}`);
    }
  }
  for (const { rel, d, out } of plan) console.log(`  ${rel}: ${d.fullText.length} → ${out.fullText.length} chars`);
  for (const rel of left) console.log(`  still holds markup the rules do not cut: ${rel}`);
  console.log(`${apply ? 'applying' : 'dry run'}: ${plan.length} row(s), ${left.length} left with markup`);
  if (!apply) return 0;
  if (plan.length > max) { console.log(`✗ ${plan.length} rows is more than --max=${max}; nothing written`); return 1; }
  let failed = 0;
  for (const { rel, file, out } of plan) {
    // Every save also strips other raw HTML, so compare against what a save produces.
    const expected = sanitizeReviewRecord(out).fullText;
    const res = safeWriteReview(file, { ...out, _allowTextShrink: SHRINK_REASON }, { force: true });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((res && res.wrote === false) || after.fullText !== expected) {
      failed++;
      console.log(`  ✗ ${rel}: write did not stick (${(res && (res.skipped || res.reason)) || 'text differs after write'})`);
    }
  }
  console.log(`applied: ${plan.length - failed} row(s), ${failed} failed`);
  return failed ? 1 : 0;
}

require('./lib/exit-flushed').exitFlushed(main());
