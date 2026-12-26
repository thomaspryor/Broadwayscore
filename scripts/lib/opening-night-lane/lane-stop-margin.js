'use strict';
/**
 * BRO-8906: when the lane must stop, measured from the lane's own start (t0), so the CI step's timeout never kills it.
 *
 * Galileo night 2026-12-06: the step cap was 285 min, the window 270, and the last batch went out at the window edge. The
 * verified-live poll after it waits up to 30 min for a deploy, so the drain ran into the cap and the step was killed.
 * Post steps (review-texts push, lease release) then ran late with no slack at all.
 *
 *   hardStopMs   everything the lane does (including the drain's verified-live polling) is over by here: step cap - margin.
 *   windowMs     discovery/scoring ends here: the requested window, but never later than hardStop - drain, so a batch
 *                published at the window edge still has drainMin to deploy and verify.
 *
 * Pure. No stepCapMin (replays, rehearsals, a local run) = the requested window unchanged and no hard stop.
 */
const MIN = 60 * 1000;
const MIN_MARGIN_MIN = 10;   // slack between the hard stop and the step cap: node start-up, final flush, the cap's own jitter
const DEFAULT_DRAIN_MIN = 15; // what a batch at the window edge gets to deploy and verify live
const MIN_VERIFY_MS = 60 * 1000; // a drain past the hard stop still gets one poll, not a zero timeout

function laneStopTimes({ stepCapMin, windowMin, marginMin = MIN_MARGIN_MIN, drainMin = DEFAULT_DRAIN_MIN } = {}) {
  const win = Number(windowMin) > 0 ? Number(windowMin) * MIN : undefined;
  const cap = Number(stepCapMin);
  if (!(cap > 0)) return { windowMs: win, hardStopMs: undefined };
  const margin = Math.max(MIN_MARGIN_MIN, Number(marginMin) || 0);
  const hardStopMs = Math.max(0, cap - margin) * MIN;
  const latestWindowMs = Math.max(0, hardStopMs - Math.max(0, Number(drainMin) || 0) * MIN);
  return { windowMs: win === undefined ? latestWindowMs : Math.min(win, latestWindowMs), hardStopMs };
}

/**
 * The verified-live timeout for a batch published at `nowMs`: the configured timeout, cut so polling ends by the hard stop.
 * hardStopMs undefined = no cap. Never below MIN_VERIFY_MS, never above the configured timeout.
 */
function clampVerifyTimeoutMs({ timeoutMs, startMs, hardStopMs, nowMs }) {
  if (!(hardStopMs >= 0)) return timeoutMs;
  const left = Math.max(MIN_VERIFY_MS, startMs + hardStopMs - nowMs);
  return timeoutMs > 0 ? Math.min(timeoutMs, left) : left;
}

module.exports = { MIN_MARGIN_MIN, DEFAULT_DRAIN_MIN, MIN_VERIFY_MS, laneStopTimes, clampVerifyTimeoutMs };
