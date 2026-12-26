#!/usr/bin/env node
/**
 * BRO-8947: acceptance check for the owner-escalation policy (docs/owner-escalation.md).
 * Counts owner asks (a DECISION NEEDED block or the awaiting-owner label) on cards created since 2026-12-07 that
 * the rules say are NOT the owner's (class B or C) and that nobody has answered or cleared. Exit 1 if any.
 * Deterministic on purpose: rules only, no LLM judge, so a model outage can never make this pass or fail.
 * Run by autonomous-acceptance-recheck through BRO-8947's RECHECK-AFTER: 2026-12-14 stamp (not edited here).
 *
 *   node scripts/owner-escalation-acceptance.js [--since=YYYY-MM-DD] [--json]
 */
'use strict';

const { TERMINAL_STATE_TYPES } = require('./lib/linear-state-types.js');

const SINCE_DEFAULT = '2026-12-07';

const QUERY = `query($since: DateTimeOrDuration!, $after: String) {
  issues(first: 50, after: $after, filter: { createdAt: { gte: $since }, state: { type: { nin: ${JSON.stringify(TERMINAL_STATE_TYPES)} } } }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description createdAt priority state { name type } labels { nodes { name } }
      comments(first: 100, orderBy: createdAt) { nodes { body createdAt } } }
  }
}`;

/** Pure. Open owner asks in `issues` that the rules flag as not the owner's -> [{identifier, code, question}]. */
function flaggedAsks(issues, { env = process.env, now = Date.now() } = {}) {
  const notify = require('./lib/owner-decision-notify.js');
  // Read in advisory mode: armed, the gate closes refused asks ('not-owners') and this count would be trivially 0.
  const open = notify.openOwnerDecisions(issues, { env: { ...env, OWNER_ESCALATION_ENFORCE: '0' }, now, secret: env.APPROVAL_HMAC_SECRET || null });
  return open.filter((d) => d.notOwners).map((d) => ({ identifier: d.identifier, code: d.notOwners, question: String(d.question || '').slice(0, 120) }));
}

async function fetchIssues(since) {
  const linear = require('./lib/linear-client');
  const out = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const data = await linear.graphql(QUERY, { since, after });
    const conn = data && data.issues;
    if (!conn) break;
    out.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

async function main(argv = process.argv.slice(2)) {
  const sinceArg = (argv.find((a) => a.startsWith('--since=')) || '').slice(8) || SINCE_DEFAULT;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sinceArg)) { console.error('--since must be YYYY-MM-DD'); return 2; }
  let issues;
  try { issues = await fetchIssues(`${sinceArg}T00:00:00Z`); } catch (e) { console.error(`[owner-escalation-acceptance] could not read Linear: ${e.message}`); return 2; }
  const flagged = flaggedAsks(issues);
  if (argv.includes('--json')) console.log(JSON.stringify({ since: sinceArg, scanned: issues.length, flagged }));
  else {
    console.log(`[owner-escalation-acceptance] ${issues.length} open cards created since ${sinceArg}; ${flagged.length} open owner ask(s) the rules call not the owner's`);
    for (const f of flagged) console.log(`  ${f.identifier} (${f.code}): ${f.question}`);
  }
  return flagged.length ? 1 : 0;
}

if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { console.error(e.stack || e.message); process.exitCode = 2; });
module.exports = { main, flaggedAsks, SINCE_DEFAULT };
