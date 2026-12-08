#!/usr/bin/env node
// BRO-8908 measurement: replay a night's workflow run list and print the peak number of hosted-runner slots held at once by
// "sleeper" workflows (jobs that wait on a runner for minutes to hours). Run-level, so it counts a run for its whole
// started-to-finished span, which is what a sleeping job costs. Read-only (gh api GET).
//   node scripts/replay-sleeper-slots.js --date=2027-01-07 [--hours=24] [--repo=owner/name]
// The window starts at --date 00:00 UTC. A press night spans midnight UTC, so the default is 36 hours.
'use strict';
const { execFileSync } = require('child_process');
require('./lib/cli-help').exitOnHelp(module);

const SLEEPER_WORKFLOWS = [
  'press-night-probe.yml', 'press-night-watchdog.yml', 'opening-night-lane-live.yml', 'opening-night-lane-watchdog.yml',
  'opening-night-orchestrator.yml', 'morning-digest-action.yml', 'check-morning-digest-sent.yml', 'vercel-deploy.yml',
];

// Pure: intervals are [startMs, endMs]. Returns { peak, at } where at is the ms the peak first occurred.
function peakConcurrent(intervals) {
  const ev = [];
  for (const [s, e] of intervals) { if (Number.isFinite(s) && Number.isFinite(e) && e > s) { ev.push([s, 1], [e, -1]); } }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // ends before starts at the same instant
  let cur = 0; let peak = 0; let at = null;
  for (const [t, d] of ev) { cur += d; if (cur > peak) { peak = cur; at = t; } }
  return { peak, at };
}

function arg(name, def) { const m = process.argv.find((a) => a.startsWith(`--${name}=`)); return m ? m.slice(name.length + 3) : def; }

function fetchRuns(repo, wf, fromIso, toIso) {
  const out = [];
  for (let page = 1; page <= 10; page += 1) {
    const raw = execFileSync('gh', ['api', '-X', 'GET', `repos/${repo}/actions/workflows/${wf}/runs`, '-f', `created=${fromIso}..${toIso}`, '-f', 'per_page=100', '-f', `page=${page}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const runs = JSON.parse(raw).workflow_runs || [];
    out.push(...runs);
    if (runs.length < 100) break;
  }
  return out;
}

if (require.main === module) {
  const date = arg('date');
  if (!date) { console.error('usage: node scripts/replay-sleeper-slots.js --date=YYYY-MM-DD [--hours=36] [--repo=owner/name]'); process.exit(2); }
  const hours = Number(arg('hours', '36'));
  const repo = arg('repo', process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore');
  const from = new Date(`${date}T00:00:00Z`);
  const to = new Date(from.getTime() + hours * 3600e3);
  const iv = []; const perWf = {};
  for (const wf of SLEEPER_WORKFLOWS) {
    const runs = fetchRuns(repo, wf, from.toISOString().replace('.000', ''), to.toISOString().replace('.000', ''));
    const own = runs.map((r) => [Date.parse(r.run_started_at || r.created_at), Date.parse(r.updated_at)]).filter(([s, e]) => e > s);
    perWf[wf] = { runs: runs.length, peak: peakConcurrent(own).peak };
    iv.push(...own);
  }
  for (const [wf, v] of Object.entries(perWf)) console.log(`${wf.padEnd(40)} runs=${String(v.runs).padStart(4)} peak=${v.peak}`);
  const all = peakConcurrent(iv);
  console.log(`PEAK sleeper slots held at once: ${all.peak}${all.at ? ` (at ${new Date(all.at).toISOString()})` : ''}`);
}

module.exports = { peakConcurrent, SLEEPER_WORKFLOWS };
