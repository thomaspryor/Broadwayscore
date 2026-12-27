'use strict';
/**
 * mac-lane-first.js (BRO-10086): when the dispatch watchdog hands the Mac's job slot to a MAC-ONLY card.
 *
 * WHY: since 2026-12-20 the Mac runs ONE headless job at a time (mac-job-limit.js). The watchdog sweeps every
 * ~90 s and fills a free slot with any P0/P1 card; the only taker for MAC-ONLY cards (mac-lane-drain.js) looked
 * once an hour, at :07, and nearly always found the slot busy. From Dec 23 to 27 the Mac took 31 cards and 20 of
 * them could have run in the cloud, while 12 cards nothing else can take sat for weeks. So while the limit is
 * on, the sweep offers a free slot to the Mac lane first. An Urgent (P0) card still goes ahead of it.
 *
 * The hourly launchd job stays as a backstop. If both start a card in the same minute, runJob's own slot
 * check (jobToWaitFor) refuses the later one, as it does for any two starters.
 *
 * Off: MAC_LANE_FIRST_DISABLED=1. It also stops by itself when the job limit ends (2027-01-13).
 */

// A started card needs this long at most to claim the slot (detached linear-next, then the job lease).
const LANE_START_GRACE_MS = 5 * 60 * 1000;
// The lane had nothing to start: do not re-read the whole board on every 90 s sweep.
const LANE_EMPTY_RETRY_MS = 10 * 60 * 1000;
// Holds that refuse ANY new job. Day budget and hourly pacing are the watchdog's own spend limits; the lane
// has its own daily cap and spend breaker (linear-drain-parked.js), so those two do not hold it.
const BLOCKING_HOLDS = ['killSwitch', 'diskPressure', 'memoryPressure', 'jobSlots', 'refusalStreak'];

/** PURE. ms of the newest Mac-lane start at or before nowMs, or null. */
function lastLaneStartMs(ledgerEntries, nowMs) {
  let last = null;
  for (const e of ledgerEntries || []) {
    if (!e || e.event !== 'drain-parked-dispatch' || !e.macOnly) continue;
    const t = Date.parse(e.ts);
    if (Number.isFinite(t) && t <= nowMs && (last === null || t > last)) last = t;
  }
  return last;
}

/**
 * PURE. What this sweep does with the slot:
 *   'sweep' = dispatch plan.toDispatch as before
 *   'lane'  = offer the slot to the Mac lane; if it starts nothing, dispatch as before
 *   'wait'  = the lane started a card moments ago and it has not claimed the slot yet: start nothing
 */
function macLaneStep({ plan, limit, freeSlots, lastStartMs = null, lastEmptyMs = null, nowMs, env = process.env }) {
  if (env.MAC_LANE_FIRST_DISABLED === '1') return 'sweep';
  if (limit === Infinity || !(freeSlots > 0)) return 'sweep';
  const flags = (plan.budgets && plan.budgets.globalHoldFlags) || {};
  if (BLOCKING_HOLDS.some((k) => flags[k])) return 'sweep';
  if ([...(plan.p01Queue || []), ...(plan.toDispatch || [])].some((i) => i.priority === 'P0')) return 'sweep';
  if (lastStartMs !== null && nowMs - lastStartMs < LANE_START_GRACE_MS) return 'wait';
  if (lastEmptyMs !== null && nowMs - lastEmptyMs < LANE_EMPTY_RETRY_MS) return 'sweep';
  return 'lane';
}

/**
 * Runs the step. Returns true when toDispatch must be skipped this sweep. Never throws: a lane that fails
 * counts as "nothing started", so the sweep dispatches as before. `state` carries lastEmptyMs between sweeps.
 */
async function offerSlotToMacLane(plan, { state, runLane, readLaneLedger, limit, freeSlots, now = Date.now, env = process.env, onTick, tickMs = 30 * 1000, log = console.error }) {
  let drip = null;
  try {
    const nowMs = now();
    const step = macLaneStep({ plan, limit: limit(), freeSlots: freeSlots(), lastStartMs: lastLaneStartMs(readLaneLedger(), nowMs), lastEmptyMs: state.lastEmptyMs ?? null, nowMs, env });
    if (step === 'sweep') return false;
    if (step === 'wait') { log('[watchdog] Mac-only card just started, waiting for it to claim the slot'); return true; }
    if (onTick) drip = setInterval(onTick, tickMs);
    // The drain reports a failed board read through process.exitCode; that is its CLI's status, not the sweep's.
    const savedExitCode = process.exitCode;
    let dispatched = [];
    try { ({ dispatched = [] } = (await runLane()) || {}); }
    finally { process.exitCode = savedExitCode; }
    if (dispatched.length) { log(`[watchdog] free slot given to Mac-only card ${dispatched.join(', ')}`); return true; }
    state.lastEmptyMs = nowMs;
    return false;
  } catch (e) {
    state.lastEmptyMs = now();
    log(`[watchdog] Mac lane offer failed, dispatching as usual: ${e.message}`);
    return false;
  } finally { if (drip) clearInterval(drip); }
}

module.exports = { macLaneStep, offerSlotToMacLane, lastLaneStartMs, LANE_START_GRACE_MS, LANE_EMPTY_RETRY_MS, BLOCKING_HOLDS };
