#!/usr/bin/env node
// BRO-8904: real-data parity check. For every show in data/reviews.json (the rebuild's output: it keeps one copy of each
// syndicated pair), ask the lane's presentPrimaryOf about every row against its same-critic siblings. The rebuild kept the
// row, so the lane must not call it a copy. Also counts pairs, i.e. (show, critic) groups holding 2+ outlets from one
// publishing group. Dry run: reads only, publishes and removes nothing. Advisory: exit 1 on a mismatch only with --strict.
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs'), path = require('path');
const { presentPrimaryOf } = require('./lib/opening-night-lane/lane-copy-guard');
const root = path.join(__dirname, '..');
const reviews = JSON.parse(fs.readFileSync(path.join(root, 'data/reviews.json'), 'utf8')).reviews;
const shows = JSON.parse(fs.readFileSync(path.join(root, 'data/shows.json'), 'utf8'));
const byId = new Map((Array.isArray(shows) ? shows : shows.shows).map((s) => [s.id, s]));
const only = (process.argv.find((a) => a.startsWith('--show=')) || '').slice(7);
const groups = new Map();
for (const r of reviews) {
  if (!r.criticName || (only && r.showId !== only)) continue;
  const k = `${r.showId}|${String(r.criticName).toLowerCase().trim()}`;
  (groups.get(k) || groups.set(k, []).get(k)).push(r);
}
let pairs = 0, rowsChecked = 0; const mismatches = [];
for (const [k, rows] of groups) {
  const outlets = new Set(rows.map((r) => r.outletId));
  if (outlets.size > 1) pairs++;
  for (const row of rows) {
    rowsChecked++;
    const present = presentPrimaryOf(row, rows.filter((x) => x !== row), { show: byId.get(row.showId) });
    if (present) mismatches.push({ show: row.showId, critic: row.criticName, kept: row.outletId, laneSays: `copy of ${present}` });
  }
}
console.log(`groups=${groups.size} multi-outlet pairs=${pairs} rows checked=${rowsChecked} mismatches=${mismatches.length}`);
for (const m of mismatches.slice(0, 20)) console.log(JSON.stringify(m));
process.exit(process.argv.includes('--strict') && mismatches.length ? 1 : 0); // advisory by default (BRO-2123); --strict fails
