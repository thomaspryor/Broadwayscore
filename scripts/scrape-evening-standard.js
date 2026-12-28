#!/usr/bin/env node
/**
 * Scrape Evening Standard Theatre Award winners from Wikipedia.
 *
 * ES has per-category Wikipedia pages but with a different row format than
 * DD: each ceremony is identified by an ordinal ("1st", "70th"), not a year.
 * Custom parser at scripts/lib/evening-standard-parser.js converts the
 * ordinal to a year (FIRST_CEREMONY_YEAR=1955 + ordinal - 1, falling back
 * to explicit year in parenthesis when present).
 *
 * Best Play, Best Actor and Best Actress have a page each. The categories in
 * OVERVIEW_CATEGORIES are read from the main Evening Standard Theatre Awards
 * article, which lists them by year (BRO-10106).
 *
 * ES is winner-only — no nominee lists are published.
 *
 * Usage:
 *   node scripts/scrape-evening-standard.js              # dry-run diff vs baseline
 *   node scripts/scrape-evening-standard.js --write
 *   node scripts/scrape-evening-standard.js --min-year=2000
 *   node scripts/scrape-evening-standard.js --force
 */

const path = require('path');
const fs = require('fs');
const { fetchESPage, extractCategoryEntries, extractOverviewEntries, OVERVIEW_CATEGORIES } = require('./lib/evening-standard-parser');
const { EVENING_STANDARD, withVerifiedResults } = require('./lib/verified-award-results');
const { writePrecursorJson, PRECURSORS_DIR } = require('./lib/precursor-wikipedia');

const PAGES = {
  'Best Play':    'Best_Play',
  'Best Actor':   'Best_Actor',
  'Best Actress': 'Best_Actress',
};

const MIN_YEAR = parseInt(
  (process.argv.find((a) => a.startsWith('--min-year=')) || '--min-year=1990').split('=')[1],
  10,
);

(async () => {
  let result = {};
  for (const [category, slug] of Object.entries(PAGES)) {
    process.stdout.write(`Fetching ${slug}... `);
    try {
      const html = await fetchESPage(slug);
      const entries = extractCategoryEntries(html, category, MIN_YEAR);
      const first = entries[0]?.year;
      const last = entries[entries.length - 1]?.year;
      console.log(`${entries.length} entries (years ${first}-${last})`);
      result[category] = entries;
    } catch (e) {
      if (e.message.includes('HTTP 404')) {
        console.log('SKIP (404 — page does not exist)');
        result[category] = [];
      } else {
        console.log(`ERROR: ${e.message}`);
        result[category] = [];
      }
    }
  }

  // One fetch covers every category that only exists on the overview article.
  try {
    const overview = await fetchESPage('overview');
    for (const category of OVERVIEW_CATEGORIES) {
      try {
        result[category] = extractOverviewEntries(overview, category, MIN_YEAR);
        console.log(`${category} (overview): ${result[category].length} entries`);
      } catch (e) {
        console.log(`::warning::${category}: ${e.message}`);
        result[category] = [];
      }
    }
  } catch (e) {
    console.log(`::warning::Evening Standard overview: ${e.message}`);
    for (const category of OVERVIEW_CATEGORIES) result[category] = [];
  }

  result = withVerifiedResults(result, EVENING_STANDARD, MIN_YEAR);

  const fp = path.join(PRECURSORS_DIR, 'evening-standard.json');
  if (fs.existsSync(fp)) {
    const baseline = JSON.parse(fs.readFileSync(fp, 'utf8')).data || {};
    console.log('\nDiff vs baseline:');
    for (const cat of Object.keys(result)) {
      const newByYear = new Map(result[cat].map((e) => [e.year, e.winner]));
      const baseByYear = new Map((baseline[cat] || []).map((e) => [e.year, e.winner]));
      const added = [];
      for (const [y, w] of newByYear) if (!baseByYear.has(y)) added.push(`${y}:${w}`);
      console.log(`  ${cat}: ${added.length} new entries (${added.slice(0, 3).join(', ')}${added.length > 3 ? '...' : ''})`);
    }
  } else {
    console.log('\n(No baseline — first scrape)');
  }

  const out = writePrecursorJson('evening-standard', result, {
    force: process.argv.includes('--force'),
    dryRun: !process.argv.includes('--write'),
    // Best Play once held 2020 and 2021 rows for ceremonies that never took place.
    replaceFromYear: Math.max(2020, MIN_YEAR),
    meta: { sourcePages: Object.values(PAGES).map((s) => 'Evening_Standard_Theatre_Award_for_' + s), minYear: MIN_YEAR },
  });
  console.log(
    out.written
      ? `\nWrote ${out.fp} (${out.newCount} entries, was ${out.oldCount})`
      : `\nDry run; pass --write to overwrite (${out.newCount} entries vs baseline ${out.oldCount})`
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
