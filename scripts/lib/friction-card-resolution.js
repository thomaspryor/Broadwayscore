#!/usr/bin/env node
'use strict';

// Read-only acceptance for a particular PostHog filing, not the filer's unit tests.
const { stripCode } = require('../../src/lib/owner-decision-link.js');
const { hasHelpFlag } = require('./cli-help.js');

function resolutionForIssue(issue) {
  const comments = [...(issue.comments?.nodes || [])]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const line = comments.flatMap(c => stripCode(c.body))
    .filter(l => /^FRICTION-RESOLUTION:/i.test(l)).at(-1);
  const match = /^FRICTION-RESOLUTION:[ \t]*(fixed|false-alarm):[ \t]*(.+)$/i.exec(line || '');
  const evidence = match?.[2].trim();
  if (evidence && evidence.length >= 30 && !/<[^<>]*>|^(?:TODO|TBD|placeholder|example)\b/i.test(evidence)) {
    return { ok: true, reason: `${match[1].toLowerCase()} evidence recorded` };
  }
  return { ok: false, reason: 'record FRICTION-RESOLUTION: fixed: or false-alarm: with the measured result and resolution evidence' };
}

async function checkResolution(key, client) {
  if (!/^[a-f0-9]{32}$/.test(key || '')) throw new Error('Expected a 32-hex finding key');
  client ||= require('./linear-client.js');
  const marker = `FRICTION-FINDING: ${key}`;
  const data = await client.graphql(`query($marker: String!, $teamKey: String!) {
    issues(first: 2, includeArchived: true, filter: { team: { key: { eq: $teamKey } }, description: { contains: $marker } }) {
      nodes { identifier description
        comments(first: 100, orderBy: createdAt) {
          nodes { body createdAt } pageInfo { hasNextPage endCursor }
        }
      }
      pageInfo { hasNextPage }
    }
  }`, { marker, teamKey: client.TEAM_KEY });
  if (!Array.isArray(data?.issues?.nodes) || typeof data.issues.pageInfo?.hasNextPage !== 'boolean') {
    throw new Error('Incomplete issue read');
  }
  const issues = data.issues.nodes;
  if (issues.length !== 1 || data.issues.pageInfo.hasNextPage) {
    return { ok: false, reason: 'expected exactly one card for this finding key' };
  }
  const issue = issues[0];
  if (!String(issue.description || '').split('\n').includes(marker)
      || !/^Tags: friction,.*\bfhash:[a-f0-9]{8}\b/m.test(issue.description || '')) {
    return { ok: false, reason: 'the finding key is not on a PostHog friction card' };
  }
  let page = issue.comments;
  const comments = [];
  const cursors = new Set();
  for (;;) {
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error('Incomplete comment read');
    comments.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    const after = page.pageInfo.endCursor;
    if (!after || cursors.has(after) || comments.length >= 2000) throw new Error('Incomplete comment read');
    cursors.add(after);
    const next = await client.graphql(`query($id: String!, $after: String!) {
      issue(id: $id) { comments(first: 100, after: $after, orderBy: createdAt) {
        nodes { body createdAt } pageInfo { hasNextPage endCursor }
      } }
    }`, { id: issue.identifier, after });
    page = next?.issue?.comments;
  }
  return { ...resolutionForIssue({ ...issue, comments: { nodes: comments } }), id: issue.identifier };
}

async function main(args = process.argv.slice(2), client) {
  if (hasHelpFlag(args)) {
    console.log('Usage: node scripts/lib/friction-card-resolution.js --key=<32-hex finding key>');
    return 0;
  }
  if (args.length !== 1 || !/^--key=[a-f0-9]{32}$/.test(args[0])) {
    console.error('FAIL friction resolution: Expected --key=<32-hex finding key>');
    return 2;
  }
  try {
    const result = await checkResolution(args[0].slice(6), client);
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.id || 'friction finding'}: ${result.reason}`);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`UNVERIFIABLE friction resolution: ${error.message}`);
    return 3; // No network evidence is not a regression in the underlying fix.
  }
}

if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { resolutionForIssue, checkResolution, main };
