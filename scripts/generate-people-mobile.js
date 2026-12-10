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
 * did not change are not rewritten; files no longer produced are removed.
 *
 * Usage: node scripts/generate-people-mobile.js [--slug=<slug>]
 *   --slug prints that person's bucket and entry (cast and creative) and exits.
 */

// Schema version — bump when the person file format changes.
//   v1 (BRO-9111): { n, c: [{ i, t, s, r, k?, o?, x?, st, sc?, th?, f? }] }
const PEOPLE_SCHEMA_VERSION = 1;

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'data', 'people');
const SLUG_ARG = (process.argv.find(a => a.startsWith('--slug=')) || '').slice('--slug='.length);

function main() {
  // Rebuilt every run (about 0.2s): an existing manifest can predate the cast files.
  require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'build-cast-manifest.js')], { stdio: 'inherit' });
  const people = require('tsx/cjs/api').require('../src/lib/mobile-show-people.ts', __filename);

  if (SLUG_ARG) {
    const b = people.peopleBucket(SLUG_ARG);
    for (const kind of ['cast', 'creative']) {
      const entry = (people.mobilePeopleShards(kind)[b] || {})[SLUG_ARG];
      console.log(`${kind}-${b}.json: ${entry ? JSON.stringify(entry).slice(0, 400) : '(none)'}`);
    }
    return;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const keep = new Set();
  let written = 0, persons = 0, largest = 0, total = 0, files = 0;
  for (const kind of ['cast', 'creative']) {
    const shards = people.mobilePeopleShards(kind);
    for (const [bucket, map] of Object.entries(shards)) {
      const name = `${kind}-${bucket}.json`;
      keep.add(name);
      const json = JSON.stringify(map);
      const file = path.join(OUT_DIR, name);
      persons += Object.keys(map).length;
      largest = Math.max(largest, json.length);
      total += json.length;
      files++;
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === json) continue;
      fs.writeFileSync(file, json);
      written++;
    }
  }
  let removed = 0;
  for (const f of fs.readdirSync(OUT_DIR)) {
    if (!keep.has(f)) { fs.unlinkSync(path.join(OUT_DIR, f)); removed++; }
  }
  console.log(`[people-mobile] v${PEOPLE_SCHEMA_VERSION}: ${persons} people in ${files} files (avg ${(total / files / 1024).toFixed(1)}KB, largest ${(largest / 1024).toFixed(1)}KB); ${written} written, ${removed} removed`);
}

main();
