#!/usr/bin/env node
'use strict';
/**
 * repair-bare-cv-verdicts.js (BRO-9746): restore bare contentVerification verdicts from each
 * review file's own git history in the review-texts repo. Rules: scripts/lib/bare-cv-repair.js.
 *
 *   node scripts/repair-bare-cv-verdicts.js --count [--max=N]   exit 1 when more than N bare verdicts remain
 *   node scripts/repair-bare-cv-verdicts.js [--apply] [--limit=N] [--review-texts-dir=PATH]
 *
 * Dry run by default. --apply writes through safeWriteReview. Prints file names and counts only.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { isBareVerdict, restorableFields } = require('./lib/bare-cv-repair');

const argv = process.argv.slice(2);
if (hasHelpFlag(argv)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
const arg = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const RT = path.resolve(arg('review-texts-dir') || path.join(__dirname, '..', 'data', 'review-texts'));

function bareFiles() {
  const out = [];
  for (const d of fs.readdirSync(RT)) {
    if (d.startsWith('_') || d.startsWith('.')) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(RT, d)); } catch { continue; }
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      try { if (isBareVerdict(JSON.parse(fs.readFileSync(path.join(RT, d, f), 'utf8')).contentVerification)) out.push(`${d}/${f}`); } catch { /* unreadable */ }
    }
  }
  return out;
}

function history(rel, maxVersions = 40) {
  const git = (args) => execFileSync('git', ['-C', RT, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
  let log = '';
  try { log = git(['log', '--follow', '--format=%H', '--name-only', '-n', String(maxVersions), '--', rel]); } catch { return []; }
  const versions = [];
  const lines = log.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i + 1 < lines.length; i += 2) {
    try { versions.push(JSON.parse(git(['show', `${lines[i]}:${lines[i + 1]}`]))); } catch { /* deleted at that commit */ }
  }
  return versions;
}

const files = bareFiles();
if (argv.includes('--count')) {
  const max = Number(arg('max') || 0);
  console.log(`[repair-bare-cv] ${files.length} bare verdict(s) (max ${max})`);
  process.exit(files.length > max ? 1 : 0);
}
const APPLY = argv.includes('--apply');
const LIMIT = Number(arg('limit') || Infinity);
const { safeWriteReview } = APPLY ? require('./lib/review-write-guard') : {};
let restored = 0, none = 0, refused = 0;
const confs = {};
for (const rel of files.slice(0, LIMIT)) {
  const fp = path.join(RT, rel);
  const cur = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const add = restorableFields(cur, history(rel));
  if (!add) { none++; continue; }
  confs[add.confidence || 'none'] = (confs[add.confidence || 'none'] || 0) + 1;
  restored++;
  if (APPLY) {
    const next = { ...cur, contentVerification: { ...cur.contentVerification, ...add } };
    const w = safeWriteReview(fp, next);
    if (!w || w.wrote === false) { refused++; console.log(`  refused ${rel}: ${(w && w.skipped) || 'unknown'}`); }
  }
}
console.log(`[repair-bare-cv] ${APPLY ? 'APPLY' : 'dry run'}: ${files.length} bare, ${restored} restorable (confidence ${JSON.stringify(confs)}), ${none} with no full verdict in history${APPLY ? `, ${refused} write(s) refused` : ''}`);
if (refused) process.exitCode = 1;
