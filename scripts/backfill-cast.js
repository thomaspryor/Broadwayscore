#!/usr/bin/env node
/**
 * IBDB Cast Backfill Script
 *
 * Scrapes Opening Night Cast (and optionally Current Cast) from IBDB
 * for all shows and writes per-show files to data/cast/{show-id}.json.
 *
 * Each file is its own checkpoint — idempotent and shard-safe (no merge conflicts).
 *
 * Usage:
 *   node scripts/backfill-cast.js [options]
 *
 * Options:
 *   --shard N          Shard index (0-based)
 *   --total-shards M   Total number of shards
 *   --show-filter IDS  Process only these shows (ID or slug; comma-separated list OK)
 *   --force            Re-scrape even if cast file already exists
 *   --dry-run          Show what would be processed without scraping
 *   --open-only        Only process open/previews shows (for current cast updates)
 */

const fs = require('fs');
const path = require('path');

// Load .env if available (launchd/cron/worktree runs don't inherit a login shell)
require('./lib/load-env').loadEnv();

const { lookupIBDBCast, RATE_LIMIT_MS } = require('./lib/ibdb-cast');
const { closedTombstoneIsStale, ibdbPageAppearedSinceTombstone, shouldRetryTombstone, shouldTombstone, shouldAbortMassWipe, shouldPurgeWrongProduction, expectedOpeningYear } = require('./lib/cast-tombstone');
const { isBroadwayCategory } = require('./lib/venue-classification');
const { cleanup } = require('./lib/scraper');
const showsWriteGuard = require('./lib/shows-write-guard');
const { castDisjointFromBilling } = require('./lib/cast-billing-overlap');
const { ibdbUrlHeldElsewhere, syncIbdbUrlsFromCastFiles } = require('./lib/fix-shared-ibdb-urls');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `backfill-cast.js — IBDB Cast Backfill Script.

Usage:
  node scripts/backfill-cast.js [options]
  node scripts/backfill-cast.js --help, -h    print this usage and exit
`;
const SHOWS_FILE = path.join(__dirname, '..', 'data', 'shows.json');
const CAST_DIR = path.join(__dirname, '..', 'data', 'cast');

// Parse arguments
const args = process.argv.slice(2);
const force = args.includes('--force');
const dryRun = args.includes('--dry-run');
const openOnly = args.includes('--open-only');

const shardArg = args.find(a => a.startsWith('--shard'));
const shardIdx = shardArg ? parseInt(args[args.indexOf(shardArg) + 1] || shardArg.split('=')[1]) : null;

const totalShardsArg = args.find(a => a.startsWith('--total-shards'));
const totalShards = totalShardsArg ? parseInt(args[args.indexOf(totalShardsArg) + 1] || totalShardsArg.split('=')[1]) : null;

const showFilterArg = args.find(a => a.startsWith('--show-filter'));
const showFilter = showFilterArg ? (args[args.indexOf(showFilterArg) + 1] || showFilterArg.split('=')[1]) : null;

function loadShows() {
  const data = showsWriteGuard.loadShows();
  return data.shows;
}

function castFileExists(showId) {
  return fs.existsSync(path.join(CAST_DIR, `${showId}.json`));
}

function writeCastFile(showId, castData) {
  const filePath = path.join(CAST_DIR, `${showId}.json`);
  fs.writeFileSync(filePath, JSON.stringify(castData, null, 2) + '\n');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  console.log('='.repeat(60));
  console.log('IBDB CAST BACKFILL');
  console.log('='.repeat(60));

  // Ensure cast directory exists
  if (!fs.existsSync(CAST_DIR)) {
    fs.mkdirSync(CAST_DIR, { recursive: true });
  }

  let shows = loadShows();
  const allShows = shows; // full list, before the filters below (BRO-8228 ownership check)
  console.log(`Total shows in database: ${shows.length}`);

  // IBDB is Broadway-only. Off-Broadway/West End cast files come from
  // web-search or manual entry, not IBDB — lookupIBDBCast market-skips them
  // (found:false, fetchFailed:false), which shouldTombstone() reads as a
  // genuine empty. Filtering here means this script never touches
  // independently-sourced non-Broadway cast data (task #712 — the crocodile
  // wipe: an off-west-end show with real web-search cast data got tombstoned
  // by this exact path). Exempted for --show-filter so a targeted test run
  // can still probe a specific non-Broadway show.
  if (!showFilter) {
    const beforeMarket = shows.length;
    shows = shows.filter(isBroadwayCategory);
    const skippedMarket = beforeMarket - shows.length;
    if (skippedMarket > 0) {
      console.log(`Skipping ${skippedMarket} non-Broadway shows (IBDB is Broadway-only)`);
    }
  }

  // Apply filters
  if (showFilter) {
    // Comma-separated list (BRO-4870): callers dispatch backfill-cast.yml ONCE
    // per batch, because per-show dispatches evicted each other from its
    // one-pending-run concurrency group.
    const wanted = new Set(showFilter.split(',').map(s => s.trim()).filter(Boolean));
    shows = shows.filter(s => wanted.has(s.id) || wanted.has(s.slug));
    for (const w of wanted) {
      if (!shows.some(s => s.id === w || s.slug === w)) console.warn(`⚠️  No show found for filter entry: ${w}`);
    }
    if (shows.length === 0) {
      console.error(`❌ No show found with id/slug: ${showFilter}`);
      process.exit(1);
    }
    console.log(`Show filter: ${showFilter} (${shows.length} match)`);
  }

  if (openOnly) {
    // Plus upcoming shows whose empty tombstone predates their IBDB page (#1192): the daily
    // cron runs --open-only, so without this the one-shot retry would never fire on schedule.
    shows = shows.filter(s => s.status === 'open' || s.status === 'previews' || (() => {
      try {
        const file = JSON.parse(fs.readFileSync(path.join(CAST_DIR, `${s.id}.json`), 'utf8'));
        return ibdbPageAppearedSinceTombstone(file, s) || closedTombstoneIsStale(file, s);
      } catch { return !!s.ibdbUrl && s.status === 'closed' && !castFileExists(s.id); }
    })());
    console.log(`Open/previews only: ${shows.length} shows`);
  }

  // Sort by ID for consistent sharding
  shows.sort((a, b) => a.id.localeCompare(b.id));

  // Apply sharding
  if (shardIdx !== null && totalShards !== null) {
    shows = shows.filter((_, i) => i % totalShards === shardIdx);
    console.log(`Shard ${shardIdx}/${totalShards}: ${shows.length} shows`);
  }

  // Skip shows that already have cast files (unless --force)
  if (!force) {
    const before = shows.length;
    shows = shows.filter(s => {
      if (!castFileExists(s.id)) return true;
      try { return shouldRetryTombstone(JSON.parse(fs.readFileSync(path.join(CAST_DIR, `${s.id}.json`), 'utf8')), s); } catch { return false; }
    });
    const skipped = before - shows.length;
    if (skipped > 0) {
      console.log(`Skipping ${skipped} shows with existing cast files`);
    }
  }

  console.log(`Shows to process: ${shows.length}`);
  if (dryRun) {
    console.log('\n--- DRY RUN ---');
    shows.forEach(s => console.log(`  Would process: ${s.id} (${s.title})`));
    console.log(`\nTotal: ${shows.length} shows`);
    return;
  }

  if (shows.length === 0) {
    console.log('✅ No shows need cast backfill');
    return;
  }

  console.log('');

  // Mass-wipe circuit breaker (--force only): count how many shows about to
  // be reprocessed currently have a populated cast file, so a scraper
  // regression that empties everything can be caught mid-run instead of
  // silently landing (task #712 — this exact class wiped 29-30 shows twice).
  let populatedBefore = 0;
  if (force) {
    for (const s of shows) {
      try {
        const existing = JSON.parse(fs.readFileSync(path.join(CAST_DIR, `${s.id}.json`), 'utf8'));
        if (Array.isArray(existing.openingNightCast) && existing.openingNightCast.length > 0) populatedBefore++;
      } catch { /* no existing file or unreadable — not "populated" */ }
    }
  }
  const wipedBackups = [];
  const purgedWrongProduction = []; // { id, ibdbUrl } cast files removed because they belong to another production

  // Process shows
  let success = 0;
  let failed = 0;
  let empty = 0;

  for (let i = 0; i < shows.length; i++) {
    const show = shows[i];
    const openingYear = expectedOpeningYear(show);

    console.log(`\n📌 [${i + 1}/${shows.length}] ${show.title} (${show.id})`);

    try {
      const result = await lookupIBDBCast(show.title, {
        openingYear,
        openingDate: show.openingDate || null,
        venue: show.venue,
        ibdbUrl: show.ibdbUrl || null,
        category: show.category || 'broadway'
      });

      if (!result.found || result.openingNightCast.length === 0) {
        // Market skip (off-broadway/west-end show slipped past the earlier
        // filter, e.g. via --show-filter): IBDB was never even queried, so
        // this is "not applicable," not an empty — never tombstone.
        if (result.skipped) {
          console.log(`  ⏭️  Not on IBDB (non-Broadway) — leaving existing cast file untouched`);
          failed++;
          continue;
        }

        // Wrong production (older run of the same title) that this show already stores: remove the
        // poisoned cast file and clear the stored url below, so the page stops showing that run's
        // cast. Without this the run only logged "will retry" and the bad data stayed forever.
        const badCastPath = path.join(CAST_DIR, `${show.id}.json`);
        let badFile = null;
        try { badFile = JSON.parse(fs.readFileSync(badCastPath, 'utf8')); } catch { /* missing or unreadable */ }
        if (shardIdx === null && shouldPurgeWrongProduction(result, show, fs.existsSync(badCastPath), purgedWrongProduction.length, badFile && badFile.ibdbUrl)) {
          const badUrl = result.rejectedUrl || show.ibdbUrl || null;
          const names = new Set();
          if (badFile) for (const m of [...(badFile.openingNightCast || []), ...(badFile.currentCast || [])]) if (m && m.name) names.add(m.name);
          // File already gone (an earlier run deleted it, then the shows.json save failed): the
          // stored cast is still that run's, provable by zero overlap with the Playbill billing.
          if (names.size === 0 && castDisjointFromBilling(show)) for (const m of show.cast) if (m && m.name) names.add(m.name);
          if (fs.existsSync(badCastPath)) fs.unlinkSync(badCastPath);
          purgedWrongProduction.push({ id: show.id, ibdbUrl: badUrl, names });
          console.log(`  🧹 Wrong-production IBDB data removed for ${show.id} (${badUrl || 'no url'}); cast file deleted, stored ibdbUrl will be cleared`);
          failed++;
          continue;
        }

        // A TRANSIENT scrape failure must NOT be tombstoned — a tombstone
        // permanently blocks re-scraping (default runs skip shows with an
        // existing cast file), so one bad scrape would empty a show forever.
        // This is exactly how Hamilton lost its cast on 2026-06-24. Leave the
        // file untouched (existing good data survives; a never-scraped show
        // stays "missing" and is retried next run). Decision in shared lib.
        if (!shouldTombstone(result)) {
          console.log(`  ⏳ Transient scrape failure — NOT tombstoning; will retry next run`);
          failed++;
          continue;
        }

        console.log(`  ⚠️  No cast data found`);
        empty++;

        // Back up the existing file before overwriting IF it was populated —
        // the mass-wipe circuit breaker below needs to be able to restore it.
        const existingPath = path.join(CAST_DIR, `${show.id}.json`);
        let wasPopulated = false;
        if (force && fs.existsSync(existingPath)) {
          try {
            const existingRaw = fs.readFileSync(existingPath, 'utf8');
            const existingParsed = JSON.parse(existingRaw);
            if (Array.isArray(existingParsed.openingNightCast) && existingParsed.openingNightCast.length > 0) {
              wasPopulated = true;
              wipedBackups.push({ path: existingPath, content: existingRaw });
            }
          } catch { /* unreadable existing file — nothing to back up */ }
        }

        // Genuine empty (page loaded fine, production has no IBDB cast): write an
        // empty tombstone so we don't re-scrape a production that truly has none.
        writeCastFile(show.id, {
          showId: show.id,
          // stamp the queried page so the "new IBDB page" retry stays one-shot; never a page another
          // show holds (BRO-8228: the 2006 Three Days of Rain page stamped onto the 2026 revival). A url
          // the show itself stores is kept: nulling it would make cast-tombstone.js retry every run.
          ibdbUrl: (() => { const u = result.ibdbUrl || show.ibdbUrl || null; return u && u !== show.ibdbUrl && ibdbUrlHeldElsewhere(allShows, show.id, u) ? null : u; })(),
          scrapedAt: new Date().toISOString(),
          openingNightCast: [],
          currentCast: null
        });

        if (wasPopulated && shouldAbortMassWipe(populatedBefore, wipedBackups.length)) {
          console.error(`\n🛑 MASS-WIPE CIRCUIT BREAKER: ${wipedBackups.length}/${populatedBefore} previously-populated cast files came back empty this run.`);
          console.error(`   Restoring all ${wipedBackups.length} and aborting before more damage.`);
          for (const b of wipedBackups) fs.writeFileSync(b.path, b.content);
          try { await cleanup(); } catch { /* best-effort */ }
          process.exit(1);
        }
        continue;
      }

      // Build the cast file
      const castFile = {
        showId: show.id,
        ibdbUrl: result.ibdbUrl,
        productionYear: result.productionYear || null,
        scrapedAt: new Date().toISOString(),
        openingNightCast: result.openingNightCast
      };

      // Include current cast if available (for open shows)
      if (result.currentCast && result.currentCast.length > 0) {
        castFile.currentCast = result.currentCast;
        castFile.currentCastUpdatedAt = new Date().toISOString();
      } else if ((show.status === 'open' || show.status === 'previews') && result.openingNightCast.length > 0) {
        // IBDB only creates a CurrentCast section after replacements are recorded.
        // For shows with no replacements yet, the OBC IS the current cast.
        castFile.currentCast = result.openingNightCast;
        castFile.currentCastUpdatedAt = new Date().toISOString();
        console.log(`  ℹ️  No CurrentCast on IBDB — using OBC as current (${result.openingNightCast.length} members)`);
      }

      // Include replacements if available
      if (result.replacements && result.replacements.length > 0) {
        castFile.replacements = result.replacements;
      }

      writeCastFile(show.id, castFile);
      console.log(`  ✅ Saved: ${result.openingNightCast.length} OBC` +
        (castFile.replacements ? ` + ${castFile.replacements.length} replacements` : '') +
        (castFile.currentCast ? ` + ${castFile.currentCast.length} current` : ''));
      success++;

    } catch (e) {
      console.log(`  ❌ Error: ${e.message}`);
      failed++;
    }

    // Rate limit between requests (skip after last one)
    if (i < shows.length - 1) {
      await sleep(RATE_LIMIT_MS);
    }
  }

  console.log('\n' + '='.repeat(60));
  console.log('BACKFILL COMPLETE');
  console.log('='.repeat(60));
  console.log(`  Success:  ${success}`);
  console.log(`  Empty:    ${empty}`);
  console.log(`  Failed:   ${failed}`);
  console.log(`  Total:    ${shows.length}`);

  // Clear the stored ibdbUrl for shows whose wrong-production cast file was just removed (non-sharded
  // runs only, like the sync below). Only clears when shows.json still holds the url that was rejected.
  if (shardIdx === null && purgedWrongProduction.length > 0) {
    try {
      const showsData = showsWriteGuard.loadShows();
      const touched = new Set();
      for (const p of purgedWrongProduction) {
        const show = showsData.shows.find(s => s.id === p.id);
        if (show && show.ibdbUrl && (!p.ibdbUrl || show.ibdbUrl === p.ibdbUrl)) { show.ibdbUrl = null; touched.add(p.id); }
        // show.cast was copied from that same file by enrich-cast-from-files.js. Clear it only when
        // every name in it came from the purged file; a cast from another source (web backfill) stays.
        if (show && Array.isArray(show.cast) && show.cast.length > 0 && p.names.size > 0
            && show.cast.every(m => m && p.names.has(m.name))) { show.cast = []; touched.add(p.id); }
      }
      if (touched.size > 0) {
        showsWriteGuard.saveShows(showsData);
        console.log(`\n🧹 Cleared wrong-production ibdbUrl/cast on ${touched.size} show(s): ${[...touched].join(', ')}`);
      }
    } catch (e) {
      console.log(`\n⚠️  wrong-production ibdbUrl clear failed (non-fatal): ${e.message}`);
    }
  }

  // Sync ibdbUrl from cast files back to shows.json (non-sharded runs only)
  if (shardIdx === null && success > 0) {
    try {
      const showsData = showsWriteGuard.loadShows();
      const readCast = (id) => {
        const castPath = path.join(CAST_DIR, `${id}.json`);
        return fs.existsSync(castPath) ? JSON.parse(fs.readFileSync(castPath, 'utf8')) : null;
      };
      // BRO-8228: never copies a url another show holds (decision in fix-shared-ibdb-urls.js).
      const sync = syncIbdbUrlsFromCastFiles(showsData.shows, readCast);
      for (const k of sync.skipped) console.log(`  ⏭️  Not syncing ibdbUrl onto ${k.id}: ${k.ibdbUrl} belongs to ${k.holder}`);
      const synced = sync.synced.length;
      if (synced > 0) {
        showsWriteGuard.saveShows(showsData);
        console.log(`\n📎 Synced ibdbUrl for ${synced} show(s) into shows.json`);
      }
    } catch (e) {
      console.log(`\n⚠️  ibdbUrl sync failed (non-fatal): ${e.message}`);
    }
  }

  // Cleanup any browser instances from scraper
  try {
    await cleanup();
  } catch {
    // Ignore cleanup errors
  }
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
