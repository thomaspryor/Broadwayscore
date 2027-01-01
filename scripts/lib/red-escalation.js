'use strict';
const { TERMINAL_STATE_TYPE_SET } = require('./linear-state-types.js');
/**
 * red-escalation.js — BRO-7102: when one main-red signature stays red, put its
 * EXISTING card in front of a worker instead of raising a new alert.
 *
 * Before: route-main-streak-signatures.js raised 'test-yml:main-streak-escalation'
 * at streak >= 4 with disposition 'human'. 'human' is page-gated (BRO-4141), so it
 * was downgraded to the digest every time and never dispatched anything (218
 * notifications, BRO-7048 parked). Meanwhile the per-signature card that could
 * fix it sat where it fell: Medium Todo (the cloud worker takes P0/P1 only),
 * Paused, or waiting on the Mac-only red-first pass while the Mac was off.
 *
 * Now: each still-failing signature whose ledger incident is ESCALATION_HOURS
 * old gets its own card bumped to High, moved to Todo when a worker paused it,
 * and stamped with a fresh START-NOW line plus a START-NOW-SINCE stamp, which
 * the cloud board worker (cloud-worker-pick.js isStartNow) takes on its next
 * firing. The Mac lane had the first ESCALATION_HOURS; after that both lanes
 * may take it, and both only take an unstarted card, so a claim by one moves
 * it out of the other's reach. Never a new card, never a new condition key.
 *
 * Kill switch: RED_ESCALATION_DISABLED=true.
 */

const ESCALATION_HOURS = 6;
// BRO-7102 recheck: a signature that breaks AGAIN while its card sits In Review,
// Paused or Backlog never reaches the red-first fast path (it takes unstarted
// cards only), so it waited the full ESCALATION_HOURS with nobody on it: the
// 2026-11-17 E2E visual-regression red ran 9.3h (BRO-7268 In Review since
// 11-10; escalated at 7.0h, fixed 1.5h later). Such a card is put in front
// after one hour instead. An unstarted card keeps ESCALATION_HOURS: the Mac
// red-first pass already has it.
const PARKED_CARD_ESCALATION_HOURS = 1;
const PARKED_STATE_TYPES = new Set(['started', 'backlog']);
// Re-stamp at most this often per signature (a card a worker took and paused
// again is put back in front once a day, not on every red push).
const RESTAMP_HOURS = 24;
// A started card touched this recently is being worked: leave it alone.
const ACTIVE_WORK_HOURS = 6;
const HOUR_MS = 60 * 60 * 1000;
const HIGH_PRIORITY = 2;
const START_NOW_LINE_RE = /^\s*START-NOW\s*:.*$/gim;
const START_NOW_SINCE_RE = /^\s*START-NOW-SINCE\s*:.*$/gim;
const NO_DISPATCH_RE = /^\s*NO-DISPATCH\s*:/im;
const HOLD_HISTORY_REASONS = new Set(['awaiting-owner', 'recheck-pending', 'reclaimed-to-backlog', 'backlog-unexplained']);
// Holds that keep the priority bump but get no START-NOW: another cloud attempt
// would hit the same wall the last one reported.
const NO_STAMP_HISTORY_REASONS = new Set(['paused-repeatedly', 'lane-unworkable', 'other-repo']);

/**
 * PURE. Should this open red-signature condition put its card in front now?
 * @param {{condition: object, card: (object|null), nowMs: number, env?: object}} p
 *   condition: the alert-ledger entry (incidentOpenedAt, linearIdentifier, escalatedAt)
 *   card: { identifier, priority, description, updatedAt, state: { type, name } } or null
 *   historyReason: cloud-worker-pick historySkipReason() for the card's comments, if read
 * @returns {{escalate: boolean, reason: string, ageHours: (number|null)}}
 */
function decideRedEscalation({ condition, card, nowMs, env = process.env, thresholdHours = ESCALATION_HOURS, historyReason = null, comments = null }) {
  if (env && env.RED_ESCALATION_DISABLED === 'true') return { escalate: false, reason: 'kill-switch', ageHours: null };
  if (!condition || condition.status !== 'open') return { escalate: false, reason: 'not-open', ageHours: null };
  const openedMs = Date.parse(condition.incidentOpenedAt || condition.firstSeen || '');
  if (!Number.isFinite(openedMs) || !Number.isFinite(nowMs)) return { escalate: false, reason: 'no-incident-start', ageHours: null };
  const ageHours = Math.max(0, (nowMs - openedMs) / HOUR_MS);
  // Only for the short (main-red) escalations: Data Validation runs this with
  // 48h, and its cards are FILED parked, so the 1h rule would fire on filing.
  // A card a worker paused moments ago (recently-paused) keeps the full window.
  const parked = !!(card && card.state && PARKED_STATE_TYPES.has(card.state.type))
    && thresholdHours <= ESCALATION_HOURS && historyReason !== 'recently-paused';
  const effectiveHours = parked ? Math.min(thresholdHours, PARKED_CARD_ESCALATION_HOURS) : thresholdHours;
  if (ageHours < effectiveHours) return { escalate: false, reason: 'too-young', ageHours };
  const lastMs = Date.parse(condition.escalatedAt || '');
  if (Number.isFinite(lastMs) && nowMs - lastMs < RESTAMP_HOURS * HOUR_MS) return { escalate: false, reason: 'escalated-recently', ageHours };
  if (!card) return { escalate: false, reason: 'no-card', ageHours };
  // Card-side guard: the ledger escalatedAt only persists when the ledger commit
  // step's push wins, and two main runs on back-to-back pushes read the same
  // ledger. The card's own escalation comment is the state both runs can see.
  const cardLastMs = lastEscalationCommentMs(comments);
  if (cardLastMs != null && nowMs - cardLastMs < RESTAMP_HOURS * HOUR_MS) return { escalate: false, reason: 'escalated-recently-card', ageHours };
  const type = card.state && card.state.type;
  if (TERMINAL_STATE_TYPE_SET.has(type)) return { escalate: false, reason: `card-${type}`, ageHours };
  const desc = String(card.description || '');
  // A person's hold (PARKED line) or a NO-DISPATCH marker is the owner's call; leave it.
  // BRO-7595: the filer's own "PARKED: Auto-filed by ..." line is not a hold (stampStartNow clears it).
  if (require('./headless-dispatchability.js').hasHeldParkLine(desc)) return { escalate: false, reason: 'owner-held', ageHours };
  if (NO_DISPATCH_RE.test(desc)) return { escalate: false, reason: 'no-dispatch-marker', ageHours };
  // cloud-worker-pick historySkipReason holds that are someone else's call: the
  // owner (awaiting-owner), a RECHECK-AFTER date (recheck-pending), or a person
  // reading the history after the reclaim sweep sent it to Backlog
  // (reclaimed-to-backlog, backlog-unexplained). Leave those cards alone.
  if (HOLD_HISTORY_REASONS.has(historyReason)) return { escalate: false, reason: historyReason, ageHours };
  if (type === 'started') {
    const touchedMs = Date.parse(card.updatedAt || '');
    if (Number.isFinite(touchedMs) && nowMs - touchedMs < ACTIVE_WORK_HOURS * HOUR_MS) return { escalate: false, reason: 'being-worked', ageHours };
  }
  return { escalate: true, reason: parked && ageHours < thresholdHours ? 'red-on-parked-card' : 'red-too-long', ageHours };
}

// A lowercase hyphenated tag, so cloud-worker-pick isMachineComment (MACHINE_TAG_RE)
// reads it as automation: it must never count as a person answering a pause.
const ESCALATION_COMMENT_PREFIX = '[red-escalation]';

/** PURE. Newest createdAt (ms) of an escalation comment this script wrote, or null. */
function lastEscalationCommentMs(comments) {
  let best = null;
  for (const c of comments || []) {
    if (!c || !String(c.body || '').startsWith(ESCALATION_COMMENT_PREFIX)) continue;
    const ms = Date.parse(c.createdAt || '');
    if (Number.isFinite(ms) && (best == null || ms > best)) best = ms;
  }
  return best;
}

/**
 * PURE. The card description with one fresh START-NOW / START-NOW-SINCE pair at
 * the top (older pairs removed, so the stamp the cloud worker reads is this one).
 */
// What the START-NOW line and escalation comment say has been failing. The
// main-streak runner keeps this default; other conditions (BRO-7130: one
// failing Data Validation audit) pass their own words.
const DEFAULT_SUBJECT = 'main has been red on this signature';

function stampStartNow(description, { ageHours, nowIso, subject = DEFAULT_SUBJECT, why = null }) {
  let body = String(description || '').replace(START_NOW_LINE_RE, '').replace(START_NOW_SINCE_RE, '').replace(/^\n+/, '');
  // BRO-7595: the filer's PARKED line blocks every worker (cloud-worker-pick PARKED_SENTINEL), so a
  // START-NOW under it is never taken. Clear it the way filing straight into Todo does.
  if (require('./headless-dispatchability.js').hasOnlyMachinePark(body)) {
    body = require('./linear-drain-parked.js').unparkDescription(body, `BRO-7595 red escalation ${String(nowIso || '').slice(0, 10)}`);
  }
  const hours = Math.floor(Number(ageHours) || 0);
  return `START-NOW: ${why || `${subject} for ${hours}h (BRO-7102 escalation)`}\nSTART-NOW-SINCE: ${nowIso}\n\n${body}`;
}

/**
 * PURE. A `START-NOW: <why>` line typed in a COMMENT did nothing: the worker reads it only in the description of a High or
 * Urgent Todo card (BRO-10433: seven such comments in three weeks, one card waited nine days). -> the Linear input that
 * makes it count, { warn } when it cannot, or null when the comment has no such line.
 */
function startNowFromComment({ comment, description, priority, stateType, nowIso }) {
  const m = /^[ \t]*START-NOW[ \t]*:[ \t]*(.*)$/im.exec(String(comment || ''));
  if (!m) return null;
  if (stateType !== 'unstarted') return { warn: 'START-NOW does nothing here: the worker takes it only from a Todo card. Add --state Todo.' };
  if (NO_DISPATCH_RE.test(String(description || ''))) return { warn: 'START-NOW does nothing here: the description has a NO-DISPATCH line.' };
  if (typeof description !== 'string') return { warn: 'START-NOW was not applied: the card\'s description could not be read.' };
  if (require('./headless-dispatchability.js').hasHeldParkLine(description)) return { warn: 'START-NOW does nothing here: a PARKED line in the description holds the card. Settle that first.' };
  const p = Number(priority);
  const input = { description: stampStartNow(description, { nowIso, why: m[1].trim().slice(0, 200) || 'see the newest comment' }) };
  if (!(p >= 1 && p <= HIGH_PRIORITY)) input.priority = HIGH_PRIORITY;
  return { input };
}

/**
 * PURE. The Linear issueUpdate input for an escalation, and what it changes.
 * @param {{card: object, ageHours: number, nowIso: string, todoStateId: (string|null), pickable: boolean}} p
 */
function escalationUpdate({ card, ageHours, nowIso, todoStateId, pickable, subject }) {
  const input = {};
  const changes = [];
  const p = Number(card.priority);
  if (!(p >= 1 && p <= HIGH_PRIORITY)) { input.priority = HIGH_PRIORITY; changes.push(`priority ${p || 'none'} -> High`); }
  // Backlog/Paused, or a started card nobody touched for ACTIVE_WORK_HOURS (stuck):
  // the cloud worker only takes unstarted cards, so put it back in Todo.
  if (card.state && (card.state.type === 'backlog' || card.state.type === 'started') && todoStateId) { input.stateId = todoStateId; changes.push(`${card.state.name || 'backlog'} -> Todo`); }
  if (pickable) { input.description = stampStartNow(card.description, { ageHours, nowIso, subject }); changes.push('START-NOW stamped'); }
  return { input, changes };
}

module.exports = {
  ESCALATION_HOURS, PARKED_CARD_ESCALATION_HOURS, RESTAMP_HOURS, ACTIVE_WORK_HOURS, HIGH_PRIORITY, DEFAULT_SUBJECT,
  ESCALATION_COMMENT_PREFIX, HOLD_HISTORY_REASONS, NO_STAMP_HISTORY_REASONS,
  decideRedEscalation, stampStartNow, startNowFromComment, escalationUpdate, lastEscalationCommentMs,
};
