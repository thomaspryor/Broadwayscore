#!/usr/bin/env node
/**
 * Scrape Drama League Award nominations + winners from Wikipedia.
 *
 * Per-category page scraper. Drama League uses the longest nominee lists of
 * the precursors (often 10+ shows per category-year).
 *
 * Usage:
 *   node scripts/scrape-drama-league.js              # diff vs baseline
 *   node scripts/scrape-drama-league.js --write      # commit
 */

const { runCategoryScraper } = require('./lib/per-category-precursor');

// Wikipedia deleted the other category pages (Production, Revival and Direction)
// and every page for a single year during 2026. The years they held stay in
// drama-league.json. New years need another source (dramaleague.org refuses our
// requests); audit-award-category-coverage.js reports the gap if none arrives by August.
const PAGES = {
  'Outstanding Production of a Play':    'Drama_League_Award_for_Outstanding_Production_of_a_Play',
  // Individual performer recognition (goes back to 1975)
  'Distinguished Performance Award':     'Drama_League_Award_for_Distinguished_Performance',
};

const MIN_YEAR = parseInt(
  (process.argv.find((a) => a.startsWith('--min-year=')) || '--min-year=1975').split('=')[1],
  10,
);

runCategoryScraper({
  pages: PAGES,
  ceremonyName: 'drama-league',
  minYear: MIN_YEAR,
  write: process.argv.includes('--write'),
  force: process.argv.includes('--force'),
}).catch((e) => { console.error(e); process.exit(1); });
