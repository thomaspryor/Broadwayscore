#!/usr/bin/env node
'use strict';
// BRO-10350 read-only sweep: count and list review files whose repaired address
// looks like another run's. Open each urlCorrectedFrom page before restoring.
const fs = require('fs');
const path = require('path');
const { readShowsList } = require('./lib/shows-json-path');
const { sweepCandidate } = require('./lib/sibling-run-url-restore');

const dir = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const shows = readShowsList();
let corrected = 0;
let unreadable = 0;
const hits = [];
for (const show of shows) {
  const d = path.join(dir, show.id);
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json'))) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch { unreadable++; continue; }
    if (!j || !j.urlCorrectedFrom) continue;
    corrected++;
    const r = sweepCandidate(j, show, shows);
    if (r) hits.push({ file: `${show.id}/${f}`, ...r, date: j.publishDate || '', url: j.url, from: j.urlCorrectedFrom });
  }
}
if (!corrected) {
  console.error(`no files with urlCorrectedFrom under ${dir}: review texts missing?`);
  process.exit(2);
}
console.log(JSON.stringify({ corrected, unreadable, candidates: hits.length }));
if (process.argv.includes('--list')) {
  for (const h of hits) console.log([h.file, h.kind, h.sibling || '', h.date, h.url, h.from].join('\t'));
}
