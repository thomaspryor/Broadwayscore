#!/usr/bin/env node
'use strict';
/**
 * BRO-8909 W2c: measure dispatch-to-live for lane press-night deploys from real vercel-deploy.yml runs, show what the
 * deploy port's limit (scripts/lib/opening-night-lane/deploy-limit.js) would have been against them, and optionally
 * write data/audit/lane-deploy-durations.json (--write).
 *
 * A sample is one workflow_dispatch run (success, or a later failure after READY) whose gate log says source=lane-press-night: dispatchedAt is the run's
 * created_at, liveAt is when its "Deploy to Production" step finished (the deployment is READY then). Cancelled runs are
 * counted but not sampled (a newer run carried their data).
 *
 *   node scripts/replay-lane-deploy-durations.js --from=2026-12-06T22:00:00Z --to=2026-12-07T08:00:00Z [--write] [--runs=ID,ID]
 * Read-only against GitHub (gh api). Needs gh auth. Never dispatches anything.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { computeDeployLimit, MIN_SAMPLES } = require('./lib/opening-night-lane/deploy-limit.js');
const { hasHelpFlag } = require('./lib/cli-help.js');

if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/replay-lane-deploy-durations.js --from=ISO --to=ISO [--write] [--runs=ID,ID]\nReads real vercel-deploy.yml runs through gh api (read-only) and prints the computed lane deploy limit; --write saves data/audit/lane-deploy-durations.json (refused if any problem is reported).');
  process.exit(0);
}

const REPO = 'thomaspryor/broadwayscore';
const OUT = process.env.LANE_DEPLOY_DURATIONS_OUT || path.join(__dirname, '..', 'data', 'audit', 'lane-deploy-durations.json');
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const gh = (args) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

const PAGES = 10;
const problems = []; // anything that makes the measurement possibly incomplete; --write refuses while non-empty

function listRuns(from, to) {
  const out = [];
  for (let page = 1; page <= PAGES; page++) {
    const r = JSON.parse(gh([`repos/${REPO}/actions/workflows/vercel-deploy.yml/runs?event=workflow_dispatch&per_page=100&page=${page}&created=${from}..${to}`]));
    out.push(...r.workflow_runs);
    if (r.workflow_runs.length < 100) break;
    if (page === PAGES) problems.push(`run list truncated at ${PAGES * 100} runs`);
  }
  return out;
}

/** {source, liveAt} for one run, or null. */
function measure(run) {
  const jobs = JSON.parse(gh([`repos/${REPO}/actions/runs/${run.id}/jobs?per_page=100`])).jobs;
  const gate = jobs.find((j) => j.name === 'should-deploy');
  const deploy = jobs.find((j) => j.name === 'deploy');
  if (!gate || !deploy) return null;
  let source = '';
  try { const m = gh([`repos/${REPO}/actions/jobs/${gate.id}/logs`]).match(/GATE_SOURCE: (\S*)/); source = m ? m[1] : ''; } catch (e) { problems.push(`gate log ${run.id}: ${String(e.message).split('\n')[0]}`); }
  const step = (deploy.steps || []).find((s) => s.name === 'Deploy to Production');
  let live = false; // a SUPERSEDED deploy step also exits 0 without this build reaching READY: only "Deployed to production:" counts
  if (source === 'lane-press-night' && step && step.conclusion === 'success') {
    try { live = /Deployed to production:/.test(gh([`repos/${REPO}/actions/jobs/${deploy.id}/logs`])); } catch (e) { problems.push(`deploy log ${run.id}: ${String(e.message).split('\n')[0]}`); }
  }
  return { source, liveAt: live ? step.completed_at : null };
}

function main() {
  const from = arg('from') || '2026-12-06T22:00:00Z';
  const to = arg('to') || new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const only = arg('runs') ? new Set(arg('runs').split(',')) : null;
  const runs = listRuns(from, to).filter((r) => !only || only.has(String(r.id)));
  const samples = []; let cancelled = 0, other = 0;
  for (const r of runs) {
    if (r.conclusion === 'cancelled') { cancelled++; continue; }
    if (r.conclusion !== 'success' && r.conclusion !== 'failure') { other++; continue; } // a later smoke failure still had a READY deploy
    const m = measure(r);
    if (!m || m.source !== 'lane-press-night' || !m.liveAt) continue;
    samples.push({ runId: r.id, dispatchedAt: r.created_at, liveAt: m.liveAt });
  }
  samples.sort((a, b) => Date.parse(b.dispatchedAt) - Date.parse(a.dispatchedAt));
  const file = { updatedAt: new Date().toISOString(), method: 'workflow_dispatch created_at -> Deploy to Production step completed_at, source=lane-press-night, READY confirmed from the deploy log (superseded runs excluded)', window: { from, to }, samples };
  const mins = samples.map((s) => (Date.parse(s.liveAt) - Date.parse(s.dispatchedAt)) / 60000);
  console.log(`runs in window ${runs.length} (cancelled ${cancelled}, other ${other}); lane-press-night samples ${samples.length}`);
  for (const s of samples) console.log(`  ${s.runId} dispatched ${s.dispatchedAt} live ${s.liveAt} = ${((Date.parse(s.liveAt) - Date.parse(s.dispatchedAt)) / 60000).toFixed(1)} min`);
  if (mins.length) console.log(`actual: min ${Math.min(...mins).toFixed(1)} max ${Math.max(...mins).toFixed(1)} median ${[...mins].sort((a, b) => a - b)[Math.floor(mins.length / 2)].toFixed(1)} min; over the old 13 min: ${mins.filter((m) => m > 13).length}/${mins.length}`);
  const lim = computeDeployLimit(file);
  console.log(`computed limit: ${(lim.ms / 60000).toFixed(1)} min (${lim.source}: ${lim.reason}, n=${lim.n}); the fixed constant was 13.0 min`);
  if (mins.length) console.log(`dispatches the old 13 min limit would have expired early: ${mins.filter((m) => m * 60000 > 13 * 60000).length}; the computed limit: ${mins.filter((m) => m * 60000 > lim.ms).length}`);
  if (process.argv.includes('--write') && arg('runs')) problems.push('--runs selects a subset of runs, so a --write would store a partial sample set');
  if (process.argv.includes('--write') && samples.length < MIN_SAMPLES) problems.push(`only ${samples.length} usable sample(s); a measured limit needs at least ${MIN_SAMPLES}, so the committed file is kept`);
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  if (process.argv.includes('--write') && problems.length) { console.error(`refusing --write: ${problems.length} problem(s) above mean the sample set may be incomplete`); process.exit(2); }
  if (process.argv.includes('--write')) { fs.writeFileSync(OUT, JSON.stringify(file, null, 2) + '\n'); console.log(`wrote ${path.relative(process.cwd(), OUT)}`); }
}
if (require.main === module) main();
module.exports = { measure, listRuns };
