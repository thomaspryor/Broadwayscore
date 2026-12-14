#!/usr/bin/env node
'use strict';
// BRO-9342 dry-run: apply same-title-sibling-guard to every LIVE review file under
// shows that have a same-market same-base-title sibling. Read-only.
const fs = require('fs');
const path = require('path');
const { readShowsList } = require('./lib/shows-json-path');
const { findSameTitleSiblingMismatch, baseTitle } = require('./lib/same-title-sibling-guard');
// default: LIVE files only (would the guard have let new ones through). --include-flagged:
// also count files already flagged by other guards (recall check; not a false-positive measure).
const INCLUDE_FLAGGED = process.argv.includes('--include-flagged');
const shows = readShowsList();
const dir = process.env.REVIEW_TEXTS_DIR || (fs.existsSync(path.join(__dirname, '..', 'data', 'review-texts')) ? path.join(__dirname, '..', 'data', 'review-texts') : path.join(process.env.HOME || '', 'Broadwayscore', 'data', 'review-texts'));
const byKey = new Map();
for (const s of shows) { const k = baseTitle(s.title); if (k) (byKey.get(k) || byKey.set(k, []).get(k)).push(s); }
let dirs = 0, live = 0; const flagged = [];
for (const s of shows) {
  const k = baseTitle(s.title);
  if (!/west-end/.test(s.category || '') || (byKey.get(k) || []).length < 2) continue;
  const d = path.join(dir, s.id);
  if (!fs.existsSync(d)) continue;
  let any = false;
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json'))) {
    let j; try { j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch { continue; }
    const already = !!(j.wrongShow || j.wrongProduction || j.isRoundupArticle || j.duplicateOf);
    if (already && !INCLUDE_FLAGGED) continue;
    live++; any = true;
    const r = findSameTitleSiblingMismatch(j.fullText, s, shows);
    if (r) flagged.push({ already, show: s.id, file: f, kind: r.kind, routeTo: r.routeTo, ev: r.evidence.join('|'), url: j.url });
  }
  if (any) dirs++;
}
console.log(JSON.stringify({ dirs, liveFiles: live, flagged: flagged.length, ofWhichAlreadyFlagged: flagged.filter((f) => f.already).length, hitRate: (flagged.length / Math.max(live, 1)).toFixed(4) }));
for (const f of flagged) console.log(`${f.kind}\t${f.show}/${f.file}\t${f.routeTo || ''}\t${f.ev}`);
