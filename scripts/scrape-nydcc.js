#!/usr/bin/env node
/**
 * Scrape New York Drama Critics' Circle winners from Wikipedia.
 *
 * NYDCC doesn't publish nominee lists, only annual winners across four
 * categories: Best Play, Best American Play, Best Foreign Play, Best Musical. Some years skip
 * a category (Best Musical was not awarded in 2018, 2021, 2023, 2026).
 *
 * Source: https://en.wikipedia.org/wiki/New_York_Drama_Critics%27_Circle —
 * one page, one or more bulleted lists per category.
 *
 * Usage:
 *   node scripts/scrape-nydcc.js              # diff vs baseline
 *   node scripts/scrape-nydcc.js --write      # commit data/precursors/nydcc.json
 */

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { writePrecursorJson, PRECURSORS_DIR } = require('./lib/precursor-wikipedia');
const { parseNydccWinners, assertFullHistory } = require('./lib/nydcc-list-parser');

const PAGE = 'New_York_Drama_Critics%27_Circle';
const USER_AGENT = 'BroadwayScorecardBot/1.0 (broadway-scorecard project; precursor-awards-scraper)';

const MIN_YEAR = parseInt(
  (process.argv.find((a) => a.startsWith('--min-year=')) || '--min-year=2014').split('=')[1],
  10,
);
const WRITE = process.argv.includes('--write');
const FORCE = process.argv.includes('--force');

// Years the Circle voted to give no award in a category. Wikipedia omits
// these years from the list, so we inject noAward:true entries explicitly.
// Verified against Wikipedia + NYDCC annual reports.
const KNOWN_NO_AWARD_YEARS = {
  'Best Musical': [2018, 2021, 2023, 2026],
  'Best Foreign Play': [],
  'Best Play': [2021],
};

async function main() {
  const url = `https://en.wikipedia.org/wiki/${PAGE}`;
  process.stdout.write(`Fetching ${PAGE}... `);
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  console.log(`${html.length} bytes`);

  const dom = new JSDOM(html);
  const doc = dom.window.document;

  assertFullHistory(doc);
  const result = parseNydccWinners(doc, { minYear: MIN_YEAR });

  // Inject known noAward years (Wikipedia omits them from the winner list).
  for (const [cat, years] of Object.entries(KNOWN_NO_AWARD_YEARS)) {
    if (!result[cat]) continue;
    for (const year of years) {
      if (year < MIN_YEAR) continue;
      if (!result[cat].some((e) => e.year === year)) {
        result[cat].push({ year, noAward: true });
      }
    }
  }

  for (const cat of Object.keys(result)) result[cat].sort((a, b) => a.year - b.year);

  for (const [cat, entries] of Object.entries(result)) {
    console.log(`  ${cat}: ${entries.length} winners`);
  }

  const fp = path.join(PRECURSORS_DIR, 'nydcc.json');
  if (fs.existsSync(fp)) {
    const baseline = JSON.parse(fs.readFileSync(fp, 'utf8')).data;
    console.log('\nDiff vs baseline:');
    for (const cat of Object.keys(result)) {
      const baseYears = new Set((baseline[cat] || []).map((e) => e.year));
      const newYears = new Set(result[cat].map((e) => e.year));
      const added = [...newYears].filter((y) => !baseYears.has(y)).sort();
      const removed = [...baseYears].filter((y) => !newYears.has(y)).sort();
      console.log(`  ${cat}: +${added.join(',') || '∅'} / -${removed.join(',') || '∅'}`);
    }
  }

  const out = writePrecursorJson('nydcc', result, {
    force: FORCE,
    dryRun: !WRITE,
    replaceFromYear: MIN_YEAR,
    meta: { sourcePage: PAGE, minYear: MIN_YEAR },
  });
  console.log(out.written ? `\nWrote ${out.fp} (${out.newCount} entries, was ${out.oldCount})` : `\nDry run; pass --write to overwrite (${out.newCount} entries vs baseline ${out.oldCount})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
