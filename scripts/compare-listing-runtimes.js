#!/usr/bin/env node
'use strict';
/**
 * compare-listing-runtimes.js (BRO-10182): compare every stored runtime with the show's official listing: the Playbill
 * production page (data/playbill-urls.json) in New York, the Official London Theatre show page in London. Closed shows
 * included: that is where the wrong ones stayed.
 *
 *   node scripts/compare-listing-runtimes.js [--apply] [--all] [--source=playbill|olt] [--time-budget-min=N]
 *
 * A missing runtime is filled; one more than 10 minutes off is held until settle-long-runtimes.js confirms it on another
 * site (rules: scripts/lib/listing-runtime.js). Dry run by default. Free direct requests, or one Scrapingdog credit for a
 * London page the site refuses. London pages changed in
 * the last 10 days are read, or with --all those of every show the site has not given a runtime yet. If more than 40% of 50+ comparisons differ, the page layout has
 * probably changed: nothing is written, exit 1.
 */
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `compare-listing-runtimes.js: compare stored runtimes with Playbill and Official London Theatre.

Usage:
  node scripts/compare-listing-runtimes.js [--apply] [--all] [--source=playbill|olt] [--time-budget-min=N]

  Without --apply nothing is written. --all reads the page of every London show it could still help, not only the recently changed ones.`;

const WORKERS = 6;
const RECENT_DAYS = 10;
const MAX_PAID_PAGES = 400;
const DRIFT_RATE = 0.4;
const DRIFT_MIN = 50;
const OLT_INDEX = 'https://officiallondontheatre.com/sitemap_index.xml';

async function main() {
  const L = require('./lib/listing-runtime');
  const { loadShows, saveShows } = require('./lib/shows-write-guard');
  const { fetchPage, fetchWithScrapingdog, cleanup } = require('./lib/scraper');
  const { createRunBudget, parseTimeBudgetMin } = require('./lib/run-budget');
  const { loadPlaybillUrls } = require('./lib/playbill-urls-store');
  const argv = process.argv.slice(2);
  const APPLY = argv.includes('--apply');
  const only = (argv.find((a) => a.startsWith('--source=')) || '').split('=')[1];
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  const today = new Date().toISOString().slice(0, 10);

  const data = loadShows();
  const shows = data.shows || data;
  const byId = new Map(shows.map((s) => [s.id, s]));
  const london = shows.filter((s) => s.category === 'west-end' || s.category === 'off-west-end');
  const get = async (url) => (await fetchPage(url, { directOnly: true, source: 'compare-listing-runtimes' })).content;
  // Official London Theatre refuses GitHub's machines, so what it refuses is read through Scrapingdog (one credit a page).
  // Sitemaps are XML: fetchPage checks for an HTML page, so they are read plainly.
  const viaProxy = async (url) => (await fetchWithScrapingdog(url, { renderJs: false }))?.content || '';
  const free = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(30_000) }); return r.ok ? await r.text() : ''; } catch { return ''; } };
  const xml = async (url) => { const direct = await free(url); return /<loc>/.test(direct) ? direct : viaProxy(url); };
  let refused = 0; // in a row
  let paid = 0;
  const londonPage = async (url) => {
    if (refused < 3) {
      try { const html = await get(url); refused = 0; return html; } catch (e) {
        // Only a refusal is worth paying for: a removed show is a 404 or redirects to the home page.
        if (!/failed: (403|429)|empty or blocked/.test(e.message)) throw e;
        refused++;
      }
    }
    if (++paid > MAX_PAID_PAGES) throw new Error('paid page limit reached');
    const html = await viaProxy(url);
    if (!html) throw new Error('no page');
    return html;
  };
  const each = async (items, fn) => {
    let i = 0;
    await Promise.all(Array.from({ length: WORKERS }, async () => { while (i < items.length && !budget.exceeded()) await fn(items[i++]); }));
  };

  const listings = new Map(); // show id -> { minutes, url }
  const read = { playbill: 0, olt: 0, failed: 0 };
  try {
    if (only !== 'olt') {
      const { data: store } = loadPlaybillUrls(require('path').join(__dirname, '..', 'data', 'playbill-urls.json'));
      // Random order, so a run that reaches its time budget does not skip the same shows every week.
      await each(Object.entries(store.shows).filter(([id]) => byId.has(id)).sort(() => Math.random() - 0.5), async ([id, url]) => {
        try {
          const minutes = L.playbillRuntime(await get(url));
          read.playbill++;
          if (minutes) listings.set(id, { minutes, url });
        } catch { read.failed++; }
      });
    }
    if (only !== 'playbill') {
      const maps = [...(await xml(OLT_INDEX).catch(() => '')).matchAll(/<loc>([^<]*show-sitemap[^<]*)<\/loc>/g)].map((m) => m[1]);
      const since = argv.includes('--all') ? 0 : Date.now() - RECENT_DAYS * 864e5;
      const pages = new Set();
      // --all is the catch-up: only pages that could fill or check a runtime this site has not given us yet.
      const useful = L.londonPageFilter(since ? london : london.filter((s) => !String(s.runtimeSource || '').includes('officiallondontheatre.com') && !(s.runtimeCheck && s.runtimeCheck.done)));
      await each(maps, async (m) => {
        for (const [, loc, mod] of (await xml(m).catch(() => '')).matchAll(/<url>\s*<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g)) {
          if (/\/show\/[^/]+/.test(loc) && !(Date.parse(mod) < since) && useful(loc)) pages.add(loc);
        }
      });
      const claims = new Map(); // show id -> [{minutes, url}], a page per booking is common
      await each([...pages], async (url) => {
        try {
          const page = L.oltShowPage(await londonPage(url));
          read.olt++;
          const show = page.minutes && L.matchLondonShow(page, london);
          if (show) claims.set(show.id, [...(claims.get(show.id) || []), { minutes: page.minutes, url }]);
        } catch { read.failed++; }
      });
      for (const [id, c] of claims) if (Math.max(...c.map((x) => x.minutes)) - Math.min(...c.map((x) => x.minutes)) <= L.TOLERANCE_MINUTES) listings.set(id, c[0]);
      if (!read.olt && !budget.exceeded()) {
        // Red run: as a warning this went unseen, and no London show was compared (BRO-10182). What Playbill gave is still saved.
        console.error(`::error::No Official London Theatre page could be read (${maps.length} sitemaps, ${pages.size} pages); no London runtimes compared`);
        process.exitCode = 1;
      }
    }
  } finally { await cleanup().catch(() => {}); }

  const tally = {};
  const lines = [];
  for (const [id, listing] of listings) {
    const show = byId.get(id);
    const before = show.runtime;
    const result = L.applyListingRuntime(show, listing, { today });
    tally[result] = (tally[result] || 0) + 1;
    if (result === 'filled') lines.push(`  ${id}: filled ${show.runtime}`);
    if (result === 'held') lines.push(`  ${id}: ours ${before}, listing ${show.runtimeHeld.value} (held for a second source)`);
  }
  console.log(`[listing-runtimes] read ${read.playbill} Playbill and ${read.olt} London page(s), ${read.failed} failed; ${listings.size} runtime(s) matched: ${JSON.stringify(tally)}${budget.exceeded() ? '; time budget reached' : ''}${APPLY ? '' : ' (dry run)'}`);
  console.log(lines.join('\n'));
  const compared = (tally.agrees || 0) + (tally.held || 0);
  if (compared >= DRIFT_MIN && (tally.held || 0) / compared > DRIFT_RATE) {
    console.error(`::error::${tally.held} of ${compared} runtimes differ from their listing; the page layout has probably changed. Nothing written.`);
    process.exitCode = 1;
    return;
  }
  if (APPLY && lines.length) saveShows(data);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  main().catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { main };
