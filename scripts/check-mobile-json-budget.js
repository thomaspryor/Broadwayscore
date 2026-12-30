#!/usr/bin/env node
'use strict';
/**
 * Size budget for the app's list-screen feeds (BRO-9116): each native screen's
 * first load must stay at or under 30 KB gzipped (30,720 B), because the app
 * fetches it over the phone network before it can draw anything.
 *
 * A screen's first load is:
 *   Box Office     public/data/box-office-mobile.json
 *   Audience Buzz  public/data/audience-buzz-mobile.json
 *   a Collection   public/data/browse/index.json + browse/<slug>.json   (one per list in the index)
 *   a Gold List    public/data/gold/index.json + gold/<type>.json        (one per type in the index)
 *   a Theater      public/data/theaters/index.json + theaters/<key>.json (BRO-9116 Round 1)
 *   a Trip city    public/data/trip/index.json + trip/<city>.json     (trip planner, BRO-10206)
 *   a Picks city   public/data/picks/index.json + picks/<city>.json   (Picked for you, BRO-10298)
 *   a Tour city    public/data/tours/index.json + tours/<city>.json
 *
 * Missing files and oversize screens are reported separately: a missing file
 * means the generator failed (or a list in the index has no file), an oversize
 * screen means a feed grew. Exit 1 on either. prebuild.sh runs this after
 * scripts/generate-mobile-collections.js, warn-only (`|| echo ::warning::`).
 *
 *   node scripts/check-mobile-json-budget.js [--dir=public/data] [--json]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BUDGET_GZIP_BYTES = 30 * 1024;

/**
 * Pure verdict. screens: [{ screen, files: [{ path, gzip }] }] where gzip is
 * the file's gzip -9 size in bytes, or null when the file is missing/unreadable.
 * Returns { ok, limit, missing: [{screen, path}], oversize: [{screen, total, files}], worst }.
 */
function evaluateMobileJsonBudget(screens, { limit = BUDGET_GZIP_BYTES } = {}) {
  const missing = [];
  const oversize = [];
  let worst = null;
  for (const s of screens) {
    const gone = s.files.filter((f) => f.gzip === null || f.gzip === undefined);
    if (gone.length) {
      for (const f of gone) missing.push({ screen: s.screen, path: f.path });
      continue;
    }
    const total = s.files.reduce((n, f) => n + f.gzip, 0);
    const row = { screen: s.screen, total, files: s.files.map((f) => f.path) };
    if (!worst || total > worst.total) worst = row;
    if (total > limit) oversize.push(row);
  }
  return { ok: missing.length === 0 && oversize.length === 0, limit, missing, oversize, worst };
}

/** gzip size of a file that parses as JSON; null when it is missing or not valid JSON (the app could not read it). */
function gzipSize(file) {
  try {
    const buf = fs.readFileSync(file);
    JSON.parse(buf.toString('utf8'));
    return zlib.gzipSync(buf, { level: 9 }).length;
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Reads the feed directory and lists every screen's first-load files with
 * their gzip sizes. A list feed whose index is missing or unreadable becomes
 * one screen with just the index (so it reports as missing).
 */
function collectMobileScreens(dataDir) {
  const rel = (p) => {
    const r = path.relative(process.cwd(), p);
    return !r || r.startsWith('..') ? p : r;
  };
  const file = (p) => ({ path: rel(p), gzip: gzipSize(p) });
  const screens = [
    { screen: 'box-office', files: [file(path.join(dataDir, 'box-office-mobile.json'))] },
    { screen: 'audience-buzz', files: [file(path.join(dataDir, 'audience-buzz-mobile.json'))] },
    { screen: 'biz', files: [file(path.join(dataDir, 'biz', 'index.json'))] }, // BRO-9116 Round 2
    { screen: 'awards', files: [file(path.join(dataDir, 'awards', 'index.json'))] }, // BRO-9116 Round 2
    { screen: 'critics-index', files: [file(path.join(dataDir, 'critics-index', 'index.json'))] }, // BRO-9116 Round 2
    { screen: 'cast-changes', files: [file(path.join(dataDir, 'cast-changes', 'index.json'))] }, // BRO-9116 Round 2
    { screen: 'whats-playing', files: [file(path.join(dataDir, 'whats-playing', 'index.json'))] }, // BRO-9637
  ];
  const feeds = [
    { dir: 'browse', key: 'lists', id: 'slug', screen: 'collection' },
    { dir: 'gold', key: 'types', id: 'type', screen: 'gold' },
    { dir: 'theaters', key: 'places', id: 'slug', screen: 'theater' },
    { dir: 'tours', key: 'places', id: 'slug', screen: 'tour-city' },
    { dir: 'people-index', key: 'lists', id: 'kind', screen: 'people' },
    { dir: 'trip', key: 'cities', id: 'slug', screen: 'trip' }, // BRO-10206
    { dir: 'picks', key: 'cities', id: 'slug', screen: 'picks' }, // BRO-10298
  ];
  for (const f of feeds) {
    const indexPath = path.join(dataDir, f.dir, 'index.json');
    const index = readJson(indexPath);
    const entries = index && Array.isArray(index[f.key]) ? index[f.key] : null;
    if (!entries || entries.length === 0) {
      // No usable index, or an index that lists nothing: either way the screen cannot load.
      const what = entries ? `${rel(indexPath)} (lists no ${f.key})` : rel(indexPath);
      screens.push({ screen: `${f.screen}:index`, files: [{ path: what, gzip: null }] });
      continue;
    }
    const indexFile = file(indexPath);
    for (const e of entries) {
      screens.push({ screen: `${f.screen}:${e[f.id]}`, files: [indexFile, file(path.join(dataDir, f.dir, `${e[f.id]}.json`))] });
    }
  }
  return screens;
}

function main() {
  const args = process.argv.slice(2);
  const dirArg = args.find((a) => a.startsWith('--dir='));
  const dataDir = path.resolve(dirArg ? dirArg.slice(6) : path.join(__dirname, '..', 'public', 'data'));
  const screens = collectMobileScreens(dataDir);
  const v = evaluateMobileJsonBudget(screens);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ ...v, screens: screens.length }, null, 2));
  } else {
    const groups = {};
    for (const s of screens) {
      const g = s.screen.split(':')[0];
      const total = s.files.every((f) => f.gzip !== null) ? s.files.reduce((n, f) => n + f.gzip, 0) : null;
      if (!groups[g]) groups[g] = { count: 0, max: null, at: null };
      groups[g].count += 1;
      if (total !== null && (groups[g].max === null || total > groups[g].max)) Object.assign(groups[g], { max: total, at: s.screen });
    }
    for (const [g, r] of Object.entries(groups)) {
      console.log(`[mobile-json-budget] ${g}: ${r.count} screen(s), largest first load ${r.max === null ? 'n/a' : `${r.max} B gzip (${r.at})`} of ${v.limit} B`);
    }
    for (const m of v.missing) console.log(`[mobile-json-budget] MISSING ${m.path} (${m.screen})`);
    for (const o of v.oversize) console.log(`[mobile-json-budget] OVERSIZE ${o.screen}: ${o.total} B gzip > ${v.limit} B (${o.files.join(' + ')})`);
    console.log(`[mobile-json-budget] ${v.ok ? 'OK' : `FAIL: ${v.missing.length} missing, ${v.oversize.length} oversize`}`);
  }
  process.exit(v.ok ? 0 : 1);
}

module.exports = { evaluateMobileJsonBudget, collectMobileScreens, BUDGET_GZIP_BYTES };

if (require.main === module) main();
