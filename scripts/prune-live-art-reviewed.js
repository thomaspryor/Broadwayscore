#!/usr/bin/env node
'use strict';
/**
 * Drop reviewed-art entries whose image was replaced (BRO-8762).
 *
 *   node scripts/prune-live-art-reviewed.js          # report only, exit 1 if stale entries exist
 *   node scripts/prune-live-art-reviewed.js --write  # rewrite scripts/lib/live-art-reviewed.json
 *   node scripts/prune-live-art-reviewed.js --write --staged
 *       # only drop entries for shows whose art is staged in this commit (what the
 *       # image workflow uses: a show missing from a partial checkout is never touched,
 *       # and a big replacement batch is not refused by the >50% cap)
 *
 * Run by fetch-all-image-formats.yml after the aspect quarantine (so a
 * quarantined replacement restores the old art first) and before its commit.
 * Without --staged it refuses when most entries look stale (images not on disk).
 */

const fs = require('fs'); // shared-art-guard-ok: reads show art to hash it, only writes the reviewed-art JSON
const { execFileSync } = require('child_process');
const path = require('path');
const { findStaleReviewedArt, pruneReviewedArt, pruneLooksSafe, showIdsWithChangedArt, staleForShows } = require('./lib/live-art-reviewed-stale');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'scripts', 'lib', 'live-art-reviewed.json');

function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/prune-live-art-reviewed.js [--write] [--staged]\n  Drop reviewed-art entries whose image was replaced. Without --write it only reports (exit 1 if stale).');
    return 0;
  }
  const write = process.argv.includes('--write');
  const reviewed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const result = findStaleReviewedArt(reviewed, ROOT);
  if (process.argv.includes('--staged')) {
    const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--', 'public/images/shows/'], { cwd: ROOT, encoding: 'utf8' }).split('\n');
    const ids = showIdsWithChangedArt(staged);
    const all = result.stale.length;
    result.stale = staleForShows(result.stale, ids);
    console.log(`--staged: ${ids.size} show(s) with staged art; ${result.stale.length} of ${all} stale entries belong to them.`);
    result.scoped = true;
  }
  console.log(`Checked ${result.checked} reviewed-art entries, ${result.stale.length} stale.`);
  for (const s of result.stale) console.log(`  stale ${s.id} ${s.md5} (${reviewed[s.id][s.md5]})`);
  if (result.stale.length === 0) return 0;
  if (result.scoped ? !fs.existsSync(path.join(ROOT, 'public', 'images', 'shows')) : !pruneLooksSafe(result, { root: ROOT })) {
    console.error(`::warning::refusing to prune ${result.stale.length}/${result.checked} reviewed-art entries: images look missing from disk, not replaced`);
    return 2;
  }
  if (!write) return 1;
  fs.writeFileSync(FILE, JSON.stringify(pruneReviewedArt(reviewed, result.stale), null, 2) + '\n');
  console.log(`Removed ${result.stale.length} stale entr${result.stale.length === 1 ? 'y' : 'ies'} from ${path.relative(ROOT, FILE)}.`);
  return 0;
}

process.exitCode = main();
