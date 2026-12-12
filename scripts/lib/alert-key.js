/**
 * alert-key.js — one card per alert condition (BRO-8794, plan BRO-8774 step 2).
 *
 * A filer that knows WHICH condition it is reporting passes `conditionKey` to
 * createLinearIssue() (scripts/lib/linear-issue-create.js). The key names the
 * failing entity (show id, workflow, row), never a date or a run. The card
 * carries one line `ALERT-KEY: ak<12 hex>`; a later filing with the same key
 * finds that card and adds to it instead of opening a second one.
 *
 * Why a hash and not the key itself: Linear backslash-escapes punctuation
 * (`- . _ [ ]`) when it stores a description (BRO-4623), so a raw key like
 * `tour-candidate:a-christmas-carol` reads back as `tour\-candidate:...` and
 * a `description contains` lookup misses it. `ak` + hex survives the round trip
 * unchanged. The readable key goes on a second line for people.
 *
 * Pure helpers only; the Linear lookup lives in linear-issue-create.js.
 */

'use strict';

const crypto = require('crypto');

const KEY_LINE_PREFIX = 'ALERT-KEY: ';
const TOKEN_RE = /^ak[0-9a-f]{12}$/;
// A closed card this recent is reopened when its condition recurs; older ones
// are history and the recurrence gets a fresh card.
const REOPEN_WINDOW_DAYS = 90;

/** Normalised readable key: lower case, whitespace collapsed. Throws on empty. */
function normalizeConditionKey(key) {
  const k = String(key == null ? '' : key).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!k) throw new Error('conditionKey must be a non-empty string');
  return k;
}

/** `ak` + first 12 hex of sha1(normalised key). Same key, same token, everywhere. */
function alertKeyToken(key) {
  return `ak${crypto.createHash('sha1').update(normalizeConditionKey(key)).digest('hex').slice(0, 12)}`;
}

/** The marker string a Linear `description contains` query looks for. */
function keyLine(token) {
  return `${KEY_LINE_PREFIX}${token}`;
}

/** Body with the key lines appended once (idempotent). */
function stampBody(body, key) {
  const token = alertKeyToken(key);
  const b = String(body || '');
  if (b.includes(keyLine(token))) return b;
  // The readable key is for people; backticks keep Linear from escaping it oddly.
  return `${b}\n\n${keyLine(token)}\nalert-condition: \`${normalizeConditionKey(key).slice(0, 200)}\``.trim();
}

/** Undo Linear's backslash-escaping of markdown punctuation (same set as linear-dispatch.js). */
function unescapeMarkdown(s) {
  return String(s || '').replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, '$1');
}

/** Does this description carry exactly this token (not a longer token that starts with it)? */
function carriesToken(description, token) {
  const re = new RegExp(`(?:^|\\n)\\s*${KEY_LINE_PREFIX}${token}(?![0-9a-z])`);
  return re.test(unescapeMarkdown(description));
}

/**
 * PURE. Given the cards a key lookup returned, what should the funnel do?
 *   { action: 'note',   card }  an open card has this key: add to it
 *   { action: 'reopen', card }  a Done (completed) card closed within the window: reopen it
 *   { action: 'file',   previous? } nothing usable: file a new card
 * A canceled or duplicate card is never reopened: cancel can be a person's
 * "won't fix", and reopening it would overturn that. The new card then names it.
 * Open beats closed; among each, the most recently updated wins.
 */
function decideKeyedAction(cards, token, { now = Date.now(), reopenWindowDays = REOPEN_WINDOW_DAYS } = {}) {
  const hits = (cards || []).filter((c) => c && carriesToken(c.description, token));
  const byRecent = (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
  const type = (c) => (c.state && c.state.type) || '';
  const open = hits.filter((c) => !['completed', 'canceled', 'duplicate'].includes(type(c))).sort(byRecent);
  if (open.length) return { action: 'note', card: open[0], extraOpen: open.slice(1) };
  const done = hits.filter((c) => type(c) === 'completed').sort(byRecent);
  const recentDone = done.find((c) => now - Date.parse(c.completedAt || c.updatedAt || 0) <= reopenWindowDays * 86400000);
  if (recentDone) return { action: 'reopen', card: recentDone };
  const previous = hits.sort(byRecent)[0] || null;
  return previous ? { action: 'file', previous } : { action: 'file' };
}

module.exports = {
  KEY_LINE_PREFIX, TOKEN_RE, REOPEN_WINDOW_DAYS,
  normalizeConditionKey, alertKeyToken, keyLine, stampBody, unescapeMarkdown, carriesToken, decideKeyedAction,
};
