#!/usr/bin/env node
'use strict';
/**
 * settle-review-submissions.js (BRO-9449, owner rule 2026-12-15: nothing waits for a person).
 *
 * A reader's review submission the validator could not decide is labelled needs-manual-review. It used to get a
 * worker card and wait for the owner to close it by hand. This settles each one with a three-model vote
 * (scripts/lib/review-submission-vote.js has the rules):
 *   approve           re-runs process-review-submission.yml with the agreed show (show_id), once per issue
 *   close-*           a plain comment and the issue closed as not planned; its Linear card is closed too
 *   add-show          asks add-requested-show.yml to add the show (it adds only what Playbill confirms), then votes
 *                     again next run; after MAX_ADD_SHOW_TRIES it closes the issue
 *   retry             a hidden marker comment counts the attempt; after MAX_ATTEMPTS it closes the issue
 * Only validator holds are touched: an issue also labelled approved / validated / awaiting-score / scraping-failed
 * was approved and parked by a technical step, and keeps its worker card.
 *
 * Runs every 6 hours in enrich-reviews.yml. Prints counts and issue numbers only, never submitter text.
 *
 * Usage: node scripts/settle-review-submissions.js [--apply] [--issue=N] [--max=5] [--max-usd=1] [--time-budget-min=5]
 *   (without --apply it prints what it would do and changes nothing)
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const vote = require('./lib/review-submission-vote');

const ROOT = path.join(__dirname, '..');
const REPO = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
const MIN_REMAINING_MS_TO_START = 90_000;
// A re-run handed back less than this long ago is left to finish; after that, if the issue is still parked, the
// re-run did not land (crash, timeout) and the issue is voted on again. Two re-runs that did not land close it.
const DISPATCH_GRACE_MS = 24 * 3600 * 1000;
const MAX_DISPATCHES = 2;

/** An error as safe log text: never the failed command line, which can carry submitter-derived text. */
const safeErr = (e) => (e && typeof e.status === 'number' ? `command failed (exit ${e.status})` : (e && e.name) || 'error');

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
}

function runLinear(args) {
  return execFileSync('node', [path.join(__dirname, 'linear-brain.js'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const argOf = (argv, name, dflt) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : dflt;
};

function loadShows() {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  return Array.isArray(raw) ? raw : raw.shows || [];
}

function openHolds(runGh, issueArg) {
  if (issueArg) {
    const i = JSON.parse(runGh(['api', `repos/${REPO}/issues/${issueArg}`]));
    return i.state === 'open' ? [i] : [];
  }
  const found = JSON.parse(runGh(['api', `repos/${REPO}/issues?state=open&labels=needs-manual-review&per_page=100`]));
  return found.filter((i) => !i.pull_request);
}

function comment(runGh, n, body) {
  runGh(['api', '-X', 'POST', `repos/${REPO}/issues/${n}/comments`, '-f', `body=${body}`]);
}

function closeIssue(runGh, n, body, { closeCard }) {
  // Re-read first: the validator or a re-run may have moved the issue on since it was listed.
  const now = JSON.parse(runGh(['api', `repos/${REPO}/issues/${n}`]));
  if (now.state !== 'open' || !vote.isValidatorHold(now)) { console.log(`  #${n}: moved on since it was listed; not closed`); return false; }
  comment(runGh, n, body);
  runGh(['api', '-X', 'PATCH', `repos/${REPO}/issues/${n}`, '-f', 'state=closed', '-f', 'state_reason=not_planned']);
  try { runGh(['api', '-X', 'DELETE', `repos/${REPO}/issues/${n}/labels/needs-manual-review`]); } catch { /* label already gone */ }
  if (closeCard) {
    const r = closeCard({ issueNumber: n, note: `GitHub issue #${n} was settled by a three-model vote and closed (BRO-9449).` });
    console.log(`  #${n}: Linear card ${r.closed ? `${r.identifier} closed` : `not closed (${r.reason})`}`);
  }
  return true;
}

/**
 * One issue end to end. Returns the action taken (for the summary).
 * @param {object} issue  GitHub REST issue
 * @param {{voters:Array, castVote:Function, shows:Array, runGh:Function, apply:boolean, closeCard?:Function}} ctx
 */
async function settleOne(issue, { voters, castVote, shows, runGh, apply, closeCard }) {
  const n = issue.number;
  const { parseIssueBody } = require('./lib/review-submission-issue');
  const { findMatchingShows } = require('./lib/submission-show-match');
  const comments = JSON.parse(runGh(['api', `repos/${REPO}/issues/${n}/comments?per_page=100`]));
  const steps = vote.priorSteps(comments);
  if (steps.dispatched && Date.now() - steps.lastDispatchedAt < DISPATCH_GRACE_MS) { console.log(`  #${n}: already re-run with the agreed show; left to that run`); return 'already-dispatched'; }
  if (steps.dispatched >= MAX_DISPATCHES) {
    if (apply) closeIssue(runGh, n, vote.commentFor('close-unsettled'), { closeCard });
    return 'close-unsettled';
  }
  const submission = parseIssueBody(String(issue.body || ''));
  if (!submission.reviewUrl) {
    if (apply) closeIssue(runGh, n, vote.commentFor('close-not-review', 'the submission has no review link'), { closeCard });
    return 'close-not-review';
  }
  const listedIds = (t) => findMatchingShows(t, shows).map((s) => s.id);
  let candidates = findMatchingShows(submission.showName, shows);
  let votes = await castVote(voters, vote.buildPrompt(submission, candidates), vote.parseVerdict);
  let verdict = vote.decide(votes, candidates.map((s) => s.id), listedIds);
  if (verdict.action === 'retry' && verdict.candidates) {
    // The models agreed on a title several listed productions share: ask again with those productions listed.
    candidates = shows.filter((s) => verdict.candidates.includes(s.id));
    votes = await castVote(voters, vote.buildPrompt(submission, candidates), vote.parseVerdict);
    verdict = vote.decide(votes, candidates.map((s) => s.id));
  } else if (verdict.action === 'retry' && verdict.askTitle) {
    // None of the listed productions: ask for the title. The ones the models just ruled out stay ruled out.
    const ruledOut = candidates.map((s) => s.id);
    votes = await castVote(voters, vote.buildPrompt(submission, []), vote.parseVerdict);
    verdict = vote.decide(votes, [], (t) => listedIds(t).filter((id) => !ruledOut.includes(id)));
  }
  // Verdict kinds only: the show a model names can echo the reader's typed text, which stays out of CI logs.
  console.log(`  #${n}: ${verdict.action} (${votes.map((v) => `${v.model}=${v.verdict ? v.verdict.verdict : 'err'}`).join(' ')})`);
  if (!apply) return verdict.action;

  if (verdict.action === 'approve') {
    // Dispatch first: a marker for a run that never started would park the issue for good.
    runGh(['workflow', 'run', 'process-review-submission.yml', '--repo', REPO, '-f', `issue_number=${n}`, '-f', `show_id=${verdict.showId}`, '-f', 'notify=true']);
    comment(runGh, n, `${vote.commentFor('approve', verdict.why)}\n${vote.marker('dispatched', verdict.showId)}`);
    return 'approve';
  }
  if (verdict.action === 'close-not-review' || verdict.action === 'close-not-listed') {
    closeIssue(runGh, n, vote.commentFor(verdict.action, verdict.why), { closeCard });
    return verdict.action;
  }
  if (verdict.action === 'add-show') {
    if (steps.addShow >= vote.MAX_ADD_SHOW_TRIES) {
      closeIssue(runGh, n, vote.commentFor('close-show-missing', verdict.why), { closeCard });
      return 'close-show-missing';
    }
    try {
      runGh(['workflow', 'run', 'add-requested-show.yml', '--repo', REPO, '-f', `title=${verdict.title}`, '-f', 'origin=friction']);
    } catch (e) {
      // No marker: a failed dispatch does not use up a try.
      console.log(`::warning::#${n}: add-requested-show dispatch failed (${safeErr(e)})`);
      return 'retry';
    }
    comment(runGh, n, `Three AI models agree this reviews a show we do not list yet; asking for it to be added.\n${vote.marker('add-show')}`);
    return 'add-show';
  }
  // retry
  if (verdict.transient) return 'retry';
  if (steps.votes + 1 >= vote.MAX_ATTEMPTS) {
    closeIssue(runGh, n, vote.commentFor('close-unsettled'), { closeCard });
    return 'close-unsettled';
  }
  comment(runGh, n, `Automatic check ${steps.votes + 1} of ${vote.MAX_ATTEMPTS} could not settle this yet (${verdict.why}); it is checked again in a few hours.\n${vote.marker('vote', String(steps.votes + 1))}`);
  return 'retry';
}

async function main(argv) {
  const apply = argv.includes('--apply');
  const max = Number(argOf(argv, 'max', '5')) || 5;
  const maxUsd = Number(argOf(argv, 'max-usd', '1')) || 1;
  const issueArg = argOf(argv, 'issue', '');
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  const runGh = gh;

  const holds = openHolds(runGh, issueArg).filter(vote.isValidatorHold);
  console.log(`[settle-submissions] ${holds.length} review submission(s) waiting on a decision; ${apply ? 'APPLY' : 'dry run'}`);
  if (!holds.length) return;
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { voters, totalUsd } = buildVoters({ maxUsd, claudeMaxTokens: 400 });
  if (voters.length < vote.MIN_ANSWERS) { console.log(`::warning::only ${voters.length} model key(s) set; a vote needs ${vote.MIN_ANSWERS}. Nothing settled.`); return; }
  const { closeReviewSubmissionCard } = require('./lib/plan-refusal-escalation');
  const closeCard = process.env.LINEAR_API_KEY ? (o) => closeReviewSubmissionCard(o, { run: runLinear }) : null;
  const shows = loadShows();
  const tally = {};
  for (const issue of holds.slice(0, max)) {
    if (!budget.canStartItem(MIN_REMAINING_MS_TO_START)) { console.log('[settle-submissions] time budget reached; the rest wait for the next run'); break; }
    try {
      const a = await settleOne(issue, { voters, castVote, shows, runGh, apply, closeCard });
      tally[a] = (tally[a] || 0) + 1;
    } catch (e) {
      tally.error = (tally.error || 0) + 1;
      console.log(`::warning::#${issue.number}: ${safeErr(e)}`);
    }
  }
  console.log(`[settle-submissions] summary: ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  console.log(`[settle-submissions] model spend ~$${totalUsd().toFixed(3)}`);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 22).join('\n'));
  } else {
    main(process.argv.slice(2)).catch((e) => { console.error(e); process.exitCode = 1; });
  }
}

module.exports = { settleOne };
