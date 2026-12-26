// BRO-8282: find the Claude session that asked a decision, so the email can link the owner to it.
// Only claude.ai/code/session_* URLs count (host-name fallbacks are shared by every session on a
// machine); comments written by batch/routine senders (the emailer, drains, wake, dispatch) are skipped.
const SESSION_URL_RE = /https:\/\/claude\.ai\/code\/session_[A-Za-z0-9_-]+/;
const BATCH_COMMENT_RE = /^(?:Emailed the owner|Listed in the owner|Headless worker ended|Dispatched\b|Owner answered|Owner reply|Woken|Wake\b|Reminder)/i;
const BATCH_MARKER_RE = /<!--\s*(?:owner-decision|decision-email|decision-reply|board-worker-wake|drain)[^>]*-->/i;

// Returns { url, isReport } so a session-report marker can outrank a later session's bare claim.
function sessionUrlOf(body, withKind = false) {
  const text = String(body || '');
  if (BATCH_COMMENT_RE.test(text.trim()) || BATCH_MARKER_RE.test(text)) return null;
  const marker = text.match(/<!-- session: (.+?) -->/);
  const m = (marker ? marker[1] : text.match(/^Claimed by (\S+)/m)?.[1] || '').match(SESSION_URL_RE);
  if (!m) return null;
  return withKind ? { url: m[0], isReport: Boolean(marker) } : m[0];
}

// BRO-8931: no sender can call get_session, so "is the asking session still alive" cannot be read.
// A session that asked more than this long ago is probably archived (the owner cannot type into it),
// so the link is dropped rather than sent dead. Named so the stand-in is easy to find and tune.
const ASKING_SESSION_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
// The comment must START with the block (a session marker line may come first); a quote mid-body does not count.
const DECISION_BLOCK_RE = /^\s*(?:<!--.*?-->\s*)*[#*\s]*DECISION NEEDED:/i;

/**
 * URL of the session that asked, or null. Only a comment that itself carries the DECISION NEEDED block and a
 * `<!-- session: URL -->` marker counts (the writer is a live session). No latest-comment or `Claimed by`
 * fallback: those pick idle board-worker runs. Returns null when that comment is older than
 * ASKING_SESSION_MAX_AGE_MS (stand-in for "probably archived"). opts.now overrides the clock.
 */
function findAskingSessionUrl(comments = [], opts = {}) {
  const nowMs = opts.now != null ? new Date(opts.now).getTime() : Date.now();
  // BRO-9096: cards filed with `create --park` carry the ask in the DESCRIPTION, so a comments-only lookup found
  // a session for 0 of 29 open asks. The description counts as the oldest ask when it holds a DECISION NEEDED
  // line and a session marker (create now stamps one); a later DECISION NEEDED comment still replaces it.
  const all = [...comments];
  const desc = typeof opts.description === 'string' ? opts.description : '';
  // The pseudo-comment starts AT "DECISION NEEDED:" so it passes DECISION_BLOCK_RE whatever bullet or quote prefix the line had.
  const dm = /^[#*\s>-]*(?=DECISION NEEDED:)/im.exec(desc);
  const dMarker = /<!-- session: .+? -->/.exec(desc);
  if (dm && dMarker) all.push({ body: `${desc.slice(dm.index + dm[0].length)}\n${dMarker[0]}`, createdAt: opts.descriptionAt || '' });
  const sorted = all.filter((c) => c && c.body).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  // The latest DECISION NEEDED comment is the live ask: if it has no session marker, an older ask's session is not its.
  let latest = null;
  for (const c of sorted) {
    if (!DECISION_BLOCK_RE.test(String(c.body))) continue;
    if (BATCH_COMMENT_RE.test(String(c.body).trim()) || BATCH_MARKER_RE.test(String(c.body))) continue; // robots never replace the live ask
    const hit = sessionUrlOf(c.body, true);
    latest = hit && hit.isReport ? { url: hit.url, createdAt: c.createdAt } : null;
  }
  if (!latest) return null;
  // Fail closed: an undated comment or an unreadable clock cannot prove the session is fresh.
  const at = latest.createdAt ? new Date(latest.createdAt).getTime() : NaN;
  if (!Number.isFinite(at) || !Number.isFinite(nowMs) || nowMs - at > ASKING_SESSION_MAX_AGE_MS) return null;
  return latest.url;
}

const SESSION_URL_STRICT = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9_-]+$/;
/** True only for a plain claude.ai/code/session_* URL, so an email never links anywhere else. */
function isSessionUrl(url) { return typeof url === 'string' && SESSION_URL_STRICT.test(url); }

/** Session URL for an issue shaped like the digest's rows (comments.nodes), or null. */
function askingSessionUrlOfIssue(issue, opts = {}) {
  // Fail soft: a bad comment shape must cost the owner one link, never the whole digest section.
  try { return findAskingSessionUrl(((issue && issue.comments && issue.comments.nodes) || []), { description: issue && issue.description, descriptionAt: issue && issue.createdAt, ...opts }); } catch { return null; }
}

// BRO-9074: the new-chat link builder lives in src/lib so the site's answer pages use the same one.
const { newChatUrl, isNewChatUrl, chatPrompt, CHAT_REPO } = require('../../src/lib/owner-decision-chat-link.js');

/** True for a live session URL or a new-chat URL this module built; nothing else is ever linked. */
function isChatUrl(url) { return isSessionUrl(url) || isNewChatUrl(url); }

/** The Claude link for a card row: the live asking session when known, else a new chat. */
function chatUrlFor(item) {
  if (!item) return null;
  if (isSessionUrl(item.sessionUrl)) return item.sessionUrl;
  const id = item.identifier || (/^(BRO-\d+)\b/.exec(String(item.title || '')) || [])[1];
  return newChatUrl(id, item.headline || item.question || item.title);
}

// BRO-9096: every Call Sheet item gets a "Talk to Claude about this" link. A fresh asking session wins;
// otherwise the sync creates one session per card, seeded with the card, and records its URL.
/**
 * BRO-9096 (R6): text that holds a DECISION NEEDED line gets this session's `<!-- session: URL -->` marker
 * appended when it has none, so the Call Sheet and the emails can link the asking session. Pure; only a real
 * claude.ai/code/session_* ref counts (never the host-name fallback).
 */
function withAskMarker(text, sessionRef) {
  const t = String(text || '');
  if (!/^[#*\s>-]*DECISION NEEDED:/im.test(t) || /<!-- session: .+? -->/.test(t) || !isSessionUrl(sessionRef)) return t;
  return `${t.replace(/\s+$/, '')}\n\n<!-- session: ${sessionRef} -->`;
}

const TALK_SESSION_MAX_AGE_MS = ASKING_SESSION_MAX_AGE_MS;
const CARD_ID_STRICT = /^BRO-\d{1,6}$/;

/** Opening message for a talk session the Call Sheet sync creates for card `identifier`. Plain English asked for. */
function talkSeedPrompt(identifier, headline = '') {
  const id = String(identifier || '').trim();
  const t = Array.from(String(headline || '').replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
  return `The owner opened ${id}${t ? ` ("${t}")` : ''} from their Call Sheet and will talk to you here. `
    + `Read that Linear card and its comments as they stand now. Your first reply, short enough for a phone, in plain English with no card numbers: `
    + `what it needs from them, each option with its upside and downside, your recommendation, and what happens if they do nothing. `
    + `Then wait for them and answer their questions. When they pick, record it with scripts/record-owner-answer.js, tell them it was saved (or plainly what is still blocked), and carry it out. `
    + `If the card turns out to be one Claude should decide (not money, irreversible, a real-person email, public, product taste or their own accounts), decide it, record it on the card and tell them.`;
}

/**
 * Where "Talk to Claude about this" points for a Call Sheet row. Pure.
 *   { talkUrl, talkKind: 'asker' }       the live session that asked (fresh, from findAskingSessionUrl)
 *   { talkUrl, talkKind: 'session' }     a session the sync created earlier (opts.talks[card], must pass isSessionUrl)
 *   { talkUrl, talkKind: 'new-chat' }    fallback: a new chat link with the card typed in
 * `needsSession` is true when the sync should create a session (no asker, no earlier talk session).
 */
function resolveTalkUrl(row, opts = {}) {
  const card = row && row.card;
  if (row && isSessionUrl(row.sessionUrl)) return { talkUrl: row.sessionUrl, talkKind: 'asker', needsSession: false };
  const made = opts.talks && card ? opts.talks[card] : null;
  if (isSessionUrl(made)) return { talkUrl: made, talkKind: 'session', needsSession: false };
  const url = CARD_ID_STRICT.test(String(card || '')) ? newChatUrl(card, (row && (row.question || row.title)) || '') : null;
  return { talkUrl: url, talkKind: url ? 'new-chat' : null, needsSession: Boolean(url) };
}

module.exports = { withAskMarker, TALK_SESSION_MAX_AGE_MS, talkSeedPrompt, resolveTalkUrl, ASKING_SESSION_MAX_AGE_MS, findAskingSessionUrl, sessionUrlOf, isSessionUrl, askingSessionUrlOfIssue, newChatUrl, isChatUrl, chatUrlFor, chatPrompt, CHAT_REPO };
