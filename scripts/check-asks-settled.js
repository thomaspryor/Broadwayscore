#!/usr/bin/env node
/**
 * check-asks-settled.js — take asks off the owner's list once they are already done (BRO-9290).
 *
 * For every open ask (the same list the Call Sheet, decision emails and board use), look for
 * finished work on other cards and in the owner's mail since the ask was put, and let a model vote
 * decide whether asking again would be stale. A settled ask gets an OWNER-CLEARED comment naming
 * the evidence, which drops it from every owner surface. Rules: scripts/lib/ask-settled-elsewhere.js.
 *
 * Premise check: an ask filed by an automated scan ("Filed by: workflow:...") also gets what the code
 * holds today for the identifiers the scan cites (git grep), so an ask whose claim was false (BRO-6844:
 * "only one promo spot" while two more existed) is cleared the same way.
 *
 *   node scripts/check-asks-settled.js                 check and record
 *   node scripts/check-asks-settled.js --dry-run       print verdicts, write nothing
 *   node scripts/check-asks-settled.js --only=BRO-N    one card
 *   node scripts/check-asks-settled.js --list-cleared  open cards this check cleared (rollback aid)
 *   node scripts/check-asks-settled.js --replay=f.json  [{identifier,title,question,askedAt}] asks to judge
 *                                                      as of their askedAt (testing past cases; implies --dry-run)
 *
 * Needs LINEAR_API_KEY and two or more of ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY.
 * Gmail (GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN) is optional: without it only cards are searched.
 * Kill switch: ASK_SETTLED_CHECK_DISABLED=1. Exit 0 = ok (including nothing to do), 3 = Linear unreadable.
 */

'use strict';

const fs = require('fs');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { TERMINAL_STATE_TYPES } = require('./lib/linear-state-types.js');
const { askableOwnerDecisions } = require('./lib/owner-decision-notify.js');
const S = require('./lib/ask-settled-elsewhere.js');

const USAGE = 'Usage: node scripts/check-asks-settled.js [--dry-run] [--only=BRO-N] [--replay=asks.json]';
const MAX_USD = Number(process.env.ASK_SETTLED_MAX_USD || 0.6);
const DAY = 86400000;
const PUBLIC_LOG = !!process.env.GITHUB_ACTIONS;

const OPEN_QUERY = `query($teamKey: String!, $after: String) {
  issues(first: 25, after: $after, filter: { team: { key: { eq: $teamKey } }, state: { type: { nin: ${JSON.stringify(TERMINAL_STATE_TYPES)} } } }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description priority url createdAt completedAt state { name type } labels { nodes { id name } }
      relations { nodes { relatedIssue { identifier } } } inverseRelations { nodes { issue { identifier } } }
      comments(first: 100) { nodes { id body createdAt } } }
  }
}`;
const RECENT_DONE_QUERY = `query($teamKey: String!, $after: String, $since: DateTimeOrDuration!) {
  issues(first: 100, after: $after, includeArchived: true, filter: { team: { key: { eq: $teamKey } }, completedAt: { gt: $since } }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description createdAt completedAt state { name type }
      relations { nodes { relatedIssue { identifier } } } inverseRelations { nodes { issue { identifier } } } }
  }
}`;

function parseArgs(argv) {
  const a = { dryRun: false, only: null, replay: null, listCleared: false };
  for (const x of argv) {
    if (x === '--dry-run') a.dryRun = true;
    else if (x.startsWith('--only=')) a.only = x.slice(7);
    else if (x === '--list-cleared') a.listCleared = true;
    else if (x.startsWith('--replay=')) { a.replay = x.slice(9); a.dryRun = true; }
  }
  return a;
}

async function walk(graphql, query, vars, maxPages = 60) {
  const out = [];
  let after = null;
  for (let p = 0; p < maxPages; p++) {
    const d = await graphql(query, { ...vars, after });
    out.push(...d.issues.nodes);
    if (!d.issues.pageInfo.hasNextPage) return out;
    after = d.issues.pageInfo.endCursor;
  }
  throw new Error(`more than ${maxPages} pages; refusing a partial list`);
}

/** The owner's mail for a Gmail query: [{id, at, subject, snippet, from, sent}]. Never throws. */

// The site's own code only: scripts/ holds scans, tests and fixtures that name ids without proving they exist.
const CODE_DIRS = ['src', 'supabase', 'public/*.html'];
const NOT_SITE_CODE = /(?:^|\/)(?:tests?|__tests__|fixtures?)\/|\.(?:test|spec)\./;

function git(args, root) {
  const { runGit } = require('./lib/git-proc-guard.js');
  return runGit('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 8 << 20, timeout: 20000 });
}

/**
 * git grep the site code at `rev` (default: the checkout). [] when nothing matches; null when the
 * search failed (timeout, buffer, no git): a failure must never read as "not there".
 */
function grepLines(args, root, rev = null) {
  const r = git(['grep', '-n', '-I', '--no-color', ...args, ...(rev ? [rev] : []), '--', ...CODE_DIRS], root);
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;
  const strip = rev ? (l) => l.slice(rev.length + 1) : (l) => l;
  return (r.stdout || '').split('\n').filter(Boolean).map(strip).filter((l) => !NOT_SITE_CODE.test(l.split(':')[0])).slice(0, 400);
}

/** The commit on main as of a moment, for replays (null when git cannot say). */
function revAt(asOfMs, root) {
  const r = git(['rev-list', '-1', `--before=${new Date(asOfMs).toISOString()}`, 'HEAD'], root);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** What the site code holds (at `rev`, default the checkout) for each identifier a scan's claim names (premise check). */
function codeFacts(terms, root = require('path').resolve(__dirname, '..'), rev = null) {
  return terms.map((term) => {
    if (/\//.test(term)) {
      const r = git(rev ? ['ls-tree', '-r', '--name-only', rev, '--', `:(literal)${term}`] : ['ls-files', '--', `:(literal)${term}`], root);
      return { term, isPath: true, files: r.status === 0 ? r.stdout.split('\n').filter(Boolean) : null, family: null, siblings: [] };
    }
    const lines = grepLines(['-F', '-e', term], root, rev);
    if (!lines) return { term, files: null, family: null, siblings: [] };
    const files = [...new Set(lines.map((l) => l.split(':')[0]))];
    const family = lines.map((l) => S.familyOf(l.split(':').slice(2).join(':'), term)).find(Boolean) || null;
    const sibLines = family ? grepLines(['-E', '-e', `${family.key}[[:space:]]*[=:][[:space:]]*\\{?[[:space:]]*["'\`]${family.prefix}`], root, rev) : [];
    // A failed sibling search is unknown, never "no other value".
    const siblings = !family ? [] : sibLines ? S.familyValues(sibLines, family) : null;
    return { term, files, family, siblings };
  });
}

async function searchMail(q, { token, fetchImpl = fetch, max = 8 }) {
  if (!q || !token) return [];
  const { MESSAGES_URL } = require('./lib/gmail-draft.js');
  try {
    const res = await fetchImpl(`${MESSAGES_URL}?maxResults=${max}&q=${encodeURIComponent(q)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    if (res.ok === false) throw new Error(`Gmail search ${res.status}`);
    const list = await res.json();
    const out = [];
    for (const { id } of list.messages || []) {
      const r = await fetchImpl(`${MESSAGES_URL}/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
      if (r.ok === false) throw new Error(`Gmail message ${r.status}`);
      const m = await r.json();
      const h = Object.fromEntries(((m.payload && m.payload.headers) || []).map((x) => [x.name, x.value]));
      out.push({ id, at: Number(m.internalDate) || 0, subject: h.Subject || '', snippet: m.snippet || '', from: String(h.From || '').replace(/<[^>]*>/g, '').trim(), sent: (m.labelIds || []).includes('SENT') });
    }
    return out;
  } catch (e) {
    console.warn(`[check-asks-settled] mail search failed (${String(e.message || e).slice(0, 80)}); cards only`);
    return [];
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (process.env.ASK_SETTLED_CHECK_DISABLED === '1') { console.log('[check-asks-settled] disabled (ASK_SETTLED_CHECK_DISABLED=1)'); return 0; }
  const linear = require('./lib/linear-client.js');
  let open; let recent;
  try {
    open = await walk(linear.graphql, OPEN_QUERY, { teamKey: linear.TEAM_KEY });
    // Finished cards come without comments (thousands in the window); a shortlisted one is read whole below.
    recent = await walk(linear.graphql, RECENT_DONE_QUERY, { teamKey: linear.TEAM_KEY, since: new Date(Date.now() - S.LOOKBACK_DAYS * DAY).toISOString() });
  } catch (e) {
    console.error(`[check-asks-settled] could not read Linear: ${e.message}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Settled-ask check skipped::could not read Linear (${String(e.message).slice(0, 120)})`);
    return 3;
  }
  if (args.listCleared) {
    // Rollback aid: every open card whose ask this check cleared (newest clear first). Undo one by posting the question again.
    const hits = open.filter((i) => ((i.comments && i.comments.nodes) || []).some((c) => String(c.body || '').includes(S.SETTLED_MARKER)));
    for (const i of hits) console.log(PUBLIC_LOG ? i.identifier : `${i.identifier} ${i.title}`);
    console.log(`[check-asks-settled] ${hits.length} open card(s) carry a clear from this check`);
    return 0;
  }
  const all = [...open, ...recent.filter((r) => !open.some((o) => o.identifier === r.identifier))];
  const byId = new Map(all.map((i) => [i.identifier, i]));

  let asks;
  if (args.replay) {
    asks = JSON.parse(fs.readFileSync(args.replay, 'utf8')).map((r) => ({ ...r, replay: true }));
  } else {
    asks = askableOwnerDecisions(open);
  }
  if (args.only) asks = asks.filter((d) => d.identifier === args.only);
  console.log(`[check-asks-settled] ${asks.length} open ask(s); ${all.length} cards searched (${recent.length} finished in ${S.LOOKBACK_DAYS} days)`);
  if (!asks.length) return 0;

  const { buildVoters, castVote } = require('./lib/model-vote.js');
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log(`[check-asks-settled] only ${voters.length} model key(s); a settle needs two votes, nothing checked`); return 0; }
  const { accessToken } = require('./lib/gmail-draft.js');
  const auth = await accessToken(process.env, fetch).catch((e) => ({ reason: e.message }));
  if (!auth.token) console.log(`[check-asks-settled] no mail search (${auth.reason}); cards only`);

  const df = S.documentFrequency(all);
  let settledCount = 0;
  for (const d of asks) {
    const issue = byId.get(d.identifier) || { identifier: d.identifier, comments: { nodes: [] } };
    const sinceMs = d.askedAt ? Date.parse(d.askedAt) : S.askedAt(issue);
    // A replay sees only what existed before the as-of moment it was asked about (d.asOf, else now).
    const asOf = d.asOf ? Date.parse(d.asOf) : Date.now();
    const visible = (i) => ({ ...i, comments: { nodes: ((i.comments && i.comments.nodes) || []).filter((c) => Date.parse(c.createdAt) <= asOf) },
      completedAt: i.completedAt && Date.parse(i.completedAt) <= asOf ? i.completedAt : null });
    const terms = S.rareTerms(d, df);
    let candidates = S.linearCandidates(d, visible(issue), all.map(visible), { terms, sinceMs });
    // Finished cards were fetched without comments; visible() adds an empty list, so test the stored card.
    const bare = candidates.filter((c) => { const full = byId.get(c.issue.identifier); return full && !full.comments; });
    if (bare.length) {
      let m = null;
      try { m = await linear.listIssueComments(bare.map((c) => c.issue.identifier)); } catch (e) { console.warn(`[check-asks-settled] comments for finished cards unavailable (${e.message})`); }
      if (m) for (const c of bare) { const full = byId.get(c.issue.identifier); if (full) full.comments = { nodes: m.get(c.issue.identifier) || [] }; }
      candidates = S.linearCandidates(d, visible(issue), all.map(visible), { terms, sinceMs });
    }
    // A replay may carry the mail it saw (testing without a live Gmail grant).
    const found = Array.isArray(d.mail) ? d.mail : (auth.token ? await searchMail(S.gmailQuery(terms, sinceMs, d), { token: auth.token }) : []);
    const mail = found.filter((m) => m.at > sinceMs && m.at <= asOf);
    const items = S.evidenceItems(d, visible(issue), candidates, mail, sinceMs);
    // Premise check: an ask a scan filed rests on a claim about the site; show the vote what the code holds today.
    const description = d.description || issue.description || '';
    // Not after this check cleared the card once: a question posted again after that is a deliberate re-ask.
    // A replay reads the code as it was at its as-of moment.
    const premiseActive = !!S.scanSource(description) && !S.clearedByThisCheckBefore(visible(issue));
    if (premiseActive) {
      const rev = d.asOf ? revAt(asOf, require('path').resolve(__dirname, '..')) : null;
      if (!d.asOf || rev) items.push(...S.codeItems(codeFacts(S.codeTerms(S.premiseRaw(description)), undefined, rev)));
    }
    // The vote hears about the scan's claim only while the code check is on (not on a deliberate re-ask).
    d.description = premiseActive ? description : '';
    // The workflow log is public: in CI print card ids and verdicts only, never card text, names or mail subjects.
    const head = PUBLIC_LOG ? `${d.identifier} (asked ${new Date(sinceMs).toISOString().slice(0, 10)})`
      : `${d.identifier} (asked ${new Date(sinceMs).toISOString().slice(0, 10)}, words: ${terms.join(', ') || 'none'})`;
    if (!items.length) { console.log(`- ${head}: no sign it is done; stays`); continue; }
    const fp = S.evidenceFingerprint(d, items);
    if (!d.replay && S.alreadyChecked(issue, fp)) { console.log(`- ${head}: same evidence already judged open; stays`); continue; }
    const prompt = S.buildJudgePrompt(d, items, sinceMs);
    const raw = await castVote(voters, prompt, (t) => t);
    const votes = raw.map((v) => ({ model: v.model, verdict: S.parseVerdict(v.verdict), reason: S.reasonOf(v.verdict), error: v.error }));
    const t = S.tally(votes);
    console.log(`- ${head}: ${t.settled ? 'SETTLED' : 'stays'} (${votes.map((v) => `${v.model}=${v.verdict || 'none'}`).join(' ')})`);
    if (PUBLIC_LOG) console.log(`    ${items.filter((i) => i.kind === 'card').map((i) => i.ref).join(' ') || 'no cards'}; ${items.filter((i) => i.kind === 'mail').length} email(s); ${items.filter((i) => i.kind === 'code').length} code check(s)`);
    else {
      for (const [n, it] of items.entries()) console.log(`    ${n + 1}. ${it.text.slice(0, 160)}`);
      for (const v of votes) if (v.reason) console.log(`    ${v.model}: ${v.reason}`);
    }
    if (args.dryRun) { if (t.settled) settledCount++; continue; }
    // A vote with a failed or garbled voter is not remembered: the next run tries again.
    if (!t.settled && !S.completeVote(votes)) { console.log('    incomplete vote; not recorded, retried next run'); continue; }
    // Re-read the card just before writing: a new question or comment since the read means the verdict is stale.
    try {
      const m = await linear.listIssueComments([d.identifier]);
      const fresh = { ...issue, comments: { nodes: m.get(d.identifier) || [] } };
      const now = await linear.getIssue(d.identifier);
      if (S.newestCommentAt(fresh) > S.newestCommentAt(issue) || (now && now.description !== issue.description)) {
        console.log('    card changed while checking; nothing written, checked again next run');
        continue;
      }
    } catch (e) {
      console.warn(`[check-asks-settled] ${d.identifier}: re-read failed (${e.message}); nothing written`);
      continue;
    }
    const body = t.settled ? S.settledComment({ items, votes, fp }) : S.checkedComment({ items, votes, fp });
    try {
      await linear.createComment(d.identifier, body);
      if (t.settled) settledCount++;
    } catch (e) {
      console.warn(`[check-asks-settled] ${d.identifier}: comment failed (${e.message}); the ask stays`);
    }
  }
  console.log(`[check-asks-settled] ${settledCount} ask(s) ${args.dryRun ? 'would be' : ''} taken off the list; model spend $${totalUsd().toFixed(3)}`);
  return 0;
}

if (require.main === module) {
  if (hasHelpFlag(process.argv)) { console.log(USAGE); process.exit(0); }
  const { exitFlushed } = require('./lib/exit-flushed.js');
  main().then((code) => exitFlushed(code), (e) => { console.error(e); exitFlushed(1); });
}

module.exports = { parseArgs, searchMail, codeFacts };
