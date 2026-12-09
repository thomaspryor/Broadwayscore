#!/usr/bin/env node
'use strict';
// BRO-9038..9042: compact excerpts for triaging CV.wrongProduction hits. Cloud sessions have no
// review-texts, so run this through `node scripts/cloud-run-script.js --review-texts scripts/cv-wrongproduction-excerpts.js <showId...>`.
// Prints, per hit file: outlet/critic/date, the verifier's reasoning, the lede, and short snippets around
// Broadway / West End / venue wording, so a human can say false positive or genuinely another production.
// Never writes anything. Output stays private (sealed run output); do not paste it into Linear or a plan.
const fs = require('fs');
const path = require('path');

const AUDIT = path.join(__dirname, '..', 'data', 'audit', 'cv-wrongproduction-lifetime.json');
const TEXTS = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const SNIP_RE = /(off-?broadway|broadway|west end|off west end|tour|transfer|revival|original (?:cast|production)|previews?|theat(?:re|er)\b)/ig;

function snippets(text, max = 2, w = 110) {
  const out = [];
  let m;
  let last = -1e9;
  SNIP_RE.lastIndex = 0;
  while ((m = SNIP_RE.exec(text)) && out.length < max) {
    if (m.index - last < 400) continue;
    last = m.index;
    out.push('…' + text.slice(Math.max(0, m.index - w), m.index + w).replace(/\s+/g, ' ') + '…');
  }
  return out;
}

function main(argv) {
  const ids = new Set(argv.filter((a) => !a.startsWith('--')));
  if (!ids.size) { console.error('usage: cv-wrongproduction-excerpts.js <showId...>'); return 2; }
  const audit = JSON.parse(fs.readFileSync(AUDIT, 'utf8'));
  for (const h of audit.hits) {
    if (!ids.has(h.showId)) continue;
    for (const v of h.violations) {
      const f = path.join(TEXTS, h.showId, v.filename);
      let d = null;
      try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* missing */ }
      const text = String((d && d.fullText) || '');
      const cv = (d && d.contentVerification) || {};
      console.log(`### ${h.showId} | ${v.filename.replace(/\.json$/, '')} | open ${h.openingDate} | pub ${d ? d.publishDate : '?'} | cv ${cv.wrongProduction}/${cv.confidence} | len ${text.length}`);
      console.log(`reason: ${String(cv.reasoning || v.cvReasoning || '').slice(0, 260)}`);
      console.log(`lede: ${text.slice(0, 260).replace(/\s+/g, ' ')}`);
      for (const s of snippets(text.slice(260))) console.log(`snip: ${s}`);
      console.log('');
    }
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { snippets };
