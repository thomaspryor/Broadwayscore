'use strict';
/**
 * owner-decision-fetch.js — the open-card read the morning digest uses for its
 * "Needs your decision" section (moved here from notify-owner-decisions.js when
 * that script's daily email was retired, BRO-8925; the live owner channel is
 * send-owner-decision-emails.js in owner-decision-emails.yml).
 */

const linear = require('./linear-client');
const { TERMINAL_STATE_TYPES } = require('./linear-state-types.js');
const { findOwnerDecisions } = require('./owner-decision-notify.js');

const MAX_PAGES = 40;

const OPEN_ISSUES_QUERY = `query($teamKey: String!, $after: String) {
  issues(first: 100, after: $after, filter: {
    team: { key: { eq: $teamKey } },
    state: { type: { nin: ${JSON.stringify(TERMINAL_STATE_TYPES)} } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description priority url createdAt updatedAt labels { nodes { name } } }
  }
}`;

async function fetchOpenIssues() {
  const out = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await linear.graphql(OPEN_ISSUES_QUERY, { teamKey: linear.TEAM_KEY, after });
    out.push(...data.issues.nodes);
    if (!data.issues.pageInfo.hasNextPage) return out;
    after = data.issues.pageInfo.endCursor;
  }
  throw new Error(`more than ${MAX_PAGES * 100} open issues; refusing to treat a partial list as complete`);
}

// BRO-6266: comments for the decision cards only (a handful), so the digest can
// apply the shared open-decision test (answered, OWNER-CLEARED) without pulling every card's comments.
const COMMENTS_QUERY = 'query($id: String!) { issue(id: $id) { comments(first: 100, orderBy: createdAt) { nodes { id body createdAt } } } }';
async function attachDecisionComments(issues) {
  const ids = new Set(findOwnerDecisions(issues).map((d) => d.identifier));
  await Promise.all((issues || []).filter((i) => ids.has(i.identifier)).map(async (i) => {
    // One failed fetch must not blank the digest section: that card just gets no hold check.
    try {
      const data = await linear.graphql(COMMENTS_QUERY, { id: i.identifier });
      i.comments = (data && data.issue && data.issue.comments) || { nodes: [] };
    } catch (e) { console.warn(`[owner-decisions] comments for ${i.identifier} unavailable: ${e.message}`); }
  }));
  return issues;
}

module.exports = { OPEN_ISSUES_QUERY, fetchOpenIssues, attachDecisionComments };
