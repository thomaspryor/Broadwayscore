#!/usr/bin/env node
'use strict';
/**
 * Writes the app's ranked-list feeds (BRO-9116), gitignored build outputs:
 *   public/data/box-office-mobile.json    (native Box Office screen)
 *   public/data/audience-buzz-mobile.json (native Audience Buzz screen, NYC + West End)
 *   public/data/browse/index.json + browse/<slug>.json (native Collections:
 *     /browse/<slug>, /best/<category> as best-<category>, ranked /guides/<slug> as guide-<slug>)
 *   public/data/whats-playing/index.json (native What's playing screen, BRO-9637)
 *   public/data/trip/index.json + trip/<city>.json (trip planner, web and app, BRO-10206)
 *   public/data/picks/index.json + picks/<city>.json (Picked for you, web and app, BRO-10298)
 *   public/data/gold/index.json + gold/<type>.json (native Gold Lists, every season)
 *
 * The rows come from the same TS functions the web pages call
 * (src/lib/mobile-box-office.ts, src/lib/mobile-audience-buzz.ts,
 * src/lib/mobile-collections.ts, src/lib/mobile-gold-lists.ts), loaded through
 * tsx, so the app lists match the web pages. On the full prebuild path this runs
 * after scripts/compute-gold-lists.js, so the gold feed reads fresh lists.
 * Each group is built and written on its own; one failing group still lets the
 * others write, and the script exits 1 so prebuild.sh prints its warning.
 * scripts/check-mobile-json-budget.js then checks each screen's first load.
 *
 * Called from scripts/prebuild.sh on both CI paths with `|| echo ::warning::`
 * (prebuild.sh runs `set -e`; a failed app feed must not hold back a deploy).
 * Run it directly to refresh locally: node scripts/generate-mobile-collections.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `generate-mobile-collections.js: write the app's Box Office, Audience Buzz, Collections (browse/) and Gold Lists (gold/) feeds.

Usage:
  node scripts/generate-mobile-collections.js            write public/data/{box-office,audience-buzz}-mobile.json
  node scripts/generate-mobile-collections.js --help, -h  print this usage and exit`;

require('module').createRequire(__filename)('tsx/cjs');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'data');

/** Builds both payloads from the site's data. Exported for tests/unit/mobile-collections.test.mjs. */
function buildCollections({ generatedAt = new Date().toISOString() } = {}) {
  const { getBroadwayShows, getWestEndShows } = require('../src/lib/data-core.ts');
  const { getShowGrosses, getGrossesWeekEnding, getGrossesLastUpdated } = require('../src/lib/data-grosses.ts');
  const { getAudienceBuzz, getAudienceBuzzLastUpdated } = require('../src/lib/data-audience.ts');
  const { buildBoxOfficeMobile } = require('../src/lib/mobile-box-office.ts');
  const { buildAudienceBuzzMobile } = require('../src/lib/mobile-audience-buzz.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');

  const broadwayShows = getBroadwayShows();
  const boxOffice = buildBoxOfficeMobile({
    shows: broadwayShows,
    grossesFor: getShowGrosses,
    weekEnding: getGrossesWeekEnding(),
    lastUpdated: getGrossesLastUpdated(),
    generatedAt,
    imagePath: versionedImagePath,
  });
  const audienceBuzz = buildAudienceBuzzMobile({
    broadwayShows,
    westEndShows: getWestEndShows(),
    buzzFor: getAudienceBuzz,
    lastUpdated: getAudienceBuzzLastUpdated(),
    generatedAt,
    imagePath: versionedImagePath,
  });
  return { 'box-office-mobile.json': boxOffice, 'audience-buzz-mobile.json': audienceBuzz };
}

/** Collections feed: { index, files: Map<slug, file> }. Exported for tests. */
function buildBrowseFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildCollectionsMobile } = require('../src/lib/mobile-collections.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  return buildCollectionsMobile({ generatedAt, imagePath: versionedImagePath });
}

/** Gold Lists feed: { index, files: Map<type, file> }. Exported for tests. */
function buildGoldFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildGoldListsMobile } = require('../src/lib/mobile-gold-lists.ts');
  const { getComputedGoldList, getSeasonsForList } = require('../src/lib/data-gold-list-badges.ts');
  const { getShowById } = require('../src/lib/data-core.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  return buildGoldListsMobile({
    generatedAt,
    listFor: getComputedGoldList,
    seasonsFor: getSeasonsForList,
    imagePath: versionedImagePath,
    closingExtensionCountFor: (id) => getShowById(id)?.closingExtensionCount,
  });
}

/** Theaters feed (BRO-9116 Round 1): Broadway, Off-Broadway and West End houses. Exported for tests. */
function buildTheatersFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildTheatersMobile } = require('../src/lib/mobile-places.ts');
  const { getAllTheaters, getAllOffBroadwayTheaters, getAllLondonTheaters } = require('../src/lib/data-core.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  // The web theater page's photo rule: a curated exterior (or a renamed house's
  // current building), served from /images/theaters/<slug>.jpg when the file exists.
  const photo = (group, t) => {
    if (group !== 'broadway') return null;
    const slug = (t.nowKnownAs && t.nowKnownAs.slug) || (t.images && t.images.exterior ? t.slug : null);
    if (!slug || !fs.existsSync(path.join(ROOT, 'public', 'images', 'theaters', `${slug}.jpg`))) return null;
    return versionedImagePath(`/images/theaters/${slug}.jpg`);
  };
  const { collectionRow } = require('../src/lib/mobile-collections.ts');
  return buildTheatersMobile({
    generatedAt,
    rowOf: (show, note, i) => collectionRow(show, note, versionedImagePath, i),
    theaterPhoto: photo,
    groups: [
      { group: 'broadway', theaters: getAllTheaters() },
      { group: 'off-broadway', theaters: getAllOffBroadwayTheaters() },
      { group: 'west-end', theaters: getAllLondonTheaters() },
    ],
  });
}

/** Tour cities feed (BRO-9116 Round 1): the /tours/<city> pages' coming stops. Exported for tests. */
function buildToursFeed({ generatedAt = new Date().toISOString(), today = new Date().toISOString().slice(0, 10) } = {}) {
  const { buildToursMobile } = require('../src/lib/mobile-places.ts');
  const { getTourCities } = require('../src/lib/data-tour-cities.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  const { collectionRow } = require('../src/lib/mobile-collections.ts');
  return buildToursMobile({
    generatedAt, today, cities: [...getTourCities(today).values()],
    rowOf: (show, note, i) => collectionRow(show, note, versionedImagePath, i),
  });
}

/** Profitability feed (BRO-9116 Round 2): the /biz dashboard's show lists. One file, index.json. Exported for tests. */
function buildBizFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildBizMobile } = require('../src/lib/mobile-biz.ts');
  const c = require('../src/lib/data-commercial.ts');
  const { getAllShows } = require('../src/lib/data-core.ts');
  const { getGrossesWeekEnding } = require('../src/lib/data-grosses.ts');
  const { formatDataDate } = require('../src/lib/biz-format.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  const { collectionRow } = require('../src/lib/mobile-collections.ts');
  const bySlug = new Map(getAllShows().map((s) => [s.slug, s]));
  const week = getGrossesWeekEnding();
  const index = buildBizMobile({
    generatedAt,
    headline: c.getCommercialHeadlineStats(),
    seasonPanel: c.getSeasonMoneyPanel(),
    freshness: week ? `Box office through week ending ${formatDataDate(week) || week}` : null,
    recouped: c.getRecentRecoupments(24),
    approaching: c.getShowsApproachingRecoupment(),
    closingWatch: c.getClosingWatch(),
    atRisk: c.getShowsAtRisk(),
    allOpen: c.getAllOpenShowsWithCommercial(),
    showOf: (slug) => bySlug.get(slug) || null,
    rowOf: (show, note, i) => collectionRow(show, note, versionedImagePath, i),
  });
  return { index, files: new Map() };
}

/** People indexes (BRO-9116 Round 2): actors and the four creative indexes. Exported for tests. */
function buildPeopleIndexFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildPeopleIndexMobile } = require('../src/lib/mobile-people-index.ts');
  const { getCreativeProfiles, getUnifiedSlugForName } = require('../src/lib/data-creative.ts');
  const { getCastIndexProfiles, splitCastIndex } = require('../src/lib/cast-index.ts');
  const unified = (p) => getUnifiedSlugForName(p.name) || p.slug;
  return buildPeopleIndexMobile({
    generatedAt,
    groups: [
      { kind: 'cast', profiles: splitCastIndex(getCastIndexProfiles()).main },
      ...['director', 'composer', 'lyricist', 'playwright'].map((kind) => ({ kind, profiles: getCreativeProfiles(kind), slugOf: unified })),
    ],
  });
}

/** Awards feed (BRO-9116 Round 2): the /tony-awards hub. One file, index.json. Exported for tests. */
function buildAwardsFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildAwardsMobile } = require('../src/lib/mobile-awards.ts');
  const t = require('../src/lib/data-tony-predictions.ts');
  const { getBroadwayShows } = require('../src/lib/data-core.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  const { collectionRow } = require('../src/lib/mobile-collections.ts');
  const all = getBroadwayShows();
  const bySlug = new Map(all.map((s) => [s.slug, s]));
  const season = t.getTonySeasonWindow();
  const announced = t.hasNominationsBeenAnnounced(season);
  const index = buildAwardsMobile({
    generatedAt,
    season: { label: season.label, ceremonyYear: season.ceremonyYear, nominationsAnnounced: announced },
    categories: t.groupIntoCategories(t.getEligibleShows(all, season), announced ? { nomineesOnly: true, season } : undefined),
    winners: t.getHistoricalWinners(all),
    showOf: (slug) => bySlug.get(slug) || null,
    rowOf: (show, note, i) => collectionRow(show, note, versionedImagePath, i),
  });
  return { index, files: new Map() };
}

/** Critics index (BRO-9116 Round 2): the /critics page's list. One file, index.json. Exported for tests. */
function buildCriticsIndexFeed() {
  const { buildMobileCriticIndex } = require('../src/lib/mobile-critics.ts');
  const { getAllCritics } = require('../src/lib/data-reviews.ts');
  return { index: buildMobileCriticIndex(getAllCritics()), files: new Map() };
}

/** Cast changes (BRO-9116 Round 2): the /cast-changes page. One file, index.json. Exported for tests. */
function buildCastChangesFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { buildCastChangesMobile } = require('../src/lib/mobile-cast-changes.ts');
  const { getCastChanges, getCastChangesLastUpdated, getAllCastChangeShowIds } = require('../src/lib/data-cast.ts');
  const { getBroadwayShows } = require('../src/lib/data-core.ts');
  const { versionedImagePath } = require('./lib/versioned-image-path');
  const { collectionRow } = require('../src/lib/mobile-collections.ts');
  const byId = new Map(getBroadwayShows().map((s) => [s.id, s]));
  const items = [];
  for (const id of getAllCastChangeShowIds()) {
    const show = byId.get(id);
    const data = show && getCastChanges(id);
    if (data && Array.isArray(data.upcoming)) items.push({ show, events: data.upcoming });
  }
  const index = buildCastChangesMobile({
    generatedAt,
    lastUpdated: getCastChangesLastUpdated() || null,
    items,
    rowOf: (show, note, i) => collectionRow(show, note, versionedImagePath, i),
  });
  return { index, files: new Map() };
}

/**
 * What's playing (BRO-9637): the /browse/whats-playing pick-a-date page. One file, index.json:
 * the page's own per-day index for each market. Show ids only, best reviewed first; the app has
 * the show details. Exported for tests.
 */
function buildWhatsPlayingFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { getWhatsPlayingData } = require('../src/lib/whats-playing-data.ts');
  const { indexes } = getWhatsPlayingData();
  return { index: { v: 1, generatedAt, path: '/browse/whats-playing', indexes }, files: new Map() };
}

/**
 * Shortens a trip file until it fits the app's download budget, a week at a time from the far
 * end. The days it loses read as "times not posted yet"; without it, a busy season would push the
 * file over the budget and stop the build (London was at 95% of it the day this was written).
 */
function trimTripFile(file, maxGzip) {
  const { addDays } = require('../src/lib/whats-playing.js');
  let { index } = file;
  const today = file.generatedAt.slice(0, 10);
  while (sizes(JSON.stringify({ ...file, index })).gzip > maxGzip && index.last > addDays(today, 60)) {
    const last = addDays(index.last, -7);
    index = { ...index, last, days: Object.fromEntries(Object.entries(index.days).filter(([day]) => day <= last)) };
  }
  return { ...file, index };
}

/** Trip planner (BRO-10206): one file per city, read by /my-shows/trip and the app's screen. */
function buildTripFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { BUDGET_GZIP_BYTES } = require('./check-mobile-json-budget');
  const { buildTripCityFile } = require('../src/lib/trip-data.ts');
  const { TRIP_CITIES } = require('../src/lib/trip-plan.ts');
  const files = new Map(TRIP_CITIES.map(({ value }) => [value, trimTripFile(buildTripCityFile(value, generatedAt), BUDGET_GZIP_BYTES - 1024)]));
  const cities = TRIP_CITIES.map(({ value, label }) => ({ slug: value, label, shows: files.get(value).shows.length }));
  return { index: { v: 1, generatedAt, path: '/my-shows/trip', cities }, files };
}

/** Picked for you (BRO-10298): one file per city, read by /my-shows/picks, the home row and the app. */
function buildPicksFeed({ generatedAt = new Date().toISOString() } = {}) {
  const { BUDGET_GZIP_BYTES } = require('./check-mobile-json-budget');
  const { SEARCHABLE, buildPicksCityFile } = require('../src/lib/picks-data.ts');
  const { PICK_CITIES } = require('../src/lib/picks.ts');
  // A busy season must not push a file over the budget and stop the build: offer fewer old titles to search instead.
  const fit = (city) => {
    for (let n = SEARCHABLE; ; n -= 40) {
      const file = buildPicksCityFile(city, generatedAt, n);
      if (n <= 40 || sizes(JSON.stringify(file)).gzip <= BUDGET_GZIP_BYTES - 1024) return file;
    }
  };
  const files = new Map(PICK_CITIES.map(({ value }) => [value, fit(value)]));
  const cities = PICK_CITIES.map(({ value, label }) => ({ slug: value, label, shows: files.get(value).shows.length }));
  return { index: { v: 1, generatedAt, path: '/my-shows/picks', cities }, files };
}

/**
 * Replaces <dir> with index.json plus one <key>.json per file; returns the largest file's sizes.
 * Writes a staging directory first and swaps it in only when every file is written, so a
 * failure part way never leaves an index that lists files which are missing.
 */
function writeFeedDir(dir, feed) {
  const staging = `${dir}.staging-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    let largest = { name: null, raw: 0, gzip: 0 };
    for (const [key, file] of feed.files) {
      const text = JSON.stringify(file);
      fs.writeFileSync(path.join(staging, `${key}.json`), text);
      const s = sizes(text);
      if (s.gzip > largest.gzip) largest = { name: `${key}.json`, ...s };
    }
    const indexText = JSON.stringify(feed.index);
    fs.writeFileSync(path.join(staging, 'index.json'), indexText);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    return { index: sizes(indexText), largest, count: feed.files.size };
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

function sizes(text) {
  const buf = Buffer.from(text);
  return { raw: buf.length, gzip: zlib.gzipSync(buf, { level: 9 }).length };
}

function runGroup(name, fn) {
  try {
    fn();
    return true;
  } catch (err) {
    console.error(`[mobile-collections] ${name} FAILED: ${err && err.stack ? err.stack : err}`);
    return false;
  }
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const ok = [
    runGroup('box office + audience buzz', () => {
      for (const [name, payload] of Object.entries(buildCollections())) {
        const text = JSON.stringify(payload);
        fs.writeFileSync(path.join(OUT_DIR, name), text);
        const { raw, gzip } = sizes(text);
        const counts = name.startsWith('box-office')
          ? `${payload.week.length} this week, ${payload.allTime.length} all-time, week ending ${payload.weekEnding}`
          : `${payload.nyc.rows.length} NYC, ${payload.westEnd.rows.length} West End`;
        console.log(`[mobile-collections] ${name}: ${counts}; ${raw} B raw, ${gzip} B gzip -9`);
      }
    }),
    ...[['browse', buildBrowseFeed], ['gold', buildGoldFeed], ['theaters', buildTheatersFeed], ['tours', buildToursFeed], ['biz', buildBizFeed], ['people-index', buildPeopleIndexFeed], ['awards', buildAwardsFeed], ['critics-index', buildCriticsIndexFeed], ['cast-changes', buildCastChangesFeed], ['whats-playing', buildWhatsPlayingFeed], ['trip', buildTripFeed], ['picks', buildPicksFeed]].map(([dir, build]) => runGroup(dir, () => {
      const r = writeFeedDir(path.join(OUT_DIR, dir), build());
      console.log(`[mobile-collections] ${dir}/: index + ${r.count} files; index ${r.index.raw} B raw, ${r.index.gzip} B gzip; `
        + `largest ${r.largest.name} ${r.largest.raw} B raw, ${r.largest.gzip} B gzip -9`);
    })),
  ];
  if (ok.includes(false)) process.exit(1);
}

module.exports = { buildCollections, buildBrowseFeed, buildGoldFeed, buildTheatersFeed, buildToursFeed, buildBizFeed, buildPeopleIndexFeed, buildAwardsFeed, buildCriticsIndexFeed, buildCastChangesFeed, buildWhatsPlayingFeed, buildTripFeed, buildPicksFeed, trimTripFile, writeFeedDir, sizes };

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    process.exit(0);
  }
  main();
}
