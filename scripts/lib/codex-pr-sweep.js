/**
 * Which open Codex PR heads still need a lander run (BRO-10450: GitHub refuses the privileged
 * PR trigger on public repos, so scripts/codex/pr-sweep.js polls and dispatches). Pure.
 */
'use strict';

const R = require('./codex-runner.js');

// A run that died without a verdict (setup failure, timeout, crash) gets one more try, then
// waits for a new push, a reopen or a manual dispatch. Each failed run already notifies.
const MAX_RUNS_PER_HEAD = 2;

/** The run-name codex-pr-lander.yml gives a dispatch; head '' is a manual one. */
function parseRunTitle(title) {
  const m = /^Codex PR lander pr=(\d+) sha=([0-9a-f]*)$/i.exec(String(title || '').trim());
  return m ? { pr: Number(m[1]), sha: m[2].toLowerCase() } : null;
}

/** When the PR was last reopened (ms), 0 if never. */
function reopenedAt(events) {
  return Math.max(0, ...(events || []).filter((e) => e && e.event === 'reopened').map((e) => Date.parse(e.created_at) || 0));
}

/**
 * Has head `sha` had a verdict since the last reopen? The one test the sweep and the runner
 * share, so a head the sweep dispatches is never skipped by the runner as "already judged".
 * Only the lander's own comments count: anyone can post the marker on a public repo.
 */
function headJudged({ comments = [], events = [], sha }) {
  const since = reopenedAt(events);
  const bodies = comments.filter((c) => c && c.user && c.user.login === 'github-actions[bot]' && (Date.parse(c.updated_at) || 0) >= since).map((c) => c.body).join('\n');
  return R.prLanderJudged(bodies, String(sha || '').slice(0, 7));
}

/**
 * pr: REST pull object. runs: this workflow's workflow_dispatch runs. comments: the PR's issue
 * comments. events: the PR's issue events. -> { dispatch, why }. Only runs and verdicts after the
 * last reopen count, so closing and reopening a PR asks again (what its comment promises).
 */
function prSweepDue({ pr, repo, runs = [], comments = [], events = [] }) {
  const fit = R.codexCloudPr(pr, repo);
  // unknownAuthor is dispatched too: the runner says on the PR why it was left alone.
  if (!fit.ok && !fit.unknownAuthor) return { dispatch: false, why: fit.why };
  const sha = String((pr.head && pr.head.sha) || '').toLowerCase();
  const since = reopenedAt(events);
  const fresh = (t) => (Date.parse(t) || 0) >= since;
  const mine = runs.filter((x) => {
    const t = parseRunTitle(x && x.display_title);
    return t && t.pr === pr.number && (t.sha === sha || t.sha === '') && fresh(x.created_at);
  });
  if (mine.some((x) => x.status !== 'completed')) return { dispatch: false, why: 'a run is already queued or running' };
  if (headJudged({ comments, events, sha })) return { dispatch: false, why: 'already judged' };
  const forHead = mine.filter((x) => parseRunTitle(x.display_title).sha === sha);
  if (forHead.some((x) => x.conclusion === 'success')) return { dispatch: false, why: 'a run for this head already succeeded' };
  if (forHead.length >= MAX_RUNS_PER_HEAD) return { dispatch: false, why: `${forHead.length} runs for this head ended without a verdict` };
  return { dispatch: true, why: forHead.length ? 'retrying a run that ended without a verdict' : 'new head' };
}

module.exports = { prSweepDue, headJudged, parseRunTitle, MAX_RUNS_PER_HEAD };
