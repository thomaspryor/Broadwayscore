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
 *   node scripts/call-sheet-rows.js --emailed-since=6h   only asks emailed to the owner in that window
 *   node scripts/call-sheet-rows.js --not-in-chat --json   asks not yet posted to the project chat (BRO-9470):
 *        the coordinator starts a thread per row; the thread posts the decision card and runs
 *        node scripts/mark-ask-in-chat.js BRO-N --thread <url>
 *
 * Exit codes: 0 = ok, 3 = could not read Linear.
 */

'use strict';

const { hasHelpFlag } = require('./lib/cli-help.js');
const { TERMINAL_STATE_TYPES } = require('./lib/linear-state-types.js');
const { findOwnerDecisions, askableOwnerDecisions, openOwnerDecisions } = require('./lib/owner-decision-notify.js');
const { buildInReviewSection } = require('./lib/in-review-backlog.js');
const { findAskingSessionUrl, resolveTalkUrl, talkSeedPrompt } = require('./lib/owner-decision-session-link.js');
const { exitFlushed } = require('./lib/exit-flushed.js');
const { holdReason } = require('./lib/owner-decision-quiet-period.js');
const crypto = require('crypto');
const chatFirst = require('./lib/owner-ask-chat-first.js');

const USAGE = 'Usage: node scripts/call-sheet-rows.js [--json] [--not-in-chat] [--emailed-since=Nh] [--talks talks.json]   (talks.json: {"BRO-N": session url} of talk sessions already created)';
const MAX_PAGES = 40;
const COMMENTS_PER_ISSUE = 100; // Linear pages comments newest first; a full card is re-read whole.

const QUERY = `query($teamKey: String!, $after: String) {
  issues(first: 25, after: $after, filter: {
    team: { key: { eq: $teamKey } },
    state: { type: { nin: ${JSON.stringify(TERMINAL_STATE_TYPES)} } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier title description priority url createdAt updatedAt state { name type } labels { nodes { id name } }
            comments(first: ${COMMENTS_PER_ISSUE}) { nodes { id body createdAt } } }
  }
}`;

/** Doc id the Call Sheet uses for a board card. */
function rowId(identifier) { return `c-${String(identifier).toLowerCase()}`; }

/**
 * Changes whenever the card asks something new, so the sync can reopen a row
 * the owner ticked Done for an earlier question on the same card.
 */
function revisionOf(d) {
  return crypto.createHash('sha256').update(String(d.question || d.title || '')).digest('hex').slice(0, 12);
}

/**
 * Open issues (with comments) → Call Sheet rows, most urgent first. Pure.
 * BRO-8925: the shared askableOwnerDecisions list (same as the board's waiting-owner row): a
 * decision already answered, cleared by an OWNER-CLEARED comment, or held as unclear is dropped;
 * one with a comment that may answer it is kept but flagged.
 */
/** When the owner was last emailed this ask (send-owner-decision-emails.js marks the card), ISO or null. */
function emailedAt(comments) {
  // Only marks after the last recorded answer or clear: an older ask's email is not this ask's.
  let boundary = 0;
  for (const c of comments || []) {
    const b = String(c.body || '');
    if (/^\s*\**Owner decision\**\s*\(answered/i.test(b) || /^\s*OWNER-CLEARED\s*:/im.test(b)) boundary = Math.max(boundary, Date.parse(c.createdAt) || 0);
  }
  let best = null;
  for (const c of comments || []) {
    if (!/Emailed the owner this decision|Listed in the owner's decisions email/.test(String(c.body || ''))) continue;
    if (!(Date.parse(c.createdAt) > boundary)) continue;
    if (!best || Date.parse(c.createdAt) > Date.parse(best)) best = c.createdAt;
  }
  return best;
}

/**
 * --emailed-since=6h | 2026-12-15T00:00:00Z: only asks emailed in that window. The project coordinator's
 * check runs this so every new board ask also reaches the project chat, not only Tom's inbox (BRO-9403).
 */
function sinceMs(argv, now = Date.now()) {
  const i = argv.findIndex((x) => x === '--emailed-since' || x.startsWith('--emailed-since='));
  if (i < 0) return null;
  const v = argv[i] === '--emailed-since' ? String(argv[i + 1] || '') : argv[i].slice('--emailed-since='.length);
  const h = /^(\d+(?:\.\d+)?)h$/.exec(v);
  // An ISO time must carry its zone (Z or +hh:mm), or a Mac and a UTC container would read it differently.
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(v);
  const t = h ? now - Number(h[1]) * 3600000 : iso ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : NaN;
}

/**
 * Every ask the owner's emails can show (BRO-9470, Dec 17): the morning digest also lists decisions held
 * as unclear and owner-marked "Review queue" cards, so the chat-first sweep (--not-in-chat) must see those
 * too, or they reach Tom only by email. allSources adds both; each extra row says where it came from.
 */
function buildRows(issues, { secret = process.env.APPROVAL_HMAC_SECRET, now = Date.now(), talks = null, allSources = false, reviewIdleAfterMs } = {}) {
  const byId = new Map((issues || []).filter((i) => i && i.identifier).map((i) => [i.identifier, i]));
  const rows = [];
  const decisions = allSources
    ? openOwnerDecisions(issues, { secret, now }).filter((d) => !d.notOwnersRefused)
    : askableOwnerDecisions(issues, { secret, now });
  for (const d of decisions) {
    const issue = byId.get(d.identifier) || {};
    const hold = holdReason(issue, d, { secret, now });
    const comments = (issue.comments && issue.comments.nodes) || [];
    const card = d.card || {};
    const sessionUrl = findAskingSessionUrl(comments, { now, description: issue.description, descriptionAt: issue.createdAt });
    const talk = resolveTalkUrl({ card: d.identifier, sessionUrl, question: card.question || d.question, title: d.title }, { talks });
    rows.push({
      id: rowId(d.identifier),
      card: d.identifier,
      title: d.title,
      question: card.question || d.question || null,
      why: card.why || null,
      options: (card.options || []).map((o) => ({ key: o.key, name: o.name || '', upside: o.upside || '', downside: o.downside || '' })),
      recommendation: card.recommendation || null,
      defaultLine: card.defaultLine || null,
      cardUrl: d.url || issue.url || null,
      sessionUrl,
      // BRO-9096: the page's "Talk to Claude about this" target; talkSeed is set when the sync should create a session.
      talkUrl: talk.talkUrl,
      talkKind: talk.talkKind,
      talkSeed: talk.needsSession ? talkSeedPrompt(d.identifier, card.question || d.question || d.title) : null,
      actionLink: d.actionLink || null,
      priority: d.priority,
      createdAt: d.createdAt,
      updatedAt: issue.updatedAt || null,
      revision: revisionOf(d),
      maybeAnswered: Boolean(hold && hold.reason === 'maybe-answered'),
      emailedAt: emailedAt(comments),
      // BRO-9470: when this exact question went to the project chat as a decision card (ISO), or null.
      // chatRevision: the exact hash the chat marks use; mark-ask-in-chat.js writes this one (never row.question).
      chatRevision: chatFirst.revisionOf(d.question || d.title),
      chatPostedAt: (() => { const t = chatFirst.postedAt(comments, chatFirst.revisionOf(d.question || d.title)); return t == null ? null : new Date(t).toISOString(); })(),
      source: d.unclear ? 'decision-unclear' : 'decision',
    });
  }
  if (allSources) {
    rows.push(...reviewQueueRows(issues, new Set(rows.map((r) => r.card)), { now, idleAfterMs: reviewIdleAfterMs }));
    rows.push(...heldRows(issues, new Set(rows.map((r) => r.card)), { now, secret }));
  }
  return rows;
}

/**
 * BRO-9470 (Dec 17): cards parked "for the owner" that carry no question. The owner-hold sweep
 * finds them every day but, when it cannot release them, only logs them ("needs a written
 * question", or the password/money/devices row whose templated ask is off since BRO-9096), so
 * they sat for months. Listing them here hands each one to the hourly chat sweep, where a model
 * reads the card, settles what it can and asks the owner one real question about the rest.
 * The revision is the park text, so a card comes back only when its park reason changes.
 */
const HELD_CLEARED_MS = 30 * 86400000;
function heldRows(issues, seen, { now = Date.now(), secret = null } = {}) {
  const sweep = require('./lib/owner-hold-sweep.js');
  const { cardTraits, CATEGORIES } = require('./lib/board-categories.js');
  const nowDate = new Date(now);
  const byId = new Map((issues || []).filter((i) => i && i.identifier).map((i) => [i.identifier, i]));
  const picked = new Map();
  for (const r of sweep.planSweep(issues, { now: nowDate, secret, releaseCap: 0, questionCap: 0 }).needsQuestion) picked.set(r.identifier, 'held-no-question');
  for (const issue of byId.values()) {
    let res;
    try { res = cardTraits(issue, { nowMs: nowDate.getTime(), secret }); } catch { continue; }
    const row = CATEGORIES.find((c) => res.traits.has(c.key));
    if (row && row.key === 'parked-real-block' && !picked.has(issue.identifier)) picked.set(issue.identifier, 'held-real-block');
  }
  const out = [];
  for (const [id, source] of picked) {
    if (seen.has(id)) continue;
    const issue = byId.get(id) || {};
    const comments = (issue.comments && issue.comments.nodes) || [];
    // A recent OWNER-CLEARED note (a model or Tom settled the hold) keeps it off for 30 days, then it is re-checked.
    if (comments.some((c) => /^\s*OWNER-CLEARED\s*:/m.test(String(c.body || '')) && Number(now) - (Date.parse(c.createdAt) || 0) < HELD_CLEARED_MS)) continue;
    const park = [...String(issue.description || '').matchAll(/^\s*PARKED\s*:(.*)$/gim)].map((m) => m[1].trim()).filter(Boolean).join(' ; ');
    const question = `Still waiting on you? ${issue.title || id}${park ? ` (parked: ${park.replace(/\s+/g, ' ').slice(0, 200)})` : ''}`;
    const t = chatFirst.postedAt(comments, chatFirst.revisionOf(question));
    out.push({
      id: rowId(id), card: id, title: issue.title || null, question, why: null, options: [], recommendation: null, defaultLine: null,
      cardUrl: issue.url || null, sessionUrl: null, priority: issue.priority, createdAt: issue.createdAt || null, updatedAt: issue.updatedAt || null,
      emailedAt: emailedAt(comments),
      chatRevision: chatFirst.revisionOf(question),
      chatPostedAt: t == null ? null : new Date(t).toISOString(),
      source,
    });
  }
  return out;
}

/** The digest's owner "Review queue" (same builder, same owner-only filter), minus cards already listed. */
function reviewQueueRows(issues, seen, { now = Date.now(), idleAfterMs } = {}) {
  const withText = (issues || []).filter(Boolean).map((i) => ({
    ...i, commentText: ((i.comments && i.comments.nodes) || []).map((c) => c.body || '').join('\n'),
  }));
  const section = buildInReviewSection(withText, { ownerOnly: true, now: new Date(now), maxRows: Infinity, ...(idleAfterMs != null ? { idleAfterMs } : {}) });
  const byId = new Map(withText.map((i) => [i.identifier, i]));
  return ((section && section.items) || []).filter((it) => it.identifier && !seen.has(it.identifier)).map((it) => {
    const issue = byId.get(it.identifier) || {};
    const comments = (issue.comments && issue.comments.nodes) || [];
    const question = (it.decision && it.decision.question) || `Review finished work: ${issue.title || it.identifier}`;
    const t = chatFirst.postedAt(comments, chatFirst.revisionOf(question));
    return {
      id: rowId(it.identifier), card: it.identifier, title: issue.title || null, question,
      why: (it.decision && it.decision.why) || null,
      options: ((it.decision && it.decision.options) || []).map((o) => ({ key: o.key, name: o.name || '', upside: o.upside || '', downside: o.downside || '' })),
      recommendation: (it.decision && it.decision.recommendation) || null,
      defaultLine: (it.decision && it.decision.defaultLine) || null,
      cardUrl: it.url || issue.url || null, sessionUrl: it.sessionUrl || null,
      priority: issue.priority, createdAt: issue.createdAt || null, updatedAt: issue.updatedAt || null,
      emailedAt: emailedAt(comments),
      chatRevision: chatFirst.revisionOf(question),
      chatPostedAt: t == null ? null : new Date(t).toISOString(),
      source: 'review-queue',
    };
  });
}

/** Cards whose comment page was full: re-read them whole so an older asking-session comment is not missed. */
async function deepenComments(issues, listIssueComments, teamKey) {
  const full = issues.filter((i) => ((i.comments && i.comments.nodes) || []).length >= COMMENTS_PER_ISSUE);
  if (!full.length) return issues;
  const decisionIds = new Set(findOwnerDecisions(full).map((d) => d.identifier));
  const ids = full.map((i) => i.identifier).filter((id) => decisionIds.has(id));
  if (!ids.length) return issues;
  const byId = await listIssueComments(ids, teamKey);
  return issues.map((i) => (byId.has(i.identifier) ? { ...i, comments: { nodes: byId.get(i.identifier) } } : i));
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

// {talks} on success, {error} on a bad flag. A bad --talks is an error, not a silent skip: ignoring it makes every card ask for a new talk session each run.
function loadTalks(argv) {
  const i = argv.indexOf('--talks');
  if (i < 0) return { talks: null };
  const file = argv[i + 1];
  if (!file || file.startsWith('--')) return { error: '--talks needs a file path' };
  let talks;
  try { talks = JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch (err) { return { error: `unreadable --talks file: ${err.message}` }; }
  if (!talks || typeof talks !== 'object' || Array.isArray(talks)) return { error: '--talks file must be a JSON object {"BRO-N": session url}' };
  return { talks };
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const { talks, error: talksError } = loadTalks(argv);
  if (talksError) { console.error(`[call-sheet-rows] ${talksError}`); return 2; }
  const since = sinceMs(argv);
  if (Number.isNaN(since)) { console.error('[call-sheet-rows] --emailed-since takes Nh or an ISO time'); return 2; }
  const linear = require('./lib/linear-client');
  let issues;
  try {
    issues = await fetchOpenIssues(linear.graphql, linear.TEAM_KEY);
    issues = await deepenComments(issues, linear.listIssueComments, linear.TEAM_KEY);
  } catch (err) {
    console.error(`[call-sheet-rows] could not read Linear: ${err.message}`);
    return 3;
  }
  const notInChat = argv.includes('--not-in-chat');
  let rows = buildRows(issues, { talks, allSources: notInChat || argv.includes('--all-sources') });
  if (since != null) rows = rows.filter((r) => r.emailedAt && Date.parse(r.emailedAt) >= since);
  if (notInChat) rows = rows.filter((r) => !r.chatPostedAt);
  // A zero-row JSON run still says how many open cards it read, so "nothing waiting" is distinguishable from a broken filter.
  console.error(`[call-sheet-rows] ${rows.length} row(s) from ${issues.length} open card(s)`);
  if (argv.includes('--json')) { console.log(JSON.stringify(rows, null, 1)); return 0; }
  console.log(`[call-sheet-rows] ${rows.length} open owner decision(s) on ${issues.length} open card(s); ${rows.filter((r) => r.sessionUrl).length} with a session link`);
  for (const r of rows) console.log(`- ${r.card} ${r.question || r.title}\n  card: ${r.cardUrl}\n  session: ${r.sessionUrl || '(none named on the card)'}`);
  return 0;
}

if (require.main === module) main().then((code) => exitFlushed(code), (err) => { console.error(err); exitFlushed(1); });

module.exports = { heldRows, buildRows, reviewQueueRows, emailedAt, sinceMs, rowId, revisionOf, deepenComments, fetchOpenIssues, main, loadTalks };
