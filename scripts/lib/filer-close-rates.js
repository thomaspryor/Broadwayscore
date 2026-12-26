'use strict';

// BRO-5673: measurement only. A low rate never disables a filer. The rolling
// cohort includes young cards, so review their age and digest coverage first.
const { parseSourceFooter } = require('./card-dedupe.js');
const { extractPrRef } = require('./linear-pr-evidence.js');
const { sortedCommentBodies } = require('./linear-dispatch.js');
const evidence = require('./done-evidence-verify.js');

const WINDOW_DAYS = 14;
const MAX_PAGES = 30;
const MAX_GITHUB_READS = 200;
const QUERY = `query FilerCloseRates($filter: IssueFilter, $after: String) {
  issues(filter: $filter, first: 100, after: $after, includeArchived: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      identifier description createdAt completedAt state { name type }
      comments(first: 50, orderBy: createdAt) {
        nodes { body createdAt }
        pageInfo { hasNextPage }
      }
    }
  }
}`;

function windowStart(now) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('invalid report date');
  return new Date(now.getTime() - WINDOW_DAYS * 86400000).toISOString();
}

/** Reuse the Done gate's ancestry and issue-attribution rules, sharing the
 * remote cache across all cards. No per-card fetch of the local git history. */
function makeFilerEvidenceVerifier({ cwd = process.cwd(), originRepo = evidence.detectOriginRepo(cwd), httpGetJson } = {}) {
  const remote = evidence.makeRemoteLookup({ originRepo, httpGetJson });
  // At most 200 distinct HTTP reads for this opt-in report. Cached references
  // remain usable after the cap; unseen ones become unknown, never failures.
  const lookups = new Set();
  for (const method of ['commitIn', 'pull', 'pullIn']) {
    const read = remote[method].bind(remote);
    remote[method] = (...args) => {
      const key = JSON.stringify([method, ...args]);
      if (!lookups.has(key) && lookups.size >= MAX_GITHUB_READS) return null;
      lookups.add(key);
      return read(...args);
    };
  }
  const mentionsIssue = evidence.makeMentionsIssue({ cwd, originRepo, remote, remoteOnly: true });
  return (prRef, issueIdentifier) => evidence.evaluateEvidence(
    evidence.extractEvidenceRefs(prRef.body, { originRepo }), {
      issueIdentifier,
      mentionsIssue,
      isCommitOnMain: (sha) => remote.commit(sha)?.onMain ?? null,
      getPrMergeCommit: (n) => {
        const pr = remote.pull(n);
        return pr ? { sha: pr.mergeSha, state: pr.state } : null;
      },
      siblingCommit: (repo, sha) => remote.commitIn(repo, sha),
      siblingPull: (repo, n) => remote.pullIn(repo, n),
    },
  );
}

// Probes that file a card and cancel or archive it on purpose (scripts/e2e-canary-alert-chain.js). Zero landings is
// their normal state, so the below-25% measurement must never nominate them for shutdown (BRO-5673, 2026-12-09: 0 of 36).
const SYNTHETIC_SOURCES = new Set(['e2e-canary']);

/** Pure apart from the injected evidence verifier. Unknown evidence suppresses
 * the rate, rather than turning a GitHub outage into a zero-performing filer. */
async function summarizeFilerCloseRates(cards, { now = new Date(), verifyEvidence = null } = {}) {
  const since = windowStart(now);
  if (!Array.isArray(cards)) throw new Error('missing cards');
  const report = {
    since, until: now.toISOString(), windowDays: WINDOW_DAYS,
    cohort: 'cards created in the last 14 days; younger cards have had less time to land',
    purpose: 'measurement only; not evidence that BRO-5673 is complete',
    total: 0, unattributed: 0, outsideWindow: 0, bySource: [],
  };
  const sources = new Map();
  const seen = new Set();
  for (const card of cards) {
    const created = Date.parse(card?.createdAt);
    if (!card?.identifier || !Number.isFinite(created)) throw new Error('card missing identifier or valid createdAt');
    if (seen.has(card.identifier)) throw new Error(`duplicate card: ${card.identifier}`);
    seen.add(card.identifier);
    if (created < Date.parse(since) || created > now.getTime()) { report.outsideWindow++; continue; }
    report.total++;
    // Do not infer a shutdown candidate from title heuristics or old snapshots.
    const source = parseSourceFooter(card.description)?.source;
    if (!source || source === 'unknown') { report.unattributed++; continue; }
    if (!sources.has(source)) sources.set(source, {
      source, filed: 0, completed: 0, landed: 0, unverified: 0,
      protected: source === 'digest-autofix', synthetic: SYNTHETIC_SOURCES.has(source), examples: [],
    });
    const row = sources.get(source);
    row.filed++;
    if (row.examples.length < 3) row.examples.push(card.identifier);
    if (!['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'].includes(card.state?.type)) {
      row.unverified++;
      continue;
    }
    if (card.state?.type !== 'completed') continue;
    row.completed++;
    const completed = Date.parse(card.completedAt);
    const comments = card.comments;
    // A capped comment read may have omitted the correction or landing proof.
    if (!(completed >= created && completed <= now.getTime()) ||
        !Array.isArray(comments?.nodes) || comments?.pageInfo?.hasNextPage !== false) {
      row.unverified++;
      continue;
    }
    const prRef = extractPrRef([card.description || '', ...sortedCommentBodies(card)].join('\n'));
    if (!prRef?.merged || !verifyEvidence) { row.unverified++; continue; }
    let verdict;
    try { verdict = await verifyEvidence(prRef, card.identifier); } catch { verdict = null; }
    if (verdict?.verified === true) row.landed++;
    else if (verdict?.verified !== false) row.unverified++;
  }
  report.bySource = [...sources.values()].map((row) => ({
    ...row,
    landRate: row.unverified ? null : row.landed / row.filed,
    below25Percent: row.unverified || row.synthetic ? null : row.landed / row.filed < 0.25,
  })).sort((a, b) => b.filed - a.filed || a.source.localeCompare(b.source));
  return report;
}

async function fetchFilerCards({ graphql, now = new Date(), maxPages = MAX_PAGES } = {}) {
  if (typeof graphql !== 'function') throw new Error('missing Linear client');
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) throw new Error('invalid page cap');
  const filter = { team: { key: { eq: 'BRO' } }, createdAt: { gte: windowStart(now), lte: now.toISOString() } };
  const cards = [];
  const cursors = new Set();
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const data = await graphql(QUERY, { filter, after }, { maxAttempts: 2, timeoutMs: 8000, baseMs: 250 });
    const conn = data?.issues;
    if (!Array.isArray(conn?.nodes) || typeof conn?.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('malformed Linear issues connection');
    }
    cards.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) return cards;
    after = conn.pageInfo.endCursor;
    if (!after || cursors.has(after)) throw new Error('missing or repeated Linear cursor');
    cursors.add(after);
  }
  throw new Error('incomplete filer cohort: Linear page cap reached');
}

async function printFilerCloseRates({ graphql, now = new Date(), log = console.log, verifyEvidence } = {}) {
  try {
    const cards = await fetchFilerCards({ graphql, now });
    const report = await summarizeFilerCloseRates(cards, { now, verifyEvidence: verifyEvidence || makeFilerEvidenceVerifier() });
    log(JSON.stringify(report, null, 2));
    return 0;
  } catch (err) {
    log(`UNVERIFIABLE: ${err.message}`);
    return 3;
  }
}

module.exports = { summarizeFilerCloseRates, fetchFilerCards, makeFilerEvidenceVerifier, printFilerCloseRates };
