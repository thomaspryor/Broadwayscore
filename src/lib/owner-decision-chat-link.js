// BRO-9074: the owner answers decisions by talking to Claude, never by reading Linear. When the asking
// session is gone (most decisions older than a week), the email links a NEW Claude Code chat on this repo
// with a prompt already typed in (https://claude.ai/code/new?repo=..&q=.., documented "Start a session
// from a link"; works in the iPhone app and the browser). The owner taps Send and the chat reads the card,
// explains it, answers questions and records the pick. Used by
// scripts/lib/owner-decision-session-link.js (email digests) and src/app/api/owner-decision (answer pages).
// Plain CJS so scripts can require it.
const CHAT_REPO = 'thomaspryor/Broadwayscore';
const CHAT_BASE = `https://claude.ai/code/new?repo=${CHAT_REPO}&q=`;
const CARD_ID_RE = /^BRO-\d{1,6}$/;
const NEW_CHAT_STRICT = /^https:\/\/claude\.ai\/code\/new\?repo=thomaspryor\/Broadwayscore&q=[A-Za-z0-9\-_.!~*()%]+$/;

function chatPrompt(identifier, title) {
  // Code points, not UTF-16 units: a cut emoji makes encodeURIComponent throw (ship-check, Codex).
  const t = Array.from(String(title || '').replace(/\s+/g, ' ').replace(/^DECISION NEEDED:\s*/i, '').trim()).slice(0, 200).join('');
  return `I tapped this in my email about ${identifier}${t ? ` ("${t}")` : ''}. `
    + `Read that Linear card and its comments as they stand now, then tell me in plain English, short enough for my phone: `
    + `what it needs from me, each option with its upside and downside, your recommendation, and what happens if I do nothing. `
    + `Then answer my questions. When I pick, record it with scripts/record-owner-answer.js, tell me it was saved (or plainly what is still blocked if it refuses), and carry it out.`;
}

/** A new Claude chat about card `identifier`, or null when there is no valid card id. Never throws. */
function newChatUrl(identifier, title = '') {
  const id = String(identifier || '').trim();
  if (!CARD_ID_RE.test(id)) return null;
  try {
    return CHAT_BASE + encodeURIComponent(chatPrompt(id, title)).replace(/'/g, '%27');
  } catch {
    try { return CHAT_BASE + encodeURIComponent(chatPrompt(id, '')); } catch { return null; }
  }
}

/**
 * One new Claude chat for decisions the email could not list one by one ("+N more waiting").
 * `identifiers` are the cut cards it knows; the chat also finds any other card waiting on the owner.
 */
function moreChatUrl(identifiers = [], shownIdentifiers = []) {
  const clean = (list) => [...new Set((list || []).map((x) => String(x || '').trim()).filter((x) => CARD_ID_RE.test(x)))];
  const ids = clean(identifiers).slice(0, 40);
  const shown = clean(shownIdentifiers).filter((x) => !ids.includes(x)).slice(0, 20);
  const prompt = `My morning email had more decisions waiting on me than it could show. `
    + (ids.length ? `Start with these: ${ids.join(', ')}. Then look for any other Linear card still waiting on my decision that the email did not show. ` : `Find the Linear cards still waiting on my decision, oldest first. `)
    + (shown.length ? `The email already showed ${shown.join(', ')}, so skip those. ` : '')
    + `Take me through them one at a time: for each, in plain English short enough for my phone, what it needs from me, the options with upside and downside, your recommendation, and what happens if I do nothing. `
    + `If one has no card (for example a question left in a session on my Mac), say so plainly instead of guessing. `
    + `Answer my questions. When I pick, record it with scripts/record-owner-answer.js and tell me it was saved, or plainly what is still blocked, then carry it out and move to the next.`;
  try { return CHAT_BASE + encodeURIComponent(prompt).replace(/'/g, '%27'); } catch { return null; }
}

/** True only for a new-chat URL this module builds. */
function isNewChatUrl(url) { return typeof url === 'string' && NEW_CHAT_STRICT.test(url); }

module.exports = { newChatUrl, moreChatUrl, isNewChatUrl, chatPrompt, CHAT_REPO };
