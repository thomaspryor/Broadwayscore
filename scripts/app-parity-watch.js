#!/usr/bin/env node
/**
 * app-parity-watch.js (BRO-9475): file a dispatch card for recent website work that changed a
 * screen the iPhone app mirrors (scripts/lib/app-parity.js).
 *   node scripts/app-parity-watch.js            dry run: prints what it would file
 *   node scripts/app-parity-watch.js --apply    files cards (linear-brain.js create --dispatch) and
 *                                               appends later commits to an open card for the same work
 *   --since-hours=N (default 168), --cap=N new cards per run (default 3)
 * A commit is handled once its short sha is on any APP-PARITY-WEB card, open or closed, so a capped,
 * failed or skipped day is picked up by the next run anywhere inside the window.
 * Run daily by check-linear-drain-health.yml (advisory). APP_PARITY_WATCH=off -> dry run.
 * Exits 1 when it could not read GitHub or Linear, so the step shows the failure. Needs gh auth (GH_TOKEN in CI).
 */
'use strict';
require('./lib/cli-help').exitOnHelp(module);
const { spawnSync } = require('child_process');
const path = require('path');
const ap = require('./lib/app-parity.js');

function gh(apiPath) {
  const r = spawnSync('gh', ['api', apiPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60e3 });
  if (r.status !== 0) throw new Error(`gh api ${apiPath}: ${(r.stderr || r.error || '').toString().trim()}`);
  return JSON.parse(r.stdout);
}

/**
 * Non-merge commits on main inside the window that touched a mirrored path, read from the GitHub
 * API (one call per path): CI checks out depth 1, and deepening a clone this size is slow. Any
 * failed call throws, so a blind run never reads as "nothing changed".
 */
function recentCommits(sinceHours, repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore') {
  const since = new Date(Math.max(Date.now() - sinceHours * 3600e3, Date.parse(ap.WATCH_START))).toISOString();
  const bySha = new Map();
  for (const file of ap.MIRRORED_PATHS) {
    for (let page = 1; page <= 5; page += 1) {
      const list = gh(`repos/${repo}/commits?sha=main&path=${encodeURIComponent(file)}&since=${since}&per_page=100&page=${page}`);
      for (const c of list) {
        if ((c.parents || []).length > 1) continue;
        const [subject, ...rest] = String(c.commit.message || '').split('\n');
        if (!bySha.has(c.sha)) bySha.set(c.sha, { sha: c.sha, subject, body: rest.join('\n').trim(), date: c.commit.committer.date, files: [] });
        bySha.get(c.sha).files.push(file);
      }
      if (list.length < 100) break;
    }
  }
  // Newest first, like git log (groupForCards reverses to oldest first).
  return [...bySha.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

/** Every card (any state, archived too) whose description carries an APP-PARITY-WEB marker. */
async function markerCards() {
  const { graphql, TEAM_KEY } = require('./lib/linear-client.js');
  const q = `query($teamKey: String!, $after: String) {
    issues(first: 100, after: $after, includeArchived: true,
      filter: { team: { key: { eq: $teamKey } }, description: { contains: "APP-PARITY-WEB" } }) {
      nodes { id identifier description state { type } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const out = [];
  let after = null;
  for (;;) {
    const data = await graphql(q, { teamKey: TEAM_KEY, after });
    out.push(...(data.issues.nodes || []));
    if (!data.issues.pageInfo.hasNextPage) return out;
    after = data.issues.pageInfo.endCursor;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const num = (name, d) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? Number(a.split('=')[1]) : d; };
  const sinceHours = num('since-hours', 168);
  const cap = num('cap', 3);
  const apply = argv.includes('--apply') && process.env.APP_PARITY_WATCH !== 'off';
  const groups = ap.groupForCards(ap.commitsNeedingAppPort(recentCommits(sinceHours)));
  console.log(`app-parity-watch: ${groups.length} piece(s) of website work in the last ${sinceHours}h changed app-mirrored screens${apply ? '' : ' (dry run)'}`);
  if (!groups.length) return;
  if (!process.env.LINEAR_API_KEY) {
    for (const g of groups) console.log(`- ${g.key}: ${g.commits.length} commit(s) (no LINEAR_API_KEY, cards not checked)`);
    if (apply) throw new Error('LINEAR_API_KEY missing; cannot file cards');
    return;
  }
  const issues = await markerCards();
  let filed = 0;
  for (const a of ap.planActions(groups, issues)) {
    const g = a.group;
    if (a.kind === 'skip') { console.log(`- ${g.key}: already on a card`); continue; }
    console.log(`- ${g.key}: ${a.kind === 'append' ? `add ${a.commits.length} commit(s) to ${a.issue.identifier}` : `new card, ${a.commits.length} commit(s)`} [${g.files.join(', ')}]`);
    if (!apply) continue;
    try {
      if (a.kind === 'append') {
        const { updateIssue } = require('./lib/linear-client.js');
        await updateIssue(a.issue.id, { description: `${a.issue.description || ''}\n${ap.appendNotes(g)}` });
        continue;
      }
      if (filed >= cap) { console.log(`  cap ${cap} reached; it files on the next run (still inside the window)`); continue; }
      const r = spawnSync('node', [path.join(__dirname, 'linear-brain.js'), 'create', ap.cardTitle(g), '--dispatch', '--notes', ap.cardNotes(g)], { encoding: 'utf8', timeout: 180e3 });
      process.stdout.write(r.stdout || '');
      if (r.status === 0) filed += 1;
      else if (r.status === 8) console.warn(`::warning::${g.key}: linear-brain found a near-duplicate open card (ALREADY-OPEN); add "${ap.parityMarker(g.key)}" and the commit shas to it`);
      else { process.stderr.write(r.stderr || ''); console.error(`::error::${g.key}: linear-brain create failed (status ${r.status}${r.error ? `, ${r.error.message}` : ''})`); process.exitCode = 1; }
    } catch (e) {
      console.error(`::error::${g.key}: ${e.message}`);
      process.exitCode = 1;
    }
  }
}

if (require.main === module) main().catch((e) => { console.error(`::error::app-parity-watch: ${e.message}`); process.exit(1); });

module.exports = { recentCommits };
