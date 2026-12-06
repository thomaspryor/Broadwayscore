#!/usr/bin/env node
'use strict';
/**
 * replay-text-downgrade-guard.js (BRO-8646): replay the write-time text
 * downgrade guard over every shrink in the review-texts git history.
 * Input: a shrink scan TSV (commit, path, oldLen, newLen, subject, ...), as
 * written by the 2026-12-01 scan. For each row, reads the file before and at
 * the commit and asks textDowngrade() whether that write would be refused.
 *
 *   node scripts/replay-text-downgrade-guard.js --tsv=<shrink.tsv> [--repo=<review-texts>] [--json=<out>]
 */
const fs = require('fs');
const { execFileSync } = require('child_process');
const { textDowngrade } = require('./lib/review-text-downgrade-guard');

function arg(name, dflt) {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : dflt;
}
function show(repo, rev, file) {
  try { return JSON.parse(execFileSync('git', ['-C', repo, 'show', `${rev}:${file}`], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
}
function main() {
  const tsv = arg('tsv');
  if (!tsv || process.argv.includes('--help')) { console.log('Usage: node scripts/replay-text-downgrade-guard.js --tsv=<shrink.tsv> [--repo=<dir>] [--json=<out>]'); return tsv ? 0 : 2; }
  const repo = arg('repo', require('./lib/review-texts-dir').resolveReviewTextsDir());
  const rows = fs.readFileSync(tsv, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));
  const out = [];
  for (const [commit, file, , , subject] of rows) {
    const before = show(repo, `${commit}^`, file);
    const after = show(repo, commit, file);
    if (!before || !after) continue;
    const v = textDowngrade(before, after);
    out.push({ commit, file, subject, from: (before.fullText || '').length, to: (after.fullText || '').length, block: v.block, why: v.reason || v.allowedBy || null });
  }
  const blocked = out.filter((r) => r.block);
  console.log(`${out.length} shrink writes replayed; ${blocked.length} would be refused`);
  for (const r of blocked) console.log(`  BLOCK ${r.commit} ${r.file} ${r.from}->${r.to} | ${r.subject.slice(0, 50)}`);
  const json = arg('json');
  if (json) fs.writeFileSync(json, JSON.stringify(out, null, 1));
  return 0;
}
if (require.main === module) process.exitCode = main();
