#!/usr/bin/env node
'use strict';
/**
 * Drop reviewed-art entries whose image was replaced (BRO-8762).
 *
 *   node scripts/prune-live-art-reviewed.js          # report only, exit 1 if stale entries exist
 *   node scripts/prune-live-art-reviewed.js --write  # rewrite scripts/lib/live-art-reviewed.json
 *
 * Run by fetch-all-image-formats.yml after the aspect quarantine (so a
 * quarantined replacement restores the old art first) and before its commit.
 * Refuses to write when most entries look stale (images not on disk).
 */

const fs = require('fs');
const path = require('path');
const { findStaleReviewedArt, pruneReviewedArt, pruneLooksSafe } = require('./lib/live-art-reviewed-stale');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'scripts', 'lib', 'live-art-reviewed.json');

function main() {
  const write = process.argv.includes('--write');
  const reviewed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const result = findStaleReviewedArt(reviewed, ROOT);
  console.log(`Checked ${result.checked} reviewed-art entries, ${result.stale.length} stale.`);
  for (const s of result.stale) console.log(`  stale ${s.id} ${s.md5} (${reviewed[s.id][s.md5]})`);
  if (result.stale.length === 0) return 0;
  if (!pruneLooksSafe(result, { root: ROOT })) {
    console.error(`::warning::refusing to prune ${result.stale.length}/${result.checked} reviewed-art entries: images look missing from disk, not replaced`);
    return 2;
  }
  if (!write) return 1;
  fs.writeFileSync(FILE, JSON.stringify(pruneReviewedArt(reviewed, result.stale), null, 2) + '\n');
  console.log(`Removed ${result.stale.length} stale entr${result.stale.length === 1 ? 'y' : 'ies'} from ${path.relative(ROOT, FILE)}.`);
  return 0;
}

process.exitCode = main();
