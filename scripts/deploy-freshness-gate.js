#!/usr/bin/env node
'use strict';
// BRO-9353: never put older code live over newer.
// Default mode, run inside 'Deploy to Production' before each `vercel deploy --prod` attempt:
//   exit 0 promote; exit 10 the deployment serving the production domain already contains this
//   run's commit and newer ones, so deploying would put older code live.
// --heal, run right after this run's deployment went live: closes the race the default check
//   cannot (a newer run going live during this run's ~2 min upload). If the domain now serves
//   this run's commit while a READY production deployment holds a newer commit, exits 11 and
//   the workflow starts an urgent deploy of main's tip (never a promote of the old deployment:
//   that is an Instant Rollback and turns off domain auto-assignment). Otherwise exit 0.
// Any error: exit 0 (fail open, never strand a deploy).
// Env: VERCEL_TOKEN, GH_TOKEN, GITHUB_REPOSITORY, DEPLOY_SHA (the built commit, git rev-parse HEAD;
//   default GITHUB_SHA), DEPLOY_URL (--heal: this run's deployment URL), CORE_DATA_TIME (override),
//   DEPLOY_FRESHNESS_GATE_DISABLED=true (kill switch).
// Same code commit: ordered by core-data commit time (coreDataTime deployment meta, BRO-9373).
// /go-live-now (deploy-now.js) does not stamp it, so a gate check against such a deploy fails open.
const { execFileSync } = require('child_process');
const { decideFreshness, compareApiPath, healDecision, host } = require('./lib/deploy-freshness.js');
require('./lib/cli-help').exitOnHelp(module);

const PROJECT_ID = 'prj_wmBnDUrCQCwabIAYPbnMiIP3wg15';
const DOMAIN = 'broadwayscorecard.com';

async function vercel(path) {
  const token = process.env.VERCEL_TOKEN;
  if (!token) throw new Error('VERCEL_TOKEN not set');
  const res = await fetch(`https://api.vercel.com${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Vercel API ${res.status}`);
  return res.json();
}

// The commit the production domain serves (not merely the newest READY deployment); null on failure.
let liveCoreDataTime = null; // coreDataTime meta of the deployment serving the domain (BRO-9373)
let liveUrl = null; // URL of the deployment serving the domain
async function domainSha() {
  try {
    const d = await vercel(`/v13/deployments/${DOMAIN}`);
    liveCoreDataTime = (d && d.meta && d.meta.coreDataTime) || null;
    liveUrl = (d && d.url) || null;
    return (d && d.meta && d.meta.githubCommitSha) || null;
  } catch (e) { console.log(`[freshness] domain lookup failed: ${e.message}`); return null; }
}

// Pre-deploy check: domain first, newest READY production deployment as a fallback.
async function liveSha() {
  const d = await domainSha();
  if (d) return d;
  console.log('[freshness] domain gave no commit; using the newest READY production deployment instead');
  liveCoreDataTime = null; liveUrl = null; // the domain's stamp does not describe the fallback deployment
  const { fetchLatestProdDeploy } = require('./check-prod-deploy.js');
  return (await fetchLatestProdDeploy()).sha;
}

// gh api with a jq filter; null on failure (logged).
function ghJson(path, jq) {
  try { return execFileSync('gh', ['api', path, '--jq', jq], { encoding: 'utf8', timeout: 30000 }).trim() || null; }
  catch (e) { console.log(`[freshness] gh api ${path.split('?')[0]} failed: ${String(e.message).split('\n')[0]}`); return null; }
}

// Commit time (epoch s) of the core data this build used; null when unknown (fail open).
function ourCoreDataTime() {
  if (process.env.CORE_DATA_TIME) return process.env.CORE_DATA_TIME;
  try { return execFileSync('git', ['-C', '/tmp/core-data-checkout', 'log', '-1', '--format=%ct'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; }
  catch { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function compareFor(repo) {
  const cache = new Map();
  return (base, head) => {
    const key = `${base}...${head}`;
    if (!cache.has(key)) {
      let status = null;
      try { status = execFileSync('gh', ['api', compareApiPath(repo, base, head), '--jq', '.status'], { encoding: 'utf8', timeout: 30000 }).trim(); }
      catch (e) { console.log(`[freshness] compare ${key.slice(0, 30)} failed: ${String(e.message).split('\n')[0]}`); }
      cache.set(key, status);
    }
    return cache.get(key);
  };
}

async function main() {
  if (process.env.DEPLOY_FRESHNESS_GATE_DISABLED === 'true') { console.log('[freshness] disabled by DEPLOY_FRESHNESS_GATE_DISABLED'); return 0; }
  const ourSha = process.env.DEPLOY_SHA || process.env.GITHUB_SHA || '';
  const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  const compare = compareFor(repo);
  if (process.argv.includes('--heal')) {
    // READY can come a few seconds before the domain moves, so wait up to 60s for this run to be
    // the one serving before deciding (domain only: the newest-READY fallback cannot say that).
    // With DEPLOY_URL known, wait for this deployment itself: another build of the same commit
    // can be serving for those seconds (BRO-9373).
    const ourUrl = process.env.DEPLOY_URL || null;
    const servingUs = (live) => live === ourSha && (!ourUrl || !liveUrl || host(ourUrl) === host(liveUrl));
    let live = null;
    for (let i = 0; i < 7; i++) {
      live = await domainSha();
      if (servingUs(live)) break;
      if (i < 6) await sleep(10000);
    }
    let candidates = [];
    if (live === ourSha) {
      try {
        const list = await vercel(`/v6/deployments?projectId=${PROJECT_ID}&target=production&state=READY&limit=20`);
        candidates = (list.deployments || []).map((d) => ({ url: d.url, sha: d.meta && d.meta.githubCommitSha, created: d.created, coreDataTime: d.meta && d.meta.coreDataTime }));
      } catch (e) { console.log(`::warning::[freshness] heal: deployment list failed (${e.message}); cannot check for newer code`); }
    }
    let mainSha = null;
    let pending = [];
    if (live === ourSha && candidates.length) {
      mainSha = ghJson(`repos/${repo}/commits/main`, '.sha');
      const runs = (status) => ghJson(`repos/${repo}/actions/workflows/vercel-deploy.yml/runs?event=workflow_dispatch&status=${status}&per_page=20`,
        '[.workflow_runs[] | {id, sha: .head_sha, status}]');
      pending = [...(JSON.parse(runs('queued') || '[]')), ...(JSON.parse(runs('in_progress') || '[]'))]
        .filter((r) => String(r.id) !== String(process.env.GITHUB_RUN_ID || ''));
    }
    const h = healDecision({ ourSha, live, candidates, compare, mainSha, pending, ourData: ourCoreDataTime(),
      ourUrl, liveUrl });
    console.log(`${h.warn ? '::warning::' : ''}[freshness] heal: ${h.reason}`);
    return h.dispatch ? 11 : 0;
  }

  let live = null;
  try { live = await liveSha(); } catch (e) { console.log(`[freshness] live deploy lookup failed: ${e.message}`); }

  const d = decideFreshness({ ourSha, liveSha: live, compareStatus: ourSha && live ? compare(ourSha, live) : null,
    ourData: ourCoreDataTime(), liveData: liveCoreDataTime });
  console.log(`[freshness] ${d.promote ? 'promote' : 'SKIP'}: ${d.reason}`);
  return d.promote ? 0 : 10;
}

const { exitFlushed } = require('./lib/exit-flushed.js');
main().then((code) => exitFlushed(code), (e) => { console.log(`[freshness] error, failing open: ${e.message}`); exitFlushed(0); });
