'use strict';
/**
 * owner-decision-notify.js — pure helpers for the off-Mac "new decisions are
 * waiting on you" email (BRO-4719).
 *
 * Why: the owner asked (2026-10-05) "How will I ever know that they're waiting
 * on me for a decision? I didn't even know they existed!" and "don't rely on
 * the Mac Studio". The only channel was the Mac-hosted morning digest, which
 * lists `awaiting-owner`-labelled cards only, while most real owner holds were
 * written as description wording. A queue triage that day found 31 real
 * decisions the owner had never seen.
 *
 * The marker is deliberately strict: a line that STARTS with
 * "DECISION NEEDED:" outside code fences and inline code, carrying real text
 * (template placeholders such as "<what, one sentence>" are skipped). Loose
 * owner-hold wording ("needs owner approval") is a dispatch gate in
 * headless-dispatchability.js, which is default-deny and far too broad to
 * email on. Cards carrying the awaiting-owner label count too.
 *
 * Side-effect free: scripts/send-owner-decision-emails.js, call-sheet-rows.js and the
 * morning digest do the I/O; all of them read openOwnerDecisions() (BRO-8925).
 */

const crypto = require('crypto');
const { AWAITING_OWNER_LABEL } = require('./owner-approval-channel.js');
const { isEmptyDecisionContent } = require('./needs-you-snapshot.js');
const { collapseSelfLinks, findDecisionQuestion, parseDecisionDescription } = require('./decision-card-parse.js');
const { holdReason } = require('./owner-decision-quiet-period.js');

const MAX_LISTED = 35; // the first run carries the 31-card backlog; one email, not three days of them
const MAX_QUESTION_CHARS = 220;
// BRO-8925: an internal "(ref a17f0a18...)" tag is for sessions, not the owner.
const REF_TAG_RE = /\s*\(ref\s+[0-9a-f]{6,}(?:\.{3}|\u2026)?\)/gi;
/** Cut at a word boundary (never mid-word, BRO-7690's "their devic"), with an ellipsis. */
function clipAtWord(text, max) {
  const s = String(text || '');
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.search(/\s\S*$/);
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}
// First real "DECISION NEEDED: <question>" line in a description, or null.
// The line-finding rules live in decision-card-parse.js (shared with the digest card).
function extractDecisionQuestion(description) {
  const found = findDecisionQuestion(description);
  if (!found) return null;
  const q = found.question.replace(REF_TAG_RE, '').trim();
  return clipAtWord(q, MAX_QUESTION_CHARS);
}

function labelNames(issue) {
  const nodes = issue && issue.labels && Array.isArray(issue.labels.nodes) ? issue.labels.nodes : [];
  return nodes.map((l) => l && l.name).filter(Boolean);
}

// Linear priority: 1 urgent, 2 high, 3 medium, 4 low, 0 none. Rank 0 last.
function priorityRank(p) { return Number.isInteger(p) && p > 0 ? p : 5; }

// Open issues → [{ identifier, title, url, question, priority }] for every
// card that is waiting on the owner. Most urgent first, then oldest, so the
// top of a long email is what matters most (the owner reads it on a phone).
function findOwnerDecisions(issues) {
  const out = [];
  for (const issue of issues || []) {
    if (!issue || !issue.identifier) continue;
    const question = extractDecisionQuestion(issue.description);
    const fullQuestion = findDecisionQuestion(issue.description);
    const labelled = labelNames(issue).includes(AWAITING_OWNER_LABEL);
    if (!question && !labelled) continue;
    out.push({
      identifier: issue.identifier,
      title: issue.title || issue.identifier,
      url: issue.url || null,
      question: question || null,
      // From the uncapped question: the 220-char display cap must never cut a link in half.
      actionLink: fullQuestion ? questionLink(fullQuestion.question) : null,
      priority: issue.priority ?? null,
      createdAt: issue.createdAt || null,
      // BRO-6131: the structured card (options, recommendation, default) for the digest.
      card: question ? parseDecisionDescription(issue.description) : null,
    });
  }
  return out.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority)
    || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

/** Comment bodies oldest first (commentClearsOwnerGate reads the newest decisive one from the end). */
function bodiesOldestFirst(issue) {
  const nodes = issue && issue.comments && Array.isArray(issue.comments.nodes) ? issue.comments.nodes : [];
  return nodes.filter(Boolean).slice()
    .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))
    .map((c) => String(c.body || ''));
}

/**
 * PURE. While the owner's newest answer defers this card to a future date: that time in ms; else null.
 * Card-level on purpose: a worker's re-ask after the deferral is usually reworded (BRO-6915's Dec 20
 * re-ask shared few words with the Dec 18 question), so question matching cannot tell it from a new
 * one. A truly new question belongs on its own card. Same scope the deferring clear had before BRO-9670.
 */
function ownerDeferredUntil(issue, now = Date.now()) {
  const nowMs = now instanceof Date ? now.getTime() : now;
  // Lazy: owner-hold-sweep requires this module at load time.
  const deferral = require('./owner-hold-sweep.js').newestOwnerAnswerDeferral(issue);
  if (!deferral) return null;
  const nb = require('./card-not-before.js').parseNotBeforeMs(issue.description);
  const until = Math.max(deferral.untilMs || 0, nb || 0);
  return until > nowMs ? until : null;
}

/**
 * BRO-8925: why a decision found on this card is NOT open any more, or null. The one rule every
 * owner surface shares (board waiting-owner row, Call Sheet, per-card emails and roundup, morning
 * digest): before this each applied a different subset, so the board said 19 and the Call Sheet 24.
 *  - 'owner-cleared': a later OWNER-CLEARED / "not an owner decision" comment (commentClearsOwnerGate).
 *  - 'answered': the owner's answer is recorded on the card (holdReason 'answered').
 *  - 'not-owners': the armed owner-escalation gate refuses the ask (BRO-8930); a worker decides it.
 */
function ownerDecisionClosedReason(issue, decision, { secret = process.env.APPROVAL_HMAC_SECRET, now = Date.now(), env = process.env, skipEscalationGate = false } = {}) {
  if (!issue) return null;
  // Lazy: headless-dispatchability pulls in the dispatch stack, which the email-only callers do not need.
  const { commentClearsOwnerGate } = require('./headless-dispatchability.js');
  if (commentClearsOwnerGate(bodiesOldestFirst(issue), issue.description)) return 'owner-cleared';
  // BRO-9720: the owner's newest answer put the question off to a date ("not now, ask again around
  // Jan 18"). Since BRO-9670 a deferring clear no longer counts as cleared (right for the dispatch
  // gate: no worker may take it), which put BRO-6915 back in front of the owner on Dec 21. On the
  // ask surfaces the deferral closes the ask until its date (the card's NOT-BEFORE line or the date
  // in the answer); an undated deferral stays askable, so an ask is never silenced for good.
  // Off switch: OWNER_DEFERRED_ASK_DISABLED=1 asks deferred questions again at once.
  if (!/^(1|true)$/i.test(String((env || {}).OWNER_DEFERRED_ASK_DISABLED || '')) && ownerDeferredUntil(issue, now) !== null) return 'owner-deferred';
  const hold = holdReason(issue, decision, { secret, now });
  if (hold && hold.reason === 'answered') return 'answered';
  // BRO-8930 recheck: a question the armed owner-escalation gate refuses is not waiting on the owner. Without this
  // the emailer dropped it while the board still counted it as an owner wait and the picker refused the card,
  // so nobody would ever take it. A worker decides it instead. Checked last so a real answer keeps its reason.
  if (!skipEscalationGate && require('./owner-escalation-gate.js').gateText(issue.description || '', { env, log: () => {} }).refuse) return 'not-owners';
  return null;
}

/**
 * BRO-8925: the open owner decisions, one list for every surface. Each keeps findOwnerDecisions'
 * fields plus `unclear` (the emailer's clarityHold text, or null): an unclear question is still open,
 * but it is not emailed and not on the Call Sheet until it is reworded (board row owner-question-unclear).
 * Use askableOwnerDecisions for the surfaces that ask the owner.
 */
function openOwnerDecisions(issues, { secret = process.env.APPROVAL_HMAC_SECRET, now = Date.now(), env = process.env } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const byId = new Map((issues || []).filter((i) => i && i.identifier).map((i) => [i.identifier, i]));
  const { clarityHold } = require('./owner-decision-email.js');
  const out = [];
  for (const d of findOwnerDecisions(issues)) {
    const issue = byId.get(d.identifier);
    // The gate verdict is kept on the row below (notOwners / notOwnersRefused) so the emailer can log what it drops.
    if (ownerDecisionClosedReason(issue, d, { secret, now: nowMs, env, skipEscalationGate: true })) continue;
    // BRO-8930: a question the owner-escalation gate says is Claude's (or should not exist). Advisory: kept and
    // logged; the armed gate (default since 2026-12-14; OWNER_ESCALATION_ENFORCE=0 rolls back) drops it from every asking surface (askableOwnerDecisions).
    const gate = require('./owner-escalation-gate.js').gateText(issue.description || '', { env, source: `owner-surface:${d.identifier}`, log: () => {} });
    out.push({ ...d, unclear: d.question ? clarityHold({ question: d.question, description: issue.description }) : null,
      notOwners: gate.verdict && !gate.verdict.owner ? gate.verdict.code : null, notOwnersRefused: gate.refuse });
  }
  return out;
}

/**
 * BRO-8930: the open decisions the emailer sends. Drops the ones the owner-escalation gate refused (armed by
 * default since 2026-12-14) and logs every one it flags; under OWNER_ESCALATION_ENFORCE=0 it only logs.
 */
function emailableOwnerDecisions(decisions, { log = () => {} } = {}) {
  for (const d of decisions || []) {
    if (d.notOwners) log(`[owner-escalation] ${d.identifier}: not the owner's (${d.notOwners})${d.notOwnersRefused ? ', not emailed' : ', advisory'}`);
  }
  return (decisions || []).filter((d) => !d.notOwnersRefused);
}

/** Open AND clear enough to ask: the Call Sheet rows and the board's waiting-owner row. */
function askableOwnerDecisions(issues, opts = {}) {
  return openOwnerDecisions(issues, opts).filter((d) => !d.unclear && !d.notOwnersRefused);
}

// Which decisions to email about, and the notified set to store once the
// email is actually delivered. Only the cards listed in the email count as
// told; the set is pruned to decisions still open so it cannot grow forever,
// and a card whose marker is removed and later re-added is announced again.
// Entries are "ID@<question hash>", so a card whose question changes (a fresh
// renewal link after a failed attempt, BRO-3712) is announced again too. A
// bare "ID" entry (stored before the hash) counts as told and is upgraded to
// the current question without an email.
function decisionHash(d) {
  return crypto.createHash('sha256').update(String(d.question || d.title || '')).digest('hex').slice(0, 12);
}

function planNotification(decisions, notifiedIds, { maxListed = MAX_LISTED } = {}) {
  const told = new Map();
  for (const entry of Array.isArray(notifiedIds) ? notifiedIds : []) {
    const at = String(entry).lastIndexOf('@');
    if (at > 0) told.set(String(entry).slice(0, at), String(entry).slice(at + 1));
    else told.set(String(entry), null);
  }
  const isFresh = (d) => !told.has(d.identifier)
    || (told.get(d.identifier) !== null && told.get(d.identifier) !== decisionHash(d));
  const fresh = decisions.filter(isFresh);
  const listed = fresh.slice(0, maxListed);
  const listedIds = new Set(listed.map((d) => d.identifier));
  const nextNotified = [];
  for (const d of decisions) {
    if (listedIds.has(d.identifier) || told.get(d.identifier) === null) {
      nextNotified.push(`${d.identifier}@${decisionHash(d)}`);
    } else if (told.has(d.identifier)) {
      nextNotified.push(`${d.identifier}@${told.get(d.identifier)}`);
    }
  }
  return { fresh, listed, more: fresh.length - listed.length, nextNotified: [...new Set(nextNotified)].sort(), totalOpen: decisions.length };
}

function plural(n, one, many) { return n === 1 ? one : many; }

// Plain-English email for a non-technical owner. No jargon, one link per card.
function formatEmail(plan) {
  const n = plan.fresh.length;
  const title = `${n} new ${plural(n, 'decision is', 'decisions are')} waiting on you`;
  const lines = [
    `${n === 1 ? 'This card is' : 'These cards are'} paused until you choose${n > 1 ? ', most urgent first' : ''}. Nothing else needs you.`,
    '',
  ];
  for (const d of plan.listed) {
    lines.push(`- ${d.question || d.title}`);
    if (d.question && d.question !== d.title) lines.push(`  (card: ${d.title})`);
    for (const a of d.priorAnswers || []) lines.push(`  You answered something like this on ${a.date || 'an earlier date'} (${a.identifier}): ${a.text}`);
    if (d.url) lines.push(`  ${d.url}`);
  }
  if (plan.more > 0) lines.push('', `+${plan.more} more. They will be in the next email.`);
  const others = plan.totalOpen - n;
  if (others > 0) lines.push('', `${others} older ${plural(others, 'decision is', 'decisions are')} still waiting too.`);
  lines.push('', 'To answer, open the card to read the options, then comment on it with just the letter you pick (for example "A"). Twice a day your answer is read: the work is queued, or you get a short question back if it was unclear.');
  const description = lines.join('\n');
  // BRO-4738: a lost told-set must not reuse a completed send's key for
  // different cards or a changed question, even inside the same time bucket.
  const idempotencySalt = crypto.createHash('sha256')
    .update(JSON.stringify([plan.listed.map((d) => d.identifier), title, description]))
    .digest('hex');
  return { title, description, idempotencySalt };
}

/**
 * BRO-3444: the morning digest's "Needs your decision" section from the same
 * findOwnerDecisions() list the decision email uses, so the digest and the
 * email agree on what a decision is. Cards carrying the awaiting-owner label
 * are left out: the digest already lists them in its "Waiting on your
 * approval" section, and counting them twice would inflate "N decisions for
 * you". Same {generatedAt, bannerText, items, moreCount} shape as every other
 * digest section. Returns null when there is nothing to show.
 */
// BRO-6131: only this site's own owner action links (/api/admin/... on broadwayscorecard.com:
// the signed renewal flows) replace the card link. Any other URL in the question is context
// (BRO-6110 quotes a dead relay URL; a public /api/health/... path is not an action), and
// linking the button to it sent the owner nowhere. The match stops at quotes and ellipsis, and
// trailing punctuation or markdown emphasis is dropped, so a wrapped link keeps a valid signature.
const SIGNED_LINK_RE = /https:\/\/broadwayscorecard\.com\/api\/admin\/[^\s)>\]"'\u2026]+/;
function questionLink(question) {
  const m = SIGNED_LINK_RE.exec(String(question || ''));
  return m ? m[0].replace(/[.,;:!?*_]+$/, '') : null;
}

function buildDecisionsSection(issues, { max = 8, now = new Date(), secret = process.env.APPROVAL_HMAC_SECRET } = {}) {
  const labelled = new Set((issues || [])
    .filter((i) => i && labelNames(i).includes(AWAITING_OWNER_LABEL))
    .map((i) => i.identifier));
  // BRO-6266: the same hold test as the decision email and its roundup. An
  // answered decision is dropped; one with a comment that may answer it stays
  // listed (the digest is the safety net) with a note saying so.
  const byId = new Map((issues || []).filter(Boolean).map((i) => [i.identifier, i]));
  const holds = new Map();
  // BRO-8925: the shared open list (drops OWNER-CLEARED and answered cards, as the board does).
  const decisions = openOwnerDecisions(issues, { secret, now: now.getTime() }).filter((d) => !d.notOwnersRefused).filter((d) => {
    if (!d.question || labelled.has(d.identifier)) return false;
    const hold = holdReason(byId.get(d.identifier), d, { secret, now: now.getTime() });
    if (hold) holds.set(d.identifier, hold);
    return !(hold && hold.reason === 'answered');
  });
  if (!decisions.length) return null;
  const shown = decisions.slice(0, max);
  return {
    generatedAt: now.toISOString(),
    bannerText: `${decisions.length} card${decisions.length === 1 ? '' : 's'} waiting on your decision`,
    // A question that carries its own link (signed renewal links: "Tap
    // https://... and press Allow") links to THAT, not the card: the digest
    // wraps the whole title in one anchor, so an inner URL is not tappable.
    items: shown.map((d) => {
      // BRO-8199: a question held as unclear is listed without answer buttons, so the digest
      // never asks the owner to approve something they cannot follow.
      const unclear = d.unclear;
      const ageDays = d.createdAt ? Math.floor((now.getTime() - new Date(d.createdAt).getTime()) / 86400000) : null;
      return {
        title: d.question,
        detail: `${d.identifier}: ${d.title}${holds.get(d.identifier) && holds.get(d.identifier).reason === 'maybe-answered' ? ' (you may have answered this already in a comment)' : ''}${unclear ? ' (written unclearly, so it was sent back to be reworded; tap Reply in my own words if you want to ask what it means)' : ''}`,
        url: d.actionLink || d.url,
        // BRO-6131: what the digest card shows. cardUrl is the Linear card even
        // when `url` is a signed one-tap link taken from the question.
        identifier: d.identifier,
        // Card titles are the short plain-English headline; the question is often a paragraph.
        headline: String(d.title || '').replace(/^\s*DECISION NEEDED\s*:\s*/i, '').trim() || null,
        cardUrl: d.url,
        decision: d.card,
        // BRO-6715: signed one-tap answer buttons (confirm page, then recordAnswer).
        answerButtons: require('./digest-answer-buttons.js').answerButtonsFor(byId.get(d.identifier), { secret, now: now.getTime() }),
        // BRO-8921: the Claude session that asked, so the owner can chat with it instead of using Linear.
        sessionUrl: require('./owner-decision-session-link.js').askingSessionUrlOfIssue(byId.get(d.identifier), { now }),
        ageDays: Number.isFinite(ageDays) && ageDays >= 0 ? ageDays : null,
        actionLabel: d.actionLink ? 'Tap to do this \u2192' : undefined,
      };
    }),
    moreCount: decisions.length - shown.length,
    // Every decision card's url, shown or not, so other sections (In Review)
    // can drop the same card instead of counting it twice.
    cardUrls: decisions.map((d) => d.url).filter(Boolean),
  };
}

module.exports = {
  ownerDeferredUntil,
  emailableOwnerDecisions,
  MAX_LISTED,
  buildDecisionsSection,
  questionLink,
  collapseSelfLinks,
  extractDecisionQuestion,
  clipAtWord,
  findOwnerDecisions,
  ownerDecisionClosedReason,
  openOwnerDecisions,
  askableOwnerDecisions,
  planNotification,
  formatEmail,
};
