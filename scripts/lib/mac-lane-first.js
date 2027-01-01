'use strict';
/**
 * mac-lane-first.js (BRO-10086): when the dispatch watchdog hands the Mac's job slot to a MAC-ONLY card.
 *
 * WHY: since 2026-12-20 the Mac runs ONE headless job at a time (mac-job-limit.js). The watchdog sweeps every
 * ~90 s and fills a free slot with any P0/P1 card; the only taker for MAC-ONLY cards (mac-lane-drain.js) looked
 * once an hour, at :07, and nearly always found the slot busy. From Dec 23 to 27 the Mac took 31 cards and 20 of
 * them could have run in the cloud, while 12 cards nothing else can take sat for weeks. So while the limit is
 * on, the sweep and the Mac lane take turns on a free slot (the lane first), so neither starves. An Urgent (P0)
 * card still goes ahead of the lane.
 *
 * The hourly launchd job stays as a backstop. If both start a card in the same minute, runJob's own slot
 * check (jobToWaitFor) refuses the later one, as it does for any two starters.
 *
 * Off: MAC_LANE_FIRST_DISABLED=1. It also stops by itself when the job limit ends (2027-01-13).
 */
const { withTimeout } = require('./with-timeout');

// A started card needs this long at most to claim the slot (detached linear-next, then the job lease).
const LANE_START_GRACE_MS = 5 * 60 * 1000;
// A start's own launch and first job rows come within this time (slow guards, a cold worktree).
const LANE_LAUNCH_WINDOW_MS = 30 * 60 * 1000;
// The lane had nothing to start: do not re-read the whole board on every 90 s sweep.
const LANE_EMPTY_RETRY_MS = 30 * 60 * 1000;
// A start the Mac refused may be tried again after 30 minutes, so refused starts alone could hold every free slot.
// After this many in a row the High queue gets its try.
const LANE_MAX_REFUSED_RUN = 3;
// Every global hold stops the lane too, except the watchdog's own pacing of how many cards it claims: the lane
// has its own daily cap (linear-drain-parked.js).
const PACING_HOLDS = new Set(['dayBudget', 'hourly']);

// The board read and its comment reads take seconds; a hung one must not hold the sweep with a fresh heartbeat.
const LANE_TIMEOUT_MS = 5 * 60 * 1000;

/** PURE. ms of the newest row that passes `match`, at or before nowMs, or null. */
function newestMs(entries, nowMs, match) {
  let last = null;
  for (const e of entries || []) {
    if (!e || !match(e)) continue;
    const t = Date.parse(e.ts);
    if (Number.isFinite(t) && t <= nowMs && (last === null || t > last)) last = t;
  }
  return last;
}

const isLaneRow = (e) => e.event === 'drain-parked-dispatch' && !!e.macOnly;
/** PURE. Newest Mac-lane start in the drain's ledger. */
const lastLaneStartMs = (laneEntries, nowMs) => newestMs(laneEntries, nowMs, isLaneRow);
/** PURE. Newest card the watchdog's own queue claimed, in the dispatch ledger. */
const lastSweepClaimMs = (entries, nowMs) => newestMs(entries, nowMs, (e) => e.event === 'watchdog-redispatch');

/** PURE. The dispatch ledger's `launch` and job rows by card, read once: the ledger has tens of thousands of rows. */
function jobRowsByCard(dispatchEntries, nowMs) {
  const byCard = new Map();
  for (const d of dispatchEntries || []) {
    if (!d || !(d.event === 'launch' || String(d.event).startsWith('job-'))) continue;
    const at = Date.parse(d.ts);
    if (!(at <= nowMs)) continue;
    const id = String(d.taskId);
    if (!byCard.has(id)) byCard.set(id, []);
    byCard.get(id).push({ event: d.event, at });
  }
  return byCard;
}

/**
 * PURE. Did this lane start really run? A drain row alone only proves a process was spawned. The card's own `launch`
 * row proves linear-next accepted it, but the job runner can still refuse or fail after that (disk, memory, login,
 * job limit, no worktree): then the card has job rows and none is `job-spawned`. Only rows soon after the start
 * count, so a later launch of the same card by someone else does not turn an old refusal into a run.
 */
function laneStartLaunched(row, byCard) {
  const t = Date.parse(row.ts);
  const rows = (byCard.get(`linear:${row.identifier}`) || []).filter((d) => d.at >= t && d.at <= t + LANE_LAUNCH_WINDOW_MS);
  if (!rows.some((d) => d.event === 'launch')) return false;
  const jobs = rows.filter((d) => d.event !== 'launch');
  return !jobs.length || jobs.some((d) => d.event === 'job-spawned');
}
/** PURE. Newest Mac-lane start that really launched: the lane's last turn. */
function lastLaneLaunchMs(laneEntries, dispatchEntries, nowMs) {
  const byCard = jobRowsByCard(dispatchEntries, nowMs);
  return newestMs(laneEntries, nowMs, (e) => isLaneRow(e) && laneStartLaunched(e, byCard));
}

/** PURE. Lane starts since the High queue's last claim that did not run. */
function refusedRunSince(laneEntries, dispatchEntries, sinceMs, nowMs) {
  const from = sinceMs === null ? -Infinity : sinceMs + 1;
  const starts = (laneEntries || []).filter((e) => e && isLaneRow(e) && Date.parse(e.ts) >= from && Date.parse(e.ts) <= nowMs).length;
  return starts - laneLaunchesSince(laneEntries, dispatchEntries, from, nowMs);
}

/** PURE. How many Mac-lane starts since sinceMs really launched. */
function laneLaunchesSince(laneEntries, dispatchEntries, sinceMs, nowMs) {
  const byCard = jobRowsByCard(dispatchEntries, nowMs);
  return (laneEntries || []).filter((e) => {
    const t = e && isLaneRow(e) ? Date.parse(e.ts) : NaN;
    return t >= sinceMs && t <= nowMs && laneStartLaunched(e, byCard);
  }).length;
}

/**
 * PURE. What this sweep does with the slot:
 *   'sweep' = dispatch plan.toDispatch as before
 *   'lane'  = offer the slot to the Mac lane; if it starts nothing, dispatch as before
 *   'wait'  = the slot is taken, or is about to be by a card the lane just started: start nothing
 *
 * lastLaunchedMs is the lane's last turn. A start linear-next refused is not a turn: counting it gave the slot to
 * a High card for a whole job each time (Dec 30 to Jan 1: 2 of 32 Mac jobs were Mac-only, with 6 waiting). The
 * High queue still gets its turn after LANE_MAX_REFUSED_RUN refused starts.
 */
function macLaneStep({ plan, limit, freeSlots, lastStartMs = null, lastLaunchedMs = lastStartMs, lastClaimMs = null, lastEmptyMs = null, refusedRun = 0, nowMs, env = process.env }) {
  if (env.MAC_LANE_FIRST_DISABLED === '1') return 'sweep';
  if (limit === Infinity) return 'sweep';
  if (!(freeSlots > 0)) return 'wait'; // also: the slot was filled after this plan was made
  const flags = (plan.budgets && plan.budgets.globalHoldFlags) || {};
  if (Object.keys(flags).some((k) => flags[k] && !PACING_HOLDS.has(k))) return 'sweep';
  if (lastStartMs !== null && nowMs - lastStartMs < LANE_START_GRACE_MS) return 'wait';
  // With nothing the sweep may start (empty queue, or paced), there is nobody to go ahead of the lane.
  if ((plan.toDispatch || []).length) {
    if ([...(plan.retryable || []), ...(plan.p01Queue || []), ...plan.toDispatch].some((i) => i.priority === 'P0')) return 'sweep';
    if (lastLaunchedMs !== null && (lastClaimMs === null || lastClaimMs < lastLaunchedMs)) return 'sweep'; // the sweep's turn
    if (refusedRun >= LANE_MAX_REFUSED_RUN) return 'sweep';
  }
  if (lastEmptyMs !== null && nowMs - lastEmptyMs < LANE_EMPTY_RETRY_MS) return 'sweep';
  return 'lane';
}

/**
 * Runs the step. Returns true when toDispatch must be skipped this sweep. Never throws: a lane that fails
 * counts as "nothing started", so the sweep dispatches as before. `state` carries lastEmptyMs between sweeps.
 */
async function offerSlotToMacLane(plan, { state, runLane, readLaneLedger, readDispatchLedger, limit, freeSlots, now = Date.now, env = process.env, onTick, tickMs = 30 * 1000, timeoutMs = LANE_TIMEOUT_MS, log = console.error }) {
  let drip = null;
  let cancelled = false; // the lane must start nothing once this sweep has moved on
  try {
    const nowMs = now();
    const laneRows = readLaneLedger();
    const jobRows = readDispatchLedger();
    const lastClaimMs = lastSweepClaimMs(jobRows, nowMs);
    const step = macLaneStep({ plan, limit: limit(), freeSlots: freeSlots(), lastStartMs: lastLaneStartMs(laneRows, nowMs), lastLaunchedMs: lastLaneLaunchMs(laneRows, jobRows, nowMs), lastClaimMs, refusedRun: refusedRunSince(laneRows, jobRows, lastClaimMs, nowMs), lastEmptyMs: state.lastEmptyMs ?? null, nowMs, env });
    if (step === 'sweep') return false;
    if (step === 'wait') return true;
    if (onTick) drip = setInterval(onTick, tickMs);
    // The drain reports a failed board read through process.exitCode; that is its CLI's status, not the sweep's.
    const savedExitCode = process.exitCode;
    let result;
    try { result = await withTimeout(() => runLane(() => cancelled), timeoutMs, { resolveWith: 'timeout' }); }
    finally { process.exitCode = savedExitCode; }
    if (result === 'timeout') { // it may have started a card just now, so leave the slot alone this sweep
      cancelled = true;
      state.lastEmptyMs = nowMs;
      log('[watchdog] Mac lane offer timed out');
      return true;
    }
    const { dispatched = [] } = result || {};
    if (dispatched.length) { log(`[watchdog] free slot given to Mac-only card ${dispatched.join(', ')}`); return true; }
    state.lastEmptyMs = nowMs;
    return freeSlots() <= 0; // the hourly job may have filled the slot while the board was read
  } catch (e) {
    state.lastEmptyMs = now();
    log(`[watchdog] Mac lane offer failed, dispatching as usual: ${e.message}`);
    return false;
  } finally { if (drip) clearInterval(drip); }
}

module.exports = { macLaneStep, offerSlotToMacLane, lastLaneStartMs, lastLaneLaunchMs, lastSweepClaimMs, laneLaunchesSince, LANE_START_GRACE_MS, LANE_EMPTY_RETRY_MS, LANE_MAX_REFUSED_RUN };
