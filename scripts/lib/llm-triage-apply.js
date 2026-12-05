'use strict';
/**
 * llm-triage-apply.js (BRO-8796, plan BRO-8774 step 1c) — the one verdict llm-triage acts on.
 *
 * A 'release' verdict on a card in an ARMED category moves it Backlog/Paused -> Todo, turns its
 * PARKED lines into UNPARKED (so the board stops counting it parked) and comments why. Every
 * other verdict stays a nomination in the ledger. Closes are not armed: the weekly audit scored
 * close-candidate 1 right, 1 wrong.
 *
 * Guards, in the order decideRelease checks them:
 *   - category not in ARMED_CATEGORIES (parked-real-block, dated-past-failed and app-repo stay out:
 *     a password, a failed check or an unreachable repo is not cleared by a model's reading).
 *   - the card changed since the run first read it (updatedAt, state or comment count).
 *   - the card is started, done or canceled, or already in Todo.
 *   - a "Claimed by ..." comment in the last CLAIM_FRESH_HOURS (one writer per card).
 * Cap: at most `cap` writes a run (the CLI's --apply-cap). Kill switch: LLM_TRIAGE_APPLY=off
 * (repo variable) keeps the run report-only; LLM_TRIAGE_DISABLED=true stops it entirely.
 *
 * decideRelease and releaseComment are pure. applyRelease is the I/O half, through the same
 * graphql function llm-triage.js reads with.
 */
const { unparkDescription } = require('./linear-drain-parked.js');
const { latestClaimComment } = require('./claim-holder-guard.js');

// parked-no-reason: nothing is written to hold it, so a model reading 'nothing holds it' is safe to act on.
const ARMED_CATEGORIES = new Set(['parked-other', 'parked-no-reason', 'other']);
const CLAIM_FRESH_HOURS = 6;
const DEFAULT_APPLY_CAP = 3;
const RELEASE_MARKER = 'LLM-TRIAGE-RELEASED:';
const TAG = 'BRO-8796 llm-triage';
// Enum only: these land in the public ledger.
const SKIP_REASONS = ['category-not-armed', 'not-found', 'changed-since-read', 'started', 'closed', 'already-todo', 'claimed-recently', 'comments-capped', 'categorize-error', 'cap-reached', 'apply-off', 'write-failed'];

const commentNodes = (issue) => (issue && issue.comments && issue.comments.nodes) || [];
// llm-triage.js reads comments(first: 100): a full page may hide the newest claim, so treat it as unknown.
const COMMENT_PAGE = 100;

/** PURE. Whether this run may write at all. */
function applyEnabled(env = process.env) {
  return !/^(off|false|0|no)$/i.test(String(env.LLM_TRIAGE_APPLY || '').trim());
}

/**
 * PURE. 'release' or a SKIP_REASONS entry for one release verdict.
 * baseline: the card as the run first read it; fresh: re-read just before writing.
 */
function decideRelease({ category, baseline, fresh, nowMs }) {
  if (!ARMED_CATEGORIES.has(category)) return 'category-not-armed';
  if (!fresh || !baseline) return 'not-found';
  const st = fresh.state || {};
  if (st.type === 'completed' || st.type === 'canceled' || st.type === 'duplicate') return 'closed';
  if (st.type === 'started') return 'started';
  if (fresh.updatedAt !== baseline.updatedAt
    || (baseline.state && baseline.state.name) !== st.name
    || commentNodes(fresh).length !== commentNodes(baseline).length) return 'changed-since-read';
  const parkedLine = /^\s*PARKED\s*:/im.test(String(fresh.description || ''));
  if (st.type === 'unstarted' && !parkedLine) return 'already-todo';
  if (commentNodes(fresh).length >= COMMENT_PAGE) return 'comments-capped';
  const claim = latestClaimComment(commentNodes(fresh));
  const claimedAt = claim && Date.parse(claim.createdAt);
  if (Number.isFinite(claimedAt) && nowMs - claimedAt < CLAIM_FRESH_HOURS * 3600000) return 'claimed-recently';
  return 'release';
}

/** PURE. The Linear comment (private board; the model's reason may quote the card). */
function releaseComment(verdict, now) {
  const reason = String((verdict && verdict.reason) || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  return `${RELEASE_MARKER} ${now.toISOString().slice(0, 10)}\nReleased to Todo by the nightly board triage (${TAG}): the card's facts say nothing still holds it, so a worker can take it.${reason ? `\nWhy: ${reason}` : ''}\nIf it is still blocked, park it again with a PARKED: line naming the block; the triage reads a card at most once a week.`;
}

/**
 * I/O. Move one card to Todo, unpark its description, comment. Throws when the move fails (nothing
 * written). A failed comment after a good move does not throw: the card IS released, so the caller
 * must count it against the cap and the audit must judge it. Returns { commented }.
 */
async function applyRelease(graphql, fresh, { todoStateId, verdict, now }) {
  const input = { description: unparkDescription(fresh.description || '', `${TAG} ${now.toISOString().slice(0, 10)}`) };
  // Backlog and Paused are both 'backlog'-type states on this team.
  if (fresh.state && fresh.state.type !== 'unstarted') input.stateId = todoStateId;
  const up = await graphql('mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }', { id: fresh.id, input });
  if (!up || !up.issueUpdate || !up.issueUpdate.success) throw new Error('issueUpdate failed');
  try {
    const c = await graphql('mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }', { issueId: fresh.id, body: releaseComment(verdict, now) });
    return { commented: !!(c && c.commentCreate && c.commentCreate.success) };
  } catch {
    return { commented: false };
  }
}

/** I/O. The team's Todo state id. */
async function todoStateId(graphql) {
  const { TEAM_KEY } = require('./linear-client.js');
  const d = await graphql('query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { states(first: 50) { nodes { id name type } } } } }', { key: TEAM_KEY || 'BRO' });
  const states = (d && d.teams && d.teams.nodes[0] && d.teams.nodes[0].states.nodes) || [];
  const todo = states.find((s) => s.type === 'unstarted' && /^todo$/i.test(s.name)) || states.find((s) => s.type === 'unstarted');
  if (!todo) throw new Error('no Todo state on the team');
  return todo.id;
}

module.exports = { ARMED_CATEGORIES, CLAIM_FRESH_HOURS, DEFAULT_APPLY_CAP, RELEASE_MARKER, SKIP_REASONS, applyEnabled, decideRelease, releaseComment, applyRelease, todoStateId };
