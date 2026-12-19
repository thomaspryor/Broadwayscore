#!/usr/bin/env node
'use strict';
/**
 * BRO-8564: before/after of extractByline over every stored review text. "Before" is the pre-fix
 * logic (whitespace-spanning patterns, hard 500/200 char windows), kept inline here only to measure.
 * Read-only. Needs data/review-texts (cloud: node scripts/cloud-run-script.js --review-texts <this>).
 */
const fs = require('fs');
const path = require('path');
const { extractByline } = require('./lib/content-quality');

const N = '[A-Z][a-z]+(?:\\s+[A-Z]\\.?)?\\s+[A-Z][a-z]+(?:-[A-Z][a-z]+)?';
const OLD = [new RegExp(`^(?:By|BY)\\s+(${N})`, 'm'), new RegExp(`(?:—|–|--)\\s*(${N})\\s*$`, 'm'), new RegExp(`(?:Reviewed|Report(?:ed)?)\\s+by\\s+(${N})`, 'i')];
const NON = /^(?:prize|weekly|crown|theatre|theater|broadway|award|playwright|starring|actual|norwegian|american|entertainment|daily|musical|production)$/i;
function oldExtract(text) {
  if (!text || text.length < 50) return null;
  const chunks = [text.substring(0, 500), text.length > 200 ? text.substring(text.length - 200) : text];
  for (const c of chunks) for (const p of OLD) { const m = c.match(p); if (m && m[1] && !m[1].toLowerCase().split(/\s+/).some((w) => NON.test(w))) return m[1].trim(); }
  return null;
}

const { listShowDirs } = require('./lib/list-show-dirs');
const root = path.join(__dirname, '..', 'data', 'review-texts');
if (!fs.existsSync(root)) { console.error('data/review-texts missing'); process.exit(3); }
let total = 0, same = 0; const diffs = [];
for (const show of listShowDirs(root, { silent: true })) {
  const dir = path.join(root, show);
  if (show.startsWith('_') || show.startsWith('.')) continue;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const text = j.fullText; if (!text) continue;
    total++;
    const before = oldExtract(text); const r = extractByline(text); const after = r.found ? r.name : null;
    if (before === after) same++; else diffs.push({ file: `${show}/${f}`, before, after, head: text.slice(0, 160), tail: text.slice(-260) });
  }
}
console.log(`texts ${total}; same ${same}; changed ${diffs.length}`);
const kinds = { removed: 0, added: 0, renamed: 0 };
for (const d of diffs) kinds[d.before && !d.after ? 'removed' : !d.before && d.after ? 'added' : 'renamed']++;
console.log(JSON.stringify(kinds));
const seen = { removed: 0, added: 0, renamed: 0 };
for (const d of diffs) {
  const k = d.before && !d.after ? 'removed' : !d.before && d.after ? 'added' : 'renamed';
  if (seen[k]++ < 6) console.log(`CTX ${k} ${d.file}\n  head=${JSON.stringify(d.head)}\n  tail=${JSON.stringify(d.tail)}`);
}
for (const d of diffs.slice(0, 40)) console.log(`${d.file}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`);
