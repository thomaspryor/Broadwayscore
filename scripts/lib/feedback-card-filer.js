'use strict';
/**
 * The one way a reader report becomes a worker card (BRO-10023). Used by
 * scripts/file-feedback-card.js (right after the auto-fixer gives up) and
 * scripts/card-parked-feedback.js (the sweep that catches anything missed).
 * Files the card, labels the GitHub issue `carded`, says so on the issue and
 * wakes a worker, so nobody has to tap anything for work to start.
 */
const path = require('path');
const { execFileSync } = require('child_process');
const { fileFeedbackCard } = require('./plan-refusal-escalation.js');
const { parseDiagnosisJson } = require('./feedback-submitter-store.js');
const { isContentAdditionBody, isReaderAskBody, SPAM_RESCUED_NOTE } = require('./feedback-proposal.js');
const { NEEDED_LABEL: WIDER_LABEL } = require('./wider-check.js');
const { NOT_DONE_LABEL } = require('./reader-outcome-check.js');
const { CARDED_LABEL, labelNames } = require('./parked-feedback.js');

const REPO = 'thomaspryor/Broadwayscore';
// Every START-NOW card starts a paid worker session. Real volume is a report
// every two or three days; past this many in a day it is a flood, and the rest
// go to the normal queue.
const START_NOW_PER_DAY = 8;
const START_NOW_MAX_AGE_DAYS = 3;

/** PURE. Whether this issue's card may jump the queue. */
function mayStartNow(issue, { cardedLastDay = 0, spam = false, now = Date.now() } = {}) {
  const created = Date.parse(issue && issue.created_at);
  return !spam && cardedLastDay < START_NOW_PER_DAY
    // Sent back for its wider check, or because the live site lacks what was asked: work was happening today, whatever its age.
    && (labelNames(issue || {}).some((l) => l === WIDER_LABEL || l === NOT_DONE_LABEL) || (Number.isFinite(created) && now - created < START_NOW_MAX_AGE_DAYS * 86400000));
}

/** PURE. What the card needs to know, read from the public issue only. */
function cardOptsFromIssue(issue, { planState = 'none', planReason = '' } = {}) {
  const body = issue.body || '';
  const title = String(issue.title || '');
  const spam = /spam-flagged/i.test(title);
  const summary = title.replace(/^(?:Content request (?:needs review|auto-dispatched)|Reader idea or question|Bug report needs manual review \(auto-diagnosis failed\)):\s*/i, '');
  const show = (/\*\*Show:\*\*\s*([^|\n]+)/.exec(body) || [])[1];
  const parsed = parseDiagnosisJson(body);
  const diagnosis = parsed || { summary: spam ? '' : summary, submitterShow: show && show.trim() !== 'N/A' ? show.trim() : null };
  return {
    diagnosis,
    planReason,
    planState: planState === 'none' && labelNames(issue).includes('not-a-bug') ? 'not-a-bug' : planState,
    contentRequest: isContentAdditionBody(body),
    readerAsk: isReaderAskBody(body),
    spam,
    spamRescued: body.includes(SPAM_RESCUED_NOTE),
    widerCheckOnly: labelNames(issue).includes(WIDER_LABEL),
    notDone: labelNames(issue).includes(NOT_DONE_LABEL),
    issueNumber: issue.number,
    issueUrl: `https://github.com/${REPO}/issues/${issue.number}`,
  };
}

async function gh(method, apiPath, body, env = process.env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const headers = { 'User-Agent': 'broadwayscore-feedback-cards', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`https://api.github.com${apiPath}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`GitHub ${method} ${apiPath}: ${res.status}`);
  return res.json();
}

function runLinearBrain(args) {
  return execFileSync('node', [path.join(__dirname, '..', 'linear-brain.js'), ...args], {
    cwd: path.join(__dirname, '../..'), encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Reports carded in the last day. Fails to 0: a flood guard must not stop a report. */
async function countCardedLastDay({ api = gh, now = Date.now() } = {}) {
  try {
    const since = new Date(now - 86400000).toISOString();
    const list = await api('GET', `/repos/${REPO}/issues?state=all&labels=${CARDED_LABEL}&since=${since}&per_page=100`);
    return list.filter((i) => Date.parse(i.created_at) >= now - 86400000).length;
  } catch { return 0; }
}

/**
 * File (or find) the card for one open issue. Never throws.
 * @returns {Promise<{status: 'filed'|'reused'|'failed'|'carded', identifier?: string|null, startNow?: boolean, error?: string}>}
 */
async function fileCardForIssue(issue, { planState, planReason, cardedLastDay = 0, run = runLinearBrain, api = gh, wake = null, now = Date.now() } = {}) {
  if (labelNames(issue).includes(CARDED_LABEL)) return { status: 'carded' };
  const opts = cardOptsFromIssue(issue, { planState, planReason });
  opts.startNow = mayStartNow(issue, { cardedLastDay, spam: opts.spam || opts.spamRescued, now });
  const res = fileFeedbackCard(opts, { run });
  if (res.plain) opts.startNow = false;
  if (!res.filed && !res.reused) return { status: 'failed', error: res.error };
  try {
    await api('POST', `/repos/${REPO}/issues/${issue.number}/labels`, { labels: [CARDED_LABEL] });
    if (res.filed) {
      await api('POST', `/repos/${REPO}/issues/${issue.number}/comments`, {
        body: `Work card filed${res.identifier ? `: ${res.identifier}` : ''}. A worker session will do this and close the issue when it is live.\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_`,
      });
    }
  } catch (e) {
    console.error(`::warning::#${issue.number}: card filed but labelling failed: ${e.message}`);
  }
  if (res.filed && opts.startNow) {
    const w = await (wake || require('./board-worker-wake.js').requestWake)({ reason: `reader report #${issue.number}` });
    console.log(`  #${issue.number}: ${w.requested ? 'worker start requested' : `worker not requested (${w.why}); the next scheduled one takes it`}`);
  }
  return { status: res.filed ? 'filed' : 'reused', identifier: res.identifier || null, startNow: opts.startNow };
}

module.exports = { START_NOW_PER_DAY, START_NOW_MAX_AGE_DAYS, mayStartNow, cardOptsFromIssue, countCardedLastDay, fileCardForIssue, gh, REPO };
