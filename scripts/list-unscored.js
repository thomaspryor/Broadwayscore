#!/usr/bin/env node
const { getExcerpts } = require('./lib/excerpt-fields');
const fs = require('fs');
const path = require('path');
const { listShowDirs } = require('./lib/list-show-dirs');
const dir = path.join(__dirname, '../data/review-texts');
const shows = listShowDirs(dir);
let unscored = [];
for (const s of shows) {
  const sd = path.join(dir, s);
  if (!fs.statSync(sd).isDirectory()) continue;
  for (const f of fs.readdirSync(sd).filter(x => x.endsWith('.json'))) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(sd, f), 'utf-8'));
      const excerptLen = Math.max(0, ...getExcerpts(d).map(e => e.length));
      const hasText = (d.fullText && d.fullText.length > 50) || excerptLen > 30;
      const hasLlm = d.llmScore && d.llmScore.score;
      if (hasText && !hasLlm && !d.wrongShow && !d.wrongProduction) {
        unscored.push({
          showId: s, file: f,
          textLen: d.fullText ? d.fullText.length : 0,
          outlet: d.outlet || d.outletId,
          excerptLen
        });
      }
    } catch(e) {}
  }
}
console.log('Unscored reviews with text:', unscored.length);
for (const u of unscored) {
  console.log(`  ${u.showId}/${u.file} — fullText=${u.textLen}, excerpt=${u.excerptLen}, outlet=${u.outlet}`);
}
