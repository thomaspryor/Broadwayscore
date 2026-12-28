#!/usr/bin/env node
/**
 * Enrich ticketLinks[].priceFrom for StubHub entries from page scraping.
 *
 * Fetches each StubHub performer/category page once (no provider cascade on
 * a redirect), checks it is still this show's page, and takes the lowest
 * JSON-LD event price in the show's city and currency (BRO-8716; see
 * scripts/lib/stubhub-redirect-guard.js).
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
const { classifyStubhubPage, slugMatchesTitle, extractShowPrice, stubhubSearchUrl, redirectRewrite, clearsStoredPrice, withDeadline, FETCH_DEADLINE_MS, STUBHUB_FETCH_OPTIONS, MIN_REMAINING_MS_TO_START } = require('./lib/stubhub-redirect-guard');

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
// --time-budget-min=4 (1 min slack). Each show is one fetchPage() limited to
// STUBHUB_FETCH_OPTIONS (two tiers, one Scrapingdog attempt), so it ends within MIN_REMAINING_MS_TO_START (BRO-8716).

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
  let cleared = 0;
  let repaired = 0;
  let noPrice = 0;
  let linksUpdated = 0;
  const redirects = [];
  const wrongLinks = [];
  // A link for another act is replaced by a StubHub search for the title (the
  // fallback validate-stubhub-urls.js uses: the button stays, the user picks
  // the right show) and its price dropped (BRO-8716).
  // Only deterministic evidence repairs a link (a stored slug naming another
  // act, a served event page for another act, a page of another act's music
  // events), never a page that merely failed to load. At most
  // MAX_REPAIRS_PER_RUN per night, so a StubHub layout change cannot rewrite
  // every link at once: the rest are logged as WRONG-LINK only.
  const repairWrongLink = (show, link, servedUrl) => {
    const applied = repaired < MAX_REPAIRS_PER_RUN;
    wrongLinks.push({ id: show.id, url: link.url, servedUrl, applied });
    if (!applied) return;
    if (!DRY_RUN) {
      link.url = stubhubSearchUrl(show.title);
      delete link.priceFrom;
    }
    repaired++;
  };
  const MAX_CONSECUTIVE_FAILURES = 5;
  const MAX_REPAIRS_PER_RUN = 3;
  const CONCURRENCY = 3;
  // Rotate the start daily: the budget stops the run early and the order is
  // fixed, so without this the same first few shows were refreshed every night
  // and the rest kept stale prices (BRO-8698).
  const { ordered, start } = rotateDaily(candidates, new Date().toISOString(), DAILY_STEP);
  if (start) console.log(`Daily rotation: starting at show ${start + 1} of ${candidates.length}.`);
  const toProcess = ordered.slice(0, LIMIT);

  // Shows run CONCURRENCY at a time: Bright Data serves a StubHub page in
  // 1-40s, so one at a time reached only 5-7 shows in the 4-minute budget
  // (BRO-8716). Each worker checks the budget before starting a show.
  const processShow = async (show, i) => {
    let redirect;
    const log = (m) => console.log(`  [${show.id}] ${m.replace(/^\s+/, '')}`);
    const shLink = show.ticketLinks.find(isEventPage);
    if (!shLink?.url) return;

    // A stored link whose slug names another act (oliver-hazard for "Oliver!")
    // is never fetched: no page it serves is this show's price (BRO-8716).
    if (!slugMatchesTitle(shLink.url, show.title)) {
      console.log(`[${i + 1}/${toProcess.length}] ${show.id}...\n  ✗ Stored link names another act, not fetched: ${shLink.url}`);
      repairWrongLink(show, shLink, null);
      failed++;
      return;
    }

    try {
      console.log(`[${i + 1}/${toProcess.length}] ${show.id}...`);
      // skipVerify: StubHub redirects many stored links (a dropped city suffix,
      // a performer page folded into a grouping). The generic url_mismatch
      // guard refused each one and retried every paid provider for the same
      // deterministic redirect. Take the first page served and judge it with
      // the StubHub guard instead: no provider cascade (BRO-8716).
      const result = await withDeadline(fetchPage(shLink.url, { ...STUBHUB_FETCH_OPTIONS }), FETCH_DEADLINE_MS, 'StubHub fetch');
      const html = typeof result === 'string' ? result : result?.content || '';
      const verdict = classifyStubhubPage({ storedUrl: shLink.url, title: show.title, html, finalUrl: result?.finalUrl });
      if (!verdict.ok) {
        // 'other-act' is a parsed StubHub event page for a different act: the
        // link is wrong. Anything else (home, queue, error or login page) may be
        // transient: fail this show, keep the link and its price.
        log(`✗ Served page is not this show (${verdict.verdict}: ${verdict.servedUrl}), no retry`);
        if (verdict.verdict === 'other-act') repairWrongLink(show, shLink, verdict.servedUrl);
        failed++;
        return;
      }
      if (verdict.verdict === 'redirect-same-show') {
        log(`↪ Redirected to ${verdict.servedUrl}`);
        redirect = { id: show.id, url: shLink.url, servedUrl: verdict.servedUrl };
        redirects.push(redirect);
      }

      if (!html || html.length < 1000) {
        log(`⚠ Empty or blocked response (${html.length} bytes)`);
        failed++;
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          return 'abort';
        }
        return;
      }

      const { price, events, matched, reason } = extractShowPrice(html, show.market, show.venue);
      const rewriteTo = redirectRewrite(verdict, reason);
      if (rewriteTo && rewriteTo !== shLink.url) {
        if (!DRY_RUN) shLink.url = rewriteTo;
        linksUpdated++;
        redirect.applied = true;
      }
      if (price == null && reason === 'other-act-events') {
        // Every event is a music event away from this show's venue: none is a
        // price for this show, so drop a stored one. The link itself is only
        // logged (a music show on tour looks the same), not rewritten.
        log(`✗ Page lists only music events away from ${show.venue} (${events}), no price for this show`);
        wrongLinks.push({ id: show.id, url: shLink.url, servedUrl: verdict.servedUrl, applied: false, suspect: true });
        if (shLink.priceFrom != null) {
          if (!DRY_RUN) delete shLink.priceFrom;
          cleared++;
        }
        failed++;
        return;
      }
      if (price == null) {
        // The page loaded and listed events, but none is a priced performance
        // in this show's city. Only a currency mismatch is permanent (a West
        // End page served in USD): clear that price. A day whose next listed
        // events happen to be elsewhere or unpriced keeps the stored price, so
        // it does not vanish and come back night to night.
        const clearable = clearsStoredPrice(show.market, reason) && shLink.priceFrom != null;
        log(`⚠ No ${show.market} price on page (${reason}; ${events} events, ${matched} in city)${clearable ? `, clearing stale ${shLink.priceFrom}` : ''}`);
        if (clearable) {
          if (!DRY_RUN) delete shLink.priceFrom;
          cleared++;
        }
        if (events === 0) {
          failed++;
          consecutiveFailures++;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            return 'abort';
          }
        } else {
          noPrice++;
          consecutiveFailures = 0;
        }
        return;
      }
      consecutiveFailures = 0; // Reset on success

      if (shLink.priceFrom === price) {
        log(`→ $${price} (unchanged)`);
        skipped++;
        return;
      }

      const old = shLink.priceFrom;
      if (!DRY_RUN) {
        shLink.priceFrom = price;
      }
      updated++;
      log(`→ ${old ?? 'null'} → $${price}`);
    } catch (e) {
      log(`✗ Error: ${e.message}`);
      failed++;
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        return 'abort';
      }
    }
  };

  let next = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && next < toProcess.length) {
      if (!timeBudget.canStartItem(MIN_REMAINING_MS_TO_START)) {
        if (!stop) console.log(`\n⏱ Time budget (${timeBudget.minutes} min) reached — ${toProcess.length - next} show(s) deferred to next run.`);
        stop = true;
        break;
      }
      const i = next++;
      if (await processShow(toProcess[i], i) === 'abort') {
        if (!stop) console.log(`\n⚠ ${MAX_CONSECUTIVE_FAILURES} consecutive failures — scraping provider likely down. Aborting early.`);
        stop = true;
        break;
      }
      await new Promise(r => setTimeout(r, 2000)); // spacing per worker
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  console.log(`\n=== Summary ===`);
  console.log(`Updated: ${updated}`);
  console.log(`Unchanged: ${skipped}`);
  console.log(`No price in city: ${noPrice} (stale prices cleared: ${cleared})`);
  console.log(`Wrong links replaced by a StubHub search: ${repaired}`);
  console.log(`Redirected links ${DRY_RUN ? 'that would be ' : ''}updated to the served page: ${linksUpdated}`);
  console.log(`Failed: ${failed}`);
  // Stored links StubHub redirects (update the link to the served URL) and
  // links that are not this show (remove them). One line each so the nightly
  // log is the audit list (BRO-8716).
  for (const r of redirects) console.log(`REDIRECT ${r.id}${r.applied ? (DRY_RUN ? ' (link would be updated)' : ' (link updated)') : ''}: ${r.url} -> ${r.servedUrl}`);
  for (const w of wrongLinks) console.log(`WRONG-LINK ${w.id}${w.applied ? '' : w.suspect ? ' (suspect, not replaced: check by hand)' : ' (not replaced: repair cap reached)'}: ${w.url}${w.servedUrl ? ' -> ' + w.servedUrl : ''}`);

  if (!DRY_RUN && (updated > 0 || cleared > 0 || repaired > 0 || linksUpdated > 0)) {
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
