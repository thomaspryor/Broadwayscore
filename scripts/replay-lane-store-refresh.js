#!/usr/bin/env node
'use strict';
/**
 * BRO-8909 W2a stage 2 (shadow replay): feed a real press-night record's review waves through the lane's
 * store-refresh port with a fake exec and a fake clock, and report how many publisher dispatches the port would send.
 * Read-only: no gh call, no network, no write. Every review's scoredAt is treated as one deploy() call, the worst
 * case (the lane publishes a batch per scoring pass, so real waves are the same or fewer).
 *
 * Usage: node scripts/replay-lane-store-refresh.js [--record=data/audit/press-night/galileo-2026-2026-12-06.json] [--mode=on|shadow] [--json]
 *
 * BRO-9013 two-show mode: --with=<second record> [--offset-min=N] [--no-carry] replays both shows' waves through the
 * publish-show-refresh.yml concurrency group model (scripts/lib/show-refresh/group-replay.js), the second show's first
 * review moved to the first show's first review + N minutes, and reports lost lane writes (0 with the carry).
 */
const fs = require('fs');
const path = require('path');
const { createStoreRefreshPort, MIN_GAP_MS } = require('./lib/opening-night-lane/store-refresh-port');
const { replayGroup } = require('./lib/show-refresh/group-replay');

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
  const second = get('with', '');
  if (second) {
    const r1 = JSON.parse(fs.readFileSync(file, 'utf8'));
    const r2 = JSON.parse(fs.readFileSync(second, 'utf8'));
    const t1 = waves(r1);
    const t2 = waves(r2);
    if (!t1.length || !t2.length) throw new Error('both records need scored reviews');
    const shift = t1[0] + Number(get('offset-min', '0')) * 60000 - t2[0];
    const out = await replayGroup({ useCarry: !argv.includes('--no-carry'), shows: [{ showId: r1.showId, times: t1 }, { showId: r2.showId, times: t2.map((x) => x + shift) }] });
    if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); if (out.lostWrites) process.exitCode = 3; return; }
    console.log(`two-show replay (carry ${out.useCarry ? 'on' : 'off'}): ${out.runs} runs, ${out.laneWrites} lane writes, ${out.cancelledLaneWrites} replaced by GitHub, ${out.lostWrites} lost`);
    for (const p of out.perShow) console.log(`  ${p.show}: ${p.reviews} reviews, ${p.unpublished} unpublished, slowest ${p.maxLatencyMin} min, ${JSON.stringify(p.stats)}`);
    if (out.lostWrites) process.exitCode = 3;
    return;
  }
  const out = await replay(JSON.parse(fs.readFileSync(file, 'utf8')), get('mode', 'shadow'));
  if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return; }
  console.log(`${out.show} ${out.night}: ${out.reviews} reviews scored -> ${out.dispatches} publisher dispatch(es) (${JSON.stringify(out.stats)}), gap ${out.minGapMs / 1000}s`);
  for (const r of out.rows) console.log(`  ${r.at}  ${r.reason}`);
  console.log(`  first dispatch args: ${out.sample}`);
}

if (require.main === module) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { replay, waves };
