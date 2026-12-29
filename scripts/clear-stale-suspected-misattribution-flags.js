#!/usr/bin/env node
/**
 * Sweep stale suspectedMisattribution=true flags off review-text files where
 * the current critic-registry would no longer fire Guard G on them. Identified
 * by `isLikelyStaleSuspectedMisattribution()` from scripts/lib/review-guards.js.
 *
 * Background: Notion 34e637c5-416f-81b8. The critic-registry is regenerated
 * nightly from the corpus by audit-critic-outlets.js, so knownOutlets expands
 * over time as critics accumulate reviews at additional outlets. Files flagged
 * in earlier passes carry the exclusion forever, even after the registry has
 * caught up. The sweep clears the flag where the current registry no longer
 * justifies it.
 *
 * Usage:
 *   node scripts/clear-stale-suspected-misattribution-flags.js [--apply] [--show=ID] [--dir=PATH] [--force-bulk]
 *
 * Default mode is dry-run — prints the list and exits without writing.
 *
 * The scheduled sweep clears at most 25 files per run unless --force-bulk
 * is supplied; any remaining files are deferred to later runs.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { selectMisattributionClears } = require('./lib/misattribution-sweep');
const fs = require('fs');
const { readReviewForUpdate, persistReviewSnapshot } = require('./lib/persist-review-snapshot');
const path = require('path');
const { isLikelyStaleSuspectedMisattribution, getCriticRegistry } = require('./lib/review-guards');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const FORCE_BULK = args.includes('--force-bulk');
const SHOW_FILTER = (args.find(a => a.startsWith('--show=')) || '').split('=')[1] || '';
const DIR_OVERRIDE = (args.find(a => a.startsWith('--dir=')) || '').split('=')[1] || '';

const REVIEW_TEXTS_DIR = DIR_OVERRIDE || path.join(__dirname, '..', 'data', 'review-texts');
const registry = getCriticRegistry();

if (!registry || Object.keys(registry).length === 0) {
  console.error('ERROR: critic-registry empty or missing — cannot evaluate staleness.');
  process.exit(1);
}

const showDirs = fs.readdirSync(REVIEW_TEXTS_DIR, { withFileTypes: true })
  .filter(d => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'));

let scanned = 0;
let flagged = 0;
let stale = 0;
const cleared = [];

for (const d of showDirs) {
  if (SHOW_FILTER && d.name !== SHOW_FILTER) continue;
  const showDir = path.join(REVIEW_TEXTS_DIR, d.name);
  const files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
  for (const f of files) {
    scanned++;
    const filePath = path.join(showDir, f);
    let data;
    try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
    if (data.suspectedMisattribution !== true) continue;
    flagged++;
    if (!isLikelyStaleSuspectedMisattribution(data, registry)) continue;
    stale++;
    cleared.push({ rel: `${d.name}/${f}`, filePath });
  }
}

console.log(`Scanned: ${scanned} files`);
console.log(`suspectedMisattribution=true: ${flagged}`);
console.log(`Stale (would clear): ${stale}`);

const { apply, deferred } = selectMisattributionClears(cleared, FORCE_BULK);
console.log(`Selected for this run: ${apply.length}; deferred: ${deferred.length}`);
if (deferred.length) console.warn(`::warning::${deferred.length} stale flags deferred to later runs; investigate a sudden increase.`);

if (!APPLY) {
  console.log('\nDRY RUN — pass --apply to write changes.');
  console.log('\nFirst 20 affected files:');
  cleared.slice(0, 20).forEach(c => console.log('  ' + c.rel));
} else {
  const clearedNote = `[${new Date().toISOString().slice(0, 10)} cleared stale suspectedMisattribution — current critic-registry no longer fires Guard G — Notion 34e637c5-416f-81b8]`;
  for (const c of apply) {
    const orig = fs.readFileSync(c.filePath, 'utf8');
    const hadTrailingNewline = orig.endsWith('\n');
    const data = readReviewForUpdate(c.filePath);
    data.suspectedMisattribution = false;
    data.suspectedMisattributionClearedNote = clearedNote;
    persistReviewSnapshot({ filePath: c.filePath, data: data, trailingNewline: hadTrailingNewline });
  }
  console.log(`\nAPPLIED — cleared ${apply.length} files.`);
}
