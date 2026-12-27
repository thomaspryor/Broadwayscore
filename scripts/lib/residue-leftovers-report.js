#!/usr/bin/env node
'use strict';
/**
 * Report of stored review texts the BRO-9639 residue cleaner leaves behind (BRO-9650).
 * Prints row ids, sizes and counts only; with --peek=show/file.json[,..] also prints the first
 * and last 400 characters of those rows (cloud-run-script output is sealed to the caller).
 * Cloud: node scripts/cloud-run-script.js --review-texts scripts/lib/residue-leftovers-report.js [--peek=...]
 */
const fs = require('fs');
const path = require('path');
const { listShowDirs } = require('./list-show-dirs');
const { stripScriptResidue, countScriptMarkers } = require('./script-residue');

const DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', '..', 'data', 'review-texts');
const peek = ((process.argv.find((a) => a.startsWith('--peek=')) || '').slice(7)).split(',').filter(Boolean);
const find = ((process.argv.find((a) => a.startsWith('--find=')) || '').slice(7)).split('||').filter(Boolean);
const snippet = (t, i, n) => t.slice(Math.max(0, i - n), i + n).replace(/\s+/g, ' ');
const tagCount = (t) => (t.match(/<[a-z][^>]{0,200}>/gi) || []).length;

const rows = { dump: [], locked: [], unchanged: [] };
const byUrl = new Map();
for (const showId of listShowDirs(DIR)) {
  for (const f of fs.readdirSync(path.join(DIR, showId))) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    const rel = `${showId}/${f}`;
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(DIR, showId, f), 'utf8')); } catch { continue; }
    if (peek.includes(rel)) {
      const t = d.fullText || '';
      console.log(`PEEK ${rel} len=${t.length} locked=${d._locked === true} rej=${d.rejectionReason || ''}\n--HEAD--\n${t.slice(0, 400)}\n--TAIL--\n${t.slice(-400)}\n--END--`);
    }
    if (d.url) { const k = `${showId}|${d.url}`; byUrl.set(k, (byUrl.get(k) || []).concat(rel)); }
    const t = d.fullText;
    if (typeof t !== 'string' || !t) continue;
    for (const lit of find) {
      const i = (d.fullText || '').indexOf(lit);
      if (i >= 0) console.log(`FIND ${JSON.stringify(lit).slice(0, 60)} ${rel} at=${i} len=${d.fullText.length} url=${d.url || ''} rej=${d.rejectionReason || ''} status=${d.scoreStatus || ''}`);
    }
    if (process.argv.includes('--css')) {
      const css = (t.match(/\{[^{}]{0,400}[a-z-]{3,}\s*:\s*[^;{}]{1,80};[^{}]{0,400}\}/g) || []).length;
      const syn = (t.match(/[{}();=<>$\\]/g) || []).length / t.length;
      const m = t.match(/\{[^{}]{0,400}[a-z-]{3,}\s*:\s*[^;{}]{1,80};[^{}]{0,400}\}/);
      if (m) console.log(`CSSSNIP ${rel} @${m.index}: ${snippet(t, m.index + 40, 110)}`);
      else if (syn > 0.08) { let b = 0, bi = 0; for (let k = 0; k + 120 <= t.length; k += 60) { const c = (t.slice(k, k + 120).match(/[{}();=<>$\\]/g) || []).length; if (c > b) { b = c; bi = k; } } console.log(`SYNSNIP ${rel} @${bi}: ${snippet(t, bi + 60, 90)}`); }
      if (css >= 1 || syn > 0.08) console.log(`CSSFRAG ${rel} len=${t.length} cssBlocks=${css} syntaxRatio=${syn.toFixed(3)} outlet=${d.outlet || ''} rej=${d.rejectionReason || ''} locked=${d._locked === true}`);
    }
    const markers = countScriptMarkers(t);
    if (markers < 3) continue;
    const tags = tagCount(t);
    const meta = `${rel} url=${d.url || ''} date=${d.publishDate || ''} critic=${d.criticName || ''} len=${t.length} markers=${markers} tags=${tags} outlet=${d.outlet || d.outletId || ''} locked=${d._locked === true} rej=${d.rejectionReason || ''} status=${d.scoreStatus || ''}`;
    if (tags >= 30) rows.dump.push(meta);
    else if (d._locked === true) { if (stripScriptResidue(t) !== t) rows.locked.push(meta); }
    else if (stripScriptResidue(t) === t) rows.unchanged.push(meta);
  }
}
const sec = (n, a) => { console.log(`\n== ${n} (${a.length}) ==`); a.forEach((x) => console.log(x)); };
sec('RAW HTML DUMPS (>=30 tags)', rows.dump);
sec('LOCKED WITH RESIDUE', rows.locked);
sec('NOT CHANGED BY CLEANER (>=3 markers)', rows.unchanged);
sec('DUPLICATE URL ROWS', [...byUrl].filter(([, v]) => v.length > 1).map(([k, v]) => `${k.split('|')[0]}: ${v.join(' , ')}`).filter((l) => /hells-kitchen|urinetown|schmigadoon/.test(l)));
