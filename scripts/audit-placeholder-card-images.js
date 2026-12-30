#!/usr/bin/env node
/**
 * audit-placeholder-card-images.js (BRO-10161): list every served show image
 * whose recorded source is TodayTix's generated purple title card, any market.
 *
 *   node scripts/audit-placeholder-card-images.js [--strict]
 *
 * Exit: 0 clean (or not --strict), 1 --strict with hits, 2 data unreadable.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isTodayTixPlaceholder, recordedSourceFor, imagePathOwner } = require('./lib/image-source-match');

function placeholderImages(shows, sources) {
  const hits = [];
  for (const show of shows) {
    for (const format of ['poster', 'thumbnail', 'hero']) {
      const served = show.images && show.images[format];
      if (!served) continue;
      const owner = imagePathOwner(served);
      const source = /^https?:/.test(served) ? served
        : recordedSourceFor(show, format, sources) || (owner && (sources[owner] || {})[`${format}CroppedFrom`]);
      if (isTodayTixPlaceholder(source)) hits.push({ id: show.id, format, served, source });
    }
  }
  return hits;
}

function main(argv) {
  const data = path.join(__dirname, '..', 'data');
  let shows; let sources;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(data, 'shows.json'), 'utf8'));
    shows = Array.isArray(raw) ? raw : raw.shows;
    sources = JSON.parse(fs.readFileSync(path.join(data, 'image-sources.json'), 'utf8'));
  } catch (e) { console.error(e.message); return 2; }
  const hits = placeholderImages(shows, sources);
  for (const h of hits) console.log(`${h.id}\t${h.format}\t${h.served}\t${h.source}`);
  console.log(`${hits.length} image field(s) served from a TodayTix placeholder card`);
  return argv.includes('--strict') && hits.length ? 1 : 0;
}

module.exports = { placeholderImages };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
