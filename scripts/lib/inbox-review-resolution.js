#!/usr/bin/env node
'use strict';

const { KEY_PREFIX, ISSUE_PREFIX } = require('./inbox-review.js');
const { hasHelpFlag } = require('./cli-help.js');
const { stripCode } = require('../../src/lib/owner-decision-link.js');

function keyFromSlug(slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,159}$/.test(slug || '') || slug === 'unnamed') throw new Error('Expected a valid, named inbox key');
  return `${KEY_PREFIX}-key: ${ISSUE_PREFIX}${slug}`;
}

function resolutionForIssue(issue) {
  const comments = [...((issue.comments && issue.comments.nodes) || [])]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const line = comments.flatMap(c => stripCode(c.body)).filter(l => /^INBOX-RESOLUTION:/.test(l)).at(-1);
  const text = line && line.slice('INBOX-RESOLUTION:'.length).trim();
  if (text && text.length >= 30 && !/<[^<>]*>|^(?:TODO|TBD|placeholder|example)\b/i.test(text)) {
    return { ok: true, reason: 'inbox resolution recorded' };
  }
  return { ok: false, reason: 'record an INBOX-RESOLUTION: comment naming the cause and the fix (or why the report was a false alarm)' };
}

async function checkResolution(key, client) {
  const marker = keyFromSlug(key);
  client ||= require('./linear-client.js');
  const data = await client.graphql(`query($marker: String!, $teamKey: String!) {
    issues(first: 50, includeArchived: true, filter: { team: { key: { eq: $teamKey } }, description: { contains: $marker } }) {
      nodes { identifier title description createdAt
        comments(first: 100, orderBy: createdAt) {
          nodes { body createdAt } pageInfo { hasNextPage endCursor }
        }
      }
      pageInfo { hasNextPage }
    }
  }`, { marker, teamKey: client.TEAM_KEY });
  if (!Array.isArray(data.issues?.nodes)) throw new Error('Incomplete issue read');
  const issues = data.issues.nodes.filter(i => /^From the inbox:/.test(i.title || '') && String(i.description || '').split('\n').includes(marker))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  // A truncated result could hide the card or a newer recurrence (checked before 'no card').
  if (data.issues.pageInfo?.hasNextPage) throw new Error('Incomplete issue read');
  if (!issues.length) return { ok: false, reason: 'no inbox card has this key' };
  const issue = issues[0];
  let page = issue.comments;
  if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error('Incomplete comment read');
  const comments = [...page.nodes];
  const cursors = new Set();
  while (page.pageInfo.hasNextPage) {
    const after = page.pageInfo.endCursor;
    if (!after || cursors.has(after) || comments.length >= 2000) throw new Error('Incomplete comment read');
    cursors.add(after);
    const next = await client.graphql(`query($id: String!, $after: String!) {
      issue(id: $id) { comments(first: 100, after: $after, orderBy: createdAt) {
        nodes { body createdAt } pageInfo { hasNextPage endCursor }
      } }
    }`, { id: issue.identifier, after });
    page = next.issue?.comments;
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error('Incomplete comment read');
    comments.push(...page.nodes);
  }
  return { ...resolutionForIssue({ ...issue, comments: { nodes: comments } }), id: issue.identifier };
}

async function main(args = process.argv.slice(2), client) {
  if (hasHelpFlag(args)) {
    console.log('Usage: node scripts/lib/inbox-review-resolution.js --key=<slug>');
    return 0;
  }
  try {
    if (args.length !== 1 || !/^--key=[a-z0-9][a-z0-9-]{0,159}$/.test(args[0])) throw new Error('Expected --key=<slug>');
    const result = await checkResolution(args[0].slice(6), client);
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.id || 'inbox finding'}: ${result.reason}`);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`FAIL inbox resolution: ${error.message}`);
    return 2;
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { resolutionForIssue, checkResolution, main, keyFromSlug };
