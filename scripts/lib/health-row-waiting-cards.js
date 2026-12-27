/**
 * health-row-waiting-cards.js (BRO-9840): what happens to a Paused "BSC Daily:" card while its row has
 * to stay gone (health-row-history.js). Without this a card either sat Paused through a failed fix until
 * its date, or passed its date while the check still said "too early", and the picker sent worker after
 * worker to a card none of them could close.
 *   handoff  the row came back after the card's newest RECHECK-AFTER stamp: the fix did not hold
 *   restamp  the row is gone but the stamp falls before the check can pass: move the date
 * Pure decision; scripts/sweep-recovered-alert-cards.js runs it daily.
 */
'use strict';

const { historyKey, rowRecord, quietWait, recheckDay, isoDay, QUIET_DAYS } = require('./health-row-history.js');
const { RECHECK_AFTER_RE, parseRecheckAfter } = require('./recheck-stamp.js');
const { isHeldForHandoff } = require('./recheck-past-date.js');
const { RECHECK_HANDOFF_MARKER } = require('./recheck-stamp.js');

const DAY_MS = 86400000;
const RESTAMP_AHEAD_MS = 2 * DAY_MS; // restamp just before the old date, so one card gets one note per return
const ROW_CMD_RE = /check-health-row-absent\.js --row-b64 ([A-Za-z0-9_-]{1,200})/g;

/** The one health row a card's own description verifies, or null (a folded card names several). */
function rowOfCard(description) {
  const tokens = new Set([...String(description || '').replace(/\\([_*-])/g, '$1').matchAll(ROW_CMD_RE)].map((m) => m[1]));
  return tokens.size === 1 ? Buffer.from([...tokens][0], 'base64url').toString('utf8') : null;
}

/** @returns {null | {action:'handoff'|'restamp', row, why?, comment?}} comments: [{body, createdAt}] in any order */
function decideWaitingCard({ issue, comments, snapshot, history, nowMs = Date.now() }) {
  if (!issue || !issue.state || issue.state.name !== 'Paused' || isHeldForHandoff(issue.description)) return null;
  const row = rowOfCard(issue.description);
  const rec = row && rowRecord(history, row);
  if (!rec) return null;
  const nodes = (comments || []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt))).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const at = nodes.findIndex((c) => RECHECK_AFTER_RE.test(String(c.body || '')));
  if (at === -1) return null;
  const stampedMs = Date.parse(nodes[at].createdAt);
  const listed = [...(snapshot.errors || []), ...(snapshot.warns || [])].some((r) => r && historyKey(r.name) === historyKey(row));
  if (listed) {
    if (Date.parse(rec.returnedAt) <= stampedMs) return null; // never went away since the stamp: its date decides
    if (nodes.slice(0, at).some((c) => String(c.body || '').trimStart().startsWith(RECHECK_HANDOFF_MARKER))) return null;
    return { action: 'handoff', row, why: `The problem came back on ${rec.returnedAt.slice(0, 10)}, after the last fix (paused ${isoDay(stampedMs)}). ${rec.times > 1 ? `It has now appeared ${rec.times} separate times since ${rec.firstEver.slice(0, 10)}, so the` : 'The'} fix did not reach the cause.` };
  }
  const wait = quietWait(history, row, nowMs);
  const day = wait && recheckDay(wait);
  const dueMs = parseRecheckAfter(nodes[at].body);
  if (!wait || dueMs - nowMs > RESTAMP_AHEAD_MS || Date.parse(`${day}T00:00:00Z`) <= dueMs) return null;
  return { action: 'restamp', row, comment: `RECHECK-AFTER: ${day}\nThe problem is gone from the daily check but was last listed ${isoDay(wait.lastSeenMs)}. It counts as fixed after ${QUIET_DAYS} days without coming back, so the re-check moves to that date (BRO-9840). If it returns first, this card goes back to a worker the same day.` };
}

module.exports = { rowOfCard, decideWaitingCard };
