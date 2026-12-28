'use strict';
/**
 * mac-lane-drain.js (BRO-8997) — which Mac-lane card the Mac Studio takes next.
 *
 * WHY: MAC-ONLY cards (BRO-6080, BRO-8925) are skipped by every cloud picker on purpose, and the
 * only thing that took them, the Mac's linear-drain-parked launchd job, was retired on 2026-10-25
 * (BRO-6216, config/mac-retired.json) in favour of the daily cloud unpark drain. That replacement
 * moves cards to Todo for CLOUD workers, which skip MAC-ONLY cards, so the Mac lane had no taker at
 * all and sat at 25 cards, typically 76 days old.
 *
 * The fix is a narrow Mac job (scripts/launchd/com.broadwayscore.mac-lane-drain.plist) that runs
 * `node scripts/linear-drain-parked.js --mac-lane`: it takes ONLY cards this module picks, so the
 * retired drain's wider job (auto-filed and session-parked cards, now the cloud's) stays retired.
 *
 * BRO-10086: while the Mac runs one job at a time, the dispatch watchdog also runs this lane whenever the slot is
 * free (mac-lane-first.js); the hourly job is the backstop.
 *
 * A card is picked when:
 *   - the drain's own MAC-ONLY rule passes (isMacOnlyDrainable: Todo/Backlog, triaged priority,
 *     a MAC-ONLY line, a safe VERIFY, no headless blocker, no NO-DISPATCH, not awaiting the owner),
 *   - its MAC-ONLY reason or title names something only the Mac has (mac-only-marker.js
 *     macLaneVerdict 'mac-queue'); a 'cloud-fit' card is for a cloud worker to look at first,
 *   - it is not attempted recently, not paused-held, not before its NOT-BEFORE time.
 * Order: the Mac queue order (Urgent first, then oldest), mac-only-marker.js orderMacQueue.
 */

const MAC_LANE_DEFAULT_CAP = 1;

/** PURE. Is this card one the Mac-lane drain may dispatch (ignoring cooldown/holds)? */
function isMacLanePick(issue, nowMs = Date.now()) {
  const { isMacOnlyDrainable } = require('./linear-drain-parked.js');
  if (!isMacOnlyDrainable(issue, nowMs)) return false;
  return require('./mac-only-marker.js').macLaneVerdict(issue).verdict === 'mac-queue';
}

/** PURE. The cards this run takes, in the Mac queue order, capped at `limit`. */
function selectMacLaneCandidates(issues, { limit = MAC_LANE_DEFAULT_CAP, alreadyAttempted = new Set(), nowMs = Date.now() } = {}) {
  const { pausedHoldReason } = require('./linear-dispatch.js');
  const { notBeforeHoldReason } = require('./card-not-before.js');
  const picks = (Array.isArray(issues) ? issues : []).filter((iss) => iss && iss.identifier
    && !alreadyAttempted.has(iss.identifier) && isMacLanePick(iss, nowMs)
    && !pausedHoldReason(iss, nowMs) && !notBeforeHoldReason(iss, nowMs));
  return require('./mac-only-marker.js').orderMacQueue(picks).slice(0, Math.max(0, limit));
}

module.exports = { MAC_LANE_DEFAULT_CAP, isMacLanePick, selectMacLaneCandidates };
