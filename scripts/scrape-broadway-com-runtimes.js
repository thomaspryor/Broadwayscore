#!/usr/bin/env node
/**
 * Broadway.com Runtime Enrichment Script
 *
 * Scrapes runtime and intermission data of the shows running now from Broadway.com and updates shows.json.
 *
 * Usage:
 *   node scripts/scrape-broadway-com-runtimes.js [options]
 *
 * Options:
 *   --dry-run          Preview changes without writing
 *   --show=SLUG        Process a single show only
 *   --force            Overwrite existing runtime values
 *   --status=STATUS    Filter by status: open, closed, previews (default: all)
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { loadShows, saveShows } = require('./lib/shows-write-guard');
const {
  scrapeCurrentRuntimes,
  matchRuntimesToShows,
  entryForRunningShow,
  batchScrapeAgeRecommendations,
  parseRuntimeText,
} = require('./lib/broadway-com-runtimes');
const { cleanup } = require('./lib/scraper');
const { confirmedRuntimeStands } = require('./lib/listing-runtime');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `scrape-broadway-com-runtimes.js — Broadway.com Runtime Enrichment Script.

Usage:
  node scripts/scrape-broadway-com-runtimes.js [options]
  node scripts/scrape-broadway-com-runtimes.js --help, -h    print this usage and exit
`;
const SHOWS_PATH = path.join(__dirname, '../data/shows.json');

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const flags = {};
for (const arg of args) {
  if (arg.startsWith('--')) {
    const [key, val] = arg.slice(2).split('=');
    flags[key] = val || true;
  }
}

const DRY_RUN = flags['dry-run'] === true;
const SINGLE_SHOW = flags['show'] || null;
const FORCE = flags['force'] === true;
const STATUS_FILTER = flags['status'] || null;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  console.log('🎭 Broadway.com Runtime Enrichment');
  console.log(`  Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  if (SINGLE_SHOW) console.log(`  Show: ${SINGLE_SHOW}`);
  if (FORCE) console.log(`  Force overwrite: ON`);
  if (STATUS_FILTER) console.log(`  Status filter: ${STATUS_FILTER}`);

  // Load shows
  const showsData = loadShows();
  const shows = showsData.shows || showsData;

  // Track changes
  let updated = 0;
  let skipped = 0;
  let ages = 0;
  const changes = [];

  // Single show mode
  if (SINGLE_SHOW) {
    const show = shows.find(s => s.id === SINGLE_SHOW || s.slug === SINGLE_SHOW);
    if (!show) {
      console.error(`❌ Show not found: ${SINGLE_SHOW}`);
      process.exit(1);
    }

    if (show.status === 'closed') {
      console.log(`  ⏭️  "${show.title}" has closed; Broadway.com lists only shows running now (use compare-listing-runtimes.js)`);
      return;
    }
    if (show.runtime && !FORCE) {
      console.log(`  ⏭️  "${show.title}" already has runtime: ${show.runtime} (use --force to overwrite)`);
      return;
    }

    console.log(`\nLooking up runtime for "${show.title}"...`);

    // Try centralized page first
    const currentEntries = await scrapeCurrentRuntimes();
    const enrichments = matchRuntimesToShows(currentEntries, shows);

    if (enrichments[show.id]) {
      const { runtime, intermissions } = enrichments[show.id];
      changes.push({ show, runtime, intermissions, source: 'centralized' });
    } else {
      console.log(`  ❌ No runtime found for "${show.title}" on the running-shows page`);
    }
  } else {
    // --- Phase 1: Centralized page (all current shows) ---
    console.log('\n--- Phase 1: Centralized run-times page ---');
    const currentEntries = await scrapeCurrentRuntimes();
    const enrichments = matchRuntimesToShows(currentEntries, shows);

    for (const show of shows) {
      if (STATUS_FILTER && show.status !== STATUS_FILTER) continue;

      const entry = entryForRunningShow(enrichments, show);
      if (entry) {
        const { runtime, intermissions } = entry;

        if (show.runtime && !FORCE) {
          skipped++;
          continue;
        }

        changes.push({ show, runtime, intermissions, source: 'centralized' });
      }
    }

    console.log(`  Phase 1: ${changes.length} shows to update, ${skipped} skipped (already have runtime)`);

    // --- Phase 1.5: Age recommendations from individual pages ---
    const showsMissingAge = shows.filter(s => !s.ageRecommendation && (s.status === 'open' || s.status === 'previews'));
    if (showsMissingAge.length > 0 && currentEntries.length > 0) {
      console.log(`\n--- Phase 1.5: Age recommendations (${showsMissingAge.length} open/preview shows missing) ---`);
      await batchScrapeAgeRecommendations(currentEntries, shows.filter(s => s.status !== 'closed'), enrichments);
      // Apply any age recommendations found
      for (const show of shows) {
        const entry = entryForRunningShow(enrichments, show);
        if (entry && entry.ageRecommendation && !show.ageRecommendation) {
          show.ageRecommendation = entry.ageRecommendation;
          ages++;
        }
      }
    }

  }

  // --- Summary ---
  console.log('\n--- Summary ---');
  for (const { show, runtime, intermissions, source } of changes) {
    const prev = show.runtime ? ` (was: ${show.runtime})` : '';
    console.log(`  ✅ ${show.title}: ${runtime || '?'}, ${intermissions != null ? intermissions : '?'} intermissions [${source}]${prev}`);
    updated++;
  }

  console.log(`\n  Updated: ${updated}`);
  console.log(`  Skipped: ${skipped}`);
  console.log(`  Ages:    ${ages}`);

  // --- Write ---
  if (!DRY_RUN && changes.length + ages > 0) {
    applyChanges(shows, changes);
    writeShows(showsData, shows);
    console.log('\n✅ shows.json updated');
  } else if (DRY_RUN) {
    console.log('\n🏁 Dry run complete — no changes written');
  }

  await cleanup();
}

/**
 * Apply runtime changes to the shows array.
 */
function applyChanges(shows, changes) {
  for (const change of changes) {
    const s = shows.find(x => x.id === change.show.id);
    if (!s) continue;
    if (change.runtime && !confirmedRuntimeStands(s)) s.runtime = change.runtime; // BRO-10182
    if (change.intermissions != null) s.intermissions = change.intermissions;
    if (change.ageRecommendation && !s.ageRecommendation) s.ageRecommendation = change.ageRecommendation;
  }
}

/**
 * Write shows.json back to disk.
 */
function writeShows(showsData, shows) {
  if (Array.isArray(showsData)) {
    saveShows(shows);
  } else {
    showsData.shows = shows;
    saveShows(showsData);
  }
}

main().catch(err => {
  console.error('💥 Fatal error:', err);
  cleanup().then(() => process.exit(1));
});
