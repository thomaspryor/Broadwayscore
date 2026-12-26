#!/usr/bin/env node
/**
 * generate-critics-mobile.js — the iOS app's native Critic and Outlet profile
 * screens (BRO-9116). Writes
 *   public/data/critics/c-<hhh>.json   {"v":1,"critics":{"<slug>":critic}}, <hhh> = mobileBucket(slug)
 *   public/data/outlets/<slug>.json    one outlet, newest 400 rows, true total in "c"
 *   public/data/outlets/index.json     every outlet [id,name,tier,count,mean], most reviews first (BRO-9116 Round 1)
 * from the same profiles the website's /critics/[slug] and
 * /critics/outlets/[slug] pages render (src/lib/mobile-critics.ts), so slugs,
 * outlet ids and per-review scores match the web. Format:
 * the "Phase 3 feed schema" in src/lib/mobile-critics.ts.
 *
 * Output is gitignored and built in prebuild: scores change with every review.
 * Always rebuilt (a few seconds); unchanged files are not rewritten; files no
 * longer produced are removed. Critics and outlets link each other, so both
 * sets are planned first and written together or not at all: when either set
 * is empty, or under half of the files on disk (missing private data), neither
 * is written and the previous files stay (scripts/lib/people-mobile-write.js
 * planFileSet / writeFileSet). Each file is written atomically (temp file +
 * rename). Any failure prints a ::warning:: and exits 1; prebuild runs this
 * with `|| echo ::warning::`, so the site build never fails over this feed.
 *
 * Usage: node scripts/generate-critics-mobile.js [--slug=<critic-slug>] [--outlet=<outlet-slug>]
 *   --slug / --outlet print that entry and exit without writing.
 */

// Schema versions — bump when the critic or outlet file format changes
// (and the matching constant in src/lib/mobile-critics.ts).
//   v1 (BRO-9116): critic {n,o,c,a,r}, outlet {v,id,n,t,c,a,r}
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { hasHelpFlag } = require('./lib/cli-help.js');

const ROOT = path.join(__dirname, '..');
const CRITICS_DIR = path.join(ROOT, 'public', 'data', 'critics');
const OUTLETS_DIR = path.join(ROOT, 'public', 'data', 'outlets');
const CRITIC_FILE = /^c-[0-9a-f]{3}\.json$/;
const OUTLET_FILE = /^[a-z0-9-]+\.json$/;

const USAGE = `generate-critics-mobile.js: write the app's critic and outlet profile files (BRO-9116).

Usage:
  node scripts/generate-critics-mobile.js                    write public/data/critics/c-<hhh>.json + public/data/outlets/<slug>.json
  node scripts/generate-critics-mobile.js --slug=<critic>    print one critic's bucket and entry, write nothing
  node scripts/generate-critics-mobile.js --outlet=<slug>    print one outlet file (rows truncated), write nothing
  node scripts/generate-critics-mobile.js --help, -h         print this usage and exit`;

function warn(msg) {
  console.log(`::warning::[critics-mobile] ${msg}; previous critic/outlet files kept`);
  process.exitCode = 1;
}

function arg(name) {
  const a = process.argv.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : '';
}

function gz(json) {
  return zlib.gzipSync(json).length;
}

/**
 * Why the critic and outlet sets must not be written (neither of them), or
 * null: either set is empty (a fresh container must not log success with
 * nothing to show) or trips the shrink floor against the files on disk.
 */
function decideCriticOutletWrite(writer, criticFiles, outletFiles, criticCount, dirs = { critics: CRITICS_DIR, outlets: OUTLETS_DIR }) {
  const outletCount = Object.keys(outletFiles).length;
  if (!criticCount || !outletCount) return `${criticCount} critics and ${outletCount} outlets built (both must be non-zero)`;
  const reasons = [];
  const pc = writer.planFileSet(dirs.critics, criticFiles, CRITIC_FILE);
  if (pc.kept) reasons.push(`critics: ${pc.kept}`);
  const po = writer.planFileSet(dirs.outlets, outletFiles, OUTLET_FILE);
  if (po.kept) reasons.push(`outlets: ${po.kept}`);
  return reasons.length ? reasons.join('; ') : null;
}

// BRO-9577: the header search's critic + publication index. Independent of the
// app feeds above: a mobile shrink-guard hold or load failure must not leave the
// site search with a stale or missing people file. Warn-only, like the rest.
function writeHeaderSearchPeople() {
  try {
    const dr = require('tsx/cjs/api').require('../src/lib/data-reviews.ts', __filename);
    const r = require('./lib/header-search-people').writePeopleIndex(dr.getAllCritics(), dr.getAllOutlets());
    if (r.ok) console.log(r.line); else warn(r.line);
  } catch (e) {
    warn(`header search people index failed (${e.message.split('\n')[0]})`);
  }
}

function main() {
  if (!arg('slug') && !arg('outlet')) writeHeaderSearchPeople();
  let lib, bucketLib;
  try {
    const tsx = require('tsx/cjs/api');
    lib = tsx.require('../src/lib/mobile-critics.ts', __filename);
    bucketLib = tsx.require('../src/lib/mobile-bucket.ts', __filename);
  } catch (e) {
    warn(`mobile-critics.ts failed to load (${e.message.split('\n')[0]})`);
    return;
  }

  let feeds;
  try {
    feeds = lib.mobileCriticFeeds();
  } catch (e) {
    warn(`building critic/outlet files failed (${e.message.split('\n')[0]})`);
    return;
  }

  const slug = arg('slug');
  const outlet = arg('outlet');
  if (slug || outlet) {
    if (slug) {
      const b = bucketLib.mobileBucket(slug);
      const e = (feeds.criticShards[b] || { critics: {} }).critics[slug];
      console.log(`c-${b}.json: ${e ? JSON.stringify({ ...e, r: e.r.slice(0, 5) }) + ` (${e.r.length} rows)` : '(none)'}`);
    }
    if (outlet) {
      const o = feeds.outlets[outlet];
      console.log(`${outlet}.json: ${o ? JSON.stringify({ ...o, r: o.r.slice(0, 5) }) + ` (${o.r.length} rows)` : '(none)'}`);
    }
    return;
  }

  const criticFiles = {};
  let critics = 0;
  for (const [b, shard] of Object.entries(feeds.criticShards)) {
    criticFiles[`c-${b}.json`] = shard;
    critics += Object.keys(shard.critics).length;
  }
  const outletFiles = {};
  for (const [id, o] of Object.entries(feeds.outlets)) outletFiles[`${id}.json`] = o;
  // The app's outlets index (BRO-9116 Round 1) rides the same file set, so it is
  // written, shrink-checked and kept together with the outlet files it lists.
  if (Object.keys(feeds.outlets).length) outletFiles[`${lib.OUTLET_INDEX_ID}.json`] = lib.buildMobileOutletIndex(feeds.outlets);

  const writer = require('./lib/people-mobile-write');
  const decision = decideCriticOutletWrite(writer, criticFiles, outletFiles, critics);
  if (decision) {
    warn(`nothing written or removed: ${decision}`);
    return;
  }
  const rc = writer.writeFileSet(CRITICS_DIR, criticFiles, CRITIC_FILE);
  const ro = writer.writeFileSet(OUTLETS_DIR, outletFiles, OUTLET_FILE);
  if (rc.kept || ro.kept) warn(`a set changed under us between plan and write: ${rc.kept || ro.kept}`);

  const size = (files, name) => {
    if (!name) return 'n/a';
    const json = JSON.stringify(files[name]);
    return `${name} ${(json.length / 1024).toFixed(1)}KB raw / ${(gz(json) / 1024).toFixed(1)}KB gz`;
  };
  let gzSum = 0, gzMax = 0;
  for (const f of Object.values(criticFiles)) { const g = gz(JSON.stringify(f)); gzSum += g; gzMax = Math.max(gzMax, g); }
  const nC = Object.keys(criticFiles).length;
  if (feeds.skippedOutlets && feeds.skippedOutlets.length) console.log(`::warning::[critics-mobile] ${feeds.skippedOutlets.length} outlet(s) skipped (slug not a valid app id): ${feeds.skippedOutlets.slice(0, 5).join(', ')}`);
  if (!rc.kept) console.log(`[critics-mobile] v${lib.CRITICS_SCHEMA_VERSION}: ${critics} critics in ${nC} files (gz avg ${(gzSum / Math.max(nC, 1) / 1024).toFixed(1)}KB, max ${(gzMax / 1024).toFixed(1)}KB; largest ${size(criticFiles, rc.largestName)}); ${rc.written} written, ${rc.removed} removed`);
  if (!ro.kept) console.log(`[critics-mobile] v${lib.OUTLETS_SCHEMA_VERSION}: ${ro.files} outlets (largest ${size(outletFiles, ro.largestName)}); ${ro.written} written, ${ro.removed} removed`);
}

module.exports = { decideCriticOutletWrite };

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    process.exit(0);
  }
  try {
    main();
  } catch (e) {
    warn(`unexpected error (${e.message.split('\n')[0]})`);
  }
}
