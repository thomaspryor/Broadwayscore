#!/usr/bin/env node
'use strict';
/**
 * Backstop: file a worker card for every open reader report that has none
 * (scripts/lib/parked-feedback.js selectParkedIssues). Normally
 * file-feedback-card.js files it minutes after the report arrives; this catches
 * a run that died, and requests whose own workflow never delivered.
 *
 * Usage: node scripts/card-parked-feedback.js [--dry-run] [--limit=N]
 * Env: GH_TOKEN (list + label issues), LINEAR_API_KEY (file cards).
 * Never exits non-zero for a filing failure: the next run retries (no label set).
 */
require('./lib/cli-help').exitOnHelp(module);
const { selectParkedIssues, isReopenedReport, labelNames, CARDED_LABEL, PARKED_LABEL, BUG_LABEL } = require('./lib/parked-feedback.js');

const { gh, REPO, countCardedLastDay, fileCardForIssue } = require('./lib/feedback-card-filer.js');

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : 5;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer, got ${limitArg}`); // per run; the 10-min cron drains a backlog quickly
  // Carded issues stay open with the needs-review label until done, so walk every
  // page: a single page of 100 would hide new requests behind old carded ones.
  const byNumber = new Map();
  for (const label of [PARKED_LABEL, BUG_LABEL]) {
    for (let page = 1; page <= 20; page++) {
      const batch = await gh('GET', `/repos/${REPO}/issues?state=open&labels=${label}&sort=created&direction=asc&per_page=100&page=${page}`);
      for (const i of batch) byNumber.set(i.number, i);
      if (batch.length < 100) break;
    }
  }
  const issues = [...byNumber.values()];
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
  let cardedLastDay = parked.length ? await countCardedLastDay() : 0;
  for (const issue of parked) {
    if (dryRun) { console.log(`  would file a card for #${issue.number}`); continue; }
    let fresh = issue;
    try {
      // The auto-fix run may have carded or closed it since the list was read.
      fresh = await gh('GET', `/repos/${REPO}/issues/${issue.number}`);
      if (isReopenedReport(fresh)) {
        for (const label of ['reply-drafted', CARDED_LABEL]) {
          if (labelNames(fresh).includes(label)) await gh('DELETE', `/repos/${REPO}/issues/${issue.number}/labels/${label}`);
        }
        fresh = { ...fresh, labels: labelNames(fresh).filter((l) => l !== CARDED_LABEL && l !== 'reply-drafted') };
      }
    } catch (e) {
      console.error(`::warning::#${issue.number}: could not re-read it, next run retries: ${e.message}`);
      continue;
    }
    if (fresh.state !== 'open') { console.log(`  #${issue.number}: closed meanwhile`); continue; }
    const res = await fileCardForIssue(fresh, { cardedLastDay });
    if (res.startNow) cardedLastDay++;
    if (res.status === 'failed') console.error(`::warning::#${issue.number}: could not file card: ${res.error}`);
    else console.log(`  #${issue.number} -> ${res.identifier || res.status}`);
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(`::warning::card-parked-feedback: ${e.message}`); });
}
module.exports = { main };
