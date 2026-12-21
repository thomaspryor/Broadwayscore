'use strict';
/**
 * owner-ask-chat-first.js (BRO-9470): board asks reach the owner in the project chat first.
 *
 * Tom (2026-12-16): every new ask should arrive as a one-tap decision card in a project thread,
 * with the email only as a backup after 5 hours unanswered there. GitHub cannot post into the
 * project chat, so the project coordinator polls `call-sheet-rows.js --not-in-chat`, starts a
 * thread per ask, and that thread marks the card with `mark-ask-in-chat.js`. The email job then
 * holds the ask:
 *
 *   posted in the chat  -> hold until CHAT_WAIT_MS after the post, then email as a backup
 *   not posted yet      -> hold until GRACE_MS after this job first saw the ask (a "seen" marker
 *                          comment), so the coordinator has time to post it, then email anyway
 *   never longer than GRACE_MS + CHAT_WAIT_MS after the seen marker, whatever else is on the card.
 * Fail-open rules, so a dead chat path or a Linear write failure never silences an ask (Tom,
 * Dec 16: "only stop the source if you know the source will come here instead"):
 *   - the caller emails at once when it cannot write the seen marker
 *   - a card whose comment page is full (markers may be cut off) is never held
 * The ask's own clock cannot be read from the card: workers usually add DECISION NEEDED by
 * editing the description, which leaves no timestamp, so the seen marker is the clock.
 *
 * Kill switch: OWNER_ASK_CHAT_FIRST_DISABLED=true (emails go out at once, as before).
 * Pure; every marker is a card comment, so the job stays stateless.
 */
const crypto = require('crypto');

const CHAT_WAIT_MS = 5 * 60 * 60 * 1000;
const GRACE_MS = 2 * 60 * 60 * 1000;
const SEEN_PREFIX = 'Owner ask seen, waiting for the project chat. Chat-first ref OAS';
const POSTED_PREFIX = 'Owner ask posted to the project chat as a decision card. Chat-first ref OAC';
// Matched by owner-decision-quiet-period.js so these comments never count as someone working the card.
const MARKER_RE = /Chat-first ref OA[SC]/;
// The email job reads comments(first: 100); a full page may have cut a marker off.
const COMMENT_PAGE = 100;

/** Changes whenever the card asks something new (same hash as the Call Sheet row revision). */
function revisionOf(question) {
  return crypto.createHash('sha256').update(String(question || '')).digest('hex').slice(0, 12);
}

const bodyOf = (c) => String((c && c.body) || '');

/** Earliest comment carrying `prefix + rev`, as ms, or null. */
function markerAt(comments, prefix, rev) {
  let best = null;
  for (const c of comments || []) {
    if (!bodyOf(c).includes(`${prefix}${rev}`)) continue;
    const t = Date.parse(c.createdAt);
    if (Number.isFinite(t) && (best == null || t < best)) best = t;
  }
  return best;
}

function postedAt(comments, rev) { return markerAt(comments, POSTED_PREFIX, rev); }
function seenAt(comments, rev) { return markerAt(comments, SEEN_PREFIX, rev); }

function seenComment(rev) {
  return `${SEEN_PREFIX}${rev}\n\nThe decision email waits up to ${GRACE_MS / 3600000} hours for this ask to be posted in the project chat as a one-tap card, then up to ${CHAT_WAIT_MS / 3600000} hours for an answer there, and only then emails the owner as a backup (BRO-9470).`;
}

function postedComment(rev, threadUrl) {
  return `${POSTED_PREFIX}${rev}\n\nThread: ${threadUrl}\nIf it is still unanswered ${CHAT_WAIT_MS / 3600000} hours from now, the owner gets the email as a backup (BRO-9470).`;
}

/**
 * Should the per-ask email wait? Returns null (send now) or {reason, detail, needsSeenMark}.
 * needsSeenMark: the caller must write seenComment(rev); if that write fails it must send now.
 */
function chatFirstHold({ comments, question, now = Date.now(), env = process.env }) {
  if (String(env.OWNER_ASK_CHAT_FIRST_DISABLED || '') === 'true') return null;
  const list = comments || [];
  if (list.length >= COMMENT_PAGE) return null;
  const rev = revisionOf(question);
  const seen = seenAt(list, rev);
  const posted = postedAt(list, rev);
  if (seen != null && now - seen >= GRACE_MS + CHAT_WAIT_MS) return null;
  if (posted != null) {
    if (now - posted < CHAT_WAIT_MS) return { reason: 'in-chat', detail: `posted to the project chat ${Math.round((now - posted) / 60000)} min ago; the email waits for an answer there until ${CHAT_WAIT_MS / 3600000}h after the post`, needsSeenMark: false };
    return null;
  }
  if (seen == null) return { reason: 'waiting-for-chat', detail: 'first seen now; waiting for the project chat to post it', needsSeenMark: true };
  if (now - seen < GRACE_MS) return { reason: 'waiting-for-chat', detail: `seen ${Math.round((now - seen) / 60000)} min ago and not yet in the project chat; emails at ${GRACE_MS / 3600000}h`, needsSeenMark: false };
  return null;
}

module.exports = { CHAT_WAIT_MS, GRACE_MS, COMMENT_PAGE, SEEN_PREFIX, POSTED_PREFIX, MARKER_RE, revisionOf, postedAt, seenAt, seenComment, postedComment, chatFirstHold };
