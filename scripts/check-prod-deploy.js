#!/usr/bin/env node
'use strict';

/**
 * Authoritative "what is actually live on production" check.
 *
 * WHY THIS EXISTS (2026-06-26 incident): the GitHub "Deploy to Vercel" run
 * reporting `success` is NOT proof the build is serving. During a cancel-cascade
 * (a burst of triggers each cancelling the previous production build via Vercel's
 * auto-cancellation of superseded deploys), the GitHub run is green while its
 * Vercel deployment ends up CANCELED. So `gh run list --workflow="Deploy to
 * Vercel" --json headSha` reports a commit that was never served — a false
 * "it's deployed". The ONLY source of truth is Vercel's latest *production*
 * deployment in state READY. This script reads exactly that, via the Vercel API.
 *
 * Usage:
 *   node scripts/check-prod-deploy.js
 *       → prints the commit SHA currently live on production, its age, and URL.
 *
 *   node scripts/check-prod-deploy.js <commit-ish>
 *       → also checks whether <commit-ish> is live (i.e. an ancestor of, or equal
 *         to, the deployed commit). Exits 0 if live, 1 if not yet live, 2 if
 *         it could not tell (the ancestry or GitHub lookup failed). Use this
 *         to gate any "deployed/live on production" claim:
 *           node scripts/check-prod-deploy.js HEAD && echo "HEAD is live"
 *
 * Flags:
 *   --json   machine-readable output
 *   --wait[=SECONDS]  poll until the target commit is live or the timeout
 *                     elapses (default 900s). Requires a <commit-ish> arg.
 *
 * Requires: VERCEL_TOKEN in the environment (already used by check-secrets-health).
 * Without it (cloud sessions), a one-shot human-readable check falls back to
 * the newest vercel-deploy.yml run whose deploy job log proves the production
 * alias (scripts/lib/deploy-log-proof.js), via `gh api`. That is a weaker
 * signal (blind to Vercel-dashboard rollbacks) and is labelled as such.
 * --json and --wait never fall back: they exit 2 as before, so the deploy
 * gate keeps failing closed and nothing polls GitHub's quota in a loop.
 *
 * MACHINE CONTRACT (2026-07-19, extended 2026-09-16 BRO-3149): `--json` output
 * is parsed by scripts/lib/should-deploy-gate.js (deploy-gate baseline:
 * deployedSha, ageSec, reviewsBlobSha, showsBlobSha)
 * and scripts/health-check.js checkDeployFreshness(). Do NOT print anything
 * else to stdout in --json mode and do NOT rename those two fields — a silent
 * parse failure makes the deploy gate fail open (deploys every cron tick,
 * Vercel bill climbs with no red run anywhere).
 */

const { execSync, execFileSync } = require('child_process');
const { checkLanded, isAncestor } = require('./lib/landing-verify.js');
const { pickBlobShaMeta } = require('./lib/core-data-blob-meta.js');
const { prodProofFromLog, listingLooksStale, DEPLOY_JOB } = require('./lib/deploy-log-proof.js');
const { firstLine } = require('./lib/log-lines.js');
const { resolveUnknownLiveness } = require('./lib/prod-live-fallback.js');

const REPO = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
// BRO-6058: job-log reads need the escape-sequence retry in runGhWithFallback.
const ghText = (path) => require('./lib/land-retry-on-cancel.js').runGhWithFallback([path], { exec: execFileSync });
const ghJson = (path) => JSON.parse(ghText(path));
// Overlapping deploys can go live out of run order, so read a few proven runs
// and keep the one proven READY last.
const GITHUB_PROOFS = 3;

const PROJECT_ID = 'prj_wmBnDUrCQCwabIAYPbnMiIP3wg15'; // Broadway Scorecard (see vercel-deploy.yml)
const API = `https://api.vercel.com/v6/deployments?projectId=${PROJECT_ID}&target=production&state=READY&limit=1`;

function parseArgs(argv) {
  const out = { commit: null, json: false, wait: null };
  for (const a of argv) {
    if (a === '--json') out.json = true;
    else if (a === '--wait') out.wait = 900;
    else if (a.startsWith('--wait=')) out.wait = Math.max(0, parseInt(a.slice(7), 10) || 0);
    else if (!a.startsWith('--')) out.commit = a;
  }
  return out;
}

function githubProdDeploy() {
  const listing = `repos/${REPO}/actions/workflows/vercel-deploy.yml/runs?branch=main&per_page=20`;
  let page = ghJson(listing).workflow_runs || [];
  if (listingLooksStale(page, Date.now())) page = ghJson(listing).workflow_runs || []; // one retry
  if (listingLooksStale(page, Date.now())) throw new Error('the deploy run listing looks stale (newest run over an hour old); try again shortly');
  const runs = page.filter((r) => r.status === 'completed' && r.conclusion === 'success');
  let best = null;
  let proofs = 0;
  for (const run of runs) {
    // BRO-7766: a pre-warm run builds a newer main than its head_sha, so its sha proves nothing here.
    if (String(run.display_title || '').includes('pre-warm')) continue;
    let proof = null;
    try {
      const job = (ghJson(`repos/${REPO}/actions/runs/${run.id}/jobs?per_page=50`).jobs || [])
        .find((j) => j.name === DEPLOY_JOB && j.conclusion === 'success');
      if (!job) continue; // gate said skip: no deploy happened in this run
      proof = prodProofFromLog(ghText(`repos/${REPO}/actions/jobs/${job.id}/logs`));
    } catch (e) {
      console.error(`(skipping deploy run ${run.id}: ${firstLine(String(e.stderr || e.message).trimStart())})`);
      continue; // an expired (410) or not-yet-ready log must not sink the whole check
    }
    if (!proof) continue;
    if (!best || proof.provenAtMs > best.createdMs) {
      best = { sha: run.head_sha, reviewsBlobSha: null, showsBlobSha: null, blobShas: {}, url: proof.url, createdMs: proof.provenAtMs, via: `deploy run ${run.id}` };
    }
    if (++proofs >= GITHUB_PROOFS) break;
  }
  if (best) best.ageSec = Math.round((Date.now() - best.createdMs) / 1000);
  return best;
}

// Throwing variant for library callers (scripts/lib/e2e-await-deploy.js,
// BRO-4668) that must survive a transient Vercel error. The CLI keeps its
// exit-2 contract through latestProdDeploy() below.
async function fetchLatestProdDeploy({ timeoutMs = 20000 } = {}) {
  const token = process.env.VERCEL_TOKEN;
  if (!token) throw new Error('VERCEL_TOKEN not set — cannot query the Vercel API. (echo ${VERCEL_TOKEN:+SET})');
  let res;
  try {
    res = await fetch(API, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`Vercel API request failed: ${e.message}`);
  }
  if (!res.ok) throw new Error(`Vercel API returned ${res.status} ${res.statusText}`);
  const body = await res.json();
  const dep = body.deployments && body.deployments[0];
  if (!dep) throw new Error('No READY production deployment found.');
  return {
    sha: (dep.meta && dep.meta.githubCommitSha) || null,
    // BRO-3149: git blob SHAs of data/reviews.json + data/shows.json as of
    // THIS deployment's build, stamped by the Deploy step (`vercel deploy
    // --meta reviewsBlobSha=... --meta showsBlobSha=...`) — lets
    // should-deploy-gate.js detect core-data-only changes that never touch
    // this repo's git tree.
    reviewsBlobSha: (dep.meta && dep.meta.reviewsBlobSha) || null,
    showsBlobSha: (dep.meta && dep.meta.showsBlobSha) || null,
    // BRO-3618: every other tracked core-data file (`<name>BlobSha` meta keys).
    blobShas: pickBlobShaMeta(dep.meta),
    // BRO-8056: manifestId of THIS deployment's show-refresh build manifest
    // (`--meta showRefreshManifestId=...`). A same-commit rebuild gets a new id,
    // so the deploy gate can tell a covered stamp for an older build apart.
    showRefreshManifestId: (dep.meta && dep.meta.showRefreshManifestId) || null,
    url: dep.url,
    createdMs: dep.created,
    ageSec: Math.round((Date.now() - dep.created) / 1000),
  };
}

async function latestProdDeploy({ json, wait } = {}) {
  if (!process.env.VERCEL_TOKEN && !json && wait == null) {
    let dep = null;
    try { dep = githubProdDeploy(); } catch (e) { console.error(`❌ GitHub fallback failed: ${String(e.stderr || e.message).trim()}`); }
    if (dep) return dep;
  }
  try {
    return await fetchLatestProdDeploy();
  } catch (e) {
    console.error(`❌ ${e.message}`);
    process.exit(2);
  }
}

// Is `commit` live — i.e. equal to or an ancestor of the deployed `sha`?
// Uses local git so it works for any commit-ish (HEAD, a branch, a short sha).
// Shallow- and error-aware (task #1497, same false-negative class as #1489):
// a shallow checkout or a transient git error must not silently read as
// "not live yet" — checkLanded restores full history first and reports
// UNKNOWN (logged, never silently swallowed) instead of a false NOT_LANDED.
// BRO-7110: production usually sits on a main commit newer than this clone's
// last fetch. In a shallow clone that missing object made checkLanded try an
// unshallow (which cloud clones cannot do) and report UNKNOWN, so
// wait-for-land.js --prod read a live landing as "could not tell" three times
// and gave up (BRO-7111). Fetch main, depth-bounded, when the object is absent.
function ensureLocalCommit(sha, { exec = execFileSync, cwd = process.cwd() } = {}) {
  const has = () => {
    try {
      exec('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, stdio: 'ignore', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
      return true;
    } catch {
      return false;
    }
  };
  if (has()) return true;
  try {
    const { repoDepthArgs } = require('./lib/shallow-fetch-args');
    // unbounded-fetch-ok: repoDepthArgs IS the bound; the lint can't evaluate a spread.
    exec('git', ['fetch', '-q', ...repoDepthArgs({ repoRoot: cwd }), 'origin', 'main'], { cwd, stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000 });
  } catch (e) {
    console.error(`⚠️  could not fetch origin main to find ${sha.slice(0, 10)}: ${firstLine(String(e.stderr || e.message).trimStart())}`);
    return false;
  }
  return has();
}

// Shallow-safe "not yet": when production's commit is a strict ancestor of
// the target, the target cannot be in it. A shallow graph can hide ancestry
// but never invent it, so this needs no unshallow (BRO-7110: the waiter read
// "deploy still running" as "could not tell" and gave up after 3 polls).
function deployIsBehind(commit, deployedSha, cwd = process.cwd()) {
  if (isAncestor(deployedSha, commit, cwd) !== true) return false;
  try {
    const rev = (r) => execFileSync('git', ['rev-parse', '--verify', `${r}^{commit}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return rev(commit) !== rev(deployedSha);
  } catch {
    return false;
  }
}

// The full sha a commit-ish names now, or the raw argument if git can't say.
function pinCommit(commit, cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--verify', `${commit}^{commit}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || commit;
  } catch {
    return commit;
  }
}

function isLive(commit, deployedSha, cwd = process.cwd()) {
  if (!deployedSha) return false;
  ensureLocalCommit(deployedSha, { cwd });
  if (deployIsBehind(commit, deployedSha, cwd)) return false;
  const result = checkLanded({ sha: commit, ref: deployedSha, cwd, log: (m) => console.error(m) });
  if (result.verdict === 'UNKNOWN') {
    // BRO-6730: a shallow cloud clone cannot unshallow, so ask the GitHub compare API before giving up.
    const viaCompare = resolveUnknownLiveness({
      fullSha: pinCommit(commit, cwd),
      deployedSha,
      compare: (full, deployed) => ghJson(`repos/${REPO}/compare/${full}...${deployed}`).status,
      log: (m) => console.error(`⚠️  ${m}`),
    });
    if (viaCompare !== null) return viaCompare;
    console.error(`⚠️  Could not determine whether ${commit} is live (reason=${result.reason}); verify via VERCEL_TOKEN dashboard or 'git ls-remote origin main'.`);
    return null; // exit 2, same as the GitHub fallback (BRO-5836)
  }
  return result.landed === true;
}

// GitHub-fallback liveness: the compare API, since cloud clones are shallow
// and checkLanded's unshallow is slow there. Unknown is null (exit 2), so a
// poller (wait-for-land.js --prod, BRO-5836) can tell "can't check" from
// "not live yet" instead of waiting out its timeout on a 403.
function isLiveViaGithub(commit, deployedSha) {
  if (!deployedSha) return false;
  try {
    const full = execFileSync('git', ['rev-parse', '--verify', `${commit}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const { status } = ghJson(`repos/${REPO}/compare/${full}...${deployedSha}`);
    return status === 'ahead' || status === 'identical';
  } catch (e) {
    console.error(`⚠️  Could not determine whether ${commit} is live (${firstLine(String(e.stderr || e.message).trimStart())}).`);
    return null;
  }
}

function fmtAge(sec) {
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  return `${(sec / 3600).toFixed(1)}h`;
}

async function main() {
  const { commit, json, wait } = parseArgs(process.argv.slice(2));
  // Pin a symbolic target (origin/main, HEAD) to its sha now: ensureLocalCommit's
  // fetch moves origin/main, and a --wait loop would otherwise chase the tip.
  const target = commit ? pinCommit(commit) : commit;
  const deadline = wait != null ? Date.now() + wait * 1000 : 0;

  for (;;) {
    const dep = await latestProdDeploy({ json, wait });
    const live = commit ? (dep.via ? isLiveViaGithub(target, dep.sha) : isLive(target, dep.sha)) : null;

    const done = wait == null || live || Date.now() >= deadline;
    if (done) {
      if (json) {
        console.log(JSON.stringify({ deployedSha: dep.sha, reviewsBlobSha: dep.reviewsBlobSha, showsBlobSha: dep.showsBlobSha, blobShas: dep.blobShas || {}, showRefreshManifestId: dep.showRefreshManifestId || null, url: dep.url, ageSec: dep.ageSec, target: commit, live }, null, 2));
      } else {
        const shortDeployed = dep.sha ? dep.sha.slice(0, 10) : '(unknown)';
        const label = dep.via
          ? `Production READY deployment per ${dep.via}'s log (no VERCEL_TOKEN; blind to Vercel-dashboard rollbacks)`
          : 'Production READY deployment';
        console.log(`${label}: ${shortDeployed}  (age ${fmtAge(dep.ageSec)})  https://${dep.url}`);
        if (commit) {
          let shortTarget = commit;
          // stderr silenced: a bogus commit-ish makes git print "fatal: Needed a
          // single revision" — harmless here (we fall back to the raw arg), so
          // don't leak it to the user.
          try { shortTarget = execSync(`git rev-parse --short ${target}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
          if (live === null) console.log(`❓ could not check whether ${shortTarget} is live (production is at ${shortDeployed}).`);
          else console.log(live ? `✅ ${shortTarget} is LIVE on production.` : `⏳ ${shortTarget} is NOT live yet (production is at ${shortDeployed}).`);
        }
      }
      process.exit(commit && live === null ? 2 : commit && !live ? 1 : 0);
    }

    const remaining = Math.round((deadline - Date.now()) / 1000);
    process.stderr.write(`⏳ not live yet (prod at ${dep.sha ? dep.sha.slice(0, 10) : '?'}); ${remaining}s left…\n`);
    await new Promise((r) => setTimeout(r, 20000));
  }
}

// Exported for scripts/lib/e2e-await-deploy.js (BRO-4668), which needs the
// deployed SHA without the shallow-unsafe local ancestry check above, and
// must not be killed by the CLI's process.exit on a transient Vercel error.
module.exports = { fetchLatestProdDeploy, ensureLocalCommit, deployIsBehind, isLive, pinCommit };

if (require.main === module) main();
