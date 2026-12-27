#!/usr/bin/env node
'use strict';
// BRO-8504 cousin sweep (read-only, metadata only, never prints text): lists review files
// that are NOT flagged, whose own url carries a slug-ending date more than 60 days before
// the show's first preview, while the file's publishDate sits inside the run's window.
// That contradiction is the signature of a sibling-run review holding the outlet+critic
// slot (priorRunSlotSupersededBy retires it when the same critic's review of this run
// arrives). Usage: node scripts/scan-prior-run-slots.js [--market=west-end] [--json]
// Run in cloud with: node scripts/cloud-run-script.js --review-texts scripts/scan-prior-run-slots.js
const fs = require('fs');
const { toDateMs } = require('./lib/date-utils'); // BRO-8865: ordinal-safe publishDate parse
const path = require('path');
const { embeddedUrlDateMs } = require('./lib/review-slot-guards');
const DAY = 86400000;
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
const root = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const shows = require('./lib/shows-json-path').readShowsList();
const market = arg('market');
const rows = [];
let scanned = 0;
for (const show of shows) {
  if (market && show.market !== market) continue;
  if (!show.openingDate || (Array.isArray(show.priorRuns) && show.priorRuns.length)) continue;
  const dir = path.join(root, show.id);
  if (!fs.existsSync(dir)) continue;
  const starts = [show.previewsStartDate, show.openingDate].map((d) => Date.parse(d)).filter(Number.isFinite);
  const startMs = Math.min(...starts);
  const openingMs = Date.parse(show.openingDate);
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    scanned++;
    if (d.wrongProduction === true || d.wrongShow === true || d.duplicateOf || !d.url) continue;
    const ex = embeddedUrlDateMs(d.url);
    const pd = toDateMs(d.publishDate);
    if (!Number.isFinite(ex) || ex >= startMs - 60 * DAY) continue;
    if (Number.isFinite(pd) && pd >= startMs - 30 * DAY && pd <= openingMs + 365 * DAY) {
      rows.push({ show: show.id, file: f, url: d.url, publishDate: d.publishDate });
    }
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ scanned, hits: rows.length, rows }, null, 1));
else { for (const r of rows) console.log(`${r.show}/${r.file}  ${r.publishDate}  ${r.url}`); console.log(`scanned ${scanned} files, ${rows.length} suspect slot(s)`); }
