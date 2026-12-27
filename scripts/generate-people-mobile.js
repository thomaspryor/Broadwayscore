#!/usr/bin/env node
/**
 * generate-people-mobile.js — the iOS app's cast and creative person pages
 * (BRO-9111). Writes public/data/people/{cast,creative}-<hhh>.json, each a
 * { "<slug>": person } map for the slugs whose peopleBucket() is <hhh>, so a
 * tap on a cast or creative name fetches one file of a few KB (the app never
 * downloads the 3 MB cast index). Profiles come from the website's own
 * /cast and /creative builders (src/lib/mobile-show-people.ts), so the app
 * links exactly the names the website links.
 *
 * Output is gitignored and built in prebuild (after build-cast-manifest.js):
 * scores in the rows change with every review, so committing would churn.
 *
 * Always rebuilt (about 2s): a skip gate would have to hash every input the
 * website's score code reads (reviews, blog reviews, overrides, registries),
 * and a missed one leaves stale scores on person pages. Files whose content
 * did not change are not rewritten; files no longer produced are removed,
 * unless the new set is empty or under half of the existing one (missing
 * private data): then the previous files stay (scripts/lib/people-mobile-write.js).
 * Any failure warns and exits 0: the site build never fails over this feed.
 *
 * Usage: node scripts/generate-people-mobile.js [--slug=<slug>]
 *   --slug prints that person's bucket and entry (cast and creative) and exits.
 */

// Schema version — bump when the person file format changes.
//   v1 (BRO-9111): { n, c: [{ i, t, s, r, k?, o?, x?, st, sc?, th?, f? }] }
const PEOPLE_SCHEMA_VERSION = 1;

const fs = require('fs');
const path = require('path');
const { writePeopleShards } = require('./lib/people-mobile-write');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'data', 'people');
const SLUG_ARG = (process.argv.find(a => a.startsWith('--slug=')) || '').slice('--slug='.length);

// Optional app feed: any failure here warns and keeps the previous files,
// never fails the site build (prebuild.sh also guards the call).
function warn(msg) {
  console.log(`::warning::[people-mobile] ${msg}; previous person files kept`);
}

function main() {
  // Rebuilt every run (about 0.2s): an existing manifest can predate the cast files.
  try {
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'build-cast-manifest.js')], { stdio: 'inherit' });
  } catch (e) {
    console.warn(`[people-mobile] cast manifest build failed (${e.message.split('\n')[0]}); using the existing manifest`);
  }
  let people;
  try {
    people = require('tsx/cjs/api').require('../src/lib/mobile-show-people.ts', __filename);
  } catch (e) {
    warn(`mobile-show-people.ts failed to load (${e.message.split('\n')[0]})`);
    return;
  }

  if (SLUG_ARG) {
    const b = people.peopleBucket(SLUG_ARG);
    for (const kind of ['cast', 'creative']) {
      const entry = (people.mobilePeopleShards(kind)[b] || {})[SLUG_ARG];
      console.log(`${kind}-${b}.json: ${entry ? JSON.stringify(entry).slice(0, 400) : '(none)'}`);
    }
    return;
  }

  let shards;
  try {
    shards = { cast: people.mobilePeopleShards('cast'), creative: people.mobilePeopleShards('creative') };
  } catch (e) {
    warn(`building person shards failed (${e.message.split('\n')[0]})`);
    return;
  }
  const r = writePeopleShards(OUT_DIR, shards);
  if (r.kept) {
    warn(`new set too small, nothing written or removed: ${r.kept.join('; ')}`);
    return;
  }
  console.log(`[people-mobile] v${PEOPLE_SCHEMA_VERSION}: ${r.persons} people in ${r.files} files (avg ${(r.total / Math.max(r.files, 1) / 1024).toFixed(1)}KB, largest ${(r.largest / 1024).toFixed(1)}KB); ${r.written} written, ${r.removed} removed`);
}

const USAGE = `generate-people-mobile.js: write the app's cast and creative person files.

Usage:
  node scripts/generate-people-mobile.js            write public/data/people/{cast,creative}-<hhh>.json
  node scripts/generate-people-mobile.js --help, -h  print this usage and exit`;

if (require('./lib/cli-help.js').hasHelpFlag(process.argv.slice(2))) {
  console.log(USAGE);
  process.exit(0);
}

try {
  main();
} catch (e) {
  warn(`unexpected error (${e.message.split('\n')[0]})`);
}
