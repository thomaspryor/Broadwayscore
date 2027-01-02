#!/usr/bin/env node
/**
 * fetch-show-images-auto.js
 *
 * Automatically discovers and fetches images for ALL shows:
 *
 * For OPEN shows (primary path - no ScrapingBee needed):
 * 1. Batch-fetches all active NYC shows from TodayTix REST API
 * 2. Matches our shows by title against API results
 * 3. Uses native image assets: posterImageSquare (1080x1080), posterImage (480x720), appHeroImage
 *
 * For CLOSED shows (fallback path - uses ScrapingBee):
 * 1. Discovers TodayTix page via Google SERP search
 * 2. Scrapes the page for Contentful image URLs
 * 3. Uses Contentful's Image Transformation API for sizing
 *
 * Last resort: Playbill OG images (landscape only, used as hero)
 *
 * No hardcoded IDs - works for any show!
 *
 * Usage: node scripts/fetch-show-images-auto.js [--show=show-id] [--missing|--missing-only] [--bad-images] [--dry-run] [--audit-existing] [--force-google] [--retry-no-art]
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isTourShow, applyTourInheritance } = require('./lib/tour-family');
require('./lib/load-env').loadEnv();

const https = require('https');
const fs = require('fs');
const { serpQuery, serpImagesQuery } = require('./lib/url-discovery');
const { withSpendShow } = require('./lib/provider-telemetry');
const { extractGoogleImageBuffer, hasUsableGoogleImage } = require('./lib/google-image-buffer');
const { writeStagedCandidate, discardStaged, stagedBytesFor, stageImageSnapshot, finalizeStaged, sweepStagedCandidates } = require('./lib/image-candidate-staging');
const path = require('path');
const { compressImage, ensureThumbnailAspect } = require('./lib/compress-image');
const { getImageDimensions } = require('./lib/image-dimensions');
const { cleanSearchTitle } = require('./lib/title-normalization');
const { isCrossMarketPlaybillUrl } = require('./lib/playbill-url-market');
const { loadShows, saveShows } = require('./lib/shows-write-guard');
const { getMarketSearchKeyword } = require('./lib/market-label');
const { todaytixMarket, todaytixSearchUrl, extractTodaytixShowLink, todaytixSerpQuery, todaytixShowUrl } = require('./lib/todaytix-market');
const { unconfirmedArtReason } = require('./lib/unconfirmed-art-policy');
const { pinnedListingConflict, normalizeMezzTitle, buildMezzIndex, pickMezzanineCandidate, theatrEligible, isRejectedImage, thumbnailFallbackAction, ibdbEligible, venuesMatch, buildVenueCityIndex, keepExistingImage, clearStockPhotos, dropPlaceholderSlots, refusedSourceReason, freshSourceFor, fileSourceUrls, recordFileSources, recordedSourceFor, imagePathOwner } = require('./lib/image-source-match');
const { findContentOwner } = require('./lib/duplicate-images');
const { isStrictGoogleShow, noArtOutcome, buildNoReliableArtMarker } = require('./lib/no-reliable-art');
const { selectShowsToFetch, restrictToHero, todaytixApiArtEligible } = require('./lib/image-fetch-selection');
const { dropRejectedTodayTixMatch, isRejectedTodayTixId } = require('./lib/todaytix-rejected-filter');
const { recordImageFetchOutcome, imageFetchRunHealth } = require('./lib/image-fetch-outcome');
const { loadImageSources, saveImageSources } = require('./lib/image-sources-store');
const { pinLapsesForKeyArtChange } = require('./lib/poster-drift');
const { buildSourceIndex, addToSourceIndex, sourceConflict, sharedSourceRefuser, stripConflictingSources, showScoreArtEligible, todaytixIdOwner, isOwnSiteSource, isShoppingSource } = require('./lib/shared-image-source');
const { findOtherSameTitleProduction } = require('./lib/canon-poster-art');
const { imageOnDisk, isPlaceholderFile, PLACEHOLDER_FILE_HASHES, pruneEmptyShowImageDir, snapshotShowImageDir, runFetchWithCleanup, discardFailedFetchArtifacts } = require('./lib/show-images');
const { resolveMarketSlug } = require('./lib/verify-image');
const { armRunWatchdog } = require('./lib/run-watchdog');
// Shows whose fetch is in flight right now: { showId: { dir, dirBefore } }.
// The run watchdog (BRO-4401) discards their half-written artifacts before
// exiting, so a hung fetch never leaves an empty/partial image dir behind
// that hasRealImage() would later read as coverage.
const inFlightFetches = new Map();
const { hasHelpFlag } = require('./lib/cli-help.js');
const { findNewerSameTitleProduction } = require('./lib/canon-poster-art');
const { createGoogleImageRetry } = require('./lib/google-image-retry');
const { pickOwnProductionPhotoFallback, stripCrossShowImages } = require('./lib/cross-show-images');
const scraper = require('./lib/scraper');
const { fetchPage, checkScrapingBeeCredits } = scraper;

const crypto = require('crypto');

const USAGE = `fetch-show-images-auto.js — discover + fetch show images (TodayTix/Playbill/IBDB).

Usage:
  node scripts/fetch-show-images-auto.js [--show=show-id] [--missing|--missing-only]
    [--bad-images] [--dry-run] [--audit-existing] [--concurrency=N] [--no-verify]
    [--flagged] [--max-runtime=MIN] [--force-google]
    --force-google  ignore the per-show search backoff (Google Images, TodayTix/IBDB SERP, Playbill search;
                    data/audit/image-search-attempts.json)
    --retry-no-art  also search rows marked noReliableArt (skipped by every mode otherwise; BRO-5022)
  node scripts/fetch-show-images-auto.js --full-size-posters [--show=id,...] [--limit=N] [--max-runtime=MIN] [--dry-run]
    find a >=440px portrait original for recent shows whose poster is too small for the social cards
    and record it in data/full-size-posters.json (BRO-6393; site files are not changed)
  node scripts/fetch-show-images-auto.js --help, -h   print this usage and exit — no fetches/writes
`;

const SHOWS_JSON_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const TODAYTIX_IDS_PATH = path.join(__dirname, '..', 'data', 'todaytix-ids.json');
const PLAYBILL_URLS_PATH = path.join(__dirname, '..', 'data', 'playbill-urls.json');
const store = require('./lib/playbill-urls-store');
const IBDB_IMAGE_CACHE_PATH = path.join(__dirname, '..', 'data', 'ibdb-image-cache.json');
const IMAGES_DIR = path.join(__dirname, '..', 'public', 'images', 'shows');
const DRY_RUN_DIR = path.join(__dirname, '..', 'data', 'audit', 'image-dry-run');
const AUDIT_DIR = path.join(__dirname, '..', 'data', 'audit');

// Placeholder-hash detection lives in scripts/lib/show-images.js — this file
// used to carry its own copy of the Set + function. archive-show-images.js still
// had a 3-hash copy while this one had 6, so three placeholder variants were
// archived as valid art (2026-07-31 review). One source of truth now.

const SCRAPINGBEE_API_KEY = process.env.SCRAPINGBEE_API_KEY;
const SCRAPINGDOG_API_KEY = process.env.SCRAPINGDOG_API_KEY;
const BRIGHTDATA_TOKEN = process.env.BRIGHTDATA_TOKEN;

// Module-level dry-run state (set in main)
let dryRunMode = false;
// BRO-4243: per-show backoff for the paid Google Images tier (25 SB credits
// per search, 2 per show). --force-google bypasses it for a manual retry.
// The same backoff also gates the two per-show discovery searches (TodayTix
// Google SERP, Playbill google.com search) that re-ran for every imageless
// show on every sweep (see TODAYTIX_SERP_TIER in the lib).
const {
  recordGoogleImagesAttempt, loadImageSearchAttempts, saveImageSearchAttempts,
  searchTierGate, attemptKey, isGoogleBlockPage, todaytixSerpHitOutcome, TODAYTIX_SERP_TIER, PLAYBILL_SERP_TIER, IBDB_SERP_TIER,
} = require('./lib/image-search-backoff');
// discoverTodayTixId results that came from the paid SERP (not the direct
// TodayTix search), so the caller can count an owner-rejected hit as a miss.
const serpDiscoveredTodayTix = new WeakSet();
let googleAttempts = null; // lazily loaded map; persisted after each attempt (not in dry-run)
let forceGoogle = false;
let dryRunResults = [];

// Module-level shows data (loaded in main, referenced by processOneShow guard)
let allShowsData = null;

// ============================================================
// PINNED IMAGES — Manually curated thumbnails, NEVER overwrite
// These were hand-selected or restored by human review.
// To add: append the show ID here and commit.
// To override: remove from this list first, then re-fetch.
// ============================================================
const PINNED_IMAGES = new Set([
  // Manually curated promotional art (restored/selected by human review)
  'sunset-boulevard-2024',        // Nicole Scherzinger Tony Award promo art
  'an-enemy-of-the-people-2024',  // Jeremy Strong underwater poster art
  'waiting-for-godot-2025',       // Reeves & Winter blue promo poster
  'good-night-and-good-luck-2025',// George Clooney B&W full title poster
  'parade-2023',                  // Ben Platt & Micaela Diamond promo art
  'redwood-2025',                 // Idina Menzel "Returns to Broadway" poster
  'smash-2025',                   // Red marquee light-bulb logo
  'once-upon-a-mattress-2024',    // Sutton Foster promo art
  'maybe-happy-ending-2024',      // Square key art (protected from poster crop)
  'romeo-juliet-2024',            // Manually uploaded promotional art
  'art-2025',                     // Manually sourced thumbnail
  'burnout-paradise-off-broadway-2026', // Restored from original St. Ann's Warehouse poster.jpg
  'bughouse-off-broadway-2026',         // TodayTix CDN returns "Coming Soon" — real art archived locally
  // Currently open shows — thumbnails curated/verified by human
  'aladdin-2014',
  'all-out-2025',
  'and-juliet-2022',
  'book-of-mormon-2011',
  'buena-vista-social-club-2025',
  'bug-2026',
  'chess-2025',
  'chicago-1996',
  'death-becomes-her-2024',
  'hadestown-2019',
  'hamilton-2015',
  'harry-potter-2021',
  'hells-kitchen-2024',
  'just-in-time-2025',
  'marjorie-prime-2025',
  'mj-2022',
  'moulin-rouge-2019',
  'oedipus-2025',
  'oh-mary-2024',
  'operation-mincemeat-2025',
  'ragtime-2025',
  'six-2021',
  'stranger-things-2024',
  'the-great-gatsby-2024',
  'the-lion-king-1997',
  'the-outsiders-2024',
  'two-strangers-bway-2025',
  'wicked-2003',
  // Historical shows — manually fixed after wrong-image contamination
  'the-cripple-of-inishmaan-2014', // Google SERP returned Wicked TodayTix page
  'november-2008',                  // Google SERP returned In The Heights TodayTix page
  'private-lives-2011',             // TodayTix returned generic "Coming Soon" placeholders
]);

// ============================================================
// PRE-BROADWAY VENUE SHOWS — Accept venue-branded art for these
// These shows only have pre-Broadway venue branding available
// (e.g., Steppenwolf, NYTW). Gemini's "non_broadway" rejection
// is overridden for listed shows. Add as discovered.
// ============================================================
const PRE_BROADWAY_VENUE_SHOWS = new Set([
  'the-minutes-2022',           // Steppenwolf
  'august-osage-county-2007',   // Steppenwolf
  'jerome-off-broadway-2025',   // Playwrights Horizons — venue-branded art, Gemini rejects as non_broadway
]);

// Broadway.org CDN image transforms
const BROADWAY_ORG_TRANSFORMS = {
  square:    '?width=1080&height=1080&fit=cover&quality=85',
  portrait:  '?width=720&height=1080&fit=cover&quality=85',
  landscape: '?width=1920&height=800&fit=cover&quality=85',
};

function loadIbdbImageCache() {
  try {
    return JSON.parse(fs.readFileSync(IBDB_IMAGE_CACHE_PATH, 'utf8'));
  } catch {
    return { shows: {}, lastUpdated: null };
  }
}

function saveIbdbImageCache(data) {
  data.lastUpdated = new Date().toISOString();
  fs.writeFileSync(IBDB_IMAGE_CACHE_PATH, JSON.stringify(data, null, 2) + '\n');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Fetch page HTML through the shared fallback chain (Bright Data → ScrapingBee →
// Scrapingdog → Playwright — see scripts/lib/scraper.js). Replaces the former
// private ScrapingBee/Bright Data-only implementation: that duplicate path
// never got Scrapingdog's cheap tier or Playwright's free tier, and re-hit an
// exhausted ScrapingBee key on every call instead of latching off after the
// first 401 (task #688). Throws on total failure, same as the old fallback.
async function fetchPageWithFallback(url, opts = {}) {
  if (!url) throw new Error('fetchPageWithFallback: no URL provided');
  const fetchOpts = {};
  if (opts.renderJs != null) fetchOpts.renderJs = opts.renderJs;
  // premiumProxy maps to fetchPage's options.premium — routes through
  // Scrapingdog's premium tier and Bright Data before ever considering
  // ScrapingBee's own (more expensive) premium_proxy tier (task #5).
  if (opts.premiumProxy) fetchOpts.premium = true;
  const result = await fetchPage(url, fetchOpts);
  return result.content;
}

// Download image directly from URL (no proxy needed for public CDN images)
async function downloadImageDirect(url) {
  const resp = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecard/1.0)' },
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return Buffer.from(await resp.arrayBuffer());
}

// ---------------------------------------------------------------------------
// Regional shows (category:'regional') — TodayTix/IBDB/ShowScore have nothing
// for Broadway-feeder venues. Source the venue page og:image (canonical key
// art), falling back to the show's archived BWW roundup og:image (production
// photo). Unlike the CDN sources, venue images are downloaded and sharp-
// cropped HERE (600x900 poster / 300x450 thumb / 1600x1000 hero, attention
// crop) because venue og:images are usually landscape and would fail
// archive-show-images.js's poster aspect gate as-is. Returns LOCAL
// /images/shows/<id>/ paths (the persist step keeps those verbatim).
// ---------------------------------------------------------------------------

// portraitCardFromKeyArt / writeRegionalFormats live in scripts/lib/regional-key-art.js (BRO-7265).
const { regionalLocalPaths, writeRegionalFormats } = require('./lib/regional-key-art');

async function fetchFromRegionalVenue(show, verifyCtx) {
  let sharpLib;
  try { sharpLib = require('sharp'); } catch { console.log('   ⚠ sharp unavailable — cannot process regional venue images'); return null; }
  const { REGIONAL_FEEDER_VENUES } = require('./lib/aggregator-candidate-extract');
  const venueEntry = REGIONAL_FEEDER_VENUES.find(v => v.re.test(show.venue || '')) || require('./lib/uk-house-rooms').houseOfRoom(show.venue) || require('./lib/regional-image-venues').imageOnlyVenue(show.venue);

  const localPaths = regionalLocalPaths(show.id);

  // Existing real files win unless --force: re-runs (default local run, manual
  // dispatch with only_missing=false, --show=<id>) must not silently replace
  // curated/manual images with a re-scraped roundup photo. (ship-check P2)
  const posterOnDisk = path.join(IMAGES_DIR, show.id, 'poster.webp');
  // ...unless the file's recorded source is one a person rejected for this
  // show: keeping it would serve the wrong production's art forever (BRO-4901).
  const recordedRegional = recordedSourceFor({ images: localPaths }, 'poster', imageSourcesForApply || loadImageSources());
  const regionalRejected = !!recordedRegional && isRejectedImage({ poster: recordedRegional }, show);
  if (!process.argv.includes('--force') && !regionalRejected && fs.existsSync(posterOnDisk) && !isPlaceholderFile(posterOnDisk)) {
    console.log('   ✓ regional images already on disk — keeping (use --force to re-source)');
    return { ...localPaths };
  }

  // tour-art's reader copes with single quotes, attribute order and name="og:image", which a regex here did not.
  const extractOgImage = (html, baseUrl) => require('./lib/tour-art').pageImageUrls(html, baseUrl || undefined)[0] || null;

  // Candidate source URLs, best-first.
  const sources = [];
  if (venueEntry && venueEntry.pageUrls) for (const url of venueEntry.pageUrls(show)) sources.push({ url, label: 'venue page' });
  // The show's own page (BRO-10576): cheaper than the search below, and the only source for a one-house UK show outside the lists above.
  const regionalVenues = require('./lib/regional-image-venues');
  const official = regionalVenues.officialPageSource(show);
  const sameUrl = official && sources.find(x => x.url === official.url);
  if (sameUrl) Object.assign(sameUrl, official); // one fetch, with the official page's checks
  else if (official) sources.push(official);
  // The search is paid, so it runs only when the direct page above gave no usable art (find is called by the loop).
  if (venueEntry && venueEntry.domain) sources.push({ label: 'venue page', find: async () => {
    try {
      // Quoted first, then unquoted: Google returns nothing for some exact-title queries (BRO-6771).
      let results = await serpQuery(`site:${venueEntry.domain} "${show.title}"`);
      if (!(results || []).some(r => r.url && r.url.includes(venueEntry.domain))) results = await serpQuery(`site:${venueEntry.domain} ${show.title}`);
      const hit = (results || []).map(r => r.url).find(u => u && u.includes(venueEntry.domain));
      return hit && !sources.some(x => x.url === hit) ? hit : null;
    } catch (e) {
      console.log(`   ⚠ venue SERP failed: ${e.message.slice(0, 60)}`);
      return null;
    }
  } });
  // BRO-7878: city listing site (theatreWashington) after the venue's own page, before the roundup photo.
  const listing = require('./lib/regional-image-venues').listingSource(show);
  if (listing) for (const url of listing.pageUrls(show)) sources.push({ url, label: 'listing page', extract: listing.extractImage });
  const roundupArchive = path.join(__dirname, '..', 'data', 'aggregator-archive', 'bww-roundups', `${show.id}.html`);
  if (fs.existsSync(roundupArchive)) sources.push({ archivePath: roundupArchive, label: 'BWW roundup archive' });

  for (const src of sources) {
    if (src.find) { src.url = await src.find(); if (!src.url) continue; }
    try {
      const html = src.archivePath
        ? fs.readFileSync(src.archivePath, 'utf8')
        : await fetchPageWithFallback(src.url);
      const ogImage = src.extract ? src.extract(html, src.url, show) : extractOgImage(html, src.url);
      if (src.namesShow && !src.namesShow(html)) { console.log(`   ⚠ ${src.label} is not about this run of "${show.title}"`); continue; }
      if (!src.namesShow && venueEntry && venueEntry.namesShowOnly && !src.archivePath && !require('./lib/regional-image-venues').ogTitleNamesShow(html, show)) { console.log(`   ⚠ ${src.label} is not titled "${show.title}"`); continue; }
      if (!ogImage) { console.log(`   ⚠ no og:image on ${src.label}`); continue; }
      console.log(`   Regional source (${src.label}): ${ogImage.slice(0, 90)}`);
      if (venueEntry && venueEntry.genericImage && venueEntry.genericImage.test(ogImage)) { console.log(`   ⚠ ${src.label} og:image is the venue's generic photo`); continue; }
      if (isRejectedImage({ poster: ogImage }, show)) { console.log('   ✗ og:image is in this show\'s rejectedImageUrls'); continue; }
      const buffer = await downloadImageDirect(ogImage);
      const meta = await sharpLib(buffer).metadata();
      if (!meta.width || meta.width < 400) { console.log(`   ⚠ source image too small (${meta.width}px)`); continue; }

      // Same Gemini verification gate every other non-trusted source passes —
      // a venue SERP can land on a season-announcement page whose og:image is
      // another show's art or the venue logo. (ship-check P1)
      if (src.confirm && !verifyCtx) { console.log(`   ⚠ ${src.label}: needs image verification, skipped`); continue; }
      if (verifyCtx) {
        try {
          const { verifyImage: verifyRegionalImage } = require('./lib/verify-image');
          const v = await verifyRegionalImage(buffer, show.title, {
            year: show.openingDate ? String(new Date(show.openingDate).getFullYear()) : undefined,
            market: resolveMarketSlug(show.category, show.market),
            venue: show.venue,
          });
          if ((v && v.match === false) || (src.confirm && !regionalVenues.artConfirmed(v))) {
            console.log(`   ✗ verification rejected ${src.label} image: ${((v && v.description) || 'no verdict').slice(0, 80)}`);
            continue;
          }
        } catch (e) {
          if (src.confirm) { console.log(`   ⚠ verification errored (${e.message.slice(0, 50)}), ${src.label} image not used`); continue; }
          console.log(`   ⚠ verification errored (${e.message.slice(0, 50)}) — accepting unverified`);
        }
      }

      // Honor --dry-run exactly like the other local-write paths. (ship-check P1)
      const outputBase = dryRunMode ? DRY_RUN_DIR : IMAGES_DIR;
      const dir = path.join(outputBase, show.id);
      // BRO-7390: refuses (writes nothing) when the art is an unrelated show's bytes (a shared venue banner).
      const sharedWhy = await writeRegionalFormats(sharpLib, buffer, dir, undefined, undefined, { showId: show.id, candidate: show });
      if (sharedWhy) { console.log(`   ✗ ${src.label}: ${sharedWhy}`); continue; }
      console.log(`   ✓ regional images written (poster/thumbnail/hero) from ${src.label}${dryRunMode ? ' [dry-run dir]' : ''}`);
      const _fileSources = {};
      for (const format of ['poster', 'thumbnail', 'hero']) _fileSources[format] = { path: localPaths[format], source: ogImage };
      return { ...localPaths, _source: `regional-venue:${src.label}`, _fileSources };
    } catch (e) {
      console.log(`   ⚠ ${src.label} failed: ${e.message.slice(0, 80)}`);
    }
  }
  return null;
}

// Search Google for TodayTix pages (works for closed shows). `market` picks
// the city keyword — "london" vs "broadway nyc" — so a West End title does
// not resolve to its Broadway run's page (scripts/lib/todaytix-market.js).
async function searchGoogleForTodayTix(market, showTitle) {
  const query = todaytixSerpQuery(market, showTitle);
  const results = await serpQuery(query);
  // Return in original format (callers expect {organic_results}). `answered`
  // is false when serpQuery returned null (every provider failed), so the
  // BRO-4243 backoff does not count a provider outage as a miss.
  return { answered: results != null, organic_results: (results || []).map(r => ({ url: r.url, title: r.title })) };
}

// Search Google for IBDB production pages
async function searchGoogleForIBDB(showTitle, openingYear) {
  const yearStr = openingYear ? ` ${openingYear}` : '';
  const query = `site:ibdb.com/broadway-production "${showTitle}"${yearStr}`;
  const results = await serpQuery(query);
  // null = every SERP provider failed (an outage, not a miss; BRO-4243).
  if (!results) return null;
  return results.map(r => r.url).filter(url => url && url.includes('/broadway-production/'));
}

// Extract broadway.org CDN image URLs from IBDB page HTML
// IBDB embeds broadway.org images for show posters and production photos
function extractBroadwayOrgImages(html, showTitle) {
  // Match broadway.org asset URLs (both direct and CDN domains)
  const imgPattern = /(?:https?:\/\/(?:www\.)?broadway\.org\/assets\/shows(?:-media)?\/[^"'<>\s?]+|https?:\/\/cdn\.craft\.cloud\/[^"'<>\s?]+\/assets\/shows(?:-media)?\/[^"'<>\s?]+)/gi;
  const allUrls = html.match(imgPattern) || [];

  if (allUrls.length === 0) return null;

  // Deduplicate by base filename
  const seen = new Set();
  const uniqueUrls = [];
  for (const url of allUrls) {
    const base = url.split('?')[0];
    if (!seen.has(base)) {
      seen.add(base);
      uniqueUrls.push(base);
    }
  }

  // Separate poster images (assets/shows/) from media (assets/shows-media/)
  const posterUrls = uniqueUrls.filter(u => /\/assets\/shows\/[^/]+$/.test(u) && !/\/shows-media\//.test(u));
  const mediaUrls = uniqueUrls.filter(u => /\/assets\/shows-media\//.test(u));

  // Try to identify show-specific images via alt text
  // IBDB uses alt="Show Title - Show Title Year" on show images
  // Extract img tags with broadway.org src and matching alt text
  const normalTitle = showTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
  let bestPoster = null;

  // Look for img tags with alt text matching the show
  const imgTagPattern = /<img[^>]*alt="([^"]*)"[^>]*src="([^"]*broadway\.org[^"]*|[^"]*cdn\.craft\.cloud[^"]*)"[^>]*/gi;
  const imgTagPattern2 = /<img[^>]*src="([^"]*broadway\.org[^"]*|[^"]*cdn\.craft\.cloud[^"]*)"[^>]*alt="([^"]*)"[^>]*/gi;

  for (const pattern of [imgTagPattern, imgTagPattern2]) {
    let match;
    while ((match = pattern.exec(html)) !== null) {
      const alt = pattern === imgTagPattern ? match[1] : match[2];
      const src = pattern === imgTagPattern ? match[2] : match[1];
      const normalAlt = alt.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (isSafeSubstringMatch(normalAlt, normalTitle) && /\/assets\/shows\//.test(src) && !/\/shows-media\//.test(src)) {
        bestPoster = src.split('?')[0];
        break;
      }
    }
    if (bestPoster) break;
  }

  // Also check background-image styles for show poster
  if (!bestPoster) {
    const bgPattern = /background-image:\s*url\(['"]?((?:https?:\/\/(?:www\.)?broadway\.org|https?:\/\/cdn\.craft\.cloud)[^'")\s]+\/assets\/shows\/[^'")\s?]+)/gi;
    let match;
    while ((match = bgPattern.exec(html)) !== null) {
      bestPoster = match[1].split('?')[0];
      break;
    }
  }

  // Do NOT fall back to first poster URL — it could be from a sidebar show.
  // Only use images we're confident belong to the target show.
  if (!bestPoster && mediaUrls.length === 0) return null;

  // If we only have media URLs but no poster, verify media belongs to show
  // by checking if the media filename contains a show-related slug
  if (!bestPoster && mediaUrls.length > 0) {
    const titleSlug = showTitle.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const hasRelevantMedia = mediaUrls.some(u => {
      const filename = u.split('/').pop().toLowerCase().replace(/[^a-z0-9]+/g, '');
      return filename.includes(titleSlug) || titleSlug.includes(filename.replace(/\d+$/, ''));
    });
    if (!hasRelevantMedia) return null;
  }

  // Build result with CDN transforms
  const result = {
    thumbnail: bestPoster ? bestPoster + BROADWAY_ORG_TRANSFORMS.square : null,
    poster: bestPoster ? bestPoster + BROADWAY_ORG_TRANSFORMS.portrait : null,
    hero: (mediaUrls[0] || bestPoster) ? (mediaUrls[0] || bestPoster) + BROADWAY_ORG_TRANSFORMS.landscape : null,
  };

  // Only return if we got at least a thumbnail or poster
  if (!result.thumbnail && !result.poster) return null;
  return result;
}

// ---- Mezzanine (theaterdiary.com) image source ----
// Reads from local cache (data/mezzanine-image-cache.json) first.
// Falls back to Parse API if cache is missing/stale (>7 days).
// Also merges poster URLs from diary-shows.json (off-Broadway/regional imports).

const MEZZ_CACHE_PATH = path.join(__dirname, '../data/mezzanine-image-cache.json');
const MEZZ_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

let mezzanineCache = null; // Lazy-loaded: { byNormTitle: Map }


async function loadMezzanineProductions() {
  if (mezzanineCache) return mezzanineCache;

  // Step 1: Try local cache file
  let records = [];
  let cacheAge = Infinity;
  try {
    const raw = JSON.parse(fs.readFileSync(MEZZ_CACHE_PATH, 'utf8'));
    records = raw.records || [];
    cacheAge = Date.now() - new Date(raw.lastUpdated || 0).getTime();
  } catch { /* no cache yet */ }

  // Step 2: If cache is stale or missing, refresh from API
  if (records.length === 0 || cacheAge > MEZZ_CACHE_MAX_AGE_MS) {
    const APP_ID = process.env.MEZZANINE_APP_ID;
    const SESSION_TOKEN = process.env.MEZZANINE_SESSION_TOKEN;

    if (APP_ID && SESSION_TOKEN) {
      console.log('   Refreshing Mezzanine image cache from API...');
      const apiRecords = [];
      let skip = 0;
      const batchSize = 1000;

      try {
        while (true) {
          const body = JSON.stringify({
            limit: batchSize, skip,
            where: { art: { '$exists': true } },
            include: 'show,theater',
            keys: 'art,show.name,theater.name,theater.isBroadway,openedAt,firstPreview,ratingsCount',
            _method: 'GET'
          });

          const data = await new Promise((resolve, reject) => {
            const req = https.request({
              hostname: 'api.theaterdiary.com',
              path: '/parse/classes/Production',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'X-Parse-Application-Id': APP_ID,
                'X-Parse-Session-Token': SESSION_TOKEN,
                'Content-Length': Buffer.byteLength(body)
              }
            }, res => {
              let d = '';
              res.on('data', c => d += c);
              res.on('error', reject);
              res.on('end', () => {
                try { resolve(JSON.parse(d)); }
                catch (e) { reject(new Error('Mezzanine parse error')); }
              });
            });
            req.setTimeout(60000, () => req.destroy(new Error('request timed out after 60s idle')));
            req.on('error', reject);
            req.write(body);
            req.end();
          });

          if (!data.results || data.results.length === 0) break;
          for (const p of data.results) {
            if (!p.show?.name || !p.art?.url) continue;
            apiRecords.push({
              name: p.show.name,
              artUrl: p.art.url,
              theater: p.theater?.name || null,
              isBroadway: p.theater?.isBroadway === true,
              openedAt: p.openedAt || p.firstPreview || null,
              ratingsCount: p.ratingsCount || 0,
            });
          }
          skip += data.results.length;
          if (data.results.length < batchSize) break;
        }

        if (apiRecords.length > 0) {
          records = apiRecords;
          fs.writeFileSync(MEZZ_CACHE_PATH, JSON.stringify({
            lastUpdated: new Date().toISOString(),
            recordCount: records.length,
            records,
          }, null, 2));
          console.log(`   Cached ${records.length} Mezzanine productions with art`);
        }
      } catch (err) {
        console.log(`   ⚠ Mezzanine API error: ${err.message} — using ${records.length > 0 ? 'stale cache' : 'diary-shows fallback'}`);
      }
    } else if (records.length === 0) {
      console.log('   Mezzanine credentials not set, no cache available');
    }
  } else {
    console.log(`   Mezzanine cache: ${records.length} productions (${Math.round(cacheAge / 3600000)}h old)`);
  }

  // Step 3: Merge diary-shows.json poster URLs (off-Broadway/regional shows not in API)
  try {
    const diary = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/diary-shows.json'), 'utf8'));
    const existingNorms = new Set(records.map(r => normalizeMezzTitle(r.name)));
    let added = 0;
    for (const s of (diary.shows || [])) {
      if (!s.posterUrl || !s.title) continue;
      if (existingNorms.has(normalizeMezzTitle(s.title))) continue;
      records.push({
        name: s.title,
        artUrl: s.posterUrl,
        theater: s.venue || null,
        isBroadway: false,
        openedAt: s.openingDate || null,
        ratingsCount: s.audienceRatingsCount || 0,
      });
      added++;
    }
    if (added > 0) console.log(`   Merged ${added} additional poster URLs from diary-shows.json`);
  } catch { /* diary-shows not available */ }

  const byNormTitle = buildMezzIndex(records);
  mezzanineCache = { byNormTitle };
  return mezzanineCache;
}

let mezzVenueCity = null;

async function fetchFromMezzanine(show) {
  const { byNormTitle } = await loadMezzanineProductions();
  if (byNormTitle.size === 0) return null;

  const normTitle = normalizeMezzTitle(show.title);
  const candidates = byNormTitle.get(normTitle);
  if (!candidates || candidates.length === 0) return null;

  // Venue first, then market, then nearest full date (scripts/lib/image-source-match.js).
  // A year-only comparison with a Broadway tie-break gave the 2025 Old Vic
  // Oedipus the Studio 54 poster (BRO-4851).
  if (!mezzVenueCity) mezzVenueCity = buildVenueCityIndex(allShowsData ? allShowsData.shows : []);
  const { candidate: best, reason } = pickMezzanineCandidate(show, candidates, mezzVenueCity);
  if (!best) {
    console.log(`   ✗ Mezzanine: ${candidates.length} candidate(s), none for this production — ${reason}`);
    return null;
  }

  const theater = best.theater || 'unknown venue';
  console.log(`   ✓ Mezzanine: found poster art (${theater}, ${reason})`);

  return {
    thumbnail: best.artUrl,
    poster: best.artUrl,
    hero: null,
  };
}

// ---- Theatr (theatr-app.com) image source — READ-ONLY CACHE ----
// This script does NOT call the Theatr API. The cache file
// data/theatr-image-cache.json is populated by scripts/scrape-theatr-audience.js
// (run weekly by update-theatr.yml). Centralizing Theatr auth to one script
// prevents the refresh-token race where two different workflows both rotated
// the token and one of them lost the rotated value, burning the whole chain.

const THEATR_CACHE_PATH = path.join(__dirname, '../data/theatr-image-cache.json');
const THEATR_CACHE_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000; // 8 days — matches weekly cron cadence

let theatrCache = null;

async function loadTheatrShows() {
  if (theatrCache) return theatrCache;

  // READ-ONLY: this script no longer calls Theatr API. The cache file is
  // populated exclusively by scripts/scrape-theatr-audience.js (run weekly
  // by update-theatr.yml). Centralizing Theatr auth to one script prevents
  // the refresh-token race where fetch-images and update-theatr both rotated
  // the token and one of them lost the rotated value.
  //
  // If the cache is stale it is still used — the alternative (no Theatr
  // images) is strictly worse than a slightly old image URL.
  let records = [];
  let cacheAge = Infinity;
  try {
    const raw = JSON.parse(fs.readFileSync(THEATR_CACHE_PATH, 'utf8'));
    records = raw.records || [];
    cacheAge = Date.now() - new Date(raw.lastUpdated || 0).getTime();
  } catch { /* no cache */ }

  if (records.length === 0) {
    console.log('   ✗ Theatr: no cache file (run update-theatr.yml to populate)');
    theatrCache = { byNormTitle: new Map() };
    return theatrCache;
  }

  if (cacheAge > THEATR_CACHE_MAX_AGE_MS) {
    console.log(`   Theatr cache: ${records.length} shows (${Math.round(cacheAge / 3600000)}h old — stale but usable)`);
  } else {
    console.log(`   Theatr cache: ${records.length} shows (${Math.round(cacheAge / 3600000)}h old)`);
  }

  const byNormTitle = new Map();
  for (const r of records) {
    if (!r.name) continue;
    const norm = normalizeMezzTitle(r.name);
    if (!byNormTitle.has(norm)) byNormTitle.set(norm, []);
    byNormTitle.get(norm).push(r);
  }

  theatrCache = { byNormTitle };
  return theatrCache;
}

async function fetchFromTheatr(show) {
  const { byNormTitle } = await loadTheatrShows();
  if (byNormTitle.size === 0) return null;

  const normTitle = normalizeMezzTitle(show.title);
  const candidates = byNormTitle.get(normTitle);
  if (!candidates || candidates.length === 0) return null;

  const atVenue = candidates.find(c => c.venue && venuesMatch(c.venue.name, show.venue));
  const best = atVenue || candidates.find(c => c.eventCategory === 'Broadway') || candidates[0];
  // Theatr lists current New York productions only: a London row, or a closed
  // row with another same-title production, would get some other run's art.
  if (!theatrEligible(show, best, allShowsData && allShowsData.shows)) {
    console.log('   ✗ Theatr: title match is not this production (NYC-only source / other same-title production) — skipping');
    return null;
  }
  const hasImages = best.imageUrl || best.posterUrl || best.heroUrl;
  if (!hasImages) return null;

  console.log(`   ✓ Theatr: found images (${[
    best.imageUrl && 'square',
    best.posterUrl && 'poster',
    best.heroUrl && 'hero',
  ].filter(Boolean).join(' + ')})`);

  return {
    thumbnail: best.imageUrl || null,
    poster: best.posterUrl || null,
    hero: best.heroUrl || null,
  };
}

let ibdbImageCache = null;

// Fetch show images from IBDB page (which embeds broadway.org CDN images)
async function fetchFromIBDB(show) {
  if (!ibdbEligible(show)) {
    console.log('   ✗ IBDB: Broadway-only source, skipped for a London show');
    return null;
  }
  if (!ibdbImageCache) {
    ibdbImageCache = loadIbdbImageCache();
  }

  // Check cache first — if we have a cached base URL, construct sized images directly
  const cached = ibdbImageCache.shows[show.id];
  if (cached && cached.posterBaseUrl) {
    console.log(`   Using cached IBDB/Broadway.org image: ${cached.posterBaseUrl.split('/').pop()}`);
    return {
      thumbnail: cached.posterBaseUrl + BROADWAY_ORG_TRANSFORMS.square,
      poster: cached.posterBaseUrl + BROADWAY_ORG_TRANSFORMS.portrait,
      hero: (cached.mediaBaseUrl || cached.posterBaseUrl) + BROADWAY_ORG_TRANSFORMS.landscape,
    };
  }
  if (cached && cached.notFound) {
    return null; // Previously confirmed no images on IBDB
  }

  console.log(`   Trying IBDB/Broadway.org...`);

  // Step 1: Find IBDB production URL via Google SERP
  let ibdbUrl = null;
  const openingYear = show.openingDate ? show.openingDate.substring(0, 4) : null;

  const ibdbSerpGate = discoverySerpGate(IBDB_SERP_TIER, show, 'IBDB Google SERP');
  if (ibdbSerpGate.skip) return null;
  try {
    const results = await searchGoogleForIBDB(show.title, openingYear);
    if (results && results.length > 0) {
      // If we have an opening year, prefer URL containing that year
      ibdbUrl = results.find(u => openingYear && u.includes(openingYear)) || results[0];
    }
    // A hit is recorded only once the IBDB page loads (below): a page fetch
    // failure must not clear the backoff.
    if (results && !ibdbUrl) noteSearchAttempt(ibdbSerpGate.key, false);
  } catch (err) {
    console.log(`   ⚠ IBDB SERP search failed: ${err.message}`);
  }

  // No fallback URL construction — IBDB bare slugs without numeric production IDs
  // redirect to homepage. Skip IBDB image search if no real URL is available.
  if (!ibdbUrl) {
    console.log(`   No IBDB URL available for "${show.title}" — skipping IBDB image search`);
    return null;
  }

  await sleep(1500);

  // Step 2: Scrape IBDB page (needs premium proxy)
  try {
    const html = await fetchPageWithFallback(ibdbUrl, { premiumProxy: true });
    // Page loaded: every branch below caches an outcome in ibdbImageCache, so
    // this show never reaches the IBDB SERP again; clear its backoff entry.
    noteSearchAttempt(ibdbSerpGate.key, true);

    // Check for redirect to homepage (production not found)
    if (html.includes('Opening Nights in History') && !html.includes('Opening Date')) {
      console.log(`   ✗ IBDB page not found (redirected to homepage)`);
      ibdbImageCache.shows[show.id] = { notFound: true, lastChecked: new Date().toISOString() };
      return null;
    }

    // Step 3: Extract broadway.org images
    const images = extractBroadwayOrgImages(html, show.title);
    if (images) {
      console.log(`   ✓ Found images via IBDB/Broadway.org`);
      // Cache the base URLs for future runs
      const posterBase = images.thumbnail ? images.thumbnail.split('?')[0] : null;
      const mediaBase = images.hero ? images.hero.split('?')[0] : null;
      ibdbImageCache.shows[show.id] = {
        ibdbUrl,
        posterBaseUrl: posterBase,
        mediaBaseUrl: mediaBase !== posterBase ? mediaBase : null,
        lastChecked: new Date().toISOString()
      };
      return images;
    }

    console.log(`   ✗ No broadway.org images found on IBDB page`);
    ibdbImageCache.shows[show.id] = { notFound: true, ibdbUrl, lastChecked: new Date().toISOString() };
  } catch (err) {
    console.log(`   ✗ IBDB page fetch failed: ${err.message}`);
  }

  return null;
}

// Fetch show poster from ShowScore (show-score.com)
// ShowScore hosts poster images on CloudFront. We scrape the OG image or poster from the page.
async function fetchFromShowScore(show) {
  // Same resolver the gap audit uses (lib/show-score-discover.js): curated
  // entries first (incl. London pages under /uk/london/), constructed urls for
  // NYC categories only, and never a constructed url another show already owns
  // (a same-title revival's page). The old inline slug sent off-west-end and
  // regional shows to the NYC production's page, and west-end to a
  // non-existent /london-shows/ path.
  const { showScoreUrlForShow, loadShowScoreUrlMap, showScorePosterFromHtml } = require('./lib/show-score-discover');
  const ssMap = loadShowScoreUrlMap(path.join(__dirname, '..'));
  const ssUrl = showScoreUrlForShow(show, ssMap);
  if (!ssUrl) return null;
  // One page per title, showing its newest production (BRO-4996).
  if (!showScoreArtEligible(show, ssUrl, allShowsData ? allShowsData.shows : [], (s) => showScoreUrlForShow(s, ssMap))) {
    console.log(`   ✗ ShowScore: ${ssUrl} is a newer same-title production's page — skipping`);
    return null;
  }
  console.log(`   Trying ShowScore: ${ssUrl}`);

  try {
    const html = await fetchPageWithFallback(ssUrl);

    // The page's own poster, never a promoted show's (BRO-4996). The old
    // og:image fallback took fb-posts share cards and other shows' art.
    const own = showScorePosterFromHtml(html);
    if (own) {
      console.log(`   ✓ Found poster via ShowScore`);
      return { thumbnail: own.thumbnail, poster: own.poster, hero: null };
    }

    console.log(`   ✗ No poster image found on ShowScore page`);
  } catch (err) {
    console.log(`   ✗ ShowScore fetch failed: ${err.message}`);
  }
  return null;
}

// Detect shows with bad images (identical poster/thumbnail/hero from Playbill)
function hasBadImages(showId) {
  const showDir = path.join(IMAGES_DIR, showId);
  if (!fs.existsSync(showDir)) return false;

  const sizes = {};
  for (const format of ['poster', 'thumbnail', 'hero']) {
    // Check both .jpg and .webp
    const jpgPath = path.join(showDir, `${format}.jpg`);
    const webpPath = path.join(showDir, `${format}.webp`);
    const filePath = fs.existsSync(jpgPath) ? jpgPath : fs.existsSync(webpPath) ? webpPath : null;
    if (filePath) {
      sizes[format] = fs.statSync(filePath).size;
    }
  }

  // Bad if poster and thumbnail exist and are the same size (identical Playbill image)
  if (sizes.poster && sizes.thumbnail && sizes.poster === sizes.thumbnail) {
    return true;
  }

  return false;
}

// Guard against substring false positives (e.g., "Rocky" matching "The Rocky Horror Show")
// Requires the shorter string to be at least 60% of the longer string's length
function isSafeSubstringMatch(a, b) {
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length > b.length ? a : b;
  if (!longer.includes(shorter)) return false;
  return shorter.length / longer.length >= 0.6;
}

// Normalize a show title for fuzzy matching against TodayTix API
function normalizeTitle(title) {
  return title
    .toLowerCase()
    .replace(/[''\u2018\u2019""\u201C\u201D:!?,.\-\u2013\u2014()&]/g, '')
    .replace(/\bon broadway\b/g, '')
    .replace(/\bthe musical\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Fetch a page of shows from TodayTix REST API (no auth required)
// location=1 for NYC, location=2 for London
function fetchTodayTixApiPage(offset = 0, limit = 100, location = 1) {
  return new Promise((resolve, reject) => {
    const url = `https://api.todaytix.com/api/v2/shows?location=${location}&limit=${limit}&offset=${offset}`;

    const req = https.get(url, { timeout: 15000 }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`TodayTix API HTTP ${response.statusCode}`));
        return;
      }

      let data = '';
      response.on('data', chunk => data += chunk);
      response.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error('Failed to parse TodayTix API response'));
        }
      });
      response.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

// Fetch all active shows from TodayTix API (NYC + London) and build a lookup map
// Returns { normalizedTitle: { id, displayName, square, poster, hero, ... } }
async function fetchAllTodayTixShows() {
  console.log('\nFetching active shows from TodayTix API...');
  const allShows = [];

  // Fetch both NYC (location=1) and London (location=2)
  for (const loc of [1, 2]) {
    const market = loc === 1 ? 'NYC' : 'London';
    let offset = 0;
    const limit = 100;

    while (true) {
      const response = await fetchTodayTixApiPage(offset, limit, loc);
      if (!response.data || response.data.length === 0) break;

      const marketSlug = loc === 1 ? 'nyc' : 'london';
      for (const s of response.data) allShows.push({ ...s, _market: marketSlug });
      const total = response.pagination?.total || '?';
      console.log(`   Fetched ${allShows.length} shows (${market}: ${offset + response.data.length}/${total})...`);

      if (offset + response.data.length >= (response.pagination?.total || 0)) break;

      offset += limit;
      await sleep(500);
    }
  }

  console.log(`   Found ${allShows.length} active shows from API (NYC + London)\n`);

  // Extract URL from API image field (each field is an object: { file: { url: "//..." }, title })
  // and fix protocol-relative URLs (API returns //images.ctfassets.net/...)
  const extractUrl = (field) => {
    if (!field) return null;
    const url = field?.file?.url;
    if (!url || typeof url !== 'string') return null;
    if (url.startsWith('//')) return 'https:' + url;
    return url;
  };

  const lookup = {};
  const byId = {}; // TodayTix ID → image data (avoids title collisions between NYC/London)
  // Per-market title lookups (BRO-4401): the combined map is last-write-wins,
  // so a title running in both cities (Hamilton, Hadestown, Wicked…) always
  // resolved to the London entry whatever the show's own market.
  const byMarket = { nyc: {}, london: {} };
  for (const show of allShows) {
    const name = show.displayName || show.name;
    if (!name) continue;

    const images = show.images?.productMedia || {};
    const market = show._market || 'nyc';
    const entry = {
      id: show.id,
      displayName: name,
      market,
      square: extractUrl(images.posterImageSquare),
      poster: extractUrl(images.posterImage),
      hero: extractUrl(images.appHeroImage),
      imageForAds: extractUrl(images.imageForAds),
      headerImage: extractUrl(images.headerImage),
    };
    const key = normalizeTitle(name);
    lookup[key] = entry;
    byId[show.id] = entry;
    byMarket[market][key] = entry;
  }

  lookup._byId = byId;
  lookup._byMarket = byMarket;
  return lookup;
}

// BRO-8657: a TodayTix listing's theater name from its detail page, or null (not in the catalogue list response).
async function fetchTodayTixTheater(id) {
  try {
    const r = await fetch(`https://api.todaytix.com/api/v2/shows/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const d = (await r.json()).data || {};
    const t = d.theater && typeof d.theater === 'object' ? d.theater.name : d.theater;
    return typeof t === 'string' && t.trim() ? t.trim() : null;
  } catch { return null; }
}

// Match our show title against the TodayTix API lookup map
// `market` ('nyc' | 'london', from todaytixMarket(show)) restricts title
// matching to that city's active shows (BRO-4401); without it the combined
// map's last-write-wins order handed a Broadway show its London twin's id.
function matchTodayTixShowUnfiltered(showTitle, apiLookup, todaytixId, market, show) {
  // BRO-5080: the catalogue only holds productions on sale now; a long-closed
  // row's title match is another production's art.
  if (show && !todaytixApiArtEligible(show)) return null;
  if (!apiLookup || Object.keys(apiLookup).length === 0) return null;

  // 0. Direct ID match (most reliable — handles cross-market title collisions like "Hamilton")
  if (todaytixId && apiLookup._byId && apiLookup._byId[todaytixId] && !isRejectedTodayTixId(show, todaytixId)) {
    return apiLookup._byId[todaytixId];
  }

  const pool = (market && apiLookup._byMarket && apiLookup._byMarket[market]) || apiLookup;
  const poolEntries = Object.entries(pool).filter(([k]) => !k.startsWith('_'));
  const normalized = normalizeTitle(showTitle);

  // 1. Exact normalized match
  if (pool[normalized] && !isRejectedTodayTixId(show, pool[normalized].id)) {
    return pool[normalized];
  }

  // 2. Substring containment (with length-ratio guard to prevent false positives)
  for (const [apiNorm, data] of poolEntries) {
    if (isSafeSubstringMatch(apiNorm, normalized) && !isRejectedTodayTixId(show, data.id)) {
      return data;
    }
  }

  // 3. Strip year suffix from our title and retry (e.g., "hells kitchen 2024" → "hells kitchen")
  const withoutYear = normalized.replace(/\s*\d{4}$/, '').trim();
  if (withoutYear !== normalized && withoutYear.length > 2) {
    if (pool[withoutYear] && !isRejectedTodayTixId(show, pool[withoutYear].id)) {
      return pool[withoutYear];
    }
    for (const [apiNorm, data] of poolEntries) {
      if (isSafeSubstringMatch(apiNorm, withoutYear) && !isRejectedTodayTixId(show, data.id)) {
        return data;
      }
    }
  }

  return null;
}

// BRO-8666: a listing the row's todaytixRejectedIds names is never a match, whichever step found it.
function matchTodayTixShow(showTitle, apiLookup, todaytixId, market, show) {
  return dropRejectedTodayTixMatch(matchTodayTixShowUnfiltered(showTitle, apiLookup, todaytixId, market, show), show);
}

// Load or create TodayTix ID cache
function loadTodayTixIds() {
  try {
    return JSON.parse(fs.readFileSync(TODAYTIX_IDS_PATH, 'utf8'));
  } catch {
    return { shows: {}, lastUpdated: null };
  }
}

function saveTodayTixIds(data) {
  // BRO-9538: one TodayTix id is one production; never persist an id shared by different titles.
  try {
    const showsFile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const removed = require('./lib/todaytix-id-guard').pruneTitleConflicts(data.shows || {}, Array.isArray(showsFile) ? showsFile : showsFile.shows);
    if (removed.length) console.log(`   todaytix-ids: dropped ${removed.length} title-conflicting mapping(s): ${removed.join(', ')}`);
  } catch (e) { console.log(`   todaytix-ids guard skipped: ${e.message}`); }
  data.lastUpdated = new Date().toISOString();
  fs.writeFileSync(TODAYTIX_IDS_PATH, JSON.stringify(data, null, 2) + '\n');
}

// Search TodayTix for a show and extract its ID.
// Market-aware (BRO-4326 / BRO-4401): a West End / Off-West End show searches
// and matches /london/ pages, everything else /nyc/. Before this every London
// show searched New York, rejected its own /london/ SERP hits and fell
// through to IBDB / Google Images false positives — see scripts/lib/todaytix-market.js.
async function discoverTodayTixId(show) {
  const showTitle = show.title;
  const market = todaytixMarket(show);
  console.log(`   Searching TodayTix (${market}) for "${showTitle}"...`);

  // Forward overlap only ("how many title words appear in the slug"), the
  // original rule. A two-way check was tried on 2026-09-30 to stop a one-word
  // title matching a longer slug (run 36655690883: 37071-player-kings for
  // "Player") and withdrawn: reviewer's scan of the 564 cached real slugs
  // found 188 would fail it (every "<title>-on-broadway" / "-the-musical"
  // slug, which normalizeTitle strips from the title side only) while
  // player-kings itself still passed at exactly 0.5. Wrong-show hits are
  // caught downstream by Gemini verification; the cache poison they leave in
  // todaytix-ids.json is pre-existing and tracked in BRO-4401's outcome.
  const slugTitleOverlap = (slug) => {
    const slugWords = slug.replace(/-/g, ' ').toLowerCase().split(/\s+/).filter(w => w.length > 0);
    const titleWords = normalizeTitle(showTitle).split(/\s+/).filter(w => w.length > 0);
    return titleWords.length > 0 ? titleWords.filter(w => slugWords.includes(w)).length / titleWords.length : 0;
  };

  // Method 1: Direct TodayTix search (works for open shows)
  const searchUrl = todaytixSearchUrl(market, cleanSearchTitle(showTitle));

  try {
    const html = await fetchPageWithFallback(searchUrl);

    // Look for show links in format: /<market>/shows/{id}-{slug}
    const link = extractTodaytixShowLink(html, market);

    if (link) {
      const { id, slug } = link;

      // Verify slug matches show title (prevent false positives like "fun-home" → "fun-homes-oscar-williams")
      const overlap1 = slugTitleOverlap(slug);

      if (overlap1 >= 0.5) {
        console.log(`   ✓ Found TodayTix ID: ${id} (${slug})`);
        return { id, slug, market };
      } else {
        console.log(`   ✗ Skipping TodayTix result: slug "${slug}" doesn't match "${showTitle}" (${Math.round(overlap1 * 100)}% overlap)`);
      }
    }

    // No fallback to the first "showId" in the page: that is whichever show
    // the search ranked first, with no title check. It cached the Off-Broadway
    // Spelling Bee's id for Elling and & Juliet's for Romeo + Juliet, and both
    // rows took that show's art (BRO-4996).
  } catch (err) {
    console.log(`   ⚠ Direct TodayTix search failed: ${err.message}`);
  }

  // Method 2: Google SERP search (works for closed shows whose pages still exist)
  const ttSerpGate = discoverySerpGate(TODAYTIX_SERP_TIER, show, 'TodayTix Google SERP');
  if (ttSerpGate.skip) return null;
  console.log(`   Trying Google SERP search for TodayTix page...`);
  try {
    const serpData = await searchGoogleForTodayTix(market, showTitle);
    // serpQuery returns null when every provider failed: transient, not a miss.
    const serpAnswered = serpData?.answered === true;
    const results = serpData?.organic_results || serpData?.results || [];

    for (const result of results) {
      const url = result.url || result.link || '';
      // Match THIS market's show URLs only: a London show must not take the
      // Broadway run's page (different art), and vice versa.
      const match = extractTodaytixShowLink(url, market);
      if (match) {
        const { id, slug } = match;

        // Verify slug matches show title (prevent SERP false positives)
        const overlap2 = slugTitleOverlap(slug);

        if (overlap2 >= 0.5) {
          console.log(`   ✓ Found TodayTix ID via Google: ${id} (${slug})`);
          // Outcome recorded by the caller after its owner check (BRO-4243).
          const found = { id, slug, market };
          serpDiscoveredTodayTix.add(found);
          return found;
        } else {
          console.log(`   ✗ Skipping SERP result: slug "${slug}" doesn't match "${showTitle}" (${Math.round(overlap2 * 100)}% overlap)`);
        }
      }
    }

    console.log(`   ✗ No TodayTix ${market} page found in Google results`);
    if (serpAnswered) noteSearchAttempt(ttSerpGate.key, false);
  } catch (err) {
    console.log(`   ⚠ Google SERP search failed: ${err.message}`);
  }

  console.log(`   ✗ Could not find TodayTix ID`);
  return null;
}

// Detect if a thumbnail URL points to a native square asset vs a portrait poster crop
function isNativeSquareUrl(url) {
  if (!url) return false;
  const filename = url.split('/').pop().split('?')[0].toLowerCase();
  // Native square: filename has square dimensions or "square" keyword
  if (filename.match(/1080x1080|1024x1024|1000x1000|900x900|500x500/)) return true;
  if (filename.includes('square') || filename.includes('_sq') || filename.includes('-sq')) return true;
  if (filename.includes('1x1')) return true;
  // Portrait poster crop: filename has portrait dimensions
  if (filename.match(/480x720|600x900|400x600/)) return false;
  if (filename.includes('poster')) return false;
  // Check URL params - if it has fit=fill with square dimensions on a non-square source, it's a crop
  if (url.includes('fit=fill') && url.includes('h=1080') && filename.match(/480x720|poster/)) return false;
  // Unknown - assume it could be okay
  return true;
}

// Contentful URL transformation parameters - ONLY used as fallback
// Contentful's Image API allows requesting any size/crop on the fly
const CONTENTFUL_TRANSFORMS = {
  // Square thumbnail (1:1) - good for grid cards
  square: '?w=1080&h=1080&fit=fill&f=face&fm=webp&q=90',
  // Portrait poster (2:3) - standard theatrical poster ratio
  portrait: '?w=720&h=1080&fit=fill&f=face&fm=webp&q=90',
  // Landscape hero (roughly 2.4:1) - good for hero banners
  landscape: '?w=1920&h=800&fit=fill&f=center&fm=webp&q=90'
};

// Extract images from TodayTix page
// Priority: Find actual square AND portrait images first, only crop as last resort
function extractAllImageFormats(html) {
  // Extract all Contentful image URLs
  const imageMatches = html.match(/https:\/\/images\.ctfassets\.net\/[^"'<\s]+\.(jpg|jpeg|png)/gi);

  if (!imageMatches) return null;

  // Clean URLs (remove query params) and deduplicate
  const uniqueImages = [...new Set(imageMatches.map(url => url.split('?')[0]))];

  // Find specific format images
  let squareImage = null;    // Actual square image (best)
  let portraitImage = null;  // Actual portrait/poster image (best)
  let heroImage = null;      // Wide production photo for hero
  let fallbackImage = null;  // Any usable image as last resort

  for (const baseUrl of uniqueImages) {
    const filename = baseUrl.split('/').pop().toLowerCase();

    // Look for actual SQUARE images (TodayTix uses these for card grids)
    // Common patterns: 1080x1080, 1000x1000, 500x500, or "square" in name
    if (!squareImage && (
        filename.match(/1080x1080|1000x1000|500x500/) ||
        filename.includes('square') ||
        filename.includes('_sq') ||
        filename.includes('-sq')
    )) {
      squareImage = baseUrl;
    }

    // Look for actual PORTRAIT/POSTER images
    // Common patterns: 480x720, 600x900, "poster", "key_art"
    if (!portraitImage && (
        filename.includes('poster') ||
        filename.includes('key_art') ||
        filename.includes('keyart') ||
        filename.match(/480x720|600x900|400x600/)
    )) {
      portraitImage = baseUrl;
    }

    // Look for LANDSCAPE/HERO images (production photos)
    // These are typically wider aspect ratio photos
    if (!heroImage && (
        filename.includes('hero') ||
        filename.includes('banner') ||
        filename.includes('header') ||
        filename.includes('production') ||
        filename.includes('company') ||
        filename.includes('ensemble') ||
        filename.match(/1920x|1600x|1440x|landscape/)
    )) {
      heroImage = baseUrl;
    }

    // Track a fallback (any decent-sized image that's not a headshot)
    if (!fallbackImage && filename.length > 10 && !filename.match(/^[a-z]+\.(png|jpg)$/)) {
      fallbackImage = baseUrl;
    }
  }

  // Use fallbacks where needed
  if (!fallbackImage) fallbackImage = uniqueImages[0];
  if (!portraitImage) portraitImage = fallbackImage;
  if (!heroImage) heroImage = portraitImage;

  // For square: prefer actual square image, otherwise crop portrait as last resort
  let squareUrl, squareMethod;
  if (squareImage) {
    squareUrl = squareImage + '?fm=webp&q=90';
    squareMethod = 'native';
  } else {
    // Fallback: crop the portrait to square (not ideal but works)
    squareUrl = portraitImage + CONTENTFUL_TRANSFORMS.square;
    squareMethod = 'cropped';
  }

  // For portrait: use the portrait image with quality params
  const portraitUrl = portraitImage + '?fm=webp&q=90';

  // For landscape: use hero image, crop if needed for exact dimensions
  const landscapeUrl = heroImage + CONTENTFUL_TRANSFORMS.landscape;

  return {
    square: squareUrl,
    portrait: portraitUrl,
    landscape: landscapeUrl,
    // Keep metadata for debugging
    _sources: {
      square: squareImage ? 'native' : 'cropped from portrait',
      portrait: portraitImage,
      hero: heroImage
    }
  };
}

// Load or create Playbill URL cache.
//
// This script saves after EVERY resolved show, and it is cron-driven alongside
// discover-playbill-urls.js, so it was the more exposed of the two writers: a
// whole-file write per show meant a peer's entries were destroyed repeatedly
// within one run, not once at the end (BRO-2895). The store diffs against the
// snapshot taken at load and replays only this process's changes onto a fresh
// read, so a peer's work survives every one of those saves.
let playbillUrlSession = null;

function loadPlaybillUrls() {
  playbillUrlSession = store.openPlaybillUrls(PLAYBILL_URLS_PATH);
  return playbillUrlSession.data;
}

function savePlaybillUrls(data) {
  // The session owns the snapshot and its re-baselining between saves; the data
  // object handed back here IS session.data, so the argument is only kept for
  // the two existing call sites' shape.
  if (!playbillUrlSession) loadPlaybillUrls();
  const r = playbillUrlSession.save();
  store.logSaveResult(r);
  return r;
}

// Global cache for Playbill URLs (loaded at start)
let playbillUrlCache = null;

function slugify(str) {
  // Fold diacritics first: "Les Misérables" must slug to les-miserables, not
  // shred at the accent (tests/unit/sibling-matchers-diacritics.test.mjs).
  return require('./lib/title-match').foldDiacritics(str).toLowerCase()
    .replace(/['\u2018\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Extract og:image from HTML
function extractOgImage(html) {
  const patterns = [
    /<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i,
    /https:\/\/assets\.playbill\.com\/playbill-covers\/[^"'\s]+/i,
    /https:\/\/bsp-static\.playbill\.com\/[^"'\s]+\.(jpg|jpeg|png|webp)/i,
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) {
      return match[1] || match[0];
    }
  }
  return null;
}

// Generate potential Playbill URL patterns for a show
function generatePlaybillUrlPatterns(show) {
  const year = (show.openingDate || '').split('-')[0];
  const titleSlug = slugify(show.title);
  const venueSlug = show.venue ? slugify(show.venue) : '';

  const patterns = [];

  // Pattern 1: title-broadway-year (most common)
  if (year) {
    patterns.push(`${titleSlug}-broadway-${year}`);
  }

  // Pattern 2: title-broadway-venue-year
  if (venueSlug && year) {
    patterns.push(`${titleSlug}-broadway-${venueSlug}-${year}`);
  }

  // Pattern 3: title without "the" prefix
  if (titleSlug.startsWith('the-')) {
    const noThe = titleSlug.substring(4);
    if (year) {
      patterns.push(`${noThe}-broadway-${year}`);
      if (venueSlug) {
        patterns.push(`${noThe}-broadway-${venueSlug}-${year}`);
      }
    }
  }

  // Pattern 4: Just the slug
  patterns.push(titleSlug);

  return patterns;
}

// Fallback: try Playbill with multiple URL patterns
async function fetchFromPlaybill(show) {
  if (!playbillUrlCache) {
    playbillUrlCache = loadPlaybillUrls();
  }

  const cachedUrl = playbillUrlCache.shows[show.id];
  if (cachedUrl) {
    console.log(`   Trying cached Playbill URL: ${cachedUrl}`);
    try {
      const html = await fetchPageWithFallback(cachedUrl);
      const imageUrl = extractOgImage(html);
      if (imageUrl) {
        console.log(`   ✓ Found via cached Playbill: ${imageUrl.substring(0, 60)}...`);
        // Playbill OG images are always landscape (1200x630) — only suitable as hero
        return { hero: imageUrl, thumbnail: null, poster: null };
      }
    } catch (err) {
      console.log(`   ⚠ Cached URL failed: ${err.message}`);
    }
  }

  const patterns = generatePlaybillUrlPatterns(show);

  for (const pattern of patterns) {
    const playbillUrl = `https://playbill.com/production/${pattern}`;
    console.log(`   Trying Playbill: ${playbillUrl}`);

    try {
      const html = await fetchPageWithFallback(playbillUrl);
      const imageUrl = extractOgImage(html);

      if (imageUrl) {
        console.log(`   ✓ Found via Playbill: ${imageUrl.substring(0, 60)}...`);
        // Only cache the URL if it is in this show's market — see the guard at
        // the Google-search branch below for why this script is the one that
        // poisoned the cache.
        if (!isCrossMarketPlaybillUrl(playbillUrl, show)) {
          playbillUrlCache.shows[show.id] = playbillUrl;
          savePlaybillUrls(playbillUrlCache);
        }
        // Playbill OG images are always landscape (1200x630) — only suitable as hero
        return { hero: imageUrl, thumbnail: null, poster: null };
      }
    } catch (err) {
      continue;
    }

    await sleep(1000);
  }

  // Last resort: Google search. The literal quotes around the title must be
  // part of the encoded query — an unencoded `"` in the URL trips Bright
  // Data's `"url" must be a valid uri` 400 (task #688).
  const pbSerpGate = discoverySerpGate(PLAYBILL_SERP_TIER, show, 'Playbill Google search');
  if (pbSerpGate.skip) return null;
  console.log(`   Trying Google search for Playbill page...`);
  const searchQuery = `site:playbill.com/production "${show.title}" broadway`;
  const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}`;

  try {
    const searchHtml = await fetchPageWithFallback(searchUrl);
    const urlMatch = searchHtml.match(/https:\/\/playbill\.com\/production\/[a-z0-9-]+-broadway[a-z0-9-]*/i);

    if (urlMatch) {
      const discoveredUrl = urlMatch[0];
      console.log(`   Found via Google: ${discoveredUrl}`);

      await sleep(2000);
      const html = await fetchPageWithFallback(discoveredUrl);
      const imageUrl = extractOgImage(html);

      if (imageUrl) {
        console.log(`   ✓ Found image: ${imageUrl.substring(0, 60)}...`);
        // THIS is where the poison entered data/playbill-urls.json. The regex
        // above scrapes a Google RESULTS page for the first
        // playbill.com/production/...-broadway... URL anywhere in the HTML —
        // and it REQUIRES "-broadway", as does the search query — so for a
        // London show it can only ever produce a cross-market URL. If that page
        // happens to yield an OG image, the URL was written into the durable
        // cache as this show's Playbill page. Six live entries got there this
        // way ("Ish" at the Kiln -> circle-jerk-off-broadway-...,
        // "Amplify" at New Diorama -> paranormal-activity-broadway-...).
        //
        // The URL write is a SIDE EFFECT here — this script exists to fetch
        // images — so it poisoned a cache that validate-show-venue.js reads
        // before building any query, where a wrong entry is permanent. The
        // image is still fine to use; only the URL write is suppressed.
        if (!isCrossMarketPlaybillUrl(discoveredUrl, show)) {
          playbillUrlCache.shows[show.id] = discoveredUrl;
          savePlaybillUrls(playbillUrlCache);
          noteSearchAttempt(pbSerpGate.key, true);
        } else {
          console.log(`   ⚠ not caching cross-market Playbill URL for ${show.id}: ${discoveredUrl}`);
          // Not cached, so the next sweep would pay for the same search again.
          noteSearchAttempt(pbSerpGate.key, false);
        }
        // Playbill OG images are always landscape (1200x630) — only suitable as hero
        return { hero: imageUrl, thumbnail: null, poster: null };
      }
    }
    // A real results page with no usable Playbill page is a miss; a Google
    // CAPTCHA/consent interstitial is a provider failure and is not counted.
    if (!isGoogleBlockPage(searchHtml)) noteSearchAttempt(pbSerpGate.key, false);
  } catch (err) {
    console.log(`   ⚠ Google search failed: ${err.message}`);
  }

  console.log(`   ✗ No image found via Playbill`);
  return null;
}

// ============================================================
// Google Images search via ScrapingBee SERP API
// ============================================================

// Image magic number signatures for binary validation
const IMAGE_SIGNATURES = {
  jpeg: [0xFF, 0xD8, 0xFF],
  png:  [0x89, 0x50, 0x4E, 0x47],
  webp: [0x52, 0x49, 0x46, 0x46],  // "RIFF" (WebP starts with RIFF....WEBP)
};

function isImageBuffer(buffer) {
  if (buffer.length < 4) return false;
  for (const [, sig] of Object.entries(IMAGE_SIGNATURES)) {
    if (sig.every((byte, i) => buffer[i] === byte)) return true;
  }
  return false;
}

// ============================================================
// Image dimension detection from binary headers
// Supports JPEG (SOF0/SOF2), PNG (IHDR), WebP (VP8/VP8L/VP8X)
// Returns { width, height } or null on parse failure (fail-open)
// ============================================================


function isNativeSquareBuffer(buffer) {
  const dims = getImageDimensions(buffer);
  if (!dims) return false;
  const ratio = dims.width / dims.height;
  return ratio >= 0.85 && ratio <= 1.15;
}

// Reject wide-landscape buffers in the poster slot. The show page renders
// poster.webp inside aspect-[2/3] object-cover — landscape inputs become
// vertical slivers (evita-west-end-2025 commit a71c3defe4 class).
// Threshold matches scripts/check-image-aspect.js: h/w >= 1.0.
function isPortraitOrSquareBuffer(buffer) {
  const dims = getImageDimensions(buffer);
  if (!dims) return true; // can't tell — let downstream verification decide
  return (dims.height / dims.width) >= 1.0;
}

function extractDirectImageUrl(url) {
  // Google redirect URLs: google.com/imgres?imgurl=ACTUAL_URL&...
  if (url.includes('google.com/imgres')) {
    const match = url.match(/[?&]imgurl=([^&]+)/);
    if (match) return decodeURIComponent(match[1]);
  }
  return url;
}

// Routed through url-discovery.js's serpImagesQuery() (task #1005) so this
// call's spend lands in data/audit/scraper-spend-ledger.jsonl — was a raw
// store/google fetch that never called recordSbCall(). Keeps the throw-based
// contract searchGoogleImages() below expects (exhaustion → `.status` set on
// the thrown Error, checked to decide whether to fall back to Bright Data).
// Scrapingdog first, ScrapingBee fallback (BRO-3377); `skipProviders` drops SB
// once it has run out of credits this run.
async function searchGoogleImagesSB(query) {
  const result = await serpImagesQuery(query, { nbResults: 10, skipProviders: _sbImagesExhausted ? ['scrapingbee'] : [] });
  if (result === null) {
    throw new Error('no images SERP key set (SCRAPINGDOG_API_KEY / SCRAPINGBEE_API_KEY)');
  }
  // Throw on ANY failure (not just exhaustion) — a transient timeout/5xx must
  // still reach searchGoogleImages()'s catch below so it falls back to Bright
  // Data. Collapsing `failed` into `exhausted` here silently returned an
  // empty result as if the search genuinely had zero hits, defeating the BD
  // fallback (ship-check finding, task #1005 — reproduced live: a "socket
  // hang up" from the real endpoint took this exact silent path).
  if (result.failed) {
    const err = new Error(result.exhausted ? 'Google Images SERP exhausted' : 'Google Images SERP failed');
    if (result.exhausted) err.status = 401;
    throw err;
  }
  return result.results;
}

// Search Google Images via the shared fallback chain (fallback — returns
// direct URLs, not base64). Plain HTML page fetch, so fetchPage() handles it
// like any other page (Bright Data → ScrapingBee → Scrapingdog → Playwright).
async function searchGoogleImagesBD(query) {
  const googleUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&tbm=isch&num=20`;
  const html = await fetchPageWithFallback(googleUrl);
  // BRO-9491: a consent/captcha page has no results: that is an outage, not "zero results".
  if (isGoogleBlockPage(html)) throw new Error('Google served a block/consent page');
  const results = [];
  // Google embeds image metadata as JSON arrays: ["URL", width, height]
  const imgRegex = /\["(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)",\s*(\d+),\s*(\d+)\]/gi;
  let match;
  while ((match = imgRegex.exec(html)) !== null) {
    const imgUrl = match[1];
    const width = parseInt(match[2]);
    const height = parseInt(match[3]);
    if (width < 100 || height < 100) continue;
    if (imgUrl.includes('gstatic.com') || imgUrl.includes('google.com')) continue;
    let domain = '';
    try { domain = new URL(imgUrl).hostname; } catch {}
    if (isShoppingSource(imgUrl)) continue;
    if (isOwnSiteSource(imgUrl)) continue;
    results.push({ image: null, imageUrl: imgUrl, url: imgUrl, title: '', domain, width, height, _brightdata: true });
    if (results.length >= 10) break;
  }
  return results;
}

// Unified Google Images search: ScrapingBee → Bright Data fallback
// Latches off after the first ScrapingBee credit/auth failure so an exhausted
// key logs ONE skip line instead of re-hitting the same 401 on every show
// (task #688 — this endpoint is ScrapingBee's Google-Images SERP product,
// which has no fetchPage() equivalent, so it can't inherit scraper.js's
// shared _scrapingBeePageExhausted latch and needs its own).
let _sbImagesExhausted = false;

async function searchGoogleImages(query) {
  if (SCRAPINGDOG_API_KEY || (SCRAPINGBEE_API_KEY && !_sbImagesExhausted)) {
    try {
      return await searchGoogleImagesSB(query);
    } catch (sbErr) {
      const status = sbErr.status || /HTTP (\d+)/.exec(sbErr.message)?.[1];
      if ([401, 403, 429].includes(Number(status))) {
        _sbImagesExhausted = true;
        console.log(`   ⚠ ScrapingBee Images exhausted (HTTP ${status}) — skipping SB Images for the rest of this run`);
      }
      if (BRIGHTDATA_TOKEN) {
        console.log(`   ⚠ ScrapingBee Images failed (${sbErr.message}), trying Bright Data...`);
      } else {
        throw sbErr;
      }
    }
  }
  return await searchGoogleImagesBD(query);
}

// Helper: bytes for one Google Images hit (scripts/lib/google-image-buffer.js).
function extractImageBuffer(result) {
  return extractGoogleImageBuffer(result, { download: downloadImageDirect, isImageBuffer });
}

// Helper: filter Google Images results to usable candidates
// Handles both ScrapingBee (base64 image) and Bright Data (imageUrl) formats
// A Google result's image URL (Bright Data), or the page it came from
// (ScrapingBee base64), for image-sources.json. Not downloadable in the second
// case, which archive-show-images.js knows not to re-fetch.
// Where a Google hit was found, for the verifier (BRO-5022): a campus news
// site or a film blog usually names the wrong work outright.
function googleResultMeta(r) {
  if (!r) return null;
  let domain = r.domain || '';
  if (!domain && (r.url || r.link)) { try { domain = new URL(r.url || r.link).hostname; } catch { /* keep empty */ } }
  return { pageDomain: domain || null, pageTitle: r.title || null, pageUrl: r.url || r.link || null };
}

function googleResultSource(r) {
  if (r && r.imageUrl) return r.imageUrl;
  return `google-images:${(r && (r.url || r.link)) || 'unknown page'}`;
}

// show: drop results from a URL a person rejected for it, before any file is
// written (BRO-4901).
function filterGoogleCandidates(results, maxCount = 10, show = null) {
  return (results || [])
    .filter(r => !show || !isRejectedImage({ poster: googleResultSource(r) }, show))
    .filter(r => {
      if (!hasUsableGoogleImage(r)) return false;
      if (isShoppingSource(r.domain, r.url, r.imageUrl)) return false;
      if (isOwnSiteSource(r.domain, r.url, r.imageUrl)) return false;
      return true;
    })
    .slice(0, maxCount);
}

// Record one Google Images tier outcome for the BRO-4243 backoff and persist it
// immediately (runs can time out at --max-runtime). No writes in dry-run.
function noteGoogleAttempt(showId, success, opts) {
  noteSearchAttempt(showId, success, opts);
}

// key = bare showId (Google Images) or attemptKey(tier, showId).
function noteSearchAttempt(key, success, opts) {
  if (dryRunMode) return;
  if (googleAttempts === null) googleAttempts = loadImageSearchAttempts();
  googleAttempts = recordGoogleImagesAttempt(googleAttempts, key, success, Date.now(), opts);
  try { saveImageSearchAttempts(googleAttempts); } catch (e) { console.warn(`   ⚠ could not save image-search-attempts.json: ${e.message}`); }
}

// Gate one discovery-SERP tier for this show; logs the skip.
function discoverySerpGate(tier, show, label) {
  if (googleAttempts === null) googleAttempts = loadImageSearchAttempts();
  const gate = searchTierGate(googleAttempts, tier, show, { force: forceGoogle });
  if (gate.skip) {
    console.log(`   ⏭ ${label} skipped: ${gate.failures} recent miss(es), retry after ${gate.retryAt} (BRO-4243; --force-google to override)`);
  }
  return gate;
}

// BRO-9491: showId -> true when the last Google Images search returned no candidate at all (both queries answered
// with nothing to judge), as opposed to candidates that failed to download or verify. Read by the caller.
const googleZeroCandidates = new Map();

async function fetchFromGoogleImages(show) {
  googleZeroCandidates.delete(show.id);
  const year = show.openingDate ? show.openingDate.substring(0, 4) : '';
  const safeTitle = show.title.replace(/"/g, '');
  // Query keyword must match the show's market — searching "Broadway" for an
  // Off-Broadway/West End production surfaces the wrong-production's art (or
  // nothing at all: the-gin-game-2026 at Housing Works found 0 candidates while
  // the 2015 Broadway revival's images ranked). Central lookup, NOT another
  // inline ternary with a bare Broadway fallback (that class is why
  // scripts/lib/market-label.js exists).
  const marketKw = getMarketSearchKeyword(show.category || show.market);
  const outputBase = dryRunMode ? DRY_RUN_DIR : IMAGES_DIR;
  const showDir = path.join(outputBase, show.id);

  let thumbnailBuffer = null;
  let thumbnailResult = null;
  let posterBuffer = null;
  let posterResult = null;
  let squareCandidates = [];
  let posterCandidates = [];
  let squareErrored = false;
  let posterErrored = false;

  // ============================================================
  // SEARCH 1: Square images (for homepage thumbnail cards)
  // Year-aware query with quoted title to prevent partial matches
  // ============================================================
  const squareQuery = year
    ? `"${safeTitle}" ${year} ${marketKw} square`
    : `"${safeTitle}" ${marketKw} square`;
  console.log(`   Trying Google Images (square): "${squareQuery}"`);

  try {
    const squareResults = await searchGoogleImages(squareQuery);
    squareCandidates = filterGoogleCandidates(squareResults, 10, show);
    console.log(`   Found ${squareCandidates.length} square candidates`);

    for (const result of squareCandidates) {
      const buffer = await extractImageBuffer(result);
      if (buffer) {
        const dims = getImageDimensions(buffer);
        if (dims && !isNativeSquareBuffer(buffer)) {
          console.log(`   ⚠ Skipping non-square image (${dims.width}x${dims.height}) from ${result.domain}`);
          continue;
        }
        console.log(`   ✓ Valid square image (${(buffer.length/1024).toFixed(0)} KB${dims ? `, ${dims.width}x${dims.height}` : ''}) from ${result.domain}`);
        thumbnailBuffer = buffer;
        thumbnailResult = result;
        break;
      }
    }

    // Fallback: retry without year if year query returned 0 candidates
    if (!thumbnailBuffer && year && squareCandidates.length === 0) {
      const fallbackQuery = `"${safeTitle}" ${marketKw} square`;
      console.log(`   Retrying square search without year: "${fallbackQuery}"`);
      const fallbackResults = await searchGoogleImages(fallbackQuery);
      const fallbackCandidates = filterGoogleCandidates(fallbackResults, 10, show);
      for (const result of fallbackCandidates) {
        const buffer = await extractImageBuffer(result);
        if (buffer) {
          const dims = getImageDimensions(buffer);
          if (dims && !isNativeSquareBuffer(buffer)) continue;
          thumbnailBuffer = buffer;
          thumbnailResult = result;
          squareCandidates = fallbackCandidates;
          break;
        }
      }
    }
  } catch (err) {
    console.log(`   ⚠ Square search failed: ${err.message}`);
    squareErrored = true;
  }

  await sleep(1500);

  // ============================================================
  // SEARCH 2: Poster images (for show detail pages)
  // Year-aware query with quoted title
  // ============================================================
  const posterQuery = year
    ? `"${safeTitle}" ${year} ${marketKw} poster`
    : `"${safeTitle}" ${marketKw} poster`;
  console.log(`   Trying Google Images (poster): "${posterQuery}"`);

  try {
    const posterResults = await searchGoogleImages(posterQuery);
    posterCandidates = filterGoogleCandidates(posterResults, 10, show);
    console.log(`   Found ${posterCandidates.length} poster candidates`);

    for (const result of posterCandidates) {
      const buffer = await extractImageBuffer(result);
      if (buffer) {
        if (!isPortraitOrSquareBuffer(buffer)) {
          const dims = getImageDimensions(buffer);
          console.log(`   ⚠ Skipping landscape image (${dims ? `${dims.width}x${dims.height}` : 'unknown dims'}) from ${result.domain} — wrong shape for poster`);
          continue;
        }
        console.log(`   ✓ Valid poster image (${(buffer.length/1024).toFixed(0)} KB) from ${result.domain}`);
        posterBuffer = buffer;
        posterResult = result;
        break;
      }
    }

    // Fallback: retry without year if year query returned 0 candidates
    if (!posterBuffer && year && posterCandidates.length === 0) {
      const fallbackQuery = `"${safeTitle}" ${marketKw} poster`;
      console.log(`   Retrying poster search without year: "${fallbackQuery}"`);
      const fallbackResults = await searchGoogleImages(fallbackQuery);
      posterCandidates = filterGoogleCandidates(fallbackResults, 10, show);
      for (const result of posterCandidates) {
        const buffer = await extractImageBuffer(result);
        if (buffer) {
          if (!isPortraitOrSquareBuffer(buffer)) continue;
          posterBuffer = buffer;
          posterResult = result;
          break;
        }
      }
    }
  } catch (err) {
    console.log(`   ⚠ Poster search failed: ${err.message}`);
    posterErrored = true;
  }

  // ============================================================
  // Save results - need at least one image
  // ============================================================
  if (!thumbnailBuffer && !posterBuffer) {
    console.log(`   ✗ No usable images found`);
    // BRO-4243: a search THREW (provider outage/exhaustion) — not evidence
    // the show has no findable art, so the caller must not back it off.
    if (squareErrored || posterErrored) return { searchErrored: true };
    if (squareCandidates.length === 0 && posterCandidates.length === 0) googleZeroCandidates.set(show.id, true);
    return null;
  }

  // Save thumbnail (prefer square, fall back to poster)
  // A tall promo (h/w > 1.70) used as the thumbnail would be quarantined by the aspect
  // gate (check-image-aspect.js) and leave the show imageless: crop it first (BRO-6771).
  const thumbSource = thumbnailBuffer || await ensureThumbnailAspect(posterBuffer);
  const finalThumbnailBuffer = await compressImage(thumbSource, 'thumbnail');
  const thumbHash = crypto.createHash('md5').update(finalThumbnailBuffer).digest('hex');
  if (PLACEHOLDER_FILE_HASHES.has(thumbHash)) {
    console.log(`   ✗ Downloaded thumbnail is a "Coming Soon" placeholder — rejecting`);
    return null;
  }
  // Held in memory until verified and chosen (BRO-179).
  const _staged = {};
  const thumbLocal = `/images/shows/${show.id}/thumbnail.jpg`;
  writeStagedCandidate(_staged, 'thumbnail', { local: thumbLocal, final: path.join(showDir, 'thumbnail.jpg') }, finalThumbnailBuffer);
  console.log(`   ✓ Staged thumbnail candidate${thumbnailBuffer ? ' (native square)' : ' (from poster)'}`);

  // Save poster if we have one distinct from thumbnail
  let posterPath = null;
  if (posterBuffer && posterBuffer !== (thumbnailBuffer || posterBuffer)) {
    const compressedPoster = await compressImage(posterBuffer, 'poster');
    const posterHash = crypto.createHash('md5').update(compressedPoster).digest('hex');
    if (PLACEHOLDER_FILE_HASHES.has(posterHash)) {
      console.log(`   ✗ Downloaded poster is a "Coming Soon" placeholder — rejecting`);
    } else {
      posterPath = path.join(showDir, 'poster.jpg');
      writeStagedCandidate(_staged, 'poster', { local: `/images/shows/${show.id}/poster.jpg`, final: posterPath }, compressedPoster);
      console.log(`   ✓ Staged poster candidate`);
    }
  }

  // Build remaining candidates for retry (combine both searches)
  const usedResults = [thumbnailResult].filter(Boolean);
  const allRemaining = [...squareCandidates, ...posterCandidates]
    .filter(r => !usedResults.includes(r));

  const posterLocal = posterPath ? `/images/shows/${show.id}/poster.jpg` : null;
  const _fileSources = { thumbnail: { path: thumbLocal, source: googleResultSource(thumbnailBuffer ? thumbnailResult : posterResult) } };
  if (posterLocal) _fileSources.poster = { path: posterLocal, source: googleResultSource(posterResult) };
  return {
    thumbnail: thumbLocal,
    poster: posterLocal,
    hero: null,
    _verifyBuffer: finalThumbnailBuffer,
    _verifyMeta: googleResultMeta(thumbnailBuffer ? thumbnailResult : posterResult),
    // The poster comes from its own search and verifyAndCollect only checks
    // the thumbnail, so the caller checks this one separately (BRO-5022).
    _posterVerify: posterLocal ? { buffer: posterBuffer, meta: googleResultMeta(posterResult) } : null,
    _remainingCandidates: allRemaining,
    _hasNativeSquare: !!thumbnailBuffer,
    _fileSources,
    _staged,
  };
}

// Score an image candidate based on verification result and URL heuristics.
// Higher score = more desirable image (promotional art > production still > other).
function scoreCandidate(verifyResult, url) {
  const { classifyImageUrl } = require('./lib/verify-image');
  const typeScores = { promotional_art: 3, production_still: 1, headshot_cast: 0, other: 0 };
  const confScores = { high: 2, medium: 1, low: 0 };
  let score = (typeScores[verifyResult.imageType] || 0) * 10
            + (confScores[verifyResult.confidence] || 0);
  // URL heuristic bonus
  if (classifyImageUrl(url) === 'promotional_art') score += 3;
  return score;
}

// Local /images/shows/ files an images object points at -> { absPath: Buffer }.
// Dry runs write candidates under DRY_RUN_DIR, so read (and later restore) there.
function snapshotLocalImageFiles(images) {
  const out = {};
  const base = dryRunMode ? DRY_RUN_DIR : IMAGES_DIR;
  for (const p of Object.values(images || {})) {
    if (typeof p !== 'string' || !p.startsWith('/images/shows/')) continue;
    const abs = path.join(base, p.slice('/images/shows/'.length));
    // A staged Google candidate's bytes, not the live file it would replace (BRO-4906).
    const staged = stagedBytesFor(images && images._staged, abs);
    if (staged) { out[abs] = staged; continue; }
    try { out[abs] = fs.readFileSync(abs); } catch { /* not written yet */ }
  }
  return out;
}

// Everything the verifier should know about the row (BRO-5022): its authors,
// run and, for a search hit, the page the image came from.
function verifyOptionsFor(show, meta, strict) {
  const { creativesForVerify } = require('./lib/verify-image');
  return {
    year: show.openingDate ? show.openingDate.substring(0, 4) : null,
    openingDate: show.openingDate,
    closingDate: show.status === 'closed' ? show.closingDate || null : null,
    market: resolveMarketSlug(show.category, show.market),
    venue: show.venue,
    creatives: creativesForVerify(show),
    pageDomain: meta?.pageDomain || null,
    pageUrl: meta?.pageUrl || null,
    pageTitle: meta?.pageTitle || null,
    strict: !!strict,
  };
}

// Per-show strict-tier outcome counts, read by noteNoReliableArtOutcome().
function strictTallyFor(verifyCtx, showId) {
  verifyCtx.strictTally = verifyCtx.strictTally || {};
  if (!verifyCtx.strictTally[showId]) verifyCtx.strictTally[showId] = { rejected: 0, errored: 0, accepted: 0, searchErrored: false };
  return verifyCtx.strictTally[showId];
}

// The Google poster is a separate search hit from the thumbnail being checked.
// Check it on its own; a rejected poster file is deleted and dropped.
async function verifyGooglePoster(googleImages, show, verifyCtx) {
  const pv = googleImages && googleImages._posterVerify;
  if (!pv || !verifyCtx || !googleImages.poster || !pv.buffer) return;
  delete googleImages._posterVerify;
  const { verifyImage, applyStrictVerdict } = require('./lib/verify-image');
  const strict = isStrictGoogleShow(show);
  const result = await verifyImage(pv.buffer, show.title, { ...verifyOptionsFor(show, pv.meta, strict), rateLimiter: verifyCtx.rateLimiter });
  const verdict = applyStrictVerdict(result, { strict });
  if (verdict.accept && result.imageType !== 'production_still') {
    if (strict) strictTallyFor(verifyCtx, show.id).accepted++;
    return;
  }
  if (strict) { const t = strictTallyFor(verifyCtx, show.id); if (verdict.errored) t.errored++; else t.rejected++; }
  console.log(`   ✗ Google poster rejected (${strict ? 'strict, ' : ''}${verdict.reason}): ${result.description} from ${pv.meta?.pageDomain || 'unknown page'}`);
  // Only the staged candidate goes; the live poster.jpg was never touched (BRO-4906).
  discardStaged(googleImages._staged, 'poster');
  googleImages.poster = null;
  if (googleImages._fileSources) delete googleImages._fileSources.poster;
}

// Verify images from a non-trusted tier.
// Returns { images, verifyResult, url, tierName, score } for candidate collection,
// or null if rejected.
async function verifyAndCollect(images, show, tierName, verifyCtx) {
  // A placeholder card costs only its own slot: the real art fetched beside it stays (BRO-10161).
  dropPlaceholderSlots(images);
  // Local-write tiers carry the downloaded URL in _fileSources, not in images.
  if (isRejectedImage(images, show) || isRejectedImage(fileSourceUrls(images), show)) {
    console.log(`   ✗ ${tierName}: image is in this show's rejectedImageUrls — skipping`);
    return null;
  }
  // BRO-4996: a source another, unrelated show already owns is that show's
  // art (or a placeholder). Refuse the whole candidate, so files it wrote are
  // discarded with it rather than half-kept.
  const shared = sharedSourceProblems(images, show);
  if (shared.length) {
    for (const d of shared) console.log(`   ✗ ${tierName}: ${describeSharedSource(d)}`);
    return null;
  }
  const verifyMeta = images._verifyMeta || null;
  delete images._verifyMeta;
  delete images._posterVerify;
  if (!verifyCtx) {
    delete images._verifyBuffer;
    delete images._remainingCandidates;
    return { images, verifyResult: null, tierName, score: 0 };
  }

  const { verifyImage, applyStrictVerdict } = require('./lib/verify-image');
  // BRO-5022: the title-only Google search for a closed show must prove the
  // work (and where it can, the production). No benefit of the doubt.
  const strict = tierName === 'Google Images' && isStrictGoogleShow(show);

  // Pick best image to verify: thumbnail > poster > hero
  const urlToVerify = images.thumbnail || images.poster || images.hero;
  if (!urlToVerify) return { images, verifyResult: null, tierName, score: 0 };

  // Use pre-downloaded buffer if available (e.g., Google Images base64 data)
  const imageInput = images._verifyBuffer || urlToVerify;
  // Clean up internal fields so they don't leak into shows.json
  delete images._verifyBuffer;
  delete images._remainingCandidates;

  const year = show.openingDate ? show.openingDate.substring(0, 4) : null;
  console.log(`   🔍 Verifying ${tierName} image...`);

  const result = await verifyImage(imageInput, show.title, {
    ...verifyOptionsFor(show, verifyMeta, strict),
    rateLimiter: verifyCtx.rateLimiter,
  });

  // BRO-6995: anyone can upload to Mezzanine/Theater Diary, and the verifier fails
  // open on a missing key or an API error. Art from those tiers must be confirmed.
  const unconfirmed = unconfirmedArtReason(tierName, result);
  if (unconfirmed) {
    console.log(`   ✗ REFUSED (${tierName}): ${unconfirmed} — ${result && result.description}`);
    verifyCtx.refusedUnconfirmed = (verifyCtx.refusedUnconfirmed || 0) + 1;
    return null;
  }

  if (strict) {
    const tally = strictTallyFor(verifyCtx, show.id);
    const verdict = applyStrictVerdict(result, { strict: true });
    if (!verdict.accept) {
      if (verdict.errored) tally.errored++; else tally.rejected++;
      // A confirmed still of THIS production may still serve as the last resort.
      if (!verdict.errored && result.imageType === 'production_still' && result.workConfirmed && result.productionMatch === 'this') {
        verifyCtx.productionPhotoFallbacks = verifyCtx.productionPhotoFallbacks || [];
        verifyCtx.productionPhotoFallbacks.push({ showId: show.id, images, files: snapshotLocalImageFiles(images), verifyResult: result, url: urlToVerify, tierName, score: -5, bufSize: Buffer.isBuffer(imageInput) ? imageInput.length : 0 });
      }
      console.log(`   ✗ REJECTED (strict, ${verdict.reason}): ${result.description} [${(result.issues || []).join(', ')}] from ${verifyMeta?.pageDomain || 'unknown page'}`);
      verifyCtx.rejected = (verifyCtx.rejected || 0) + 1;
      return null;
    }
    tally.accepted++;
    // A confirmed still of this production is a last resort, never primary art
    // (same as Fix 3 below and verifyGooglePoster).
    if (result.imageType === 'production_still') {
      console.log(`   ⚠ DEFERRED (strict, production photo): ${result.description} — fallback if no poster art`);
      verifyCtx.productionPhotoFallbacks = verifyCtx.productionPhotoFallbacks || [];
      verifyCtx.productionPhotoFallbacks.push({ showId: show.id, images, files: snapshotLocalImageFiles(images), verifyResult: result, url: urlToVerify, tierName, score: -5, bufSize: Buffer.isBuffer(imageInput) ? imageInput.length : 0 });
      return null;
    }
    const score = scoreCandidate(result, urlToVerify);
    console.log(`   ✓ VERIFIED (strict, ${result.confidence}, production=${result.productionMatch}): ${result.description} [score=${score}]`);
    verifyCtx.verified = (verifyCtx.verified || 0) + 1;
    return { images, verifyResult: result, url: urlToVerify, tierName, score };
  }

  // Fix 2: Override non_broadway rejection for pre-Broadway venue shows
  // ONLY when non_broadway is the sole issue — if the image is also wrong_show
  // or generic_image, the override must NOT fire (e.g., Starlight Theatre banner ≠ Jerome)
  if (result.match === false
      && result.issues?.length === 1
      && result.issues[0] === 'non_broadway'
      && PRE_BROADWAY_VENUE_SHOWS.has(show.id)) {
    console.log(`   ⚠ VENUE OVERRIDE: Accepting pre-Broadway venue art for ${show.id}`);
    const score = scoreCandidate({ ...result, match: true }, urlToVerify);
    verifyCtx.verified = (verifyCtx.verified || 0) + 1;
    verifyCtx.venueOverrides = (verifyCtx.venueOverrides || 0) + 1;
    return { images, verifyResult: result, url: urlToVerify, tierName, score };
  }

  // Fix 3: Track production photos as fallback instead of rejecting outright
  if (result.imageType === 'production_still') {
    const bufSize = Buffer.isBuffer(imageInput) ? imageInput.length : 0;
    console.log(`   ⚠ DEFERRED (production photo): ${result.description} — will use as fallback if no poster art`);
    verifyCtx.productionPhotos = (verifyCtx.productionPhotos || 0) + 1;
    verifyCtx.productionPhotoFallbacks = verifyCtx.productionPhotoFallbacks || [];
    // showId: the list is run-wide (verifyCtx is shared by every show), so the
    // last-resort step must only ever take this show's own entry (BRO-4380).
    // files: the bytes its local paths hold NOW. Later Google candidates for this
    // show rewrite the same thumbnail.jpg, so without this snapshot the fallback
    // path ends up serving whatever rejected candidate was written last.
    verifyCtx.productionPhotoFallbacks.push({ showId: show.id, images, files: snapshotLocalImageFiles(images), verifyResult: result, url: urlToVerify, tierName, score: -5, bufSize });
    return null;  // Don't add to main candidates yet
  }

  if (result.match === true) {
    const score = scoreCandidate(result, urlToVerify);
    console.log(`   ✓ VERIFIED (${result.confidence}, ${result.imageType}): ${result.description} [score=${score}]`);
    verifyCtx.verified = (verifyCtx.verified || 0) + 1;
    if (result.imageType) {
      verifyCtx.imageTypes = verifyCtx.imageTypes || {};
      verifyCtx.imageTypes[result.imageType] = (verifyCtx.imageTypes[result.imageType] || 0) + 1;
    }
    return { images, verifyResult: result, url: urlToVerify, tierName, score };
  } else if (result.match === false &&
             (result.confidence === 'high' || result.confidence === 'medium')) {
    console.log(`   ✗ REJECTED (${result.confidence}): ${result.description} [${result.issues.join(', ')}]`);
    verifyCtx.rejected = (verifyCtx.rejected || 0) + 1;
    return null;
  } else {
    // Low confidence rejection or API error → fail open
    const score = scoreCandidate(result, urlToVerify);
    console.log(`   ⚠ UNCERTAIN (${result.confidence}): ${result.description} — accepting [score=${score}]`);
    verifyCtx.uncertain = (verifyCtx.uncertain || 0) + 1;
    return { images, verifyResult: result, url: urlToVerify, tierName, score };
  }
}

async function fetchShowImages(show, todayTixInfo, apiData, verifyCtx, fetchOutcome) {
  console.log(`\n📽️  ${show.title}`);

  // Regional feeder-venue shows: venue og:image is the canonical key art —
  // none of the NYC-centric sources below know these productions.
  if (show.category === 'regional') {
    const regional = await fetchFromRegionalVenue(show, verifyCtx);
    if (regional) return regional;
    console.log('   ⚠ regional venue sourcing failed — falling through to generic chain');
  }

  // Small off-West-End shows with no TodayTix page: the house's own page before Google Images (BRO-6836).
  if (require('./lib/regional-image-venues').useHousePageFirst(show, { hasTodayTix: Boolean(apiData || (todayTixInfo && todayTixInfo.id)) })) {
    const house = await fetchFromRegionalVenue(show, verifyCtx);
    if (house) return house;
    console.log('   ⚠ no usable art on the house page, falling through to generic chain');
  }

  // TodayTix can clone another listing's art into just one API slot.
  if (apiData) {
    console.log(`   Found in TodayTix API: "${apiData.displayName}" (ID: ${apiData.id})`);
    const { fetchTodayTixApiImages } = require('./lib/todaytix-api-images');
    const apiImages = await fetchTodayTixApiImages(show, apiData, {
      verifyCtx,
      downloadImage: downloadImageDirect,
      log: (message) => console.log(message),
      // BRO-7560: refuse another show's listing before returning, so the chain falls through.
      refusedSource: sharedSourceRefuser(show.id, sourceIndexForRun(), allShowsForImageGuard),
    });
    if (apiImages) return apiImages;
    console.log('   API match found but no usable poster or thumbnail, trying other sources');
  }

  // When --verify is active, collect candidates from all tiers and pick the best
  // instead of returning on first success. This prefers promotional art over production stills.
  const candidates = [];

  // Step 1.5: Try Mezzanine (theaterdiary.com) — direct API, production-specific, free
  // NEEDS VERIFICATION — user-uploaded poster photos, quality varies
  const mezzImages = await fetchFromMezzanine(show);
  if (mezzImages && (mezzImages.thumbnail || mezzImages.poster)) {
    const candidate = await verifyAndCollect(mezzImages, show, 'Mezzanine', verifyCtx);
    if (candidate) {
      candidates.push(candidate);
      if (candidate.verifyResult?.imageType === 'promotional_art' &&
          candidate.verifyResult?.confidence === 'high') {
        console.log(`   ★ Promotional art found at high confidence — using this`);
        return candidate.images;
      }
      if (!verifyCtx) return candidate.images;
    }
    if (verifyCtx && !candidate) console.log(`   Falling through to TodayTix scrape...`);
  }

  // Step 1.75: Try Theatr — all 3 image formats including hero (landscape banner)
  // NEEDS VERIFICATION — current shows only, ~200 Broadway/OB
  const theatrImages = await fetchFromTheatr(show);
  if (theatrImages && (theatrImages.thumbnail || theatrImages.poster)) {
    const candidate = await verifyAndCollect(theatrImages, show, 'Theatr', verifyCtx);
    if (candidate) {
      candidates.push(candidate);
      if (candidate.verifyResult?.imageType === 'promotional_art' &&
          candidate.verifyResult?.confidence === 'high') {
        console.log(`   ★ Promotional art found at high confidence — using this`);
        return candidate.images;
      }
      if (!verifyCtx) return candidate.images;
    }
    if (verifyCtx && !candidate) console.log(`   Falling through to TodayTix scrape...`);
  }

  // Step 2: Try TodayTix page scrape if we have an ID
  // NEEDS VERIFICATION — scraped images may be from wrong show/production
  if (todayTixInfo && todayTixInfo.id) {
    const slug = todayTixInfo.slug || show.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    // Cached ids discovered before market-aware discovery carry no market;
    // fall back to the show's own market rather than the old hard-coded /nyc/.
    const url = todaytixShowUrl(todayTixInfo.market || todaytixMarket(show), todayTixInfo.id, slug);
    console.log(`   Fetching: ${url}`);

    try {
      const html = await fetchPageWithFallback(url);
      const images = extractAllImageFormats(html);

      if (images && (images.square || images.portrait || images.landscape)) {
        console.log(`   ✓ Found images:`);

        // Report square image source
        if (images._sources?.square === 'native') {
          console.log(`     - Square (thumbnail): ✓ native square image found`);
        } else {
          console.log(`     - Square (thumbnail): ⚠ cropped from portrait (fallback)`);
        }

        // Report portrait
        if (images._sources?.portrait) {
          const posterFile = images._sources.portrait.split('/').pop();
          console.log(`     - Portrait (poster): ✓ ${posterFile}`);
        }

        // Report hero
        if (images._sources?.hero) {
          const heroFile = images._sources.hero.split('/').pop();
          console.log(`     - Landscape (hero): ✓ ${heroFile}`);
        }

        // Format for shows.json
        const formatted = {
          hero: images.landscape,
          thumbnail: images.square,
          poster: images.portrait,
        };

        const candidate = await verifyAndCollect(formatted, show, 'TodayTix scrape', verifyCtx);
        if (candidate) {
          candidates.push(candidate);
          // Early exit: if this is promotional art at high confidence, no need to try more tiers
          if (candidate.verifyResult?.imageType === 'promotional_art' &&
              candidate.verifyResult?.confidence === 'high') {
            console.log(`   ★ Promotional art found at high confidence — using this`);
            return candidate.images;
          }
          // Without verify, first success wins (original behavior)
          if (!verifyCtx) return candidate.images;
        }
        if (verifyCtx && !candidate) console.log(`   Falling through to IBDB...`);
      } else {
        console.log(`   ✗ No images found in TodayTix page`);
      }
    } catch (err) {
      console.log(`   ✗ TodayTix error: ${err.message}`);
    }
  } else {
    console.log(`   ✗ No TodayTix ID available`);
  }

  // Step 3: Try IBDB → broadway.org images (poster + production photos)
  // NEEDS VERIFICATION — IBDB neighbor shows cause cross-contamination
  const ibdbImages = await fetchFromIBDB(show);
  if (ibdbImages && (ibdbImages.thumbnail || ibdbImages.poster)) {
    const candidate = await verifyAndCollect(ibdbImages, show, 'IBDB', verifyCtx);
    if (candidate) {
      candidates.push(candidate);
      if (candidate.verifyResult?.imageType === 'promotional_art' &&
          candidate.verifyResult?.confidence === 'high') {
        console.log(`   ★ Promotional art found at high confidence — using this`);
        return candidate.images;
      }
      if (!verifyCtx) return candidate.images;
    }
    if (verifyCtx && !candidate) console.log(`   Falling through to Google Images...`);
  }

  // Step 3.5: Try ShowScore poster images
  const showScoreImages = await fetchFromShowScore(show);
  if (showScoreImages && (showScoreImages.thumbnail || showScoreImages.poster)) {
    const candidate = await verifyAndCollect(showScoreImages, show, 'ShowScore', verifyCtx);
    if (candidate) {
      candidates.push(candidate);
      if (candidate.verifyResult?.imageType === 'promotional_art' &&
          candidate.verifyResult?.confidence === 'high') {
        console.log(`   ★ Promotional art found at high confidence — using this`);
        return candidate.images;
      }
      if (!verifyCtx) return candidate.images;
    }
    if (verifyCtx && !candidate) console.log(`   Falling through to Google Images...`);
  }

  // Step 4 (NEW): Google Images search for promotional art
  // Broad coverage — finds thumbnail art that structured sources miss
  // Loops through multiple candidates if verification rejects the first one
  if (googleAttempts === null) googleAttempts = loadImageSearchAttempts();
  const googleGate = searchTierGate(googleAttempts, null, show, { force: forceGoogle });
  let googleAccepted = false;
  let googleImages = null;
  let googleErrored = false;
  if (googleGate.skip) {
    console.log(`   ⏭ Google Images skipped: ${googleGate.failures} recent failure(s), retry after ${googleGate.retryAt} (BRO-4243; --force-google to override)`);
  } else {
    googleImages = await fetchFromGoogleImages(show);
    if (googleImages && googleImages.searchErrored) { googleErrored = true; googleImages = null; }
    if (googleErrored) fetchOutcome.searchErrored = true;
    if (googleErrored && verifyCtx) strictTallyFor(verifyCtx, show.id).searchErrored = true;
    if (googleImages) await verifyGooglePoster(googleImages, show, verifyCtx);
  }
  const collectGoogleImageCandidate = createGoogleImageRetry({
    extractImageBuffer, compressImage, ensureThumbnailAspect,
    googleResultSource, googleResultMeta, verifyAndCollect,
    outputBase: dryRunMode ? DRY_RUN_DIR : IMAGES_DIR,
  });
  const googleCandidate = await collectGoogleImageCandidate(show, googleImages, verifyCtx);
  if (googleCandidate) {
    candidates.push(googleCandidate);
    googleAccepted = true;
    if (googleCandidate.verifyResult?.imageType === 'promotional_art' &&
        googleCandidate.verifyResult?.confidence === 'high') {
      console.log(`   ★ Promotional art found at high confidence — using this`);
      noteGoogleAttempt(show.id, true);
      return googleCandidate.images;
    }
    if (!verifyCtx) { noteGoogleAttempt(show.id, true); return googleCandidate.images; }
  }
  // BRO-9491: the Google search answered and returned no candidate at all (not rejected, not errored, not undownloadable).
  const googleZero = !googleGate.skip && !googleErrored && !googleImages && googleZeroCandidates.get(show.id) === true;
  if (!googleGate.skip && !googleErrored) noteGoogleAttempt(show.id, googleAccepted, { zeroResult: googleZero });
  if (googleZero && verifyCtx) strictTallyFor(verifyCtx, show.id).zeroSearch = true;

  // Step 5 (was Step 4): Playbill fallback (landscape OG image only)
  // NEEDS VERIFICATION — last resort
  const playbillImages = await fetchFromPlaybill(show);
  if (playbillImages) {
    const candidate = await verifyAndCollect(playbillImages, show, 'Playbill', verifyCtx);
    if (candidate) {
      candidates.push(candidate);
      if (!verifyCtx) return candidate.images;
    } else if (verifyCtx && !isStrictGoogleShow(show)) {
      // Even Playbill failed verification — treat as last resort candidate.
      // Not for closed rows (BRO-5022): failed art there is how wrong
      // productions reached the site; no art is the right answer.
      verifyCtx.lastResort = (verifyCtx.lastResort || 0) + 1;
      candidates.push({ images: playbillImages, verifyResult: null, tierName: 'Playbill (last resort)', score: -1 });
    }
  }

  // Pick the best candidate from all tiers
  if (candidates.length > 0) {
    if (verifyCtx && candidates.length > 1) {
      candidates.sort((a, b) => b.score - a.score);
      const best = candidates[0];
      console.log(`   ★ Picked best candidate: ${best.tierName} (score=${best.score}, type=${best.verifyResult?.imageType || 'unknown'})`);
      if (candidates.length > 1) {
        const others = candidates.slice(1).map(c => `${c.tierName}(${c.score})`).join(', ');
        console.log(`     Other candidates: ${others}`);
      }
      return best.images;
    }
    return candidates[0].images;
  }

  // Fix 4: Last resort — use production photo fallback with 3 safety guards
  const existingThumb = show.images?.thumbnail;
  const isPinned = PINNED_IMAGES.has(show.id);
  if (!existingThumb                                      // GUARD 1: Don't overwrite existing images
      && !isPinned                                         // GUARD 2: Never override pinned images
      && verifyCtx?.productionPhotoFallbacks?.length > 0) {
    // BRO-4380: [0] used to be whichever show deferred a photo first in the run,
    // so later shows got that show's /images/shows/<other-id>/ paths.
    const best = pickOwnProductionPhotoFallback(verifyCtx.productionPhotoFallbacks, show.id);
    if (!best) {
      console.log('   ✗ No production photo of this show to fall back on');
    } else if (best.bufSize > 5000) {                             // GUARD 3: Quality floor (>5KB)
      console.log(`   ⚠ LAST RESORT: Using production photo — no poster art available (${(best.bufSize/1024).toFixed(0)} KB)`);
      verifyCtx.lastResort = (verifyCtx.lastResort || 0) + 1;
      // Keep the selected photo's snapshot in memory until applyImages checks
      // ownership and chooses the formats to serve. The directory may not
      // exist yet, and later Google retries must not replace these bytes.
      const outputBase = dryRunMode ? DRY_RUN_DIR : IMAGES_DIR;
      best.images._staged = stageImageSnapshot(best.images, best.files, outputBase);
      return best.images;
    } else {
      console.log(`   ✗ Production photo too small/no buffer (${best.bufSize} bytes), skipping`);
    }
  }

  return null;
}

// Process a single show: discover TodayTix ID, fetch images, update show object.
// Returns { show, images, apiSourced } or null on failure.
// Every provider call under it carries showId in the spend ledger (BRO-3386).
// Staged Google candidates (BRO-4906) the result doesn't carry to applyImages
// are deleted here; dry runs (no applyImages) promote what they would serve.
async function processOneShow(show, ...rest) {
  let result;
  try {
    result = await withSpendShow(show && show.id, () => processOneShowInner(show, ...rest));
  } catch (err) {
    // A throw leaves nothing for applyImages to promote: drop every staged file
    // so the workflow's `git add public/images/shows/` can't pick one up.
    if (show && show.id) sweepStagedCandidates(path.join(dryRunMode ? DRY_RUN_DIR : IMAGES_DIR, show.id));
    throw err;
  }
  if (show && show.id) {
    const images = result && result.images;
    if (dryRunMode && images && images._staged) finalizeStaged(images._staged, images);
    if (dryRunMode || !(images && images._staged && Object.keys(images._staged).length)) {
      sweepStagedCandidates(path.join(dryRunMode ? DRY_RUN_DIR : IMAGES_DIR, show.id));
    }
  }
  return result;
}

async function processOneShowInner(show, apiLookup, todayTixIds, badImagesOnly, verifyCtx) {
  // Skip pinned images — these were manually curated and must not be overwritten
  if (PINNED_IMAGES.has(show.id) && show.images?.thumbnail) {
    // BRO-9585: the pin lapses when TodayTix itself replaced the key art the row was pinned with.
    const tid = show.todaytixId || (todayTixIds.shows[show.id] && todayTixIds.shows[show.id].id);
    const apiEntry = tid && apiLookup && apiLookup._byId ? apiLookup._byId[tid] : null;
    const sources = (imageSourcesForApply || loadImageSources())[show.id];
    if (pinLapsesForKeyArtChange(sources, apiEntry) && !isRejectedTodayTixId(show, tid)) {
      console.log(`   PIN LAPSED — ${show.id}: TodayTix serves new key art, refreshing`);
    } else {
      console.log(`   PINNED — skipping ${show.id} (manually curated thumbnail)`);
      return null;
    }
  }

  // Guard: for closed shows with a newer production of the same title,
  // skip TodayTix sources (which return current production art) but still try
  // production-specific sources like IBDB, ShowScore, Google Images, and Playbill.
  // Logic lives in scripts/lib/canon-poster-art.js so it's unit-testable
  // without the network/API-key dependencies of this file (BRO-119).
  const newerProduction = findNewerSameTitleProduction(show, allShowsData.shows);
  // A closed London row with ANY same-city sibling of its title: TodayTix
  // serves the current production's art, which may be the older one too
  // (BRO-4851, Oedipus 2024/2025).
  const londonSibling = !newerProduction && show.status === 'closed' && todaytixMarket(show) === 'london'
    ? findOtherSameTitleProduction(show, allShowsData.shows, { sameMarket: true })
    : null;
  const skipTodayTix = !!(newerProduction || londonSibling);
  if (newerProduction) {
    console.log(`   ⚠ Newer production "${newerProduction.id}" exists — skipping TodayTix, trying IBDB/Google`);
  } else if (londonSibling) {
    console.log(`   ⚠ Same-title London production "${londonSibling.id}" exists — skipping TodayTix`);
  }

  let apiData = null;
  let todayTixInfo = null;

  if (!skipTodayTix) {
    // Try matching against TodayTix API data (instant, no HTTP call)
    const market = todaytixMarket(show);
    apiData = matchTodayTixShow(show.title, apiLookup, show.todaytixId, market, show);
    // BRO-8657: the row's pinned listing is off sale and the title found another one: take it only when it plays the
    // row's venue (the catalogue list carries no theater, so this asks the listing's own page, rarely: 2 of 409 rows).
    if (apiData && show.todaytixId && String(apiData.id) !== String(show.todaytixId)) {
      const why = pinnedListingConflict(show, apiData.id, await fetchTodayTixTheater(apiData.id));
      if (why) { console.log(`   ✗ TodayTix "${apiData.displayName}" skipped: ${why}`); apiData = null; }
    }

    // Cache API-discovered TodayTix ID
    if (apiData && apiData.id) {
      todayTixIds.shows[show.id] = { id: apiData.id, slug: null, market: apiData.market || market };
    }

    // When re-sourcing bad images, clear the cached TodayTix ID so we re-discover
    if (badImagesOnly && todayTixIds.shows[show.id]) {
      console.log(`   Clearing cached TodayTix ID for ${show.id} (re-discovering)`);
      delete todayTixIds.shows[show.id];
    }

    // A London show's cached id that predates market-aware discovery was
    // found through the NYC-only path (BRO-4401 review: 42 such entries
    // share their id with an NYC show — hadestown-west-end-2024 → the NYC
    // Hadestown). Treat it as stale and re-discover rather than build a
    // /london/ URL from a New York id.
    for (const cacheKey of [show.id, show.slug]) {
      const cached = cacheKey && todayTixIds.shows[cacheKey];
      if (market === 'london' && cached && !cached.market) {
        console.log(`   Discarding pre-market cached TodayTix ID ${cached.id} for ${cacheKey} (found via the NYC-only path) — re-discovering`);
        delete todayTixIds.shows[cacheKey];
      }
    }

    // If no API match, try page-scrape discovery
    todayTixInfo = todayTixIds.shows[show.id] || todayTixIds.shows[show.slug];

    // One TodayTix page is one production: a cached id another unrelated row
    // owns (todaytixIdOwner decides which) is a wrong match here. Drop it and
    // re-discover rather than serve that show's art (BRO-4996).
    if (todayTixInfo && isRejectedTodayTixId(show, todayTixInfo.id)) {
      console.log(`   Discarding cached TodayTix ID ${todayTixInfo.id} for ${show.id}: the row rejected that listing`);
      delete todayTixIds.shows[show.id];
      if (show.slug) delete todayTixIds.shows[show.slug];
      todayTixInfo = null;
    }
    if (todayTixInfo && !apiData) {
      const owner = todaytixIdOwner(show, todayTixInfo.id, todayTixIds.shows, allShowsData.shows);
      if (owner) {
        console.log(`   Discarding cached TodayTix ID ${todayTixInfo.id} for ${show.id}: it is ${owner}'s page`);
        delete todayTixIds.shows[show.id];
        if (show.slug) delete todayTixIds.shows[show.slug];
        todayTixInfo = null;
      }
    }

    if (!todayTixInfo && !apiData) {
      todayTixInfo = await discoverTodayTixId(show);
      if (todayTixInfo && isRejectedTodayTixId(show, todayTixInfo.id)) {
        console.log(`   ✗ Discovered TodayTix ID ${todayTixInfo.id} is one the row rejected — not using it`);
        todayTixInfo = null;
      }
      const owner = todayTixInfo && todaytixIdOwner(show, todayTixInfo.id, todayTixIds.shows, allShowsData.shows);
      // A SERP hit counts as a success only once it survives the owner check;
      // one thrown away here is a miss, so failures keep accumulating (BRO-4243).
      const serpOutcome = todaytixSerpHitOutcome(!!todayTixInfo && serpDiscoveredTodayTix.has(todayTixInfo), !!owner);
      if (serpOutcome !== null) noteSearchAttempt(attemptKey(TODAYTIX_SERP_TIER, show.id), serpOutcome);
      if (owner) {
        console.log(`   ✗ Discovered TodayTix ID ${todayTixInfo.id} is already ${owner}'s — not using it`);
        todayTixInfo = null;
      }
      if (todayTixInfo) {
        todayTixIds.shows[show.id] = todayTixInfo;
      }
    }
  }

  // Snapshot BEFORE fetching: several source paths write thumbnail.jpg/poster.jpg
  // to disk before Gemini verifies the candidate, so the failure path has to be
  // able to tell "art that was already archived" from "a candidate this run
  // wrote and then had rejected". Only the latter may be removed.
  const outputBase = dryRunMode ? DRY_RUN_DIR : IMAGES_DIR;
  const showImageDir = path.join(outputBase, show.id);
  const dirBefore = snapshotShowImageDir(showImageDir);

  // Fetch images: API data → page scrape → IBDB → Google Images → Playbill fallback.
  //
  // runFetchWithCleanup wraps this in try/finally so a throw between a mkdir
  // (~1629/1798) and its write — a sharp failure, an OOM, a disk error — still
  // reaches discardFailedFetchArtifacts instead of propagating straight out
  // (which would leave Promise.allSettled recording a rejection and the
  // freshly created EMPTY directory surviving as false coverage). See
  // scripts/lib/show-images.js for the cleanup logic and tests.
  inFlightFetches.set(show.id, { dir: showImageDir, dirBefore });
  const fetchOutcome = { searchErrored: false };
  let images;
  try {
    images = await runFetchWithCleanup(
      () => fetchShowImages(show, todayTixInfo, apiData, verifyCtx, fetchOutcome),
      showImageDir,
      dirBefore,
      show.id
    );
  } finally {
    inFlightFetches.delete(show.id);
    // This show is done (or failed): drop its deferred photos (they hold file bytes).
    if (verifyCtx?.productionPhotoFallbacks) {
      verifyCtx.productionPhotoFallbacks = verifyCtx.productionPhotoFallbacks.filter(f => f.showId !== show.id);
    }
  }

  if (!dryRunMode) noteNoReliableArtOutcome(show, images, verifyCtx);
  return { show, images, apiSourced: !!apiData, searchErrored: fetchOutcome.searchErrored };
}

// BRO-5022: persist "no reliable art" when the strict tier rejected every
// candidate and nothing else was found, so the --missing sweep and the
// imageless self-heal stop re-running the same search and taking the next
// wrong hit. A run that finds accepted art clears an old marker.
function noteNoReliableArtOutcome(show, images, verifyCtx) {
  const tally = verifyCtx?.strictTally?.[show.id];
  const outcome = noArtOutcome(show, images, tally, googleAttempts && googleAttempts[show.id]);
  if (!outcome) return;
  // Counted so the run saves shows.json even when no show got art.
  if (verifyCtx) verifyCtx.noArtChanged = (verifyCtx.noArtChanged || 0) + 1;
  if (outcome === 'clear') {
    delete show.noReliableArt;
    console.log(`   ✓ Cleared noReliableArt for ${show.id}`);
    return;
  }
  show.noReliableArt = buildNoReliableArtMarker(show, { reason: tally.rejected > 0 ? `${tally.rejected} Google Images candidate(s) failed the work/production check` : `Google Images returned no candidate on ${(googleAttempts && googleAttempts[show.id] && googleAttempts[show.id].zeroResults) || 0} consecutive attempts` });
  console.log(`   ⊘ Marked ${show.id} noReliableArt (${tally.rejected > 0 ? `${tally.rejected} candidate(s) rejected` : 'zero-result search'}); sweeps skip it until title/venue/date change or --retry-no-art`);
}

// Process shows in batches with concurrency.
// API-sourced shows (instant) are separated from scrape-needing shows.
// checkpoint() is called every 25 shows to save progress to disk.
async function processShowsConcurrently(shows, apiLookup, todayTixIds, badImagesOnly, concurrency, verifyCtx, checkpoint, maxRuntimeMin = 0) {
  const startTime = Date.now();
  const results = { success: [], failed: [], unavailable: [], skipped: [] };

  // Separate API-matched shows (instant, no rate limit needed) from scrape-needed shows
  const apiShows = [];
  const scrapeShows = [];
  for (const show of shows) {
    const apiData = matchTodayTixShow(show.title, apiLookup, show.todaytixId, todaytixMarket(show), show);
    if (apiData) {
      apiShows.push(show);
    } else {
      scrapeShows.push(show);
    }
  }

  // When verification is active, reduce scrape concurrency to avoid overwhelming Gemini rate limiter
  const scrapeConcurrency = verifyCtx ? Math.min(concurrency, 2) : concurrency;

  console.log(`  API-matched (instant): ${apiShows.length} shows`);
  console.log(`  Need scraping: ${scrapeShows.length} shows`);
  console.log(`  Concurrency: ${scrapeConcurrency}${verifyCtx ? ` (reduced from ${concurrency} for LLM verification)` : ''}\n`);

  // Process API-matched shows first (fast, no rate limiting, no verification needed)
  for (const show of apiShows) {
    // BRO-7560: a refused listing now falls through to the paid tiers, so this phase can run long too.
    if (maxRuntimeMin > 0 && (Date.now() - startTime) / 60000 >= maxRuntimeMin) {
      console.log(`\n  Max runtime reached in the API phase (${maxRuntimeMin} min). Remaining shows are picked up next run.`);
      return results;
    }
    const result = await processOneShow(show, apiLookup, todayTixIds, badImagesOnly, verifyCtx);
    if (result && result.images) {
      if (!dryRunMode) applyImages(result.show, result.images);
      if (dryRunMode) dryRunResults.push({ showId: result.show.id, title: result.show.title, currentThumbnail: result.show.images?.thumbnail || null, newImages: result.images, source: result.apiSourced ? 'TodayTix API' : 'scrape' });
    }
    recordImageFetchOutcome(results, show, { status: 'fulfilled', value: result }, console.log);
  }

  if (apiShows.length > 0) {
    console.log(`\n--- API phase done: ${results.success.length} success ---\n`);
  }

  // Process scrape-needed shows with concurrency
  let processed = 0;
  let stoppedEarly = false;
  for (let i = 0; i < scrapeShows.length; i += scrapeConcurrency) {
    // Check time budget before each batch
    if (maxRuntimeMin > 0) {
      const elapsedMin = (Date.now() - startTime) / 60000;
      if (elapsedMin >= maxRuntimeMin) {
        console.log(`\n  Max runtime reached (${Math.round(elapsedMin)}/${maxRuntimeMin} min). Stopping gracefully.`);
        console.log(`  Processed ${processed}/${scrapeShows.length} scrape shows. Remaining will be picked up next run.`);
        stoppedEarly = true;
        break;
      }
    }
    const batch = scrapeShows.slice(i, i + scrapeConcurrency);
    const batchResults = await Promise.allSettled(
      // Apply each show's result the moment ITS fetch settles, not after the
      // whole batch: if a batch-mate hangs and the run watchdog fires, a show
      // that already finished must be in shows.json before the checkpoint,
      // or its files land on disk with no row pointing at them — the exact
      // "art in the dir, nothing in shows.json" false coverage
      // show-images.js exists to prevent (review finding, BRO-4401).
      batch.map(show => processOneShow(show, apiLookup, todayTixIds, badImagesOnly, verifyCtx).then((v) => {
        if (v && v.images && !dryRunMode) {
          applyImages(v.show, v.images);
          v.applied = true;
        }
        return v;
      }))
    );

    for (const [index, settled] of batchResults.entries()) {
      if (settled.status === 'fulfilled' && settled.value && settled.value.images) {
        if (!dryRunMode && !settled.value.applied) applyImages(settled.value.show, settled.value.images);
        if (dryRunMode) dryRunResults.push({ showId: settled.value.show.id, title: settled.value.show.title, currentThumbnail: settled.value.show.images?.thumbnail || null, newImages: settled.value.images, source: settled.value.apiSourced ? 'TodayTix API' : 'scrape' });
      }
      recordImageFetchOutcome(results, batch[index], settled, console.log);
    }

    processed += batch.length;
    if (scrapeShows.length > scrapeConcurrency) {
      console.log(`   [${processed}/${scrapeShows.length}] ${results.success.length} success, ${results.failed.length} failed, ${results.unavailable.length} awaiting art`);
    }

    // Checkpoint every 25 shows to save progress (protects against timeout)
    if (!dryRunMode && checkpoint && processed % 25 < scrapeConcurrency && (results.success.length > 0 || verifyCtx?.noArtChanged > 0)) {
      console.log(`\n   💾 CHECKPOINT at ${processed}/${scrapeShows.length} — saving progress...`);
      saveTodayTixIds(todayTixIds);
      if (ibdbImageCache) saveIbdbImageCache(ibdbImageCache);
      checkpoint();
    }

    // Rate limit between batches (not between individual shows within a batch)
    if (i + scrapeConcurrency < scrapeShows.length) {
      await sleep(2000);
    }
  }

  // Final save of caches (skip in dry-run mode)
  if (!dryRunMode) {
    saveTodayTixIds(todayTixIds);
    if (ibdbImageCache) saveIbdbImageCache(ibdbImageCache);
  }

  return results;
}

// Every show in the run, for applyImages' cross-show path guard (lineage links).
let allShowsForImageGuard = [];
// Source URL -> show ids recording it, from image-sources.json plus what this
// run accepted (BRO-4996). Built on first use.
let sharedSourceIndex = null;
function sourceIndexForRun() {
  if (!sharedSourceIndex) {
    sharedSourceIndex = buildSourceIndex(imageSourcesForApply || loadImageSources(), allShowsForImageGuard);
  }
  return sharedSourceIndex;
}

// Formats of a fetch result whose source (a CDN URL, or the URL a local file
// was downloaded from) another unrelated show owns, or that is a known
// placeholder: [{ format, url, reason, owner?, path? }].
function sharedSourceProblems(images, show) {
  const index = sourceIndexForRun();
  const { dropped } = stripConflictingSources(show.id, images, index, allShowsForImageGuard);
  for (const [format, e] of Object.entries((images && images._fileSources) || {})) {
    const c = e && sourceConflict(show.id, e.source, index, allShowsForImageGuard);
    if (c && images[format] === e.path) dropped.push({ format, url: e.source, path: e.path, ...c });
  }
  return dropped;
}

const describeSharedSource = (d) => `${d.format} source is ${d.reason === 'placeholder' ? 'a known placeholder image' : `already ${d.owner}'s art`} — ${d.url}`;
// data/image-sources.json, loaded by main for real runs (null in dry runs):
// applyImages reads it to decide what to keep and records the files it writes.
let imageSourcesForApply = null;
let heroOnlyIds = new Set(); // BRO-8657: rows the --missing sweep picked only for a hero (selectShowsToFetch)

// Apply fetched images to a show object, preserving existing local images
// when the new fetch doesn't provide a replacement.
function applyImages(show, images) {
  // A local file whose recorded source a person rejected for this show is
  // never kept over a re-fetch (BRO-4901: Kyoto and the West End Gatsby kept
  // their New York banners when a re-fetch found a poster but no hero).
  const sources = imageSourcesForApply || {};
  const before = { ...(show.images || {}) };
  if (heroOnlyIds.has(show.id)) restrictToHero(show, images, { discard: discardStaged });
  const existingThumb = show.images?.thumbnail;
  const hasLocalThumb = existingThumb && existingThumb.startsWith('/images/');
  const newThumbIsNative = isNativeSquareUrl(images.thumbnail);

  if (hasLocalThumb && !newThumbIsNative) {
    if (keepExistingImage(show, 'thumbnail', sources)) {
      console.log(`   ⚠ Keeping existing local thumbnail for ${show.id} (new source is poster crop)`);
      images.thumbnail = existingThumb;
      // The candidate is not what the row serves: drop it and its source (BRO-4906).
      if (discardStaged(images._staged, 'thumbnail') && images._fileSources) delete images._fileSources.thumbnail;
    } else {
      console.log(`   ✗ Not keeping existing local thumbnail for ${show.id}: its recorded source is rejected for this show`);
    }
  }

  // Preserve existing local images when the new fetch returns null.
  // This prevents re-runs from wiping previously-downloaded hero/poster files.
  for (const format of ['hero', 'poster', 'thumbnail']) {
    const existing = show.images?.[format];
    if (!images[format] && existing && existing.startsWith('/images/')) {
      if (keepExistingImage(show, format, sources)) {
        console.log(`   ⚠ Keeping existing local ${format} for ${show.id} (new source is null)`);
        images[format] = existing;
      } else {
        console.log(`   ✗ Dropping existing local ${format} for ${show.id}: its recorded source is rejected for this show`);
      }
    }
  }

  const fileSources = images._fileSources;
  const staged = images._staged;

  // Strip internal underscore-prefixed fields before writing to shows.json
  // (_verifyBuffer, _remainingCandidates are already stripped in verifyAndCollect,
  //  but _hasNativeSquare and any future internal fields need this safety net)
  for (const key of Object.keys(images)) {
    if (key.startsWith('_')) delete images[key];
  }

  // BRO-4380 backstop: never persist a path under another show's image dir
  // unless the two are linked productions (or allowlisted). Also a fresh object,
  // so no two shows ever share one images object by reference.
  const { images: safe, dropped } = stripCrossShowImages(show.id, { ...images }, allShowsForImageGuard);
  for (const d of dropped) {
    console.log(`   ✗ Refusing ${d.key} for ${show.id}: ${d.path} belongs to ${d.owner}`);
  }
  // BRO-4996 backstop for every tier (the TodayTix API, Playbill and
  // production-photo paths never pass verifyAndCollect): never persist a
  // source another unrelated show owns, or a placeholder. A file this fetch
  // wrote from such a source is deleted, not left for the orphan fix.
  // The row's earlier local file stays when it is still intact (written to
  // another path) and keepable, so a refusal never costs the owner its art.
  for (const d of sharedSourceProblems({ ...safe, _fileSources: fileSources }, show)) {
    console.log(`   ✗ Refusing ${describeSharedSource(d)} for ${show.id}`);
    const prior = before[d.format];
    // A staged candidate never touched the live file, so the prior one at the
    // same path is still intact (BRO-4906); only the stage file goes.
    const wasStaged = discardStaged(staged, d.format);
    if (wasStaged && fileSources) delete fileSources[d.format];
    const priorIntact = typeof prior === 'string' && prior.startsWith('/images/') && (prior !== d.path || wasStaged);
    safe[d.format] = priorIntact && keepExistingImage(show, d.format, sources) ? prior : null;
    // d.path holds the bytes this fetch wrote from the refused source.
    if (d.path && !wasStaged) {
      try { fs.unlinkSync(path.join(__dirname, '..', 'public', d.path)); } catch {}
    }
  }
  // BRO-7846 backstop for every tier (trusted tiers skip verifyAndCollect):
  // a fresh candidate whose source is refused for this row (rejected, or
  // TodayTix art on a row that closed before TodayTix sold tickets) is
  // dropped. The prior file stays when intact and keepable.
  for (const format of ['hero', 'poster', 'thumbnail']) {
    const p = safe[format];
    if (typeof p !== 'string' || !p) continue;
    const st = staged && staged[format] && staged[format].local === p ? staged[format] : null;
    const fe = fileSources && fileSources[format];
    // Untouched unless staged, or this fetch wrote the file in place (regional tier).
    if (!st && p === before[format] && !(fe && fe.path === p)) continue;
    const src = freshSourceFor(format, p, fileSources);
    const why = refusedSourceReason(show, src);
    if (!why) continue;
    console.log(`   ✗ Refusing ${format} for ${show.id}: ${why} (${String(src).slice(0, 90)})`);
    const prior = before[format];
    const wasStaged = discardStaged(staged, format);
    if (wasStaged && fileSources) delete fileSources[format];
    const priorIntact = typeof prior === 'string' && prior.startsWith('/images/') && (prior !== p || wasStaged);
    safe[format] = priorIntact && keepExistingImage(show, format, sources) ? prior : null;
    if (!wasStaged && p.startsWith('/images/')) { try { fs.unlinkSync(path.join(__dirname, '..', 'public', p)); } catch {} }
  }
  // BRO-7390 byte-level backstop: a fresh candidate whose bytes an unrelated
  // show already serves (same stock/venue photo fetched under another URL) is
  // refused here, not logged after the fact. The prior file stays when intact.
  for (const format of ['hero', 'poster', 'thumbnail']) {
    const p = safe[format];
    if (typeof p !== 'string' || !p.startsWith('/images/')) continue;
    const st = staged && staged[format] && staged[format].local === p ? staged[format] : null;
    if (!st && p === before[format]) continue; // not touched by this fetch
    let bytes = st ? st.bytes : null;
    if (!bytes) { try { bytes = fs.readFileSync(path.join(__dirname, '..', 'public', p)); } catch { continue; } }
    const owner = findContentOwner(show.id, bytes, allShowsForImageGuard, path.join(__dirname, '..', 'public'));
    if (!owner) continue;
    console.log(`   ✗ Refusing ${format} for ${show.id}: byte-identical to ${owner}'s art (${p})`);
    const prior = before[format];
    const wasStaged = discardStaged(staged, format);
    if (wasStaged && fileSources) delete fileSources[format];
    const priorIntact = typeof prior === 'string' && prior.startsWith('/images/') && (prior !== p || wasStaged);
    safe[format] = priorIntact && keepExistingImage(show, format, sources) ? prior : null;
    if (!wasStaged) { try { fs.unlinkSync(path.join(__dirname, '..', 'public', p)); } catch {} }
  }
  // Write surviving verified candidates, release the rest (BRO-179).
  if (staged) {
    const servedStaged = Object.keys(staged).filter((f) => safe[f] === staged[f].local);
    const { discarded } = finalizeStaged(staged, safe);
    sweepStagedCandidates(path.join(IMAGES_DIR, show.id));
    // A served candidate whose rename failed: the live file still holds the
    // old bytes (or nothing), so keep the old path and don't record the
    // Google source for it.
    for (const f of servedStaged.filter((x) => discarded.includes(x))) {
      safe[f] = show.images ? show.images[f] ?? null : null;
      if (fileSources) delete fileSources[f];
    }
  }
  show.images = safe;
  // Files this fetch wrote and the row now serves: record where they came from,
  // so image-sources.json never describes bytes that were replaced (BRO-4901).
  if (imageSourcesForApply && fileSources) recordFileSources(imageSourcesForApply, { ...safe, _fileSources: fileSources });
  // Later shows in this run may not take what this one now uses.
  if (sharedSourceIndex) {
    for (const f of ['poster', 'thumbnail', 'hero']) {
      addToSourceIndex(sharedSourceIndex, show.id, safe[f]);
      if (fileSources?.[f] && safe[f] === fileSources[f].path) addToSourceIndex(sharedSourceIndex, show.id, fileSources[f].source);
    }
  }
}

// Generate a phone-friendly HTML comparison page for dry-run results
function generateComparisonPage(results) {
  const htmlPath = path.join(DRY_RUN_DIR, 'comparison.html');
  const showCards = results.map(r => {
    const currentSrc = r.currentThumbnail
      ? (r.currentThumbnail.startsWith('http') ? r.currentThumbnail : `../../public${r.currentThumbnail}`)
      : '';
    const newSrc = `${r.showId}/thumbnail.jpg`;
    return `
    <div class="card">
      <h3>${r.title} <span class="show-id">(${r.showId})</span></h3>
      <div class="images">
        <div class="img-box">
          <div class="label">Current</div>
          ${currentSrc ? `<img src="${currentSrc}" onerror="this.src='';this.alt='(missing)'" />` : '<div class="placeholder">No image</div>'}
        </div>
        <div class="img-box">
          <div class="label">New Candidate</div>
          <img src="${newSrc}" onerror="this.src='';this.alt='(failed to load)'" />
        </div>
      </div>
      <div class="meta">Source: ${r.source || 'unknown'}</div>
    </div>`;
  }).join('\n');
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Image Pipeline v7 - Dry Run Comparison</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #1a1a2e; color: #e0e0e0; padding: 20px; }
  h1 { text-align: center; margin-bottom: 8px; color: #fff; }
  .subtitle { text-align: center; color: #888; margin-bottom: 24px; }
  .card { background: #16213e; border-radius: 12px; padding: 16px; margin-bottom: 20px; }
  .card h3 { margin-bottom: 12px; font-size: 16px; }
  .show-id { color: #666; font-weight: normal; font-size: 12px; }
  .images { display: flex; gap: 12px; }
  .img-box { flex: 1; text-align: center; }
  .img-box img { width: 100%; max-width: 300px; border-radius: 8px; border: 2px solid #333; }
  .label { font-size: 12px; color: #aaa; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 1px; }
  .placeholder { width: 100%; max-width: 300px; height: 200px; background: #0f3460; border-radius: 8px; display: flex; align-items: center; justify-content: center; color: #666; margin: 0 auto; }
  .meta { margin-top: 8px; font-size: 12px; color: #666; }
  @media (max-width: 600px) { .images { flex-direction: column; align-items: center; } }
</style>
</head><body>
<h1>Image Pipeline v7 - Dry Run</h1>
<p class="subtitle">${results.length} candidates - ${new Date().toISOString().split('T')[0]}</p>
${showCards}
</body></html>`;
  fs.writeFileSync(htmlPath, html);
  console.log(`Comparison page: ${htmlPath}`);
}

// ---------------------------------------------------------------------------
// --full-size-posters (BRO-6393): social cards need a portrait poster at least
// 440 px wide, and many recent shows only have a 160-200 px site file. For each
// show the social ledger holds, then each opening in the next 14 days, then each
// that opened in the last 90 days, whose current poster candidates are all too
// small, try in order: TodayTix (id, else title search in the show's city), the
// official site's own page, the show's page on the venue site, Mezzanine. The
// first image that is big enough (never upscaled) AND passes the Gemini art
// check is recorded in data/full-size-posters.json, which only
// scripts/social-autopost/art.js reads. Site files and shows.json are untouched.
// ---------------------------------------------------------------------------
const MAX_ART_CHECKS_PER_SHOW = 6;

async function fullSizePosterUrls(show, apiLookup, todayTixIds) {
  const fsp = require('./lib/full-size-poster');
  const { pageImageUrls } = require('./lib/tour-art');
  const out = [];
  const add = (url, source) => { const u = fsp.originalUrl(url); if (u && !out.some(o => o.url === u)) out.push({ url: u, source }); };

  // 1. TodayTix: the show's id, else a title match in the show's own city.
  let tt = null;
  const ttIdRaw = show.todaytixId || todayTixIds.shows?.[show.id]?.id;
  const ttId = isRejectedTodayTixId(show, ttIdRaw) ? null : ttIdRaw;
  if (ttId && apiLookup._byId?.[ttId]) tt = apiLookup._byId[ttId];
  else if (!ttId) tt = matchTodayTixShow(show.title, apiLookup, null, todaytixMarket(show), show);
  if (tt && tt.poster) add(tt.poster, `todaytix:${tt.id}`);
  else if (ttId) { const u = await fsp.todaytixPosterUrl(ttId, show.title); if (u) add(u, `todaytix:${ttId}`); }

  // 2-3. Official site page, then the show's page on the venue site.
  const pages = [];
  const roots = [];
  if (show.officialUrl) (fsp.isSiteRoot(show.officialUrl) ? roots : pages).push(show.officialUrl);
  const reader = venueReaderUrl(show.venue);
  if (reader) roots.push(reader);
  for (const p of pages) {
    try { for (const u of pageImageUrls(await fetchPageWithFallback(p), p)) add(u, 'official site'); } catch (e) { console.log(`   ⚠ official site: ${e.message.slice(0, 60)}`); }
  }
  for (const r of roots) {
    try {
      const link = fsp.findShowLink(await fetchPageWithFallback(r), r, show.title);
      if (!link) continue;
      for (const u of pageImageUrls(await fetchPageWithFallback(link), link)) add(u, `venue page ${link}`);
      break;
    } catch (e) { console.log(`   ⚠ venue page: ${e.message.slice(0, 60)}`); }
  }

  // 4. Mezzanine originals (the same production pick the main fetch uses).
  try {
    const { byNormTitle } = await loadMezzanineProductions();
    const cands = byNormTitle.get(normalizeMezzTitle(show.title)) || [];
    if (cands.length) {
      if (!mezzVenueCity) mezzVenueCity = buildVenueCityIndex(allShowsData ? allShowsData.shows : []);
      const { candidate } = pickMezzanineCandidate(show, cands, mezzVenueCity);
      if (candidate) add(candidate.artUrl, 'mezzanine');
    }
  } catch (e) { console.log(`   ⚠ Mezzanine: ${e.message.slice(0, 60)}`); }
  return out;
}

let venueReaderIndex = null;
/** The what's-on page of the venue reader (scripts/lib/venue-listing-discover.js) covering this venue, or null. */
function venueReaderUrl(venue) {
  const { OB_VENUE_CONFIGS, OWE_VENUE_CONFIGS } = require('./lib/venue-listing-discover');
  const { readerKeys, findReaderFor } = require('./lib/ob-venue-reader-coverage');
  const configs = [...OB_VENUE_CONFIGS, ...OWE_VENUE_CONFIGS];
  if (!venueReaderIndex) venueReaderIndex = readerKeys(configs, { otherReaders: [] });
  const name = venue ? findReaderFor(venue, venueReaderIndex) : null;
  const cfg = name && configs.find(c => c.name === name);
  return cfg && /^https?:/.test(cfg.url || '') ? cfg.url : null;
}

async function runFullSizePosterPass(allShows, apiLookup, todayTixIds, { showFilterIds, limit, dryRun, deadlineMs }) {
  const fsp = require('./lib/full-size-poster');
  const sharp = require('sharp');
  const { createRateLimiter } = require('./lib/verify-image');
  const rateLimiter = createRateLimiter(15);
  const today = new Date().toISOString().slice(0, 10);
  const sources = loadImageSources();
  const fullSize = fsp.loadFullSizePosters();
  fullSize._tried = fullSize._tried || {};
  let ledger = {};
  try { ledger = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'social-autopost-ledger.json'), 'utf8')); } catch { /* no ledger */ }
  const ordered = showFilterIds
    ? allShows.filter(s => showFilterIds.has(s.id) || showFilterIds.has(s.slug))
    : fsp.orderShowsForPosterSearch(allShows, { today, waiting: fsp.waitingForPosterIds(ledger) });
  const ttIds = todayTixIds.shows || {};
  const usedUrls = new Map(Object.entries(fullSize).filter(([k, v]) => k !== '_tried' && v && v.url).map(([k, v]) => [v.url, k]));
  const stats = { checked: 0, alreadyOk: 0, found: 0, notFound: 0, skippedRecent: 0 };
  const notFound = [];

  for (const show of ordered) {
    if (stats.checked >= limit) break;
    if (deadlineMs && Date.now() > deadlineMs) { console.log('⏱ max runtime reached, stopping'); break; }
    if (!showFilterIds && fsp.recentlyTried(show.id, fullSize, today)) { stats.skippedRecent++; continue; }

    // Does a current candidate already pass the size rule? (art.js still vision-checks it at post time.)
    let ok = false;
    for (const c of fsp.posterCandidates(show, { sources, fullSize, todaytixIds: ttIds })) {
      const buf = await fsp.loadPosterBuffer(c);
      if (!buf) continue;
      try { if (fsp.isUsablePoster(await sharp(buf).metadata())) { ok = true; break; } } catch { /* not an image */ }
    }
    if (ok) { stats.alreadyOk++; continue; }

    stats.checked++;
    console.log(`\n🖼  ${show.id} — searching for a full-size poster`);
    let hit = null;
    let artChecks = 0;
    for (const cand of await fullSizePosterUrls(show, apiLookup, todayTixIds)) {
      if (isRejectedImage({ poster: cand.url }, show)) { console.log(`   ✗ rejected for this show: ${cand.url.slice(0, 90)}`); continue; }
      const owner = usedUrls.get(cand.url);
      if (owner && owner !== show.id) { console.log(`   ✗ already ${owner}'s poster: ${cand.url.slice(0, 90)}`); continue; }
      let buf;
      try { buf = await downloadImageDirect(cand.url); } catch (e) { console.log(`   ⚠ ${cand.source}: ${e.message}`); continue; }
      let meta;
      try { meta = await sharp(buf).metadata(); } catch { console.log(`   ⚠ ${cand.source}: not an image`); continue; }
      if (!fsp.isUsablePoster(meta)) { console.log(`   ✗ ${cand.source}: ${meta.width}x${meta.height} too small or not portrait`); continue; }
      if (artChecks >= MAX_ART_CHECKS_PER_SHOW) break;
      artChecks++;
      const verdict = await fsp.verifyPosterArt(show, await sharp(buf).rotate().png().toBuffer(), { rateLimiter });
      if (!verdict.ok) { console.log(`   ✗ ${cand.source}: art not confirmed (${verdict.reason})`); continue; }
      hit = { url: cand.url, source: cand.source, width: meta.width, height: meta.height, verifiedAt: today };
      break;
    }
    if (hit) {
      console.log(`   ✓ ${hit.width}x${hit.height} from ${hit.source}: ${hit.url.slice(0, 100)}`);
      fullSize[show.id] = hit;
      delete fullSize._tried[show.id];
      usedUrls.set(hit.url, show.id);
      stats.found++;
    } else {
      console.log('   ✗ no full-size poster found');
      fullSize._tried[show.id] = today;
      notFound.push(show.id);
      stats.notFound++;
    }
    if (!dryRun) fsp.saveFullSizePosters(fullSize); // checkpoint per show
  }

  console.log('\n' + '='.repeat(60));
  console.log(`FULL-SIZE POSTERS: searched ${stats.checked}, found ${stats.found}, not found ${stats.notFound}, already big enough ${stats.alreadyOk}, skipped (tried < 3 days ago) ${stats.skippedRecent}${dryRun ? ' [dry-run, nothing written]' : ''}`);
  if (notFound.length) console.log(`Still without a full-size poster: ${notFound.join(' ')}`);
}

async function main() {
  const args = process.argv.slice(2);
  // --help/-h checked BEFORE loadShows/any fetch/any write (cousin of
  // #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(args)) { console.log(USAGE); return; }
  const showFilter = args.find(a => a.startsWith('--show='))?.split('=')[1];
  // BRO-2672: --show= now accepts a comma-separated list (the batched
  // fetch-all-image-formats.yml dispatch forwards inputs.show_id verbatim
  // as --show=id1,id2,...). showFilter itself stays the raw string/undefined
  // so every existing `!showFilter`/truthy check below is unaffected —
  // showFilterIds is a separate Set used only for id/slug membership.
  const showFilterIds = showFilter
    ? new Set(showFilter.split(',').map(s => s.trim()).filter(Boolean))
    : null;
  const onlyMissing = args.includes('--missing') || args.includes('--missing-only');
  // Targeted runs (--show=, incl. the bounded audit-imageless self-heal
  // dispatches) always search: the backoff is for the recurring --missing sweep.
  forceGoogle = args.includes('--force-google') || !!showFilter;
  const badImagesOnly = args.includes('--bad-images');
  // BRO-5022: rows marked noReliableArt are skipped by every selection mode
  // (the sweep, the self-heal's --show= batches) unless asked for explicitly.
  const retryNoArt = args.includes('--retry-no-art');
  const concurrency = parseInt(args.find(a => a.startsWith('--concurrency='))?.split('=')[1] || '5', 10);
  // Verification is ON by default — use --no-verify to skip (faster but less safe)
  const verifyEnabled = !args.includes('--no-verify');
  const isDryRun = args.includes('--dry-run');
  const auditExisting = args.includes('--audit-existing');
  const refetchFlagged = args.includes('--flagged');
  const maxRuntimeMin = parseInt(args.find(a => a.startsWith('--max-runtime='))?.split('=')[1] || '0', 10);

  if (isDryRun) {
    dryRunMode = true;
    dryRunResults = [];
    fs.mkdirSync(DRY_RUN_DIR, { recursive: true });
    console.log(`DRY-RUN MODE: Images saved to ${DRY_RUN_DIR}, shows.json NOT modified`);
  }

  if (!SCRAPINGBEE_API_KEY && !SCRAPINGDOG_API_KEY && !BRIGHTDATA_TOKEN && !auditExisting) {
    console.error('ERROR: Set SCRAPINGDOG_API_KEY, SCRAPINGBEE_API_KEY or BRIGHTDATA_TOKEN environment variable');
    process.exit(1);
  }
  if (!SCRAPINGBEE_API_KEY) {
    console.log('⚠ SCRAPINGBEE_API_KEY not set — using Bright Data only');
  }
  if (BRIGHTDATA_TOKEN) {
    console.log('Bright Data fallback: ENABLED');
  }

  // Credit preflight — caches the ScrapingBee balance ONCE so fetchPage()
  // skips a known-exhausted key from the first call instead of discovering
  // it via a 401 on every show (task #688: 135 SB 401s in one run before
  // this existed). A degraded provider isn't fatal — fetchPage() still has
  // Bright Data/Scrapingdog/Playwright — so this only logs, never aborts.
  if (!auditExisting && SCRAPINGBEE_API_KEY) {
    try {
      const sbOk = await checkScrapingBeeCredits();
      console.log(sbOk
        ? '  ScrapingBee credit preflight: OK'
        : '  ⚠ ScrapingBee credit preflight: LOW/exhausted — fetchPage() will skip SB for this run');
    } catch (e) {
      console.log(`  ⚠ ScrapingBee credit preflight check failed (${e.message}) — continuing`);
    }
  }

  // Initialize LLM verification gate (on by default)
  let verifyCtx = null;
  if (verifyEnabled) {
    const { createRateLimiter } = require('./lib/verify-image');
    verifyCtx = { rateLimiter: createRateLimiter(15), verified: 0, rejected: 0, uncertain: 0, lastResort: 0, productionPhotos: 0 };
    console.log('Image verification: ENABLED (Gemini 2.0 Flash) — use --no-verify to skip');
  } else {
    console.log('Image verification: DISABLED (--no-verify flag)');
  }

  console.log('='.repeat(60));
  console.log('AUTO-FETCH SHOW IMAGES');
  if (badImagesOnly) console.log('MODE: Re-sourcing shows with bad (identical Playbill) images');
  console.log('='.repeat(60));

  const showsData = loadShows();
  allShowsForImageGuard = showsData.shows;
  allShowsData = showsData;
  if (!dryRunMode) imageSourcesForApply = loadImageSources();

  // ============================================================
  // AUDIT-EXISTING MODE: Scan current images through Gemini (REPORT-ONLY)
  // ============================================================
  if (auditExisting) {
    console.log('\n' + '='.repeat(60));
    console.log('AUDIT EXISTING IMAGES (REPORT-ONLY)');
    console.log('='.repeat(60));

    const { verifyImage, createRateLimiter } = require('./lib/verify-image');
    const rateLimiter = createRateLimiter(15);
    const flagged = [];
    const passed = [];
    const errors = [];
    let scanned = 0;

    const showsToAudit = showFilterIds
      ? showsData.shows.filter(s => showFilterIds.has(s.id) || showFilterIds.has(s.slug))
      : showsData.shows.filter(s => s.images?.thumbnail);

    console.log(`Scanning ${showsToAudit.length} shows with thumbnails...\n`);

    for (const show of showsToAudit) {
      const thumb = show.images?.thumbnail;
      if (!thumb) continue;
      scanned++;
      let imageBuffer;
      try {
        if (thumb.startsWith('/images/')) {
          const localPath = path.join(__dirname, '..', 'public', thumb);
          if (!fs.existsSync(localPath)) {
            errors.push({ showId: show.id, error: `File not found: ${localPath}` });
            continue;
          }
          imageBuffer = fs.readFileSync(localPath);
        } else if (thumb.startsWith('http')) {
          const resp = await fetch(thumb, { signal: AbortSignal.timeout(15000) });
          if (!resp.ok) { errors.push({ showId: show.id, error: `HTTP ${resp.status}` }); continue; }
          imageBuffer = Buffer.from(await resp.arrayBuffer());
        } else {
          errors.push({ showId: show.id, error: `Unknown format: ${thumb}` });
          continue;
        }
      } catch (err) { errors.push({ showId: show.id, error: err.message }); continue; }

      const year = show.openingDate ? show.openingDate.substring(0, 4) : null;
      const result = await verifyImage(imageBuffer, show.title, {
        year,
        market: resolveMarketSlug(show.category, show.market),
        venue: show.venue,
        rateLimiter,
      });

      if (result.match === false && (result.confidence === 'high' || result.confidence === 'medium')) {
        console.log(`  ✗ FLAGGED: ${show.id} — ${result.description} [${result.issues.join(', ')}]`);
        flagged.push({ showId: show.id, title: show.title, thumbnail: thumb, verifyResult: result });
      } else {
        passed.push(show.id);
        if (scanned % 50 === 0) console.log(`  ... ${scanned}/${showsToAudit.length} scanned, ${flagged.length} flagged`);
      }
    }

    const report = { timestamp: new Date().toISOString(), pipelineVersion: 'v7', totalScanned: scanned, flagged, passedCount: passed.length, errors };
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    const reportPath = path.join(AUDIT_DIR, 'existing-image-audit.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

    console.log('\n' + '='.repeat(60));
    console.log('AUDIT RESULTS');
    console.log('='.repeat(60));
    console.log(`Scanned: ${scanned}\nPassed: ${passed.length}\nFlagged: ${flagged.length}\nErrors: ${errors.length}`);
    console.log(`\nReport saved to: ${reportPath}`);
    if (flagged.length > 0) {
      console.log('\nFlagged shows:');
      for (const f of flagged) console.log(`  ${f.showId}: ${f.verifyResult.description} [${f.verifyResult.issues.join(', ')}]`);
    }
    return;
  }

  const todayTixIds = loadTodayTixIds();

  // Batch-fetch all active NYC shows from TodayTix API (free, no ScrapingBee needed)
  let apiLookup = {};
  try {
    apiLookup = await fetchAllTodayTixShows();
  } catch (err) {
    console.log(`TodayTix API unavailable: ${err.message}`);
    console.log('  Falling back to page-scrape method for all shows.\n');
  }

  if (args.includes('--full-size-posters')) {
    const limit = parseInt(args.find(a => a.startsWith('--limit='))?.split('=')[1] || '80', 10);
    await runFullSizePosterPass(showsData.shows, apiLookup, todayTixIds, {
      showFilterIds, limit, dryRun: isDryRun,
      deadlineMs: maxRuntimeMin > 0 ? Date.now() + maxRuntimeMin * 60000 : 0,
    });
    try { await Promise.race([scraper.cleanup(), new Promise((resolve) => setTimeout(resolve, 15000).unref())]); } catch { /* courtesy close */ }
    process.exit(0);
  }

  // Filter shows - include all statuses when fetching missing, bad-images, or specific shows
  let shows = showsData.shows;
  if (!onlyMissing && !badImagesOnly && !showFilter && !refetchFlagged) {
    shows = shows.filter(s => s.status === 'open' || s.status === 'previews');
  }

  if (showFilterIds) {
    shows = shows.filter(s => showFilterIds.has(s.id) || showFilterIds.has(s.slug));
    console.log(`Filtering to ${showFilterIds.size} show(s): ${showFilter}`);
    // BRO-2672: a batched --show= carries ids straight from a dispatch input
    // (no upstream validation that each id still exists in shows.json). A
    // stale/misspelled id silently disappearing from the batch would mean
    // that show's images never get fetched with no signal anywhere — call
    // it out so it doesn't read as "the whole batch is being handled".
    const matched = new Set([...shows.map(s => s.id), ...shows.map(s => s.slug)]);
    const unmatched = [...showFilterIds].filter(id => !matched.has(id));
    if (unmatched.length) {
      console.warn(`⚠ ${unmatched.length} requested id(s) matched no show and will be SKIPPED: ${unmatched.join(',')}`);
    }
  }

  // FILL-HEROES MODE: Find shows with poster/thumbnail but no hero, fill from Theatr/TodayTix
  const fillHeroes = args.includes('--fill-heroes');
  if (fillHeroes) {
    // Include all statuses — hero gaps exist across all eras
    shows = showsData.shows;
    shows = shows.filter(s => {
      if (isTourShow(s)) return false; // tours inherit the parent's art (BRO-4262)
      if (!s.images) return false;
      const hasThumbOrPoster = s.images.thumbnail || s.images.poster;
      const hasHero = s.images.hero;
      return hasThumbOrPoster && !hasHero;
    });
    console.log(`Fill-heroes mode: ${shows.length} shows have poster/thumbnail but no hero`);

    // Quick pass: try Theatr and TodayTix API only (both are instant API lookups)
    let filled = 0;

    // Pre-load Theatr cache
    await loadTheatrShows();
    console.log('');

    for (const show of shows) {
      // Try Theatr first (has bannerImageUrl)
      const theatrImages = await fetchFromTheatr(show);
      if (theatrImages?.hero && !isRejectedImage({ hero: theatrImages.hero }, show)) {
        if (!show.images) show.images = {};
        show.images.hero = theatrImages.hero;
        filled++;
        continue;
      }

      // Try TodayTix API match
      let apiData = matchTodayTixShow(show.title, apiLookup, show.todaytixId, todaytixMarket(show), show);
      if (apiData && show.todaytixId && String(apiData.id) !== String(show.todaytixId)
        && pinnedListingConflict(show, apiData.id, await fetchTodayTixTheater(apiData.id))) apiData = null; // BRO-8657
      if (apiData) {
        const hero = apiData.hero || apiData.headerImage || null;
        // BRO-7560: a listing whose art another unrelated show records is that show's listing.
        const refuse = sharedSourceRefuser(show.id, sourceIndexForRun(), allShowsForImageGuard);
        const owned = [['thumbnail', apiData.square || apiData.imageForAds], ['poster', apiData.poster], ['hero', hero]]
          .map(([slot, url]) => (url ? refuse(slot, url) : null)).find(Boolean);
        if (owned) console.log(`   ✗ ${show.id}: TodayTix hero skipped, ${owned}`);
        else if (hero && !/coming.?soon/i.test(hero) && !/NORAM/i.test(hero) && !isRejectedImage({ hero }, show)) {
          if (!show.images) show.images = {};
          show.images.hero = hero.includes('?') ? hero : hero + '?fm=webp&q=90';
          filled++;
        }
      }
    }

    console.log(`\nFilled ${filled} hero images out of ${shows.length} candidates`);
    saveShows(showsData);
    console.log('💾 shows.json saved');

    // Archive the new hero images
    console.log('\nRun archive-show-images.js to download hero images locally.\n');
    process.exit(0);
  }

  // --missing filter + the noReliableArt skip (BRO-5022), in lib so tests run it.
  ({ shows, heroOnly: heroOnlyIds } = selectShowsToFetch(shows, {
    onlyMissing,
    includeClosed: args.includes('--include-closed'),
    retryNoArt,
    imageOnDisk,
    log: (m) => console.log(m),
  }));

  if (badImagesOnly) {
    const badShows = shows.filter(s => hasBadImages(s.id));
    console.log(`\nDetected ${badShows.length} shows with bad (identical) images:`);
    badShows.forEach(s => console.log(`  - ${s.id}`));
    shows = badShows;
  }

  if (refetchFlagged) {
    const auditPath = path.join(AUDIT_DIR, 'existing-image-audit.json');
    if (!fs.existsSync(auditPath)) {
      console.error('ERROR: No audit report found. Run --audit-existing first.');
      process.exit(1);
    }
    const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
    const flaggedIds = new Set(audit.flagged.map(f => f.showId));
    shows = shows.filter(s => flaggedIds.has(s.id));
    console.log(`\nRe-fetching ${shows.length} flagged shows from audit report:`);
    shows.forEach(s => console.log(`  - ${s.id}`));
    // Auto-enable dry-run for safety
    if (!dryRunMode) {
      dryRunMode = true;
      dryRunResults = [];
      fs.mkdirSync(DRY_RUN_DIR, { recursive: true });
      console.log(`\nAuto-enabled DRY-RUN mode for safety (use --dry-run explicitly to suppress this message)`);
    }
  }

  // National tours never title-search: TodayTix/SERP match on title and hand a
  // tour its Broadway or West End art. They take the parent's archived art
  // instead (BRO-4262), or their own stop-matched art from
  // fetch-tour-images.js (BRO-4726).
  const tourCount = shows.filter(isTourShow).length;
  if (tourCount) {
    shows = shows.filter(s => !isTourShow(s));
    console.log(`Skipping ${tourCount} national tour(s): inherited Broadway art, or their own from fetch-tour-images.js`);
  }
  if (!dryRunMode) {
    const inherited = applyTourInheritance(showsData.shows);
    if (inherited.length) {
      console.log(`Tours given their parent's art/synopsis: ${inherited.join(', ')}`);
      saveShows(showsData);
    }
  }

  console.log(`\nProcessing ${shows.length} shows...\n`);

  // Checkpoint callback — saves shows.json to disk so progress survives timeouts
  const saveShowsData = () => {
    // Strip underscore-prefixed internal fields from ALL show images before saving
    // (cleans up historical _hasNativeSquare pollution + any future leaks)
    for (const s of showsData.shows) {
      if (s.images) {
        for (const key of Object.keys(s.images)) {
          if (key.startsWith('_')) delete s.images[key];
        }
      }
    }
    showsData._meta = showsData._meta || {};
    showsData._meta.lastUpdated = new Date().toISOString();
    saveShows(showsData);
    // Same checkpoint as shows.json: the watchdog and archive-show-images.js
    // (next workflow step) must see the sources of the files written so far.
    if (imageSourcesForApply) saveImageSources(imageSourcesForApply);
    console.log(`   💾 shows.json saved (${showsData.shows.length} shows)`);
  };

  // Use concurrent processing for large batches, sequential for small
  // Hard wall-clock deadline (BRO-4401): processShowsConcurrently checks the
  // budget only BETWEEN batches, so a fetch that never returns ran until the
  // job was cancelled at 160 min with finished work never checkpointed
  // (run 36655690883). At budget + 10 min: checkpoint what finished, discard
  // in-flight artifacts, exit 0 so the workflow's if: always() archive +
  // commit steps still land the finished shows.
  armRunWatchdog({
    maxRuntimeMin,
    graceMin: 10,
    onFire: () => {
      for (const [id, f] of inFlightFetches) {
        try {
          const { removed } = discardFailedFetchArtifacts(f.dir, f.dirBefore);
          console.log(`   watchdog: discarded ${removed.length} in-flight artifact(s) for ${id}`);
        } catch (e) { console.log(`   watchdog: could not clean ${id}: ${e.message}`); }
      }
      try { saveTodayTixIds(todayTixIds); } catch (e) { console.log(`   watchdog: todaytix cache not saved: ${e.message}`); }
      try { if (ibdbImageCache) saveIbdbImageCache(ibdbImageCache); } catch (e) { console.log(`   watchdog: ibdb cache not saved: ${e.message}`); }
      if (!dryRunMode) saveShowsData();
    },
  });
  const results = await processShowsConcurrently(shows, apiLookup, todayTixIds, badImagesOnly, concurrency, verifyCtx, saveShowsData, maxRuntimeMin);

  // Before the thumbnail fallback below, so a cleared thumbnail is remade from the show's real poster.
  const stockCleared = dryRunMode ? [] : clearStockPhotos(shows, imageSourcesForApply || {});
  for (const r of stockCleared) console.log(`   ✗ Cleared ${r.id}.${r.format}: stock-photo preview (${r.source.slice(0, 90)})`);

  // Post-fetch duplicate image audit: byte-identical files on unrelated,
  // unlinked shows (scripts/lib/duplicate-images.js, BRO-4393; validate-data
  // warns on the same groups). NEVER null images here: a wrong image is better
  // than no image on the site. Logged to an audit file for human review.
  if (!dryRunMode && results.success.length > 0) {
    try {
      const { auditDuplicateImages } = require('./lib/duplicate-images');
      const { groups } = auditDuplicateImages(showsData.shows, path.join(__dirname, '..', 'public'));
      for (const g of groups) console.log(`   ⚠ SUSPECT DUPLICATE: ${g.ids.join(', ')} share ${g.files[0].path} — keeping all, logged for review`);
      const auditPath = path.join(__dirname, '..', 'data', 'audit', 'suspect-duplicate-images.json');
      // Rewrite an existing file even when clean so stale suspects do not linger.
      if (groups.length > 0 || fs.existsSync(auditPath)) {
        fs.mkdirSync(path.dirname(auditPath), { recursive: true });
        fs.writeFileSync(auditPath, JSON.stringify({ updatedAt: new Date().toISOString(), groups }, null, 2));
        console.log(`   🔍 ${groups.length} suspect duplicate image groups logged to data/audit/suspect-duplicate-images.json`);
      }
    } catch (e) {
      console.log(`   duplicate image audit skipped: ${e.message}`);
    }
  }

  // Thumbnail fallback: if thumbnail file is missing but poster exists, copy poster → thumbnail
  if (!dryRunMode) {
    let fallbackCount = 0;
    for (const s of showsData.shows) {
      const thumb = s.images?.thumbnail;
      const poster = s.images?.poster;
      if (!poster || !poster.startsWith('/images/')) continue;
      const posterPath = path.join(__dirname, '..', 'public', poster);
      if (!fs.existsSync(posterPath)) continue;
      // Case 1: no thumbnail at all
      // Case 2: thumbnail path set but file missing on disk
      const thumbPath = thumb && thumb.startsWith('/images/') ? path.join(__dirname, '..', 'public', thumb) : null;
      const thumbMissing = !thumb || (thumbPath && !fs.existsSync(thumbPath));
      if (thumbMissing) {
        const targetThumb = poster.replace(/poster\.(jpg|png|webp)/, 'thumbnail.$1');
        const targetPath = path.join(__dirname, '..', 'public', targetThumb);
        const owner = imagePathOwner(targetThumb);
        const action = thumbnailFallbackAction(s, {
          targetExists: fs.existsSync(targetPath),
          targetRecordedSource: imageSourcesForApply && owner && imageSourcesForApply[owner] ? imageSourcesForApply[owner].thumbnail : null,
        });
        if (action === 'copy') {
          fs.copyFileSync(posterPath, targetPath);
          // The copy is the poster's art, so it carries the poster's recorded source.
          // No recorded poster source: drop the old entry, which described the missing file.
          const src = imageSourcesForApply && recordedSourceFor(s, 'poster', imageSourcesForApply);
          if (imageSourcesForApply && owner) {
            if (src) {
              imageSourcesForApply[owner] = imageSourcesForApply[owner] || {};
              imageSourcesForApply[owner].thumbnail = src;
            } else if (imageSourcesForApply[owner]) {
              delete imageSourcesForApply[owner].thumbnail;
            }
          }
        }
        s.images.thumbnail = targetThumb;
        fallbackCount++;
        console.log(`   📎 Thumbnail fallback: ${action === 'copy' ? 'copied poster → thumbnail' : 'reused the thumbnail file on disk'} for ${s.id}`);
      }
    }
    if (fallbackCount > 0) {
      console.log(`   📎 Created ${fallbackCount} thumbnail fallbacks from posters`);
    }
  }

  // Final save (skip in dry-run mode)
  // BRO-5022: noReliableArt markers are written even when no show got art.
  if ((results.success.length > 0 || verifyCtx?.noArtChanged > 0 || stockCleared.length > 0) && !dryRunMode) {
    saveShowsData();
  }

  // Dry-run report + HTML comparison page
  if (dryRunMode && dryRunResults.length > 0) {
    const report = { timestamp: new Date().toISOString(), pipelineVersion: 'v7', totalCandidates: dryRunResults.length, candidates: dryRunResults };
    fs.mkdirSync(DRY_RUN_DIR, { recursive: true });
    const reportPath = path.join(DRY_RUN_DIR, 'dry-run-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nDry-run report: ${reportPath}`);
    generateComparisonPage(dryRunResults);
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));
  console.log(`✓ Success: ${results.success.length}`);
  console.log(`✗ Failed: ${results.failed.length}`);
  console.log(`Skipped (pinned): ${results.skipped.length}`);
  if (results.unavailable.length) {
    console.warn(`::warning::${results.unavailable.length} upcoming/announced show(s) have no usable art yet: ${results.unavailable.join(', ')}`);
  }

  if (results.failed.length > 0) {
    console.log(`\nFailed shows:`);
    results.failed.forEach(s => console.log(`  - ${s}`));
  }

  // Verification stats
  if (verifyCtx) {
    console.log(`\n🔍 Verification Stats:`);
    console.log(`  Verified (accepted): ${verifyCtx.verified}`);
    console.log(`  Rejected (wrong image): ${verifyCtx.rejected}`);
    console.log(`  Production photos deferred: ${verifyCtx.productionPhotos || 0}`);
    console.log(`  Uncertain (accepted anyway): ${verifyCtx.uncertain}`);
    if (verifyCtx.refusedUnconfirmed) console.log(`  Refused (user-uploaded art, verifier not confident): ${verifyCtx.refusedUnconfirmed}`);
    if (verifyCtx.venueOverrides > 0) {
      console.log(`  Venue overrides (pre-Broadway): ${verifyCtx.venueOverrides}`);
    }
    if (verifyCtx.lastResort > 0) {
      console.log(`  Last resort used: ${verifyCtx.lastResort}`);
    }
    if (verifyCtx.imageTypes) {
      console.log(`\n📊 Image Type Distribution:`);
      const types = verifyCtx.imageTypes;
      console.log(`  Promotional art: ${types.promotional_art || 0}`);
      console.log(`  Production stills: ${types.production_still || 0}`);
      console.log(`  Headshot/cast: ${types.headshot_cast || 0}`);
      console.log(`  Other: ${types.other || 0}`);
    }
  }

  // GitHub Actions output
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    fs.appendFileSync(outputFile, `images_fetched=${results.success.length}\n`);
    fs.appendFileSync(outputFile, `images_failed=${results.failed.length}\n`);
    fs.appendFileSync(outputFile, `images_unavailable=${results.unavailable.length}\n`);
    if (verifyCtx) {
      fs.appendFileSync(outputFile, `images_rejected=${verifyCtx.rejected}\n`);
      if (verifyCtx.imageTypes) {
        fs.appendFileSync(outputFile, `promotional_art=${verifyCtx.imageTypes.promotional_art || 0}\n`);
        fs.appendFileSync(outputFile, `production_stills=${verifyCtx.imageTypes.production_still || 0}\n`);
      }
    }
  }

  // BRO-7550: future-show art gaps are expected discovery misses. Keep the
  // ten-show sample and 50% gate for failures, plus a zero-success guard so
  // a total provider outage cannot become green as "awaiting art".
  const health = imageFetchRunHealth(results);
  if (health.exitCode) {
    console.error(`\n❌ ${health.message}`);
    process.exit(health.exitCode);
  }

  // Explicit exit (BRO-4401). Run 36676191484 printed its SUMMARY at
  // 07:21:17 and then sat for 2h38m until the run watchdog fired at 09:59:
  // with a real browser installed, the shared Playwright instance (and its
  // pipes to chrome-headless-shell) keeps the event loop alive after all
  // work is done, and this script never called scraper.cleanup(). Every
  // write above is synchronous, so exiting here loses nothing; the bounded
  // cleanup() is a courtesy close, not a requirement.
  try {
    await Promise.race([
      scraper.cleanup(),
      new Promise((resolve) => setTimeout(resolve, 15000).unref()),
    ]);
  } catch (e) {
    console.log(`   scraper cleanup: ${e.message}`);
  }
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
