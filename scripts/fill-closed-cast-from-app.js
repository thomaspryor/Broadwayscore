#!/usr/bin/env node
/**
 * Closed shows the app has a cast for and the page does not: write data/cast/<id>.json with the names
 * this production's own reviews print (BRO-10417; rules in lib/cast-from-app.js). Free, no network.
 * Run daily by backfill-cast-web.yml, after its own pass.
 * Usage: node scripts/fill-closed-cast-from-app.js [--dry-run]
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { isClosedCastGap, castConfirmedByReviews, castFileFromApp } = require('./lib/cast-from-app');
const { loadEvidenceTexts } = require('./lib/cast-review-crosscheck');

const DATA = path.join(__dirname, '..', 'data');

function main({ dryRun }) {
  const texts = path.join(DATA, 'review-texts');
  if (!fs.existsSync(texts)) { console.error('No review texts here, so nothing can be confirmed'); process.exitCode = 1; return; }
  const fileOf = (id) => path.join(DATA, 'cast', `${id}.json`);
  const read = (id) => { try { return JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch { return null; } };
  const gaps = JSON.parse(fs.readFileSync(path.join(DATA, 'shows.json'), 'utf8')).shows.filter((s) => isClosedCastGap(s, read(s.id)));
  let filled = 0;
  let same = 0;
  for (const show of gaps) {
    const cast = castConfirmedByReviews(show, loadEvidenceTexts(path.join(texts, show.id)));
    if (!cast) { console.log(`  ${show.id}: not confirmed by its reviews`); continue; }
    const held = read(show.id);
    if (held && JSON.stringify(held.openingNightCast) === JSON.stringify(cast)) { same++; continue; }
    if (!dryRun) fs.writeFileSync(fileOf(show.id), JSON.stringify(castFileFromApp(show, cast), null, 2) + '\n');
    console.log(`  ${show.id}: ${cast.length} of ${show.cast.length}`);
    filled++;
  }
  console.log(`Closed shows with a cast in the app only: ${gaps.length}; ${dryRun ? 'would fill' : 'filled'} ${filled}, already right ${same}`);
}

if (require.main === module) main({ dryRun: process.argv.includes('--dry-run') });
