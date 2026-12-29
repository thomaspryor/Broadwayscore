#!/usr/bin/env node
// venue-write-guard-ok: every venue written here comes through cleanDiaryVenue(), which wraps sanitizeVenueForWrite (BRO-9688).
/**
 * Generate diary show data files for client-side diary/watchlist features.
 *
 * Reads data/diary-shows.json (from private repo) and produces:
 *   - public/data/diary-search.json  — for diary search + Mezzanine import matching
 *   - public/data/diary-lookup.json  — for My Shows page display of diary-only shows
 *
 * These are lazy-loaded only when needed (not bundled with main search/lookup).
 *
 * Run: node scripts/generate-diary-data.js
 * Or via: npm run prebuild
 */

const fs = require('fs');
const path = require('path');

const dataDir = path.join(__dirname, '../data');
const outputDir = process.env.DIARY_OUTPUT_DIR || path.join(__dirname, '../public/data');
const publicDataDir = path.join(__dirname, '../public/data');
// Override lets the "diary-shows.json missing" e2e test point at a guaranteed-
// absent path instead of renaming the real symlinked data/diary-shows.json out
// of place (same class of risk as the validate-data sentinel test — see
// tests/e2e/diary-generate-script.spec.ts).
const diaryShowsPath = process.env.DIARY_SHOWS_JSON || path.join(dataDir, 'diary-shows.json');

// Ensure output directory exists
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

// Load diary shows — graceful fallback if missing or empty
let diaryShows = [];
try {
  const raw = JSON.parse(fs.readFileSync(diaryShowsPath, 'utf-8'));
  diaryShows = raw.shows || [];
} catch {
  // diary-shows.json doesn't exist yet — generate empty files
}

// BRO-9624: catalogue productions the mobile feed omits (closed unscored
// Broadway/West End runs, flag-hidden tours) ride along as diary-only rows so the
// app's picker can find them. Read the feed from public/data (not outputDir).
const { catalogueGapShows, toSearchEntry, toLookupEntry } = require('./lib/catalogue-search-gap');
const { cleanDiaryVenue } = require('./lib/diary-venue');
const { buildPageMap } = require('./lib/diary-page-map');
const { isPublishedShowFile } = require('./lib/markets');
let gapShows = [];
// BRO-10189: diary id -> slug of the page that covers it. These rows leave search, so nobody can
// file a visit on a copy of a show we have a page for; the lookup row keeps the slug to redirect by.
const pageSlugOf = new Map();
const showsJsonPath = path.join(dataDir, 'shows.json');
if (fs.existsSync(showsJsonPath)) {
  // shows.json present: a missing or unparsable feed is an error, not "no gap rows"
  // (swallowing it would commit diary files with every catalogue row removed).
  const catalogue = require('./lib/show-row-guard').partitionShowRows(
    JSON.parse(fs.readFileSync(showsJsonPath, 'utf-8')).shows || [],
  ).valid;
  const feed = JSON.parse(fs.readFileSync(path.join(publicDataDir, 'mobile-shows.json'), 'utf-8'));
  if (!Array.isArray(feed.shows)) throw new Error('mobile-shows.json has no shows array');
  const feedIds = new Set(feed.shows.map(s => s.id));
  const toursPath = path.join(dataDir, 'tour-schedules.json');
  const tours = fs.existsSync(toursPath) ? JSON.parse(fs.readFileSync(toursPath, 'utf-8')).tours : {};
  const bySlug = new Map(catalogue.map(s => [s.id, s.slug || s.id]));
  // Only shows the site serves: a page behind an off switch would redirect to a 404.
  const { pageForRow } = buildPageMap({ shows: catalogue.filter(s => isPublishedShowFile(s.category)), tours });
  for (const d of diaryShows) {
    const hit = pageForRow(d);
    if (hit) pageSlugOf.set(d.id, bySlug.get(hit.id));
  }
  // Computed from the rows that stay, so a page outside the feed takes the place of its hidden copy.
  gapShows = catalogueGapShows(catalogue, feedIds, diaryShows.filter(d => !pageSlugOf.has(d.id)));
  // Every hidden copy's page must be findable by the app (feed + this file) and the website
  // (search-shows.json + this file), which leave out different shows.
  const webIds = new Set(JSON.parse(fs.readFileSync(path.join(publicDataDir, 'search-shows.json'), 'utf-8')).map(s => s.id));
  const inThisFile = new Set([...gapShows, ...diaryShows.filter(d => !pageSlugOf.has(d.id))].map(s => s.id));
  const hiddenFor = new Set(pageSlugOf.values());
  gapShows.push(...catalogue.filter(s => hiddenFor.has(s.slug || s.id) && !inThisFile.has(s.id) && !(feedIds.has(s.id) && webIds.has(s.id))));
}
// else: no private data (pre-build checkout): diary rows only.

if (diaryShows.length === 0 && gapShows.length === 0) {
  // Write empty files so fetches don't 404
  fs.writeFileSync(path.join(outputDir, 'diary-search.json'), '[]');
  fs.writeFileSync(path.join(outputDir, 'diary-lookup.json'), '[]');
  console.log('Generated empty diary data files (no diary shows yet)');
  process.exit(0);
}

// diary-search.json — minimal fields for Fuse.js fuzzy search
const searchEntries = diaryShows.filter(show => !pageSlugOf.has(show.id)).map(show => {
  const entry = {
    id: show.id,
    title: show.title,
    slug: show.slug,
    status: show.status || 'closed',
    dy: true,
  };
  const venue = cleanDiaryVenue(show.venue);
  if (venue) entry.venue = venue;
  if (show.city) entry.city = show.city;
  if (show.openingDate) entry.od = show.openingDate;
  if (show.category && show.category !== 'broadway') entry.category = show.category;
  // Popularity signal for Add-show tiered ranking (Tier B sort: market → rc desc → od desc).
  if (show.audienceRatingsCount) entry.rc = show.audienceRatingsCount;
  return entry;
});
for (const show of gapShows) searchEntries.push(toSearchEntry(show));

const searchPath = path.join(outputDir, 'diary-search.json');
fs.writeFileSync(searchPath, JSON.stringify(searchEntries));
const searchSizeKB = (fs.statSync(searchPath).size / 1024).toFixed(0);

// diary-lookup.json — compact format matching show-lookup.json structure
// Used by MyShowsClient to display diary-only shows in the user's diary/watchlist,
// the /diary-show/[id] lightweight page (poster, city, opening date), and the
// Show Stats view (rt + vk).
//
// Fields are ADDITIVE ONLY — MyShowsClient and /diary-show read this by key, so
// removing or renaming one breaks the signed-in diary. `rt` (runtime minutes)
// and `vk` (normalized venue match key) were added for Show Stats so the client
// never has to load the 1.3MB mobile-shows.json to compute hours-in-a-seat or
// theater completion. Both are omitted when unknown rather than defaulted —
// consumers apply the type-based runtime fallback themselves.
const { statsFieldsFor } = require('./lib/diary-lookup-entry');

const lookupEntries = diaryShows.map(show => {
  const entry = { id: show.id, t: show.title, s: show.slug, v: cleanDiaryVenue(show.venue), dy: 1 };
  if (show.category) entry.c = show.category;
  if (show.openingDate) entry.od = show.openingDate;
  if (show.city) entry.ci = show.city;
  if (show.country) entry.co = show.country;
  if (show.posterUrl) entry.p = show.posterUrl;
  if (pageSlugOf.has(show.id)) entry.pg = pageSlugOf.get(show.id);
  Object.assign(entry, statsFieldsFor({ ...show, venue: cleanDiaryVenue(show.venue) }));
  return entry;
});
for (const show of gapShows) lookupEntries.push(toLookupEntry(show));

const lookupPath = path.join(outputDir, 'diary-lookup.json');
fs.writeFileSync(lookupPath, JSON.stringify(lookupEntries));
const lookupSizeKB = (fs.statSync(lookupPath).size / 1024).toFixed(0);

console.log(`Generated diary-search.json: ${searchEntries.length} shows (${searchSizeKB}KB, ${gapShows.length} catalogue-gap rows)`);
console.log(`Generated diary-lookup.json: ${lookupEntries.length} shows (${lookupSizeKB}KB)`);
