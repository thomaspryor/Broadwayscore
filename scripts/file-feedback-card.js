#!/usr/bin/env node
/**
 * Files a worker card for a reader report the auto-fixer did not close
 * (BRO-7600, BRO-10023). Runs as its own step in auto-fix-feedback-bug.yml
 * after the plan step, for every way a report can be left open: plan refused,
 * plan created, skipped, error, read as not a bug, or a content request.
 * Fail-soft: always exits 0; card-parked-feedback.js retries a missed one.
 * Env: ISSUE_NUMBER, FIX_ACTION, PLAN_CREATED, PLAN_REFUSED ('true'|'false'|''), PLAN_REASON,
 *      LINEAR_API_KEY, GITHUB_TOKEN, BOARD_WORKER_WAKE_ENABLED.
 */
'use strict';

require('./lib/cli-help').exitOnHelp(module);
const Filer = require('./lib/feedback-card-filer.js');

async function main(env = process.env, deps = {}) {
  const issueNumber = env.ISSUE_NUMBER;
  if (!issueNumber) { console.log('file-feedback-card: no ISSUE_NUMBER, nothing to do'); return 0; }
  const planState = env.FIX_ACTION === 'not-a-bug' ? 'not-a-bug' : env.PLAN_CREATED === 'true' ? 'created' : env.PLAN_REFUSED === 'true' ? 'refused' : 'none';
  const api = deps.api || Filer.gh;
  try {
    const issue = await api('GET', `/repos/${Filer.REPO}/issues/${issueNumber}`);
    if (issue.state !== 'open') { console.log(`file-feedback-card: #${issueNumber} is ${issue.state}, nothing to do`); return 0; }
    const res = await Filer.fileCardForIssue(issue, { ...deps, api, planState, planReason: env.PLAN_REASON, cardedLastDay: await Filer.countCardedLastDay({ api }) });
    console.log(`file-feedback-card: #${issueNumber} ${res.status}${res.identifier ? ` ${res.identifier}` : ''}${res.error ? ` (${res.error})` : ''}`);
  } catch (e) {
    console.error(`::warning::file-feedback-card: #${issueNumber}: ${e.message}`);
  }
  return 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; });
module.exports = { main };
