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
  const sorted = [...comments].filter((c) => c && c.body).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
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
  try { return findAskingSessionUrl(((issue && issue.comments && issue.comments.nodes) || []), opts); } catch { return null; }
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

module.exports = { ASKING_SESSION_MAX_AGE_MS, findAskingSessionUrl, sessionUrlOf, isSessionUrl, askingSessionUrlOfIssue, newChatUrl, isChatUrl, chatUrlFor, chatPrompt, CHAT_REPO };
