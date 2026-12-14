#!/usr/bin/env node
'use strict';
// BRO-9353: runs inside 'Deploy to Production' before each `vercel deploy --prod` attempt.
// Exit 0: promote. Exit 10: the live production deploy already contains this run's commit and
// newer ones, so deploying would put older code live. Any error: exit 0 (fail open).
// Env: VERCEL_TOKEN, GH_TOKEN, GITHUB_REPOSITORY, DEPLOY_SHA (the built commit, git rev-parse HEAD; default GITHUB_SHA),
// Known limits: compares code commits only (a same-commit rebuild with older core data still
// promotes), and checks before upload, so two runs finishing within minutes can still race.
//   DEPLOY_FRESHNESS_GATE_DISABLED=true (kill switch).
const { execFileSync } = require('child_process');
const { decideFreshness, compareApiPath } = require('./lib/deploy-freshness.js');
require('./lib/cli-help').exitOnHelp(module);

async function main() {
  if (process.env.DEPLOY_FRESHNESS_GATE_DISABLED === 'true') { console.log('[freshness] disabled by DEPLOY_FRESHNESS_GATE_DISABLED'); return 0; }
  const ourSha = process.env.DEPLOY_SHA || process.env.GITHUB_SHA || '';
  const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  let liveSha = null;
  let compareStatus = null;
  try {
    const { fetchLatestProdDeploy } = require('./check-prod-deploy.js');
    liveSha = (await fetchLatestProdDeploy()).sha;
  } catch (e) { console.log(`[freshness] live deploy lookup failed: ${e.message}`); }
  if (ourSha && liveSha) {
    try {
      compareStatus = execFileSync('gh', ['api', compareApiPath(repo, ourSha, liveSha), '--jq', '.status'], { encoding: 'utf8', timeout: 30000 }).trim();
    } catch (e) { console.log(`[freshness] compare failed: ${String(e.message).split('\n')[0]}`); }
  }
  const d = decideFreshness({ ourSha, liveSha, compareStatus });
  console.log(`[freshness] ${d.promote ? 'promote' : 'SKIP'}: ${d.reason}`);
  return d.promote ? 0 : 10;
}

const { exitFlushed } = require('./lib/exit-flushed.js');
main().then((code) => exitFlushed(code), (e) => { console.log(`[freshness] error, failing open: ${e.message}`); exitFlushed(0); });
