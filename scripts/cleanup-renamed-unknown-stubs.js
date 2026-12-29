#!/usr/bin/env node
'use strict';
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
// BRO-9023: delete text-less <outlet>--unknown.json stubs that sit beside the file
// enrich-reviews renamed from them. Dry run by default; --apply deletes via
// safeUnlinkReview. Usage: node scripts/cleanup-renamed-unknown-stubs.js [--apply] [--root=<review-texts dir>] [--show=ID]
const fs = require('fs');
const path = require('path');
const { findRenamedSuccessor } = require('./lib/stub-rename-recreate');
const { isReviewTextFile } = require('./lib/review-text-sidecars');

const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1];
const APPLY = process.argv.includes('--apply');
const ROOT = arg('root') || path.join(__dirname, '..', 'data', 'review-texts');
const ONLY = arg('show');

function scanShowDir(dir) {
  const siblings = [];
  for (const f of fs.readdirSync(dir)) {
    if (!isReviewTextFile(f)) continue;
    try { siblings.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }); } catch { /* skip unreadable */ }
  }
  return siblings.filter((s) => /--unknown\.json$/i.test(s.file))
    .map((s) => ({ stub: s, hit: findRenamedSuccessor(s.file, s.data, siblings) })).filter((x) => x.hit);
}

const { listShowDirs } = require('./lib/list-show-dirs');

function main() {
  if (!fs.existsSync(ROOT)) { console.error(`review-texts not found at ${ROOT}`); process.exit(2); }
  let n = 0;
  for (const show of listShowDirs(ROOT, { silent: true, skipHolding: true })) {
    if (ONLY && show !== ONLY) continue;
    const dir = path.join(ROOT, show);
    for (const { stub, hit } of scanShowDir(dir)) {
      let ok = true;
      if (APPLY) { const r = require('./lib/review-write-guard').safeUnlinkReview(path.join(dir, stub.file)); ok = !!(r && (r.unlinked || r.wrote)); }
      if (ok) n++;
      console.log(`${APPLY ? (ok ? 'DELETE' : 'SKIPPED (locked/failed)') : 'would delete'} ${show}/${stub.file} (already ${hit.file}, ${hit.reason})`);
    }
  }
  console.log(`${n} stale stub(s) ${APPLY ? 'deleted' : 'found (dry run)'}`);
}
if (require.main === module) main();
module.exports = { scanShowDir };
