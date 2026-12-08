#!/usr/bin/env node
'use strict';

/**
 * land-deploy-relevance.js (BRO-8919, cut 2 of BRO-8913): should land.yml
 * dispatch a production deploy (vercel-deploy.yml, source=land) for what it
 * just landed?
 *
 * 2,389 of 3,128 Deploy to Vercel runs in a 7-day window ended as gate no-ops.
 * A landing whose files are all outside SITE_PATHS cannot pass the content gate
 * on its own. BUT the gate judges the whole main-vs-live diff, so such a landing
 * can still carry an EARLIER pending change (BRO-8913's first replay: 10 live
 * deploys rode docs-only landings). So the dispatch is skipped only when ALL of:
 *   1. every landed file is outside SITE_PATHS (shared with should-deploy-gate.js),
 *   2. the newest proven production deploy is recent (default 45 min; the core
 *      data blob check cannot run here, so recency bounds that blind spot),
 *   3. nothing under SITE_PATHS changed between that deploy's commit and the
 *      commit this landing was based on (live already equals main for the site).
 * Anything uncertain dispatches: unknown file list, no deploy found, compare
 * failure, truncated compare. A wrongly-run build costs cents; a wrongly-skipped
 * deploy is staleness, so every unknown means "dispatch".
 *
 * Kill switch: repo variable LAND_DEPLOY_PATH_FILTER_DISABLED=true always dispatches.
 * Urgent lanes (/go-live-now, opening night, press night) dispatch with their own
 * source and never pass through land.yml's step.
 */

const fs = require('fs');
const { execFileSync } = require('child_process');
const { SITE_PATHS } = require('./should-deploy-gate.js');

const DEFAULT_MAX_DEPLOY_AGE_MIN = 45;
const SMOKE_STEP = 'Smoke test production';
const COMPARE_FILE_CAP = 300; // GitHub compare returns at most 300 files

function isSitePath(file) {
  const f = String(file);
  return SITE_PATHS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
}

/**
 * @param {{files: (string[]|null|undefined), disabled?: boolean,
 *   deploy?: ({sha: string, ageMin: number}|null),
 *   pendingFiles?: (string[]|null), maxAgeMin?: number}} o
 *   pendingFiles = files changed between deploy.sha and the landing's base sha.
 */
function decideLandDeploy({ files, disabled = false, deploy = null, pendingFiles = null, maxAgeMin = DEFAULT_MAX_DEPLOY_AGE_MIN } = {}) {
  if (disabled) return { dispatch: true, reason: 'path filter disabled (LAND_DEPLOY_PATH_FILTER_DISABLED=true)' };
  if (!Array.isArray(files)) return { dispatch: true, reason: 'landed file list unknown' };
  const list = files.map(String).filter(Boolean);
  if (list.length === 0) return { dispatch: true, reason: 'no landed files seen' };
  const hit = list.find(isSitePath);
  if (hit) return { dispatch: true, reason: `site path changed: ${hit} (${list.length} file(s))` };
  if (!deploy || !deploy.sha || !Number.isFinite(deploy.ageMin)) return { dispatch: true, reason: 'no proven recent deploy found; cannot tell if live is current' };
  if (deploy.ageMin > maxAgeMin) return { dispatch: true, reason: `last deploy is ${Math.round(deploy.ageMin)} min old (bound ${maxAgeMin}); letting the gate decide` };
  if (!Array.isArray(pendingFiles)) return { dispatch: true, reason: 'could not compare live to main; dispatching' };
  const pending = pendingFiles.find(isSitePath);
  if (pending) return { dispatch: true, reason: `live is behind main on a site path: ${pending}` };
  return { dispatch: false, reason: `${list.length} landed file(s) outside site paths and live (${String(deploy.sha).slice(0, 8)}, ${Math.round(deploy.ageMin)} min old) already matches main` };
}

/** Files a landing changed, from land.js's result file; null (fail open) when nothing was pushed. */
function landedFiles(result) {
  if (!result || result.landed !== true || result.pushed !== true) return null;
  return Array.isArray(result.files) ? result.files : null;
}

/**
 * Newest completed vercel-deploy.yml run on main whose `deploy` job succeeded
 * (a gate skip leaves that job skipped). `runs` and `jobsFor(run)` are injected.
 * Returns {sha, ageMin} or null.
 */
function newestDeploy(runs, jobsFor, nowMs = Date.now()) {
  for (const run of runs || []) {
    if (run.status !== 'completed' || run.conclusion !== 'success') continue;
    if (String(run.display_title || '').includes('pre-warm')) continue; // builds a newer main than its head_sha
    let jobs;
    try { jobs = jobsFor(run); } catch { return null; }
    // `deploy` can succeed while Vercel superseded its build (exit 0, later steps skipped), so its sha proves
    // nothing. The smoke test only runs when this run was not superseded (vercel-deploy.yml, steps.deploy.outputs.superseded).
    const ok = (jobs || []).some((j) => j.name === 'deploy' && j.conclusion === 'success'
      && (j.steps || []).some((st) => st.name === SMOKE_STEP && st.conclusion === 'success'));
    if (!ok) continue;
    const t = Date.parse(run.updated_at || run.run_started_at || '');
    if (!Number.isFinite(t)) return null;
    return { sha: run.head_sha, ageMin: (nowMs - t) / 60000 };
  }
  return null;
}

/** Files differing between live and main from a GitHub compare payload; null (fail open) when unusable. */
function pendingFromCompare(cmp) {
  // A rename shows both names (previous_filename), so a site file moved out of a site path still counts.
  if (!cmp || !(cmp.status === 'ahead' || cmp.status === 'identical') || !Array.isArray(cmp.files)) return null;
  if (cmp.files.length >= COMPARE_FILE_CAP) return null;
  return cmp.files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
}

function gh(path) {
  return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }));
}

function main() {
  let result = null;
  try { result = JSON.parse(fs.readFileSync(process.env.LAND_RESULT_FILE || '/tmp/land-result.json', 'utf8')); } catch { /* fail open */ }
  const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  const files = landedFiles(result);
  const disabled = process.env.LAND_DEPLOY_PATH_FILTER_DISABLED === 'true' || process.env.GATE_DISABLED === 'true';
  let deploy = null;
  let pendingFiles = null;
  // Only look up the deploy when the file test alone would skip (saves API calls).
  if (!disabled && Array.isArray(files) && files.length && !files.some(isSitePath)) {
    try {
      const runs = gh(`repos/${repo}/actions/workflows/vercel-deploy.yml/runs?branch=main&status=completed&per_page=20`).workflow_runs || [];
      deploy = newestDeploy(runs, (run) => gh(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=50`).jobs);
      if (deploy) {
        // Against current main, not the landing's baseSha: a site change that landed after our mutex release counts.
        const cmp = gh(`repos/${repo}/compare/${deploy.sha}...main`);
        pendingFiles = pendingFromCompare(cmp);
      }
    } catch (e) {
      console.log(`[land-deploy-relevance] lookup failed (${String(e.message).split('\n')[0]}); dispatching`);
    }
  }
  // Honor the gate's own settings: its kill switch means "build every dispatch", and a shorter configured
  // min interval means it would ship sooner than our default bound.
  const gateMin = process.env.GATE_MIN_INTERVAL_MIN === undefined || process.env.GATE_MIN_INTERVAL_MIN === '' ? NaN : Number(process.env.GATE_MIN_INTERVAL_MIN);
  const maxAgeMin = Number.isFinite(gateMin) && gateMin >= 0 ? Math.min(DEFAULT_MAX_DEPLOY_AGE_MIN, gateMin) : DEFAULT_MAX_DEPLOY_AGE_MIN;
  const d = decideLandDeploy({ files, disabled, deploy, pendingFiles, maxAgeMin });
  console.log(`[land-deploy-relevance] dispatch=${d.dispatch} (${d.reason})`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `dispatch=${d.dispatch}\nreason=${d.reason.replace(/\r?\n/g, ' ')}\n`);
}

if (require.main === module) main();
module.exports = { pendingFromCompare, decideLandDeploy, isSitePath, landedFiles, newestDeploy, DEFAULT_MAX_DEPLOY_AGE_MIN };
