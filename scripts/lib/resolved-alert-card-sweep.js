'use strict';

/**
 * resolved-alert-card-sweep.js — BRO-4487. A card filed by owner-alert-router
 * should not outlive the condition it was filed for. resolveCondition() is a
 * synchronous, local ledger write with dozens of callers, so cancelling the
 * Linear card there would put a network round trip inside every caller; this
 * pure selector feeds a separate sweep (scripts/sweep-resolved-alert-cards.js)
 * instead. Measured 2026-10-01: 25 open router cards whose condition was
 * already resolved in data/audit/alert-ledger.json.
 *
 * Deliberately narrow (second-opinion, 2026-10-02): the router's duplicate
 * check matches a conditionKey anywhere in an issue's text, so the ledger can
 * point a condition at a human-filed design card (BRO-3030 is linked to 8
 * conditions). A card is only eligible when ALL hold:
 *   - the ledger condition is resolved and names the card,
 *   - no OPEN condition in the ledger names the same card,
 *   - the card's own description carries the router's auto-filed line for
 *     exactly this conditionKey (it was filed FOR this condition),
 *   - it is still waiting (backlog/unstarted), never started,
 *   - nobody has commented on it (no session or person has touched it),
 *   - the condition does not clear by ageing (clearsByAgeing, BRO-10361).
 */

const AUTO_FILED_LINE = 'Auto-filed by owner-alert-router (condition: ';
// BRO-5168: owner-alert-router's START-NOW cards carry this line instead.
const START_NOW_FILED_LINE = 'Filed by owner-alert-router (START-NOW; condition: ';
// BRO-5480: dispatch-at-filing cards carry DISPATCH_AT_FILING_MARKER
// ("… for dispatch-at-filing (BRO-4054; condition: KEY)"). red-first only
// follows up on its own prefixes and treats the dispatch stamp as
// "dispatched", so an untouched one (never picked up: Mac off, cap reached)
// was never closed by anything. The same untouched rules below apply.
const { DISPATCH_AT_FILING_MARKER } = require('./linear-drain-parked');
const filedForCondition = (desc, key) =>
  desc.includes(`${AUTO_FILED_LINE}${key})`)
  || desc.includes(`${START_NOW_FILED_LINE}${key})`)
  || (desc.includes(DISPATCH_AT_FILING_MARKER) && desc.includes(`condition: ${key})`));

/** PURE. Map identifier -> {resolved: [keys], open: [keys]} from the ledger. */
function cardConditionIndex(ledger) {
  const index = new Map();
  for (const [key, c] of Object.entries((ledger && ledger.conditions) || {})) {
    if (!c || !c.linearIdentifier) continue;
    const entry = index.get(c.linearIdentifier) || { resolved: [], open: [] };
    (c.status === 'open' ? entry.open : entry.resolved).push(key);
    index.set(c.linearIdentifier, entry);
  }
  return index;
}

/** PURE. Ledger-side candidates: cards whose every linked condition is resolved. */
function ledgerCandidates(ledger) {
  const out = [];
  for (const [identifier, e] of cardConditionIndex(ledger)) {
    if (e.open.length === 0 && e.resolved.length === 1) out.push({ identifier, conditionKey: e.resolved[0] });
  }
  return out;
}

/**
 * BRO-10361. PURE. Conditions whose "resolved" is not evidence of a fix: they are raised by counting
 * events inside a time window, so they clear by themselves when the oldest event leaves it. A card
 * filed for one must outlive that, or the signal is thrown away with nothing fixed. Measured by
 * replaying the armed Codex repeat-rejection alarm over the real notes of Dec 25 to 30 2026: card
 * filed 12-27 23:37Z, condition cleared 12-28 08:37Z, cause fixed 12-29 00:33Z. By key, not by a
 * line in the card: Linear escapes description text and a reused card never gains new lines.
 * A filer adds its own predicate here; everything else keeps the cancel (18 sweep cancels in the
 * 30 days before this, 18 different conditions, none filed again).
 */
const AGEING_KEY_TESTS = Object.freeze([require('./codex-lane-health.js').isRepeatRejectionKey]);
const clearsByAgeing = (conditionKey) => AGEING_KEY_TESTS.some((t) => t(String(conditionKey || '')));

const DAY_MS = 86400000;

// Opening-night routine logs ("Opening-night watch 2026-10-06"): one card per
// night, commented on during the night, never closed by the routine. Over
// once the night is LOG_DONE_DAYS old and nobody has touched the card since.
const LOG_TITLE_RE = /^Opening-night (watch|audit) (\d{4}-\d{2}-\d{2})$/;
const LOG_DONE_DAYS = 3;

/** PURE. Cancel reason for a finished routine log card, or null. */
function routineLogCancelReason(issue, now) {
  const m = String((issue && issue.title) || '').trim().match(LOG_TITLE_RE);
  if (!m) return null;
  const type = issue.state && issue.state.type;
  if (type !== 'backlog' && type !== 'unstarted') return null;
  const night = Date.parse(`${m[2]}T23:59:59Z`);
  const touched = Date.parse(issue.updatedAt || '');
  if (!Number.isFinite(night) || !Number.isFinite(touched)) return null;
  if ((now - night) / DAY_MS < LOG_DONE_DAYS || (now - touched) / DAY_MS < LOG_DONE_DAYS) return null;
  return `Routine ${m[1]} log for ${m[2]}: the night is over and the card has had no activity for ${LOG_DONE_DAYS}+ days. Sweep (BRO-4956 follow-up).`;
}

// The daily dispatch probe (autofix-canary.js): one card per day, its verdict kept in the probe's own ledger from the
// marker and the job, never from the card. A probe whose job never ran left its card open for good, because every other
// lane must skip it (BRO-8798, BRO-10017): 4 were open on 2026-12-31 and read as one alert filed four times (BRO-8774).
const CANARY_TITLE_RE = /^CANARY: touch data\/audit\/canary-(\d{4}-\d{2}-\d{2})\.marker$/;
const CANARY_IDLE_MS = 4 * 3600000;

/** PURE. Cancel reason for a dispatch probe whose day is over, or null. A started one gets a day more to finish. */
function canaryCancelReason(issue, now) {
  const m = String((issue && issue.title) || '').trim().match(CANARY_TITLE_RE);
  if (!m) return null;
  const daysOver = Math.round((Date.parse(new Date(now).toISOString().slice(0, 10)) - Date.parse(m[1])) / DAY_MS);
  const type = issue.state && issue.state.type;
  const waiting = type === 'backlog' || type === 'unstarted';
  if (!(waiting ? daysOver >= 1 : type === 'started' && daysOver >= 2)) return null;
  if (!(now - Date.parse(issue.updatedAt || '') >= CANARY_IDLE_MS)) return null;
  return `Dispatch probe for ${m[1]}: its day is over and the probe's own ledger holds the verdict, so nothing is left to do here. Sweep (BRO-8774).`;
}

/**
 * PURE. Given the live issue for a ledger candidate, is it safe to cancel?
 * @returns {string|null} null when eligible, else the reason it is skipped
 */
function skipReason(issue, conditionKey) {
  if (!issue) return 'issue-not-found';
  const type = issue.state && issue.state.type;
  if (type !== 'backlog' && type !== 'unstarted') return `state-${type || 'unknown'}`;
  const desc = String(issue.description || '');
  if (!filedForCondition(desc, conditionKey)) return 'not-filed-for-this-condition';
  if (clearsByAgeing(conditionKey)) return 'clears-by-ageing';
  // A repeat-filing note (linear-issue-create reuseOpenTwin) is not activity.
  const comments = ((issue.comments && issue.comments.nodes) || []).filter((c) => !/^Filed again on /.test(String((c && c.body) || '')));
  if (comments.length > 0) return 'has-comments';
  return null;
}

function cancelReason(conditionKey) {
  return `Alert condition ${conditionKey} has cleared (resolved in alert-ledger.json); this auto-filed card had no activity. BRO-4487 sweep.`;
}

/**
 * PURE. Was this canceled card canceled by this sweep for this condition? The
 * sweep's cancel posts "Canceled: <cancelReason(conditionKey)>" (linear-brain
 * --cancel-reason). A card a person canceled is a decision and keeps its
 * ledger pointer, so only the sweep's own cancels qualify (BRO-5261).
 */
function canceledBySweep(issue, conditionKey) {
  if (!issue || (issue.state && issue.state.type) !== 'canceled') return false;
  const want = `Canceled: ${cancelReason(conditionKey)}`;
  return ((issue.comments && issue.comments.nodes) || []).some((c) => String((c && c.body) || '').includes(want));
}

module.exports = { AUTO_FILED_LINE, clearsByAgeing, cardConditionIndex, ledgerCandidates, skipReason, cancelReason, canceledBySweep, routineLogCancelReason, canaryCancelReason };
