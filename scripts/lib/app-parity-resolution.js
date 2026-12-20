#!/usr/bin/env node
'use strict';

const { extractPrRef } = require('./linear-pr-evidence.js');
const { hasHelpFlag } = require('./cli-help.js');
const { stripCode } = require('../../src/lib/owner-decision-link.js');

function markerForKey(key) {
  if (!/^[a-f0-9]{10}$/.test(key || '')) throw new Error('Expected an app parity card key');
  return `APP-PARITY-FILING: ${key}`;
}

function matchesIssue(key, issue) {
  const marker = markerForKey(key);
  return /^App parity \((?:BRO-[1-9][0-9]*|[a-f0-9]{10})\):/.test(issue.title || '')
    && String(issue.description || '').split('\n').includes(marker);
}

function resolutionForIssue(issue, verifyEvidence) {
  const comments = [...((issue.comments && issue.comments.nodes) || [])]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const line = comments.flatMap(c => stripCode(c.body)).filter(l => /^APP-PARITY-RESOLUTION:/i.test(l)).at(-1);
  const match = /^APP-PARITY-RESOLUTION:[ \t]*(noise|ported):[ \t]*(.+)$/i.exec(line || '');
  const text = match?.[2].trim();
  if (text && text.length >= 30 && !/<[^<>]*>|^(?:TODO|TBD|placeholder|example)\b/i.test(text)) {
    if (match[1].toLowerCase() === 'noise') return { ok: true, reason: 'app parity checked, with a no-port reason recorded' };
    // The app ships through its own repo, not the website's visual-approval lander.
    // Reuse the normal Done verifier so an unlanded or unrelated commit cannot pass.
    const ref = extractPrRef(comments.flatMap(c => stripCode(c.body)).join('\n'));
    const appCommit = /https:\/\/github\.com\/thomaspryor\/BroadwayScorecard-app\/commit\/[a-f0-9]{7,40}\b/i.exec(ref?.body || '')?.[0];
    if (ref?.merged && ref.deployed && ref.checked
      && appCommit && typeof verifyEvidence === 'function'
      // The generic verifier accepts any landed ref; a web ref must not vouch for the app.
      && verifyEvidence({ ...ref, url: appCommit, body: `merged deployed checked (${appCommit})` })?.verified === true) {
      return { ok: true, reason: 'app commit verified and phone comparison recorded' };
    }
  }
  return { ok: false, reason: 'record APP-PARITY-RESOLUTION: noise: with why no port is needed, or ported: with the phone comparison and verified app PR-EVIDENCE' };
}

async function checkResolution(key, client, verifyEvidence) {
  const marker = markerForKey(key);
  client ||= require('./linear-client.js');
  const data = await client.graphql(`query($marker: String!, $teamKey: String!) {
    issues(first: 2, includeArchived: true, filter: { team: { key: { eq: $teamKey } }, description: { contains: $marker } }) {
      nodes { identifier title description
        comments(first: 100, orderBy: createdAt) {
          nodes { body createdAt } pageInfo { hasNextPage endCursor }
        }
      }
      pageInfo { hasNextPage }
    }
  }`, { marker, teamKey: client.TEAM_KEY });
  if (!Array.isArray(data.issues?.nodes)) throw new Error('Incomplete issue read');
  const issues = data.issues.nodes.filter(i => matchesIssue(key, i));
  // A filing belongs to exactly one card, even after later work reuses its group key.
  if (data.issues.pageInfo?.hasNextPage !== false) throw new Error('Incomplete issue read');
  if (issues.length !== 1) return { ok: false, reason: 'expected exactly one app parity card for this filing' };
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
  const verify = verifyEvidence || (ref => require('./done-evidence-verify.js')
    .makeVerifyEvidence({ issueIdentifier: issue.identifier })(ref));
  return { ...resolutionForIssue({ ...issue, comments: { nodes: comments } }, verify), id: issue.identifier };
}

async function main(args = process.argv.slice(2), client) {
  if (hasHelpFlag(args)) {
    console.log('Usage: node scripts/lib/app-parity-resolution.js --key=<10-hex-filing-commit>');
    return 0;
  }
  try {
    if (args.length !== 1 || !/^--key=[a-f0-9]{10}$/.test(args[0])) throw new Error('Expected --key=<app parity key>');
    const result = await checkResolution(args[0].slice(6), client);
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.id || 'app parity finding'}: ${result.reason}`);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`FAIL app parity resolution: ${error.message}`);
    return 2;
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { resolutionForIssue, checkResolution, main, markerForKey, matchesIssue };
