#!/usr/bin/env node
/**
 * Generate public/data/header-search-people.json for the header search
 * (BRO-9577): every critic and publication page, in the compact rows
 * scripts/lib/people-search-match.js reads. Built from the same profiles the
 * /critics and /critics/outlets pages render (src/lib/data-reviews.ts), so a
 * result always links a page that exists.
 *
 * Kept out of search-shows.json / header-search-extra.json so the show-only
 * consumers (my-shows import, list builders) never download it; the header
 * search fetches it on first focus alongside the show index.
 *
 * Like generate-critics-mobile.js: on any failure it warns, keeps the previous
 * file and exits 1 (prebuild runs it with `|| echo ::warning::`).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'public', 'data', 'header-search-people.json');

function buildPeopleIndex(critics, outlets) {
  return {
    critics: critics
      .filter(c => c && c.name && c.slug && c.reviewCount > 0)
      .map(c => [c.name, c.slug, c.primaryOutlet || '', c.reviewCount]),
    outlets: outlets
      .filter(o => o && o.name && o.slug && o.reviewCount > 0)
      .map(o => [o.name, o.slug, o.reviewCount]),
  };
}

function main() {
  let lib;
  try {
    lib = require('tsx/cjs/api').require('../src/lib/data-reviews.ts', __filename);
  } catch (e) {
    console.log(`::warning::[header-search-people] data-reviews.ts failed to load (${e.message.split('\n')[0]}); previous file kept`);
    process.exitCode = 1;
    return;
  }
  const index = buildPeopleIndex(lib.getAllCritics(), lib.getAllOutlets());
  // Missing private review data builds an empty index: never overwrite a good file with it.
  if (!index.critics.length || !index.outlets.length) {
    console.log(`::warning::[header-search-people] ${index.critics.length} critics, ${index.outlets.length} outlets built; previous file kept`);
    process.exitCode = 1;
    return;
  }
  const json = JSON.stringify(index);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT + '.tmp', json);
  fs.renameSync(OUT + '.tmp', OUT);
  console.log(`Generated ${OUT} (${(json.length / 1024).toFixed(0)}KB raw / ${(zlib.gzipSync(json).length / 1024).toFixed(0)}KB gz, ${index.critics.length} critics, ${index.outlets.length} outlets)`);
}

module.exports = { buildPeopleIndex };
if (require.main === module) main();
