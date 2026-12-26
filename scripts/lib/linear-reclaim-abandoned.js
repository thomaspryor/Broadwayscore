/**
 * linear-reclaim-abandoned — decide which started Linear cards a dead session
 * left behind, so the hourly sweep can hand them back to the board (BRO-5100).
 *
 * WHY: a worker claims a card (linear-session.js claim moves it to In
 * Progress) before working it. When that session dies (container reclaimed,
 * session killed, Codex run aborted) nothing moves the card again, and every
 * picker skips started cards (cloud-worker-pick.js takes Todo only, plus the
 * land-ref resume). The Mac's started-zombie sweep (linear-started-zombie-sweep.js)
 * reads the Mac dispatch ledger, so it never sees cloud or Codex claims. On
 * 2026-10-11, 27 cards sat In Progress 1-52 days this way and were reset by
 * hand.
 *
 * RULES (a card is reclaimed only when all hold):
 *   - started state. In Review cards are reclaimed only in the narrow case
 *     below (BRO-6085); every other In Review card belongs to the stuck-card closer.
 *   - no Linear activity for RECLAIM_IDLE_MS: neither updatedAt nor the newest
 *     comment (in case a comment does not bump updatedAt). Machine edits also
 *     bump updatedAt, which can only delay a reclaim, never cause a wrong one.
 *     48h, not 24h: an owner's Mac tab can sit on its own card for a day, and
 *     the stuck set ran 1-52 days, so little is lost.
 *   - not an owner card (👑 / OWNER title) and no NO-RECLAIM: line in the
 *     description (the opt-out for trackers and long-lived holders).
 *   - In Review cards (BRO-6085): a Mac headless worker that ends without a
 *     session report leaves the card In Review with only its "Dispatched ..."
 *     comment, and nothing else looks at it (the closer needs a passing VERIFY).
 *     Such a card goes back to Todo when ALL hold: every comment is a machine
 *     comment (dispatch, claim, earlier reclaim), there is no session report,
 *     no owner marker (hasOwnerMarker, same test as the closer), and no gate
 *     evidence (PR-EVIDENCE line or runnable VERIFY: the closer's try-close
 *     owns those cards). Any human comment means someone engaged: keep.
 *   - its latest session report is not `blocked`: that report deliberately
 *     leaves the card In Progress (linear-session-reporting.js), and putting
 *     it back in Todo would make a worker hit the same blocker every ~2 days.
 *   - no LIVE land/ ref names it. A ref whose last Land run (or tip, with no
 *     run) is younger than ABANDONED_AFTER_DAYS belongs to the stranded pass
 *     and the cloud resume path (land-stranded-refs.js reopens those cards
 *     itself after HELD_CARD_DAYS). An older ref is abandoned and never routed
 *     by anything, so it does not block a reclaim; the comment names it.
 *     A ref whose age is unknown counts as live (fail safe). The caller dates a
 *     ref by the later of its last Land run and its tip commit, the same way
 *     land-stranded-refs.js decideStrandedRef dates a ref pushed after its run.
 *   - the comment thread is complete: with COMMENT_CAP comments returned the
 *     blocked report or the reclaim count might be cut off, so skip.
 *
 * Repeat reclaims: each reclaim comment carries RECLAIM_MARKER. A card already
 * reclaimed MAX_RECLAIMS times goes to Backlog with a note instead of Todo, so
 * a card that kills every session that takes it stops cycling.
 *
 * The cap (MAX_PER_RUN) limits moves, not reads: cards kept for a blocked
 * report or a live ref stay idle forever and would otherwise fill every slot.
 *
 * Pure functions only. The CLI is scripts/linear-reclaim-abandoned.js.
 */

'use strict';

const { ABANDONED_AFTER_DAYS, decideStrandedRef } = require('./land-stranded-refs.js');
const { isRealInReview, hasOwnerMarker } = require('./in-review-backlog.js');

const HOUR_MS = 60 * 60 * 1000;
const RECLAIM_IDLE_MS = 48 * HOUR_MS;
const LIVE_LAND_REF_MS = ABANDONED_AFTER_DAYS * 24 * HOUR_MS;
// BRO-9301: a land/ ref whose current tip never got a Land run is not live work.
// Nothing retries it (the stranded pass only escalates it), so it holds the card
// for a day, not ABANDONED_AFTER_DAYS. BRO-8890/BRO-8237 sat In Progress with no
// worker for 3-7 days behind refs like that.
const NO_RUN_LIVE_MS = 24 * HOUR_MS;
// BRO-9895: a land/ ref whose tip FAILED its Land run is offered to a worker for
// cloud-worker-pick.js RESUME_WINDOW_MS and to nobody after that. Holding the card
// longer only hid it: BRO-9206/9142/8322 sat 11-12 days behind refs like that.
const FAILED_RUN_LIVE_MS = 7 * 24 * HOUR_MS;

/** PURE. Did the newest Land run finish on exactly this tip without landing it? Refused or evicted, the resume picker drops both after the same week. */
function tipRunFailed({ tip, latestRun }) {
  return !!(latestRun && latestRun.status === 'completed' && latestRun.conclusion !== 'success' && tip && latestRun.head_sha === tip);
}

/** PURE. How long a ref in this state keeps its card held. */
function refLiveWindowMs(r) {
  if (r && r.noRunForTip === true) return NO_RUN_LIVE_MS;
  return r && r.failedRunForTip === true ? FAILED_RUN_LIVE_MS : LIVE_LAND_REF_MS;
}

/**
 * Did the ref's current tip never get a Land run? One rule with the stranded-ref
 * pass (decideStrandedRef's 'no-run-for-tip'): the no-run grace, an older tip's run
 * still in flight and an unknown tip age all answer false, so they keep the long window.
 * @param {{tip:string, latestRun:?object, tipCommittedAt:?string, nowMs:number}} p
 */
function tipNeverRan({ tip, latestRun, tipCommittedAt, nowMs }) {
  return decideStrandedRef({ tip, latestRun, tipCommittedAt, jobs: null, now: nowMs }).reason === 'no-run-for-tip';
}
const MAX_RECLAIMS = 2;
// BRO-6864: a `blocked` report keeps a card In Progress (a worker would hit the same
// blocker), but a blocker nobody has touched for this long is stale. The card goes to
// Backlog with the written reason, never to Todo. In Review cards are out of scope:
// they are often finished work that only lacks a PR-EVIDENCE line (the closer's job).
const STALE_BLOCKED_MS = 7 * 24 * HOUR_MS;
const MAX_PER_RUN = 40;
const COMMENT_CAP = 250;
const RECLAIM_MARKER = 'RECLAIMED-ABANDONED:';
// A "blocked" report this close to a Dispatched comment is not a verdict on the
// card (BRO-6085: BRO-5076/5150/5249 carry one in the same minute as the dispatch),
// so it must not pin the card against reclaim. MAX_RECLAIMS still caps the cycling
// if the blocker is real.
const DISPATCH_BLOCKED_WINDOW_MS = 5 * 60 * 1000;
const DISPATCH_COMMENT_RE = /^Dispatched\b/;
const NO_RECLAIM_RE = /^\s*NO-RECLAIM\s*:/im;
// Case-sensitive on purpose: owner cards are titled "👑 OWNER — ..."; a
// case-insensitive match would also catch "Owner-alert router ..." bugs.
const OWNER_CARD_RE = /\u{1F451}|^\W*OWNER\b/u;

/** Skip reason from the list fields alone (state, updatedAt, title, description), or null. */
function reclaimListSkipReason(issue, nowMs, idleMs = RECLAIM_IDLE_MS) {
  if (!issue || !issue.state || issue.state.type !== 'started') return 'not-started';
  if (/review/i.test(issue.state.name || '') && !isRealInReview(issue)) return 'in-review';
  const ms = Date.parse(issue.updatedAt);
  if (!Number.isFinite(ms)) return 'no-updated-at';
  if (nowMs - ms < idleMs) return 'recent';
  if (OWNER_CARD_RE.test(issue.title || '')) return 'owner-card';
  if (NO_RECLAIM_RE.test(issue.description || '')) return 'opted-out';
  return null;
}

/** Started cards idle past RECLAIM_IDLE_MS that pass the list rules, oldest first (uncapped: the caller caps moves). */
function findReclaimCandidates(issues, { nowMs, idleMs = RECLAIM_IDLE_MS }) {
  return (Array.isArray(issues) ? issues : [])
    .filter((iss) => reclaimListSkipReason(iss, nowMs, idleMs) == null)
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
}

/** True for a `blocked` report within DISPATCH_BLOCKED_WINDOW_MS of any Dispatched comment (either side). */
function isDispatchTimeBlocked(report, comments) {
  const { parseSessionReportStatus } = require('./linear-session-reporting.js');
  if (parseSessionReportStatus(report && report.body) !== 'blocked') return false;
  const at = Date.parse(report.createdAt);
  return comments.some((c) => c && c !== report && DISPATCH_COMMENT_RE.test(String(c.body || '').trim())
    && Math.abs(Date.parse(c.createdAt) - at) <= DISPATCH_BLOCKED_WINDOW_MS);
}

function latestSessionReportStatus(comments) {
  const { parseSessionReportStatus } = require('./linear-session-reporting.js');
  const sorted = comments
    .filter((c) => c && Number.isFinite(Date.parse(c.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  for (const c of sorted) {
    const s = parseSessionReportStatus(c.body);
    if (s != null && !isDispatchTimeBlocked(c, comments)) return s;
  }
  return null;
}

/** Dispatch receipt, claim note or an earlier reclaim note: nobody typed it. */
function isHolderOrReclaimComment(c) {
  const { HOLDER_COMMENT_RE } = require('./linear-session-reporting.js');
  const body = String((c && c.body) || '').trim();
  return HOLDER_COMMENT_RE.test(body) || body.startsWith(RECLAIM_MARKER) || body.startsWith(require('./linear-session-reporting.js').HEADLESS_END_MARKER);
}

/** Skip reason for an In Review card beyond the shared rules, or null (see header, BRO-6085). */
function inReviewSkipReason(issue, comments) {
  const commentText = comments.map((c) => c && c.body).filter(Boolean).join('\n');
  if (hasOwnerMarker({ ...issue, commentText })) return 'owner-marker';
  if (latestSessionReportStatus(comments) != null) return 'in-review-reported';
  if (!comments.every(isHolderOrReclaimComment)) return 'in-review-engaged';
  // A card with no dispatch receipt (hand-moved, or a session that never commented) is not the headless shape.
  if (!comments.some((c) => DISPATCH_COMMENT_RE.test(String((c && c.body) || '').trim()))) return 'in-review-no-dispatch';
  const { hasGateEvidence } = require('./stuck-card-closer.js');
  if (hasGateEvidence({ ...issue, comments })) return 'closer-owns';
  return null;
}

function reclaimCount(comments) {
  return comments.filter((c) => c && String(c.body || '').includes(RECLAIM_MARKER)).length;
}

/**
 * Full decision on a freshly fetched card.
 * @param {object} p
 * @param {object} p.issue - fresh card: state, updatedAt, title, description
 * @param {Array<{body:string, createdAt:string}>} p.comments - the card's comments (up to COMMENT_CAP)
 * @param {Array<{ref:string, lastActivityAt:?string, noRunForTip?:boolean}>} p.landRefs - land/ refs naming this card;
 *   lastActivityAt is the latest Land run's update time, or the tip's commit date with no run, null if unknown;
 *   noRunForTip (tipNeverRan) shortens the live window to NO_RUN_LIVE_MS
 * @param {number} p.nowMs
 * @param {number} [p.idleMs] - idle window (default RECLAIM_IDLE_MS; the stalled-session sweep passes 12h)
 * @returns {{action:'skip', reason:string} | {action:'todo'|'backlog', reclaims:number, staleRefs:string[], idleHours:number}}
 */
function reclaimDecision({ issue, comments, landRefs, nowMs, idleMs = RECLAIM_IDLE_MS }) {
  const listReason = reclaimListSkipReason(issue, nowMs, idleMs);
  if (listReason) return { action: 'skip', reason: listReason };
  const list = Array.isArray(comments) ? comments : [];
  if (list.length >= COMMENT_CAP) return { action: 'skip', reason: 'comments-truncated' };
  const newestComment = Math.max(-Infinity, ...list.map((c) => Date.parse(c && c.createdAt)).filter(Number.isFinite));
  const lastActivityMs = Math.max(Date.parse(issue.updatedAt), newestComment);
  if (nowMs - lastActivityMs < idleMs) return { action: 'skip', reason: 'recent-comment' };
  const isInReview = /review/i.test(issue.state.name || '');
  if (isInReview) {
    const why = inReviewSkipReason(issue, list);
    if (why) return { action: 'skip', reason: why };
  }
  const blocked = latestSessionReportStatus(list) === 'blocked';
  const staleBlocked = blocked && !isInReview && nowMs - lastActivityMs >= STALE_BLOCKED_MS;
  if (blocked && !staleBlocked) return { action: 'skip', reason: 'blocked-report' };
  const refs = Array.isArray(landRefs) ? landRefs : [];
  const live = refs.filter((r) => {
    const ms = Date.parse(r && r.lastActivityAt);
    return !Number.isFinite(ms) || nowMs - ms < refLiveWindowMs(r);
  });
  if (live.length) return { action: 'skip', reason: 'live-land-ref' };
  const reclaims = reclaimCount(list);
  return {
    action: staleBlocked || reclaims >= MAX_RECLAIMS ? 'backlog' : 'todo',
    staleBlocked,
    reclaims,
    staleRefs: refs.map((r) => r.ref),
    idleHours: Math.floor((nowMs - lastActivityMs) / HOUR_MS),
    priorState: issue.state.name,
  };
}

/** The comment posted with a reclaim. Carries RECLAIM_MARKER, which reclaimCount counts. */
function buildReclaimComment({ action, reclaims, staleRefs, idleHours, priorState, staleBlocked }, nowMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const lines = [
    `${RECLAIM_MARKER} ${day} (BRO-5100 hourly sweep)`,
    '',
    staleBlocked
      ? `This card sat ${priorState || 'In Progress'} with no Linear activity for ${idleHours}h and no live land/ branch.`
      : `This card sat ${priorState || 'In Progress'} with no Linear activity for ${idleHours}h and no live land/ branch, so the session that claimed it is presumed dead.`,
  ];
  if (staleRefs && staleRefs.length) {
    lines.push(`Unlanded land branches still name it and nothing retries them now: ${staleRefs.join(', ')}. The work may be nearly done there: read why the last Land run refused it and resume from that branch before starting over.`);
  }
  if (staleBlocked) {
    lines.push(`Its latest session report says it is blocked and nothing has touched it for ${idleHours}h, so it goes to Backlog instead of Todo: a worker would hit the same blocker. Read the blocked report above; to resume, fix the blocker and comment on the card (a person's comment brings it back to the board).`);
  } else if (action === 'backlog') {
    lines.push(`It has been reclaimed ${reclaims} times already, so it goes to Backlog instead of Todo: the sessions that take it keep dying. Someone should read the history before it is retried.`);
  } else {
    lines.push('Moved back to Todo so the board workers can take it again.');
  }
  lines.push('', 'To keep a card In Progress while nobody touches it (a tracker, a long hold), add a `NO-RECLAIM: <reason>` line to its description.');
  return lines.join('\n');
}

module.exports = {
  latestSessionReportStatus, RECLAIM_IDLE_MS, LIVE_LAND_REF_MS, NO_RUN_LIVE_MS, FAILED_RUN_LIVE_MS, tipNeverRan, tipRunFailed, MAX_RECLAIMS, STALE_BLOCKED_MS, MAX_PER_RUN, COMMENT_CAP, RECLAIM_MARKER,
  DISPATCH_BLOCKED_WINDOW_MS, OWNER_CARD_RE, NO_RECLAIM_RE, isDispatchTimeBlocked,
  reclaimListSkipReason, findReclaimCandidates, reclaimDecision, buildReclaimComment,
};
