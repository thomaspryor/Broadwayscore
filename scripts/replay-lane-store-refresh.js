#!/usr/bin/env node
'use strict';
/**
 * BRO-8909 W2a stage 2 (shadow replay): feed a real press-night record's review waves through the lane's
 * store-refresh port with a fake exec and a fake clock, and report how many publisher dispatches the port would send.
 * Read-only: no gh call, no network, no write. Every review's scoredAt is treated as one deploy() call, the worst
 * case (the lane publishes a batch per scoring pass, so real waves are the same or fewer).
 *
 * Usage: node scripts/replay-lane-store-refresh.js [--record=data/audit/press-night/galileo-2026-2026-12-06.json] [--mode=on|shadow] [--json]
 */
const fs = require('fs');
const path = require('path');
const { createStoreRefreshPort, MIN_GAP_MS } = require('./lib/opening-night-lane/store-refresh-port');

function waves(record) {
  const at = (record.perReview || []).map((r) => Date.parse(r.scoredAt)).filter(Number.isFinite).sort((a, b) => a - b);
  return at;
}

async function replay(record, mode = 'shadow') {
  const times = waves(record);
  const calls = [];
  let t = 0;
  const port = createStoreRefreshPort({ show: record.showId, mode, now: () => t, exec: (cmd, args) => { calls.push({ at: t, args: args.slice(3).join(' ') }); return ''; } });
  const rows = [];
  for (const at of times) { t = at; const r = await port.refresh(); rows.push({ at: new Date(at).toISOString(), reason: r.reason }); }
  return { show: record.showId, night: record.night, mode, reviews: times.length, minGapMs: MIN_GAP_MS, dispatches: calls.length, stats: port.stats(), first: calls[0] && new Date(calls[0].at).toISOString(), rows, sample: calls[0] && calls[0].args };
}

async function main(argv) {
  const get = (k, d) => (argv.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3) || d;
  const file = get('record', path.join(__dirname, '..', 'data', 'audit', 'press-night', 'galileo-2026-2026-12-06.json'));
  const out = await replay(JSON.parse(fs.readFileSync(file, 'utf8')), get('mode', 'shadow'));
  if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return; }
  console.log(`${out.show} ${out.night}: ${out.reviews} reviews scored -> ${out.dispatches} publisher dispatch(es) (${JSON.stringify(out.stats)}), gap ${out.minGapMs / 1000}s`);
  for (const r of out.rows) console.log(`  ${r.at}  ${r.reason}`);
  console.log(`  first dispatch args: ${out.sample}`);
}

if (require.main === module) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { replay, waves };
