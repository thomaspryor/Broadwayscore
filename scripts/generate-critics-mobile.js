#!/usr/bin/env node
/**
 * generate-critics-mobile.js — the iOS app's native Critic and Outlet profile
 * screens (BRO-9116). Writes
 *   public/data/critics/c-<hhh>.json   {"v":1,"critics":{"<slug>":critic}}, <hhh> = mobileBucket(slug)
 *   public/data/outlets/<slug>.json    one outlet, newest 400 rows, true total in "c"
 * from the same profiles the website's /critics/[slug] and
 * /critics/outlets/[slug] pages render (src/lib/mobile-critics.ts), so slugs,
 * outlet ids and per-review scores match the web. Format:
 * the "Phase 3 feed schema" in src/lib/mobile-critics.ts.
 *
 * Output is gitignored and built in prebuild: scores change with every review.
 * Always rebuilt (a few seconds); unchanged files are not rewritten; files no
 * longer produced are removed unless the new set is empty or under half of the
 * existing one (missing private data), in which case the previous files stay
 * (scripts/lib/people-mobile-write.js writeFileSet). Any failure warns and
 * exits 0: the site build never fails over this feed.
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
}

function arg(name) {
  const a = process.argv.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : '';
}

function gz(json) {
  return zlib.gzipSync(json).length;
}

function main() {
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

  const { writeFileSet } = require('./lib/people-mobile-write');
  const rc = writeFileSet(CRITICS_DIR, criticFiles, CRITIC_FILE);
  if (rc.kept) warn(`critic set too small, nothing written or removed: ${rc.kept}`);
  const ro = writeFileSet(OUTLETS_DIR, outletFiles, OUTLET_FILE);
  if (ro.kept) warn(`outlet set too small, nothing written or removed: ${ro.kept}`);

  const size = (files, name) => {
    if (!name) return 'n/a';
    const json = JSON.stringify(files[name]);
    return `${name} ${(json.length / 1024).toFixed(1)}KB raw / ${(gz(json) / 1024).toFixed(1)}KB gz`;
  };
  let gzSum = 0, gzMax = 0;
  for (const f of Object.values(criticFiles)) { const g = gz(JSON.stringify(f)); gzSum += g; gzMax = Math.max(gzMax, g); }
  const nC = Object.keys(criticFiles).length;
  if (!rc.kept) console.log(`[critics-mobile] v${lib.CRITICS_SCHEMA_VERSION}: ${critics} critics in ${nC} files (gz avg ${(gzSum / Math.max(nC, 1) / 1024).toFixed(1)}KB, max ${(gzMax / 1024).toFixed(1)}KB; largest ${size(criticFiles, rc.largestName)}); ${rc.written} written, ${rc.removed} removed`);
  if (!ro.kept) console.log(`[critics-mobile] v${lib.OUTLETS_SCHEMA_VERSION}: ${ro.files} outlets (largest ${size(outletFiles, ro.largestName)}); ${ro.written} written, ${ro.removed} removed`);
}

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
