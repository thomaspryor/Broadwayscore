#!/usr/bin/env node
/**
 * Scrape Stagedoor critic reviews for West End shows
 *
 * Stagedoor (stagedoor.com) is the only structured multi-outlet WE critic
 * review aggregator. Each show has per-critic star ratings (1-5), one-line
 * excerpts, and outlet names. 10-15 critics per major show.
 *
 * Two-phase single-pass:
 * 1. Visit category listing pages to discover all show IDs + URLs
 * 2. Visit each show's /critic-reviews page to extract reviews
 *
 * Uses Playwright (Cloudflare blocks plain HTTP requests).
 * All URLs discovered from listings — never guessed.
 *
 * HTML structure (verified via Playwright MCP on Hamilton + Hadestown):
 *   - Review block: generic element with outlet name + "N out of 5 stars" aria + excerpt
 *   - Audience rating: "★ X.X / 5" in header link
 *
 * Usage:
 *   node scripts/scrape-stagedoor-critics.js [--show=SHOW_ID] [--limit=N] [--dry-run]
 *
 * Environment: Requires Playwright + Chromium installed
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { buildArchiveData } = require('./lib/stagedoor-identity');
const { matchTitleToShow } = require('./lib/show-matching');
const { isLondonMarket } = require('./lib/venue-classification');
const { londonAggregatorCandidates } = require('./lib/other-production-signal');
const { discoverCorrectUrl } = require('./lib/url-discovery');
const { verifyAggregatorUrl } = require('./lib/show-match-verifier');
const { resolveIntEnv } = require('./lib/resolve-int-env');
const { launchExtras } = require('./lib/playwright-exe'); // BRO-7448: cloud chromium build differs from the pinned one

// Validate before opening a browser or making any requests.
const SERP_DISCOVERY_CAP = resolveIntEnv(process.env.SD_SERP_DISCOVERY_CAP, {
  fallback: 20,
  name: 'SD_SERP_DISCOVERY_CAP',
});

const SB_KEY = require('./lib/sb-switch').scrapingBeeKey(); // BRO-9399: always ''
const BD_KEY = process.env.BRIGHTDATA_TOKEN || '';

const ARCHIVE_DIR = path.join(__dirname, '..', 'data', 'aggregator-archive', 'stagedoor');
const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const RATE_LIMIT_MS = 3000;

// BrowserBase config (needed to bypass Cloudflare — headless Playwright is blocked)
const BB_API_KEY = process.env.BROWSERBASE_API_KEY;
const BB_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID;

// CLI args
const args = process.argv.slice(2);
const showFilter = args.find(a => a.startsWith('--show='))?.split('=')[1];
const limitArg = args.find(a => a.startsWith('--limit='));
const showLimit = limitArg ? parseInt(limitArg.split('=')[1]) : null;
const dryRun = args.includes('--dry-run');

// Stagedoor category pages to scrape for show discovery
const CATEGORY_PAGES = [
  '/musicals?t=5',
  '/plays?t=18',
  '/comedy?t=10',
  '/family-theatre?t=9',
  '/shakespeare?t=1',
  '/immersive-site-specific?t=3',
  '/dance?t=13',
  '/opera-ballet?t=4',
];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Dead-domain guard. Stagedoor (stagedoor.com) was shut down / absorbed and the
 * whole domain now 302-redirects to a ticketing site (londontheatredirect.com)
 * — there are no critic-review pages left to scrape (confirmed 2026-06-25).
 *
 * This lightweight HEAD-style check runs BEFORE we open a paid Browserbase
 * session or spend SERP credits. If stagedoor.com redirects off-domain, the
 * scraper exits cleanly so the (now-disabled) cron and any manual dispatch
 * don't waste credits hitting a dead host. The 48 frozen archive files under
 * data/aggregator-archive/stagedoor/ stay intact — the opening-night poller
 * still reads them as historical data.
 *
 * It asks a listing path: since Dec 2026 the bare domain answers 403, not a
 * redirect, so the guard passed and each run opened a paid session (BRO-10307).
 *
 * @returns {Promise<{dead: boolean, location: string|null}>}
 */
function checkStagedoorAlive() {
  return new Promise((resolve) => {
    const req = https.request('https://stagedoor.com/musicals', { method: 'HEAD', timeout: 15000 }, (res) => {
      const loc = res.headers.location || null;
      const offDomain = !!(res.statusCode >= 300 && res.statusCode < 400 && loc && !/(^https?:\/\/)?([\w-]+\.)?stagedoor\.com/i.test(loc));
      res.resume();
      resolve({ dead: offDomain, location: loc, status: res.statusCode });
    });
    req.on('error', () => resolve({ dead: false, location: null, status: null })); // network blip — don't false-retire
    req.on('timeout', () => { req.destroy(); resolve({ dead: false, location: null, status: null }); });
    req.end();
  });
}

/**
 * Phase A: Discover all shows from Stagedoor category listings
 */
async function discoverShows(page) {
  const allShows = new Map(); // keyed by stagedoor ID to dedup across categories

  for (const categoryPath of CATEGORY_PAGES) {
    const url = `https://stagedoor.com${categoryPath}`;
    console.log(`  Discovering: ${url}`);

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1000); // Let JS render

      // Scroll down to load more shows (category pages lazy-load on scroll)
      for (let scroll = 0; scroll < 10; scroll++) {
        const prevCount = await page.$$eval('a[href*="?p="]', els => els.length);
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await sleep(1500);
        const newCount = await page.$$eval('a[href*="?p="]', els => els.length);
        if (newCount === prevCount) break; // No more to load
      }

      const shows = await page.evaluate(() => {
        const links = document.querySelectorAll('a[href*="?p="]');
        const results = [];
        for (const link of links) {
          const href = link.getAttribute('href');
          const match = href.match(/^\/([\w-]+)\/([\d]+)-([\w-]+)\?p=\d+$/);
          if (match) {
            const textEls = link.querySelectorAll('div');
            const title = textEls[1]?.textContent?.trim() || textEls[0]?.textContent?.trim() || '';
            if (title) {
              results.push({
                category: match[1],
                id: parseInt(match[2]),
                slug: match[3],
                title,
              });
            }
          }
        }
        return results;
      });

      for (const show of shows) {
        if (!allShows.has(show.id)) {
          allShows.set(show.id, show);
        }
      }

      console.log(`    Found ${shows.length} shows (${allShows.size} unique total)`);
    } catch (e) {
      console.error(`    ⚠️  Failed to load ${url}: ${e.message}`);
    }

    await sleep(RATE_LIMIT_MS);
  }

  return Array.from(allShows.values());
}

// Known Stagedoor show IDs for shows that category listings don't surface.
// Discovered via manual site navigation + Google search (Mar 2026).
// Format: ourShowId → { category, id, slug }
const SD_KNOWN_SHOWS = {
  // Musicals
  'six-the-musical-west-end-2021': { category: 'musicals', id: 15640, slug: 'six' },
  'into-the-woods-west-end-2025': { category: 'musicals', id: 15368, slug: 'into-the-woods-15368' },
  'cabaret-at-the-kit-kat-club-west-end-2021': { category: 'musicals', id: 15642, slug: 'cabaret' },
  'titanique-west-end-2024': { category: 'musicals', id: 18295, slug: 'titanique-the-musical' },
  'operation-mincemeat-west-end-2024': { category: 'musicals', id: 13086, slug: 'operation-mincemeat' },
  'the-producers-west-end-2025': { category: 'musicals', id: 218, slug: 'the-producers' },
  'the-devil-wears-prada-west-end-2024': { category: 'musicals', id: 17973, slug: 'the-devil-wears-prada' },
  'kinky-boots-the-musical-west-end-2026': { category: 'musicals', id: 192, slug: 'kinky-boots' },
  // Plays
  'arcadia-west-end-2026': { category: 'plays', id: 18946, slug: 'arcadia' },
  'all-my-sons-west-end-2025': { category: 'plays', id: 6839, slug: 'all-my-sons' },
  'paranormal-activity-west-end-2025': { category: 'plays', id: 18945, slug: 'paranormal-activity' },
  'dracula-west-end-2025': { category: 'plays', id: 18829, slug: 'dracula' },
  'the-hunger-games-on-stage-west-end-2025': { category: 'plays', id: 18724, slug: 'the-hunger-games-on-stage' },
  'harry-potter-and-the-cursed-child-both-parts-west-end-2021': { category: 'family-theatre', id: 791, slug: 'harry-potter-and-the-cursed-child' },
  'broken-glass-west-end-2026': { category: 'plays', id: 19050, slug: 'broken-glass' },
  'evening-all-afternoon-west-end-2026': { category: 'plays', id: 19048, slug: 'evening-all-afternoon' },
  'the-holy-rosenbergs-west-end-2026': { category: 'plays', id: 19049, slug: 'the-holy-rosenbergs' },
  'shadowlands-west-end-2026': { category: 'plays', id: 19001, slug: 'shadowlands' },
  // Venue-specific
  'les-miserables-west-end-2021': { category: 'sondheim-theatre', id: 15639, slug: 'les-miserables' },
};

/**
 * Phase A.5: Fetch known Stagedoor shows not found in category listings.
 * Uses hardcoded IDs for shows that don't appear in category pages.
 */
async function fetchKnownMissingShows(page, alreadyFound, ourShows) {
  const foundIds = new Set(alreadyFound.map(s => s.ourShowId || ''));
  const toFetch = Object.entries(SD_KNOWN_SHOWS).filter(([showId]) => !foundIds.has(showId));

  if (toFetch.length === 0) return [];

  console.log(`\n  [SD] Fetching ${toFetch.length} known shows not in category listings...`);
  const found = [];

  for (const [ourShowId, sd] of toFetch) {
    const ourShow = ourShows.find(s => s.id === ourShowId);
    if (!ourShow) continue;

    // Construct the critic-reviews URL
    const url = sd.id > 0
      ? `https://stagedoor.com/${sd.category}/${sd.id}-${sd.slug}/critic-reviews`
      : `https://stagedoor.com/${sd.category}/${sd.slug}/critic-reviews`;

    console.log(`    Fetching: ${ourShow.title} → ${url}`);
    found.push({
      category: sd.category,
      id: sd.id,
      slug: sd.slug,
      title: ourShow.title,
      ourShowId,
      ourTitle: ourShow.title,
    });

    await sleep(500);
  }

  console.log(`  [SD] Added ${found.length} known shows\n`);
  return found;
}

/**
 * Phase B: Extract critic reviews from a show's critic-reviews page
 */
async function extractCriticReviews(page, show) {
  const url = `https://stagedoor.com/${show.category}/${show.id}-${show.slug}/critic-reviews`;

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(1500); // Let content render

    const data = await page.evaluate(() => {
      // Stagedoor review cards have CSS class "snap-always" (carousel items).
      // Structure per card:
      //   <div class="snap-always ...">
      //     <div>Outlet Name</div>          ← no star images
      //     <div>                           ← contains star images + excerpt
      //       <div><span class="flex">[5 star imgs]</span></div>
      //       <div>Excerpt text</div>
      //     </div>
      //   </div>
      //
      // Filled stars: src contains "star-normal-icon" (not "empty")
      // Empty stars: src contains "star-normal-empty-icon" or has class "grayscale"

      const cards = document.querySelectorAll('[class*="snap-always"]');
      const reviews = [];

      for (const card of cards) {
        const children = Array.from(card.children);
        let outlet = null, stars = null, excerpt = null;

        for (const child of children) {
          if (!child.querySelector('img[alt="Star icon"]')) {
            // First child without stars = outlet name
            if (!outlet) outlet = child.textContent?.trim();
          } else {
            // Child with stars: count filled stars + extract excerpt
            const starImgs = child.querySelectorAll('img[alt="Star icon"]');
            stars = Array.from(starImgs).filter(img => {
              const src = img.getAttribute('src') || '';
              return src.includes('star-normal-icon') && !src.includes('empty');
            }).length;
            // Excerpt: text div that doesn't contain star images
            for (const sub of child.children) {
              if (!sub.querySelector('img[alt="Star icon"]')) {
                const t = sub.textContent?.trim();
                if (t && t.length > 10) excerpt = t;
              }
            }
          }
        }

        if (outlet && stars) {
          reviews.push({ outlet, stars, excerpt: excerpt || null });
        }
      }

      const h1 = document.querySelector('h1');
      const pageTitle = (h1 && h1.textContent ? h1.textContent : document.title || '').trim() || null;
      return { reviews, pageTitle };
    });

    return { reviews: data.reviews, pageTitle: data.pageTitle };
  } catch (e) {
    console.error(`    ⚠️  Failed to load critic reviews: ${e.message}`);
    return { reviews: [], pageTitle: null };
  }
}

async function main() {
  // Load our shows for matching
  const showsRaw = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  const showsObj = showsRaw.shows || showsRaw;
  const ourShows = Object.values(showsObj).filter(s => s && s.id);

  console.log('🎭 Stagedoor Critic Review Scraper');
  console.log(`   Dry run: ${dryRun}`);
  console.log('');

  // Dead-domain guard — stagedoor.com now 302s to a ticketing site (2026-06-25).
  // Exit before opening a Browserbase session / spending SERP credits.
  const alive = await checkStagedoorAlive();
  if (alive.dead) {
    console.log(`⚠️  stagedoor.com is no longer a review aggregator — it redirects to ${alive.location}`);
    console.log('   Skipping live scrape (the 48 archived shows remain available to the poller).');
    console.log('   This scraper has been retired; remove it once the archive is no longer needed.');
    return;
  }

  // Ensure archive directory exists
  if (!dryRun) {
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  }

  // Use BrowserBase to bypass Cloudflare (headless Playwright is blocked)
  let browser, context, page;

  if (BB_API_KEY && BB_PROJECT_ID) {
    console.log('   Using BrowserBase (Cloudflare bypass)...');
    const { createBbSession } = require('./lib/browserbase-session');
    const session = await createBbSession({
      caller: 'scrape-stagedoor-critics.js',
      purpose: 'Stagedoor critic-reviews Cloudflare bypass',
      host: 'stagedoor.com',
      category: 'discovery',
      body: { keepAlive: true, timeout: 900, browserSettings: { solveCaptchas: true } },
    });
    console.log(`   Session: ${session.id.substring(0, 8)}...`);
    browser = await chromium.connectOverCDP(session.connectUrl);
    const contexts = browser.contexts();
    context = contexts[0] || await browser.newContext();
    page = await context.newPage();
  } else {
    console.log('   Using local Playwright (may be blocked by Cloudflare)...');
    browser = await chromium.launch({ headless: true, ...launchExtras(chromium) });
    context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    });
    page = await context.newPage();
  }

  try {
    // Accept cookies to prevent banner interference
    try {
      await page.goto('https://stagedoor.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
      const acceptBtn = page.locator('button:has-text("Accept")');
      if (await acceptBtn.isVisible({ timeout: 3000 })) {
        await acceptBtn.click();
        await sleep(500);
      }
    } catch { /* no cookie banner */ }

    // Phase A: Discover shows
    console.log('📡 Phase A: Discovering shows from listings...\n');
    const stagedoorShows = await discoverShows(page);
    console.log(`\n   Total discovered: ${stagedoorShows.length}\n`);

    // Match to our shows
    const londonCandidates = londonAggregatorCandidates(ourShows);
    const matched = [];
    for (const sd of stagedoorShows) {
      // London shows only (BRO-4271): Stagedoor is a London aggregator; a
      // same-title Broadway row must never win when the London production is
      // missing from shows.json (the School Girls 2026 WestEndTheatre bug).
      const result = matchTitleToShow(sd.title, londonCandidates, { market: 'west-end' });
      if (result && result.show && result.confidence === 'high') {
        matched.push({
          ...sd,
          ourShowId: result.show.id,
          ourTitle: result.show.title,
          confidence: result.confidence,
        });
      } else if (result && result.show) {
        console.log(`  [LOW CONFIDENCE] "${sd.title}" → ${result.show.title} (${result.confidence}) — skipped`);
      }
    }

    console.log(`   Matched to our shows: ${matched.length}/${stagedoorShows.length}`);
    console.log('');

    // Phase A.5: Add known shows not found in category listings
    const searchResults = await fetchKnownMissingShows(page, matched, ourShows);
    for (const sr of searchResults) {
      matched.push(sr);
    }

    // Phase A.6: SERP-based discovery for WE shows still unmatched (S3-T3).
    // Pure addition: only fires for shows the listing-scan + SD_KNOWN_SHOWS
    // map both missed. Verifier rejects wrong-show URLs before we add them
    // to the matched set.
    if (SB_KEY || BD_KEY) {
      const matchedIds = new Set(matched.map(m => m.ourShowId));
      const candidateShows = ourShows.filter(s =>
        isLondonMarket(s.category) && s.status === 'open' && !matchedIds.has(s.id)
      );
      const cap = SERP_DISCOVERY_CAP;
      // Ship-check P1-5 fix: when candidateShows > cap, the same prefix
      // gets retried every cron run while the tail never gets SERP'd.
      // Rotate the window by day-of-year so every show eventually rolls
      // into the candidate set. Deterministic — easy to reason about.
      let toDiscover;
      if (candidateShows.length > cap) {
        const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0).getTime()) / 86400000);
        const offset = (dayOfYear * cap) % candidateShows.length;
        toDiscover = [
          ...candidateShows.slice(offset, offset + cap),
          ...candidateShows.slice(0, Math.max(0, (offset + cap) - candidateShows.length)),
        ].slice(0, cap);
        console.log(`  [SD-SERP] Rotating window: ${candidateShows.length} candidates, day-of-year offset ${offset}, taking ${toDiscover.length}`);
      } else {
        toDiscover = candidateShows.slice(0, cap);
      }
      if (toDiscover.length > 0) {
        console.log(`\n  [SD-SERP] Trying SERP discovery for ${toDiscover.length} unmatched shows...`);
      }
      let added = 0;
      for (const s of toDiscover) {
        let url;
        try {
          url = await discoverCorrectUrl(
            { showId: s.id, outlet: 'stagedoor', outletId: null, criticName: null, source: 'aggregator-discovery' },
            SB_KEY,
            { brightDataKey: BD_KEY, domainOverride: 'stagedoor.com', log: () => {} }
          );
        } catch (e) { continue; }
        if (!url || url === '__SERP_UNAVAILABLE__') continue;
        // Stagedoor URLs follow /(musicals|plays|comedy|...)/{id-slug or slug}
        const m = url.match(/stagedoor\.com\/([^/]+)\/(?:(\d+)-)?([^/?#]+)/i);
        if (!m) continue;
        const category = m[1];
        const sdId = m[2] ? parseInt(m[2], 10) : 0;
        const slug = m[3];
        // Verifier gate: reject if the URL slug doesn't match the show title.
        // No html available yet (SERP result only); URL-stage match suffices.
        const result = verifyAggregatorUrl({ url, html: null, show: { id: s.id, title: s.title, venue: s.venue, openingDate: s.openingDate } });
        if (!result.isValid) {
          console.log(`    [SD-SERP] ✗ ${s.title} — ${result.rejectReason} (${url})`);
          continue;
        }
        matched.push({ category, id: sdId, slug, title: s.title, ourShowId: s.id, ourTitle: s.title, confidence: 'serp-verifier' });
        added++;
        console.log(`    [SD-SERP] ✓ ${s.title} → ${url} (${result.confidence})`);
        await sleep(1000);
      }
      if (toDiscover.length > 0) console.log(`  [SD-SERP] Added ${added} shows via SERP\n`);
    }

    // Log matches for human review
    console.log('   Match results:');
    for (const m of matched) {
      const flag = m.title.toLowerCase() !== m.ourTitle.toLowerCase() ? ' ⚠️ ' : '  ✓ ';
      console.log(`   ${flag} "${m.title}" → ${m.ourShowId} (${m.confidence || 'search'})`);
    }
    console.log('');

    // Apply filters
    let toProcess = matched;
    if (showFilter) {
      toProcess = matched.filter(m => m.ourShowId === showFilter);
      if (toProcess.length === 0) {
        console.error(`❌ Show not found in Stagedoor matches: ${showFilter}`);
        process.exit(1);
      }
    }
    if (showLimit) {
      toProcess = toProcess.slice(0, showLimit);
    }

    // Phase B: Extract critic reviews
    console.log(`📰 Phase B: Extracting critic reviews for ${toProcess.length} shows...\n`);

    const stats = { processed: 0, withReviews: 0, totalReviews: 0, empty: 0 };
    // Load previous counts for health gate
    let previousTotalReviews = 0;
    try {
      const existingFiles = fs.readdirSync(ARCHIVE_DIR).filter(f => f.endsWith('.json'));
      for (const f of existingFiles) {
        const data = JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, f), 'utf8'));
        previousTotalReviews += (data.criticReviews || []).length;
      }
    } catch { /* first run */ }

    for (let i = 0; i < toProcess.length; i++) {
      const show = toProcess[i];
      stats.processed++;

      console.log(`[${i + 1}/${toProcess.length}] ${show.title} (${show.ourShowId})`);

      const { reviews, pageTitle } = await extractCriticReviews(page, show);

      if (reviews.length === 0) {
        console.log(`  ⏭️  No critic reviews`);
        stats.empty++;
      } else {
        console.log(`  ✅ ${reviews.length} critic reviews:`);
        for (const r of reviews) {
          console.log(`     ${r.stars}/5 — ${r.outlet}: "${(r.excerpt || '').slice(0, 60)}..."`);
        }
        stats.withReviews++;
        stats.totalReviews += reviews.length;

        if (!dryRun) {
          const archiveData = buildArchiveData({ show, reviews, pageTitle, today: new Date().toISOString().slice(0, 10) });

          const archivePath = path.join(ARCHIVE_DIR, `${show.ourShowId}.json`);
          fs.writeFileSync(archivePath, JSON.stringify(archiveData, null, 2) + '\n');
        }
      }

      if (i < toProcess.length - 1) await sleep(RATE_LIMIT_MS);
    }

    // Health gate: abort if reviews dropped significantly (only for full runs)
    if (!showLimit && !showFilter && previousTotalReviews > 0 && stats.totalReviews < previousTotalReviews * 0.5) {
      console.error(`\n❌ HEALTH GATE: Total reviews (${stats.totalReviews}) < 50% of previous (${previousTotalReviews}). Possible HTML structure change.`);
      process.exit(1);
    }

    console.log('\n─── Summary ───');
    console.log(`  Processed:     ${stats.processed}`);
    console.log(`  With reviews:  ${stats.withReviews}`);
    console.log(`  Total reviews: ${stats.totalReviews}`);
    console.log(`  No reviews:    ${stats.empty}`);

    if (stats.withReviews === 0 && toProcess.length > 3) {
      console.error('\n❌ ZERO shows had critic reviews — possible scraper breakage.');
      process.exit(1);
    }

  } finally {
    await browser.close();
  }
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
