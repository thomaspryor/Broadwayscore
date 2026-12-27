#!/usr/bin/env node
'use strict';
/**
 * propose-mid-quotation-pullquote-fixes.js (BRO-9064), READ-ONLY.
 *
 * Lists every shipped pull quote whose first quote mark is a closing one
 * (scripts/lib/pull-quote-starts-inside-quotation.js), with the review-texts file
 * and stored field behind it, a mechanical repair (restore the open quote) and
 * a few clean candidate sentences from the review text. The output holds review
 * text: run it only through `cloud-run-script.js --review-texts` (sealed output),
 * never into a public log or file.
 *
 *   node scripts/propose-mid-quotation-pullquote-fixes.js [--reviews=<reviews.json>]
 */
const fs = require('fs');
const path = require('path');
const { startsInsideQuotationShipped } = require('./lib/pull-quote-starts-inside-quotation');
const { fileForReview, loadShowTexts } = require('./audit-pull-quotes');
const { llmQuoteHardRejectReason } = require('./lib/pull-quote-guards');

const ROOT = path.join(__dirname, '..');
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3) || null;
const reviewsFile = arg('reviews') || path.join(ROOT, 'data', 'reviews.json');
const textsDir = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
if (!fs.existsSync(textsDir)) { console.error('FAIL: review-texts is not checked out'); process.exit(3); }

const norm = (t) => String(t || '').replace(/[‘’“”'"`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const FIELDS = ['llmPullQuote', 'metaExcerpt', 'showScoreExcerpt', 'dtliExcerpt', 'bwwExcerpt', 'nycTheatreExcerpt', 'playbillVerdictExcerpt', 'stagedoorExcerpt', 'theStageExcerpt', 'theatreReviewsExcerpt', 'westEndTheatreExcerpt', 'lboRoundupExcerpt'];

const all = JSON.parse(fs.readFileSync(reviewsFile, 'utf8')).reviews;
const out = [];
for (const r of all.filter((x) => startsInsideQuotationShipped(x.pullQuote))) {
  const texts = loadShowTexts(r.showId, textsDir);
  const hit = fileForReview(texts, r);
  const rec = { showId: r.showId, outletId: r.outletId, shipped: r.pullQuote, file: hit ? `${r.showId}/${hit.file}` : null };
  if (hit) {
    const d = hit.data;
    rec.fieldsHoldingQuote = FIELDS.filter((f) => d[f] && norm(d[f]).includes(norm(r.pullQuote).slice(0, 60)));
    rec.storedLlmPullQuote = d.llmPullQuote || null;
    const q = d.llmPullQuote || r.pullQuote;
    rec.mechanicalOpenQuote = `“${q}${/[”"]$/.test(q) ? '' : '”'}`;
    const ft = String(d.fullText || '');
    const sents = ft.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]["”’']?(?=\s|$)/g) || [];
    rec.candidates = sents.map((s) => s.trim())
      .filter((s) => s.length > 60 && s.length < 260 && !startsInsideQuotationShipped(s) && !llmQuoteHardRejectReason(s, ft))
      .slice(0, 60);
    rec.fullTextLength = ft.length;
  }
  out.push(rec);
}
console.log(JSON.stringify(out, null, 1));
