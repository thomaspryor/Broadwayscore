#!/usr/bin/env node
/**
 * BRO-8668: remove audience sources and the grade from shows with no performances
 * yet (title-matched scrapers attached an earlier production's ratings).
 * Dry run by default; --apply writes data/audience-buzz.json.
 * --strict exits 1 on a dry run when any unopened show still carries audience data.
 * Run-script allowlisted (scripts/lib/run-script-allowlist.js) for the cloud data-fix route.
 */
const fs = require('fs');
const path = require('path');
const { purgePreFirstPerformance, todayISO } = require('./lib/pre-first-performance');

function main() {
  require('./lib/cli-help').exitOnHelp(module);
  const apply = process.argv.includes('--apply');
  const { loadAudienceBuzz, saveAudienceBuzz } = require('./lib/audience-buzz-write-guard');
  const buzz = loadAudienceBuzz();
  const shows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8')).shows || [];
  const changed = purgePreFirstPerformance(buzz.shows, shows, todayISO());
  console.log(`[purge-pre-first-performance] ${changed.length} shows ${apply ? 'CLEANED' : '(dry run, use --apply)'}`);
  for (const c of changed) console.log(`  ${c.id}: ${c.sources.join(', ') || '(grade only)'}`);
  if (process.argv.includes('--strict') && !apply && changed.length) process.exitCode = 1;
  if (apply && changed.length) { saveAudienceBuzz(buzz); console.log('Wrote data/audience-buzz.json'); }
}

if (require.main === module) main();
