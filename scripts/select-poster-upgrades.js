#!/usr/bin/env node
/**
 * Prints the shows whose poster should be re-checked against TodayTix today (BRO-9339),
 * as a comma-separated id list on stdout (empty when none). Reasons go to stderr.
 * upgrade-unsourced-posters.yml feeds the list to fetch-all-image-formats.yml show_id.
 *
 * Usage: node scripts/select-poster-upgrades.js [--limit=8] [--json] [--dispatch]
 * --dispatch fires ONE single-show-scoped fetch-all-image-formats.yml run for the whole list (never a forced
 * full re-download, which would re-archive every show). audit-imageless-scored-shows.yml calls it once a day.
 */
const fs = require('fs');
const path = require('path');
const { selectPosterUpgrades, DEFAULT_LIMIT } = require('./lib/poster-upgrade');
const { loadImageSources } = require('./lib/image-sources-store');
const { dispatchImageFetch } = require('./lib/dispatch-image-fetch');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: node scripts/select-poster-upgrades.js [--limit=8] [--json]\nPrints the comma-separated show ids to re-check against TodayTix today.');
  process.exit(0);
}

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const limit = limitArg ? Math.max(1, parseInt(limitArg.split('=')[1], 10) || DEFAULT_LIMIT) : DEFAULT_LIMIT;
const data = path.join(__dirname, '..', 'data');
const showsFile = readJson(path.join(data, 'shows.json'), null);
if (!showsFile) { console.error('data/shows.json missing or unreadable'); process.exit(1); }
const shows = Array.isArray(showsFile) ? showsFile : showsFile.shows;
const todaytixIds = (readJson(path.join(data, 'todaytix-ids.json'), {}) || {}).shows || {};

const picked = selectPosterUpgrades(shows, loadImageSources(), { todaytixIds, limit });
for (const p of picked) console.error(`${p.id}: ${p.reason}`);
const ids = picked.map((p) => p.id).join(',');
console.log(process.argv.includes('--json') ? JSON.stringify(picked) : ids);

if (process.argv.includes('--dispatch') && ids) {
  dispatchImageFetch(ids).then((r) => {
    if (!r.ok) { console.error(`dispatch failed: ${r.error}`); process.exit(1); }
    console.error(`dispatched fetch-all-image-formats.yml for ${picked.length} show(s)`);
  });
}
