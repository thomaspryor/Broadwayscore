#!/usr/bin/env node
/**
 * Dispatch codex-pr-lander.yml once for each open Codex cloud PR head not yet judged
 * (BRO-10450). Decision: scripts/lib/codex-pr-sweep.js. Uses `gh` (GH_TOKEN).
 * --dry-run prints the decisions and dispatches nothing.
 */
'use strict';

const { execFileSync } = require('child_process');
const { prSweepDue } = require('../lib/codex-pr-sweep.js');

const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
const dryRun = process.argv.includes('--dry-run');
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
// --paginate with --jq '.[]' prints one JSON object per line across all pages.
const list = (path) => gh(['api', '--paginate', path, '--jq', '.[] | @json']).split('\n').filter(Boolean).map((l) => JSON.parse(l));

const prs = list(`repos/${repo}/pulls?state=open&base=main&per_page=100`).filter((p) => /^codex\//i.test(p.head.ref));
let runs = [];
if (prs.length) {
  // Every dispatch since the oldest open PR, all pages: one page would let old attempts age out of the retry cap.
  const since = prs.map((p) => p.created_at).sort()[0].slice(0, 10);
  runs = gh(['api', '--paginate', `repos/${repo}/actions/workflows/codex-pr-lander.yml/runs?event=workflow_dispatch&created=%3E%3D${since}&per_page=100`, '--jq', '.workflow_runs[] | @json'])
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
let failed = 0;
for (const pr of prs) {
  try {
    const comments = list(`repos/${repo}/issues/${pr.number}/comments?per_page=100`);
    const events = list(`repos/${repo}/issues/${pr.number}/events?per_page=100`);
    const due = prSweepDue({ pr, repo, runs, comments, events });
    console.log(`PR #${pr.number} ${pr.head.sha.slice(0, 7)}: ${due.dispatch ? 'dispatch' : 'skip'} (${due.why})`);
    if (due.dispatch && !dryRun) gh(['workflow', 'run', 'codex-pr-lander.yml', '--repo', repo, '--ref', 'main', '-f', `pr=${pr.number}`, '-f', `head_sha=${pr.head.sha}`]);
  } catch (e) {
    failed += 1;
    console.error(`PR #${pr.number}: ${e.message}`);
  }
}
console.log(`${prs.length} open codex/ pull request(s)${failed ? `, ${failed} failed` : ''}`);
if (failed) process.exitCode = 1;
