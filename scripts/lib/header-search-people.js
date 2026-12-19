#!/usr/bin/env node
/**
 * public/data/header-search-people.json for the header search
 * (BRO-9577): every critic and publication page, in the compact rows
 * scripts/lib/people-search-match.js reads. Built from the same profiles the
 * /critics and /critics/outlets pages render (src/lib/data-reviews.ts), so a
 * result always links a page that exists.
 *
 * Kept out of search-shows.json / header-search-extra.json so the show-only
 * consumers (my-shows import, list builders) never download it; the header
 * search fetches it on first focus alongside the show index.
 *
 * Written by scripts/generate-critics-mobile.js (same profiles, same prebuild
 * step, same warn-and-keep-the-previous-files contract).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', '..', 'public', 'data', 'header-search-people.json');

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

/**
 * Build and write the index from the loaded profiles (src/lib/data-reviews.ts
 * exports). Returns a one-line report, or a ::warning:: string when it kept the
 * previous file. Empty private review data must never overwrite a good file.
 */
function writePeopleIndex(critics, outlets, out = OUT) {
  const index = buildPeopleIndex(critics, outlets);
  if (!index.critics.length || !index.outlets.length) {
    return { ok: false, line: `::warning::[header-search-people] ${index.critics.length} critics, ${index.outlets.length} outlets built; previous file kept` };
  }
  const json = JSON.stringify(index);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out + '.tmp', json);
  fs.renameSync(out + '.tmp', out);
  return { ok: true, line: `[header-search-people] ${(json.length / 1024).toFixed(0)}KB raw / ${(zlib.gzipSync(json).length / 1024).toFixed(0)}KB gz, ${index.critics.length} critics, ${index.outlets.length} outlets` };
}

module.exports = { buildPeopleIndex, writePeopleIndex };
