'use strict';
/**
 * BRO-8350 class guard. "Quality: star-vs-score mismatch" was filed 4 times in 30 days
 * (BRO-6779/7221/8246/8320). Each time a person corrected the stored rating BY HAND
 * (originalScoreSource manual-verified / text-footer-corrected) and the extractor that
 * misread the page shape stayed broken, so the next review of that shape raised a fresh card.
 *
 * Every hand-corrected rating is a free regression fixture: re-read its own text with the
 * shared extractor. If the extractor still disagrees with the vetted rating, the extractor
 * bug that forced the manual fix is still live. Fix the extractor, not just the file.
 */
const fs = require('fs');
const path = require('path');
const { parseRating } = require('./score-conversion-rules');
const { showTitleForId } = require('./known-show-titles');

const VETTED_SOURCES = new Set(['manual-verified', 'manual', 'human', 'text-footer-corrected', 'human-verified']);
const GAP = 15; // under one star step (20), over rounding noise

function listDisagreements(rootDir, { extractScore, gap = GAP } = {}) {
  const extract = extractScore || require('./score-extractors').extractScore;
  const out = [];
  let checked = 0;
  let abstained = 0;
  let errors = 0;
  for (const showId of fs.readdirSync(rootDir)) {
    if (showId.startsWith('_')) continue;
    const dir = path.join(rootDir, showId);
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      let r;
      try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (!VETTED_SOURCES.has(r.originalScoreSource) || !r.originalScore || typeof r.fullText !== 'string') continue;
      const p = parseRating(r.originalScore);
      if (p.expected == null || p.unparseable || p.isDesignation) continue;
      let x;
      try { x = extract('', r.fullText, String(r.outletId || '').toLowerCase(), r.showTitle || showTitleForId(showId)); } catch { errors++; continue; }
      checked++;
      if (!x || x.normalizedScore == null) { abstained++; continue; }
      if (x && x.normalizedScore != null && Math.abs(x.normalizedScore - p.expected) >= gap) {
        out.push({ key: `${showId}/${f}`, vetted: r.originalScore, extractor: x.originalScore, source: x.source });
      }
    }
  }
  return { checked, abstained, errors, disagreements: out };
}

module.exports = { listDisagreements, VETTED_SOURCES };
