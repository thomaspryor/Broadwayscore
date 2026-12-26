#!/usr/bin/env node
'use strict';
/**
 * File one dispatchable Linear card per parked reader-feedback issue
 * (label needs-review, no `carded` label), then label the issue `carded`.
 * Why: scripts/lib/parked-feedback.js header (feedback #1192).
 *
 * Usage: node scripts/card-parked-feedback.js [--dry-run] [--limit=N]
 * Env: GH_TOKEN (list + label issues), LINEAR_API_KEY (file cards).
 * Never exits non-zero for a filing failure: the next run retries (no label set).
 */
require('./lib/cli-help').exitOnHelp(module);
const { isOutOfScopeIssue, OUT_OF_SCOPE_COMMENT, selectParkedIssues, buildParkedCard, CARDED_LABEL, PARKED_LABEL } = require('./lib/parked-feedback.js');

const REPO = 'thomaspryor/Broadwayscore';

async function gh(method, path, body) {
  const token = process.env.GH_TOKEN;
  const headers = { 'User-Agent': 'broadwayscore-parked-feedback', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`https://api.github.com${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status}`);
  return res.json();
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : 5;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer, got ${limitArg}`); // per run; the 10-min cron drains a backlog quickly
  // Carded issues stay open with the needs-review label until done, so walk every
  // page: a single page of 100 would hide new requests behind old carded ones.
  const issues = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await gh('GET', `/repos/${REPO}/issues?state=open&labels=${PARKED_LABEL}&sort=created&direction=asc&per_page=100&page=${page}`);
    issues.push(...batch);
    if (batch.length < 100) break;
  }
  // BRO-8260: finish already-fixed closes the auto-fix run could not do (its
  // close step is soft-fail and the ledger never retries). Never card these.
  const Proposal = require('./lib/feedback-proposal.js');
  const stranded = Proposal.selectStrandedAlreadyFixed(issues, Proposal.loadLedger());
  const strandedNums = new Set(stranded.map((i) => i.number));
  if (stranded.length) console.log(`stranded already-fixed issues to close: ${stranded.map((i) => `#${i.number}`).join(', ')}`);
  for (const issue of stranded) {
    if (dryRun) { console.log(`  would close #${issue.number}`); continue; }
    try {
      // Re-read right before acting: the list above is a snapshot, and a person
      // may have reopened or closed the issue since (ship-check Codex finding).
      const fresh = await gh('GET', `/repos/${REPO}/issues/${issue.number}`);
      if (!Proposal.isStillClosable(fresh)) { console.log(`  skip #${issue.number}: no longer open or was reopened`); continue; }
      const comments = await gh('GET', `/repos/${REPO}/issues/${issue.number}/comments?per_page=100`);
      if (!Proposal.hasAlreadyFixedComment(comments)) {
        await gh('POST', `/repos/${REPO}/issues/${issue.number}/comments`, { body: Proposal.buildAlreadyFixedComment() });
      }
      await gh('PATCH', `/repos/${REPO}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
      console.log(`  closed #${issue.number} (already fixed)`);
    } catch (e) {
      console.error(`::warning::#${issue.number}: could not close already-fixed issue: ${e.message}`);
    }
  }
  const parked = selectParkedIssues(issues.filter((i) => !strandedNums.has(i.number))).sort((a, b) => a.number - b.number).slice(0, limit);
  console.log(`parked feedback issues needing a card: ${parked.length}`);
  for (const issue of parked) {
    // A reopened issue means a person wants it looked at: it falls through to a card.
    if (isOutOfScopeIssue(issue) && Proposal.isStillClosable(issue)) {
      if (dryRun) { console.log(`  would close #${issue.number} (out of scope)`); continue; }
      try {
        const fresh = await gh('GET', `/repos/${REPO}/issues/${issue.number}`);
        if (!Proposal.isStillClosable(fresh)) continue;
        const comments = await gh('GET', `/repos/${REPO}/issues/${issue.number}/comments?per_page=100`);
        if (!comments.some((c) => c.body === OUT_OF_SCOPE_COMMENT)) {
          await gh('POST', `/repos/${REPO}/issues/${issue.number}/comments`, { body: OUT_OF_SCOPE_COMMENT });
        }
        await gh('PATCH', `/repos/${REPO}/issues/${issue.number}`, { state: 'closed', state_reason: 'not_planned' });
        console.log(`  closed #${issue.number} (out of scope)`);
      } catch (e) {
        console.error(`::warning::#${issue.number}: could not close out-of-scope issue: ${e.message}`);
      }
      continue;
    }
    const card = buildParkedCard(issue);
    if (dryRun) { console.log(`  would file: ${card.title}`); continue; }
    let id = null;
    try {
      const { createLinearIssue } = require('./lib/linear-issue-create.js');
      const { issue: created } = await createLinearIssue({
        ...card,
        // BRO-8930: spam-held batches used to park for "a person reads it", which put a chore on the owner.
        // A worker reads them now; buildParkedCard tells it to treat every submission as untrusted data.
        dispatch: true,
        priority: 2,
        source: 'parked-feedback',
      });
      id = created.identifier;
    } catch (e) {
      // Safe to adopt the twin: the title carries the distinctive "#N", so a near-duplicate can only be this issue's card.
      if (e && e.code === 'NEAR_DUPLICATE_OPEN' && e.twin && e.twin.identifier) id = e.twin.identifier;
      else { console.error(`::warning::#${issue.number}: could not file card: ${e.message}`); continue; }
    }
    try {
      await gh('POST', `/repos/${REPO}/issues/${issue.number}/labels`, { labels: [CARDED_LABEL] });
      await gh('POST', `/repos/${REPO}/issues/${issue.number}/comments`, { body: `Work card filed: ${id}. A worker session will do this request and close the issue when it is live.` });
      console.log(`  #${issue.number} -> ${id}`);
    } catch (e) {
      console.error(`::warning::#${issue.number}: card ${id} filed but labelling failed: ${e.message}`);
    }
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(`::warning::card-parked-feedback: ${e.message}`); });
}
module.exports = { main };
