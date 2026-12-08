#!/usr/bin/env node
'use strict';
/**
 * BRO-8693: write the owner's status snapshot (board, live-site freshness,
 * background jobs, reviews published in the last 4 days) into one Linear
 * document that the owner's status dashboard Artifact reads with the read-only
 * Linear `get_document` tool. Logic and wording: scripts/lib/ops-status.js.
 *
 * Usage:
 *   node scripts/ops-status-snapshot.js                 gather + update the document
 *   node scripts/ops-status-snapshot.js --out=FILE      gather, write JSON to FILE, do not touch Linear
 *   node scripts/ops-status-snapshot.js --create        create the document if it does not exist yet
 *
 * Env: LINEAR_API_KEY (required), VERCEL_TOKEN (site section), GH_TOKEN
 * (gh CLI, for the jobs and code-change checks), APPROVAL_HMAC_SECRET (full
 * "answered" check on the board). Core data (data/reviews.json, data/shows.json)
 * must be checked out for the reviews and site-data checks.
 *
 * This repo is public: NEVER print the snapshot, card titles or headers. The log
 * says only which sections worked.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ops = require('./lib/ops-status.js');

const REPO = 'thomaspryor/Broadwayscore';
const ROOT = path.join(__dirname, '..');

function parseArgs(argv) {
  const out = { out: null, create: false };
  for (const a of argv) {
    if (a.startsWith('--out=')) out.out = a.slice(6);
    else if (a === '--create') out.create = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else out.error = `unknown argument ${a}`;
  }
  return out;
}

// GitHub reads go through the gh CLI (GH_TOKEN in CI, the session proxy locally),
// the same transport the rest of the repo uses. Tests inject `gh`.
function ghCli(apiPath) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile('gh', ['api', apiPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`GitHub API: ${String(stderr || err.message).split('\n')[0]}`));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`GitHub API: bad JSON (${e.message})`)); }
    });
  });
}

async function gatherBoard({ graphql, now }) {
  const bc = require('./lib/board-categories.js');
  const [issues, flow] = await Promise.all([
    bc.fetchOpenBoard({ graphql }),
    bc.fetchFlow24h({ graphql, now }).catch(() => null),
  ]);
  const report = bc.categorizeBoard(issues, { now, secret: process.env.APPROVAL_HMAC_SECRET || null, lastRecheckStatusById: bc.readRecheckLedgerStatuses() });
  // BRO-8964: the shared board health numbers ride along (fail-soft: a failed read leaves them out, the board section stays).
  let health = null;
  try {
    const bh = require('./lib/board-health-summary.js');
    health = bh.toSnapshotFields(await bh.gatherBoardHealth({ graphql, now, report }));
  } catch { /* health stays null */ }
  return ops.buildBoard({ ...report, flow, health });
}

function localDataShas() {
  const { DATA_TRACKED_FILES } = require('./lib/core-data-blob-meta.js');
  const shas = {};
  let any = false;
  for (const f of DATA_TRACKED_FILES) {
    const p = path.join(ROOT, 'data', f);
    if (!fs.existsSync(p)) { shas[f] = null; continue; }
    shas[f] = execFileSync('git', ['hash-object', p], { cwd: ROOT, encoding: 'utf8' }).trim();
    any = true;
  }
  return any ? shas : null;
}

async function gatherSite({ gh, diffImpl = null }) {
  const { fetchLatestProdDeploy } = require('./check-prod-deploy.js');
  const gate = require('./lib/should-deploy-gate.js');
  const dep = await fetchLatestProdDeploy();
  let code = { state: 'error', files: 0 };
  if (dep.sha) {
    // Same tree diff the deploy gate uses (shallow fetch of the live commit). The
    // compare API lists at most 300 files, and bot data commits fill that almost
    // every time, which left this check stuck on "can't tell".
    code = ops.codeStateFromTreeDiff((diffImpl || gate.runDiff)(dep.sha, 'HEAD', gate.CODE_PATHS));
    if (code.state === 'error') {
      try {
        code = ops.codeStateFromCompare(await gh(`repos/${REPO}/compare/${dep.sha}...main`), gate.CODE_PATHS);
      } catch { /* stays 'error' => "can't tell" */ }
    }
  }
  const baseline = { ...(dep.reviewsBlobSha ? { reviewsBlobSha: dep.reviewsBlobSha } : {}), ...(dep.showsBlobSha ? { showsBlobSha: dep.showsBlobSha } : {}), ...(dep.blobShas || {}) };
  let dataState = null;
  try { dataState = gate.compareDataShas(localDataShas(), baseline); } catch { dataState = 'error'; }
  const { backstopSec } = gate.resolveGateTiming(process.env);
  return ops.buildSite({ deploy: dep, codeState: code.state, codeFilesWaiting: code.files, dataState, backstopSec });
}

async function gatherRuns({ gh }) {
  const [running, queued] = await Promise.all([
    gh(`repos/${REPO}/actions/runs?status=in_progress&per_page=100`),
    gh(`repos/${REPO}/actions/runs?status=queued&per_page=100`),
  ]);
  const latest = {};
  await Promise.all(ops.KEY_WORKFLOWS.map(async (w) => {
    try {
      const j = await gh(`repos/${REPO}/actions/workflows/${w.file}/runs?status=completed&per_page=1&exclude_pull_requests=true`);
      // Last FINISHED run: an in-progress run must not hide the previous failure.
      latest[w.file] = (j.workflow_runs && j.workflow_runs[0]) || null;
    } catch { /* left undefined => "unknown" */ }
  }));
  return ops.buildRuns([...(running.workflow_runs || []), ...(queued.workflow_runs || [])], latest);
}

function gatherReviews({ now }) {
  const { loadReviewsWithBlog } = require('./lib/load-reviews-with-blog.js');
  const showsRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = Array.isArray(showsRaw) ? showsRaw : showsRaw.shows;
  // The loader returns [] for a missing or broken reviews.json; that must fail the
  // section (keeping the last good count), never read as "0 new reviews".
  if (!fs.existsSync(path.join(ROOT, 'data', 'reviews.json'))) throw new Error('reviews data is not checked out');
  const reviews = loadReviewsWithBlog();
  if (!Array.isArray(reviews) || reviews.length === 0) throw new Error('reviews data is empty or unreadable');
  return ops.buildReviews(reviews, shows, now);
}

// ---- Linear document I/O
async function findDoc(graphql) {
  const d = await graphql(
    `query($title: String!) { documents(first: 5, filter: { title: { eq: $title } }) { nodes { id title content updatedAt } } }`,
    { title: ops.DOC_TITLE },
  );
  const nodes = (d.documents && d.documents.nodes) || [];
  if (nodes.length > 1) throw new Error(`${nodes.length} documents share the snapshot title; fix by hand before writing`);
  return nodes[0] || null;
}

async function createDoc(graphql, content) {
  const { getTeam } = require('./lib/linear-client.js');
  const team = await getTeam();
  const d = await graphql(
    `mutation($input: DocumentCreateInput!) { documentCreate(input: $input) { success document { id url } } }`,
    { input: { title: ops.DOC_TITLE, teamId: team.id, content } },
  );
  if (!d.documentCreate || !d.documentCreate.success) throw new Error('documentCreate failed');
  return d.documentCreate.document;
}

async function updateDoc(graphql, id, content) {
  const d = await graphql(
    `mutation($id: String!, $input: DocumentUpdateInput!) { documentUpdate(id: $id, input: $input) { success } }`,
    { id, input: { content } },
  );
  if (!d.documentUpdate || !d.documentUpdate.success) throw new Error('documentUpdate failed');
}

async function main(argv = process.argv.slice(2), { graphql = null, now = new Date(), gh = ghCli, log = console.log, reviewsSource = gatherReviews } = {}) {
  const args = parseArgs(argv);
  if (args.help) { log('Usage: node scripts/ops-status-snapshot.js [--out=FILE] [--create]'); return 0; }
  if (args.error) { console.error(args.error); return 2; }
  const gql = graphql || require('./lib/linear-client.js').graphql;

  let doc = null;
  if (!args.out) {
    doc = await findDoc(gql);
    if (!doc && !args.create) { console.error('[ops-status] snapshot document not found; run once with --create'); return 1; }
  }
  const prev = doc ? ops.parseDocument(doc.content) : null;

  const run = async (name, fn) => {
    try { return ops.section(await fn(), now); } catch (err) { return { ok: false, observedAt: null, error: ops.plainError(err), data: null }; }
  };
  const [board, site, runs, reviews] = await Promise.all([
    run('board', () => gatherBoard({ graphql: gql, now })),
    run('site', () => gatherSite({ gh })),
    run('runs', () => gatherRuns({ gh })),
    run('reviews', () => reviewsSource({ now })),
  ]);
  const fresh = { board, site, runs, reviews };
  // Section names only. Error text can quote upstream messages (Linear GraphQL errors
  // may carry card text), so it goes into the private document, never the public log.
  for (const k of ops.SECTION_KEYS) log(`[ops-status] ${k}: ${fresh[k].ok ? 'ok' : 'FAILED (reason is on the dashboard)'}`);

  if (!ops.shouldWrite(fresh)) { console.error('[ops-status] every section failed; keeping the previous document'); return 1; }
  const snapshot = ops.buildSnapshot(fresh, prev, now);
  const content = ops.renderDocument(snapshot);

  if (args.out) { fs.writeFileSync(args.out, `${JSON.stringify(snapshot, null, 2)}\n`); log(`[ops-status] wrote ${args.out}`); return 0; }
  if (!doc) {
    const created = await createDoc(gql, content);
    log(`[ops-status] created the snapshot document (id ${created.id})`);
  } else {
    await updateDoc(gql, doc.id, content);
    log('[ops-status] updated the snapshot document');
  }
  const failed = ops.SECTION_KEYS.filter((k) => !fresh[k].ok);
  if (failed.length) log(`::warning::[ops-status] kept last good data for: ${failed.join(', ')}`);
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    // Public log: the error class only, never upstream message text.
    console.error(`[ops-status] FAILED: ${(err && err.name) || 'Error'}`);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs };
