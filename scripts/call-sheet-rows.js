#!/usr/bin/env node
/**
 * call-sheet-rows.js — the owner's Call Sheet rows from the board (BRO-8681).
 *
 * One row per open Linear card that is waiting on the owner (same rule as the
 * decision emails: a DECISION NEEDED line or the awaiting-owner label), with
 * the card link, the Claude session that asked (when a comment names one),
 * and the card's own options / recommendation / default so the sheet carries
 * enough context to answer without opening anything.
 *
 * Read-only. A daily scheduled session runs it and syncs the rows into the
 * Call Sheet artifact's database (https://claude.ai/artifact/QDheGGcsdg8HhcJcB8Edbx).
 *
 *   node scripts/call-sheet-rows.js            human-readable list
 *   node scripts/call-sheet-rows.js --json     JSON array of rows
 *
 * Exit codes: 0 = ok, 3 = could not read Linear.
 */

'use strict';

const { hasHelpFlag } = require('./lib/cli-help.js');
const { TERMINAL_STATE_TYPES } = require('./lib/linear-state-types.js');
const { findOwnerDecisions } = require('./lib/owner-decision-notify.js');
const { findAskingSessionUrl } = require('./lib/owner-decision-session-link.js');

const USAGE = 'Usage: node scripts/call-sheet-rows.js [--json]';
const MAX_PAGES = 40;

const QUERY = `query($teamKey: String!, $after: String) {
  issues(first: 25, after: $after, filter: {
    team: { key: { eq: $teamKey } },
    state: { type: { nin: ${JSON.stringify(TERMINAL_STATE_TYPES)} } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description priority url createdAt updatedAt labels { nodes { id name } }
            comments(first: 100) { nodes { id body createdAt } } }
  }
}`;

/** Doc id the Call Sheet uses for a board card. */
function rowId(identifier) { return `c-${String(identifier).toLowerCase()}`; }

/** Open issues (with comments) → Call Sheet rows, most urgent first. Pure. */
function buildRows(issues) {
  const byId = new Map((issues || []).filter((i) => i && i.identifier).map((i) => [i.identifier, i]));
  return findOwnerDecisions(issues).map((d) => {
    const issue = byId.get(d.identifier) || {};
    const comments = (issue.comments && issue.comments.nodes) || [];
    const card = d.card || {};
    return {
      id: rowId(d.identifier),
      card: d.identifier,
      title: d.title,
      question: card.question || d.question || null,
      why: card.why || null,
      options: (card.options || []).map((o) => ({ key: o.key, name: o.name || '', upside: o.upside || '', downside: o.downside || '' })),
      recommendation: card.recommendation || null,
      defaultLine: card.defaultLine || null,
      cardUrl: d.url || issue.url || null,
      sessionUrl: findAskingSessionUrl(comments),
      actionLink: d.actionLink || null,
      priority: d.priority,
      createdAt: d.createdAt,
      updatedAt: issue.updatedAt || null,
    };
  });
}

async function fetchOpenIssues(graphql, teamKey) {
  const out = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await graphql(QUERY, { teamKey, after });
    out.push(...data.issues.nodes);
    if (!data.issues.pageInfo.hasNextPage) return out;
    after = data.issues.pageInfo.endCursor;
  }
  throw new Error('too many open issues; refusing to treat a partial list as complete');
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const linear = require('./lib/linear-client');
  let issues;
  try { issues = await fetchOpenIssues(linear.graphql, linear.TEAM_KEY); } catch (err) {
    console.error(`[call-sheet-rows] could not read Linear: ${err.message}`);
    return 3;
  }
  const rows = buildRows(issues);
  if (argv.includes('--json')) { console.log(JSON.stringify(rows, null, 1)); return 0; }
  console.log(`[call-sheet-rows] ${rows.length} open owner decision(s) on ${issues.length} open card(s); ${rows.filter((r) => r.sessionUrl).length} with a session link`);
  for (const r of rows) console.log(`- ${r.card} ${r.question || r.title}\n  card: ${r.cardUrl}\n  session: ${r.sessionUrl || '(none named on the card)'}`);
  return 0;
}

if (require.main === module) main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });

module.exports = { buildRows, rowId, fetchOpenIssues, main };
