#!/usr/bin/env node
'use strict';
// BRO-9038..9042: compact excerpts for triaging CV.wrongProduction hits. Cloud sessions have no
// review-texts, so run this through `node scripts/cloud-run-script.js --review-texts scripts/lib/cv-wrongproduction-excerpts.js <showId...>`.
// Prints, per hit file: outlet/critic/date, the verifier's reasoning, the lede, and short snippets around
// Broadway / West End / venue wording, so a human can say false positive or genuinely another production.
// Never writes anything. Output stays private (sealed run output); do not paste it into Linear or a plan.
const fs = require('fs');
const path = require('path');

const AUDIT = process.env.AUDIT_PATH || path.join(__dirname, '..', '..', 'data', 'audit', 'cv-wrongproduction-lifetime.json'); // env override: tests only
const TEXTS = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', '..', 'data', 'review-texts');
// Venue-specific wording only. Generic words (theatre, tour, previews, revival) match nearly every review and crowd out the real evidence.
const SNIP_RE = /\b(off-?broadway|west end|broadway|london|transfer(?:red)?|original (?:cast|production)|national tour|touring production|regional production)\b/ig;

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
  let problems = 0;
  const seen = new Set();
  if (!fs.existsSync(TEXTS)) { console.error(`ERROR: review texts dir not found: ${TEXTS} (run with --review-texts)`); return 1; }
  for (const h of audit.hits) {
    if (!ids.has(h.showId)) continue;
    seen.add(h.showId);
    for (const v of h.violations) {
      const f = path.join(TEXTS, h.showId, v.filename);
      let d = null;
      try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { problems++; console.log(`### ${h.showId} | ${v.filename} | FILE MISSING OR UNREADABLE (${e.code || e.name})\n`); continue; }
      const text = String((d && d.fullText) || '');
      const cv = (d && d.contentVerification) || {};
      console.log(`### ${h.showId} | ${v.filename.replace(/\.json$/, '')} | open ${h.openingDate} | pub ${d ? d.publishDate : '?'} | cv ${cv.wrongProduction}/${cv.confidence} | len ${text.length}`);
      console.log(`reason: ${String(cv.reasoning || v.cvReasoning || '').slice(0, 260)}`);
      console.log(`lede: ${text.slice(0, 260).replace(/\s+/g, ' ')}`);
      for (const s of snippets(text.slice(260))) console.log(`snip: ${s}`);
      console.log('');
    }
  }
  for (const id of ids) if (!seen.has(id)) { problems++; console.error(`WARN: show id not in audit hits: ${id}`); }
  return problems ? 1 : 0;
}

if (require.main === module) require('./exit-flushed').exitFlushed(main(process.argv.slice(2)));
module.exports = { snippets };
