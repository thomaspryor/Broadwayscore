'use strict';

// Traverse the open board once, failing closed on incomplete responses.
async function listOpenBoard(graphql, query) {
  const issues = [];
  let after = null;
  const cursors = new Set();
  for (;;) {
    const data = await graphql(query, { teamKey: 'BRO', after });
    const page = data?.issues;
    if (!Array.isArray(page?.nodes) || typeof page?.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('Invalid open-issues response');
    }
    issues.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return issues;
    after = page.pageInfo.endCursor;
    if (typeof after !== 'string' || !after || cursors.has(after)) throw new Error('Invalid open-issues cursor');
    cursors.add(after);
  }
}

async function checkMissingShowCards(listOpenIssues, log = console.log) {
  const issues = await listOpenIssues();
  if (!Array.isArray(issues)) throw new Error('Invalid open-issues response');
  const matches = issues.filter(issue => typeof issue?.title === 'string' && issue.title.startsWith('Missing show:'));
  for (const issue of matches) log(`${issue.identifier}: ${issue.title}${issue.url ? ` (${issue.url})` : ''}`);
  if (!matches.length) log('No open Missing show: cards.');
  return matches.length ? 1 : 0;
}

module.exports = { checkMissingShowCards, listOpenBoard };
