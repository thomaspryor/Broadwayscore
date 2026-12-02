#!/usr/bin/env node
/**
 * Enrich ticketLinks[].priceFrom for StubHub entries from page scraping.
 *
 * Fetches each StubHub performer/category page via Bright Data,
 * extracts lowPrice values from embedded JSON-LD/state, takes the minimum.
 *
 * Usage: node scripts/enrich-stubhub-prices.js [--dry-run] [--limit N]
 *
 * Requires: BRIGHTDATA_TOKEN (or SCRAPINGBEE_API_KEY as fallback)
 */

const fs = require('fs');
const path = require('path');
const { fetchPage, cleanup } = require('./lib/scraper');
const { loadShows, saveShows } = require('./lib/shows-write-guard');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const { rotateDaily } = require('./lib/run-rotation');

// The 4-min nightly budget finishes as few as 4 shows (BRO-8698), so each day
// starts ~4 shows further on: every show is near the front within about 11
// nights, and within one full cycle of the list even on slow nights.
const DAILY_STEP = 4;

const USAGE = `enrich-stubhub-prices.js — Enrich ticketLinks[].priceFrom for StubHub entries from page scraping.

Usage:
  node scripts/enrich-stubhub-prices.js [options]
  node scripts/enrich-stubhub-prices.js --help, -h    print this usage and exit

Options:
  --time-budget-min=N  wall-clock budget in minutes (0/omitted = unlimited)
`;
const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const DRY_RUN = process.argv.includes('--dry-run');
const LIMIT = (() => {
  const idx = process.argv.indexOf('--limit');
  return idx > -1 ? parseInt(process.argv[idx + 1], 10) : Infinity;
})();
const timeBudget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
// BRO-3340: update-show-status.yml caps this step at 5 min with
// --time-budget-min=4 (1 min slack). Each show is one fetchPage(); a
// fetchPage() chain can take ~2.5 min (provider timeouts + the 90s Playwright
// tier deadline).
const MIN_REMAINING_MS_TO_START = 2.5 * 60_000;

function extractMinPrice(html) {
  // StubHub embeds lowPrice in JSON-LD and page state across event listings
  const matches = [...html.matchAll(/"lowPrice"[:\s]*"?([0-9.]+)/g)];
  const prices = matches.map(m => parseFloat(m[1])).filter(p => p > 0 && p < 5000);
  if (prices.length === 0) return null;
  return Math.ceil(Math.min(...prices)); // Round up to nearest dollar
}

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const showsData = loadShows();
  const shows = showsData.shows;

  // Open/previews shows with a StubHub event page. A /search?q= link (the
  // fallback validate-stubhub-urls.js writes for a broken URL) lists other
  // events too, so its minimum is not this show's price: skip it (BRO-8698).
  const isEventPage = l => l.platform === 'StubHub' && l.url && !/stubhub\.com\/search\b/i.test(l.url);
  const candidates = shows.filter(s =>
    (s.status === 'open' || s.status === 'previews') &&
    s.ticketLinks?.some(isEventPage)
  );

  console.log(`StubHub-linked open shows: ${candidates.length}`);
  console.log(`DRY_RUN: ${DRY_RUN}, LIMIT: ${LIMIT === Infinity ? 'none' : LIMIT}\n`);

  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const MAX_CONSECUTIVE_FAILURES = 5;
  // Rotate the start daily: the budget stops the run early and the order is
  // fixed, so without this the same first few shows were refreshed every night
  // and the rest kept stale prices (BRO-8698).
  const { ordered, start } = rotateDaily(candidates, new Date().toISOString(), DAILY_STEP);
  if (start) console.log(`Daily rotation: starting at show ${start + 1} of ${candidates.length}.`);
  const toProcess = ordered.slice(0, LIMIT);

  for (let i = 0; i < toProcess.length; i++) {
    if (!timeBudget.canStartItem(MIN_REMAINING_MS_TO_START)) {
      console.log(`\n⏱ Time budget (${timeBudget.minutes} min) reached — ${toProcess.length - i} show(s) deferred to next run.`);
      break;
    }
    const show = toProcess[i];
    const shLink = show.ticketLinks.find(isEventPage);
    if (!shLink?.url) continue;

    try {
      console.log(`[${i + 1}/${toProcess.length}] ${show.id}...`);
      const result = await fetchPage(shLink.url);
      const html = typeof result === 'string' ? result : result?.content || '';

      if (!html || html.length < 1000) {
        console.log(`  ⚠ Empty or blocked response (${html.length} bytes)`);
        failed++;
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          console.log(`\n⚠ ${MAX_CONSECUTIVE_FAILURES} consecutive failures — scraping provider likely down. Aborting early.`);
          break;
        }
        continue;
      }

      const price = extractMinPrice(html);
      if (price == null) {
        console.log(`  ⚠ No prices found in page`);
        failed++;
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          console.log(`\n⚠ ${MAX_CONSECUTIVE_FAILURES} consecutive failures — scraping provider likely down. Aborting early.`);
          break;
        }
        continue;
      }
      consecutiveFailures = 0; // Reset on success

      if (shLink.priceFrom === price) {
        console.log(`  → $${price} (unchanged)`);
        skipped++;
        continue;
      }

      const old = shLink.priceFrom;
      if (!DRY_RUN) {
        shLink.priceFrom = price;
      }
      updated++;
      console.log(`  → ${old ?? 'null'} → $${price}`);

      // Rate limit: 2s between requests
      if (i < toProcess.length - 1) {
        await new Promise(r => setTimeout(r, 2000));
      }
    } catch (e) {
      console.log(`  ✗ Error: ${e.message}`);
      failed++;
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        console.log(`\n⚠ ${MAX_CONSECUTIVE_FAILURES} consecutive failures — scraping provider likely down. Aborting early.`);
        break;
      }
    }
  }

  console.log(`\n=== Summary ===`);
  console.log(`Updated: ${updated}`);
  console.log(`Unchanged: ${skipped}`);
  console.log(`Failed: ${failed}`);

  if (!DRY_RUN && updated > 0) {
    saveShows(showsData);
    console.log(`\nshows.json updated.`);
  } else if (DRY_RUN) {
    console.log(`\n(dry run — no files written)`);
  } else {
    console.log(`\nNo changes needed.`);
  }
}

main()
  .catch(e => { console.error(e); process.exitCode = 1; })
  .finally(() => {
    // A successful Playwright fetch leaves Chromium open — cleanup() closes
    // it with a timeout guard (#438/#914 class).
    cleanup().catch(() => {}).finally(() => process.exit(process.exitCode || 0));
  });
