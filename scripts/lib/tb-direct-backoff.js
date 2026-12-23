'use strict';
/**
 * Back-off for the poller's Talkin' Broadway direct-URL discovery (BRO-8920).
 * Every pass fetched up to ~5 guessed candidate URLs through the paid unlocker, 61% of them failing on Cloudflare's
 * managed challenge (~985 Bright Data calls a day, billed even when they fail). Before the review publishes, all of them
 * miss on every pass, so repeating the attempt every few minutes buys nothing.
 *
 * Pure schedule: the first TB_FREE_ATTEMPTS clean misses are tried on every pass, then attempts are spaced by a growing
 * minimum gap. State is { misses, lastAttemptAt }, kept in the show's poller-backoff file (so CI commits it). A found
 * review, or a budget stop (which says nothing about the page), never counts as a miss.
 */

const TB_FREE_ATTEMPTS = 3;
// [misses at least, minimum minutes between attempts]. In the opening window the gap stays short: TB can publish the
// review a day early and press-night reviews land within hours.
const GAP_MINUTES = [[3, 15], [6, 30], [10, 60]];
const GAP_MINUTES_OPENING_WINDOW = [[3, 10], [8, 15]];
// BRO-9733: outside the opening window, non-Broadway shows (owner target: every review within ~12 hours) stretch to
// one attempt every 4 hours after many misses. Broadway keeps the 60-minute cap (30-minute target). Dec 19-21 ledger:
// ~630 Bright Data calls/day on TB, 68% failing, most for small Off-Broadway shows long after their opening week.
const GAP_MINUTES_SLOW_TRICKLE = [[3, 15], [6, 30], [10, 60], [16, 240]];

/** Pick the inOpeningWindow flag for TB. An undated show stays fail-aggressive (in window): its opening can't be
 *  bounded, so it must not be slowed (ship-check review, Dec 21). */
function tbInOpeningWindow(show, isInOpeningWindow, now = new Date()) {
  if (!show) return true;
  return isInOpeningWindow(show, now);
}

/** Slow trickle only for a show we KNOW is non-Broadway and dated. Missing category or date keeps the normal cap. */
function tbSlowTrickle(show) {
  return !!(show && show.openingDate && typeof show.category === 'string' && show.category && show.category !== 'broadway');
}

function minGapMs(misses, inOpeningWindow, slowTrickle = false) {
  const table = inOpeningWindow ? GAP_MINUTES_OPENING_WINDOW : slowTrickle ? GAP_MINUTES_SLOW_TRICKLE : GAP_MINUTES;
  let gap = 0;
  for (const [atLeast, minutes] of table) if (misses >= atLeast) gap = minutes;
  return gap * 60000;
}

// BRO-9801: Off-Broadway TB reviews live at dated pages (/page/ob/M_D_YY[a-d].html) and the poller only guesses the
// pages for openingDate-1..+1 (tb-direct-url.js buildTbObOpeningCandidates). A page for those dates goes up within a
// day or two of them; a week on, the same 7 guesses can only miss. Dec 20-23 ledger: 693 of the poller's 1,015
// Bright Data calls on TB were these guesses for Off-Broadway shows more than 7 days past opening.
const OB_CANDIDATE_WINDOW_DAYS = 7;

/** True when an Off-Broadway show's dated TB candidate pages are past the point a review can still appear on them.
 *  A missing or unparseable openingDate is never past (the poller cannot build OB candidates without it anyway). */
function tbObCandidatesExpired(show, offBroadway, nowMs = Date.now()) {
  if (!offBroadway || !show || !show.openingDate) return false;
  const opening = Date.parse(String(show.openingDate).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(opening)) return false;
  return nowMs > opening + (OB_CANDIDATE_WINDOW_DAYS + 1) * 86400000;
}

/** Whether this pass should attempt TB discovery. `force` (--force-serp, an explicit URL) always attempts. */
function shouldAttemptTb(state, { nowMs = Date.now(), inOpeningWindow = false, force = false, slowTrickle = false, obCandidatesExpired = false } = {}) {
  if (force) return { attempt: true, waitMs: 0 };
  // Hard cap, not a back-off: these exact URLs will not start answering later. Only once they have actually been
  // checked TB_FREE_ATTEMPTS times, so a show added late (or whose first week was all provider failures) still gets
  // its guesses before the cap holds.
  if (obCandidatesExpired && ((state && state.misses) || 0) >= TB_FREE_ATTEMPTS) return { attempt: false, waitMs: Infinity, capped: true };
  const misses = (state && state.misses) || 0;
  if (misses < TB_FREE_ATTEMPTS) return { attempt: true, waitMs: 0 };
  const last = Date.parse(state && state.lastAttemptAt);
  if (!Number.isFinite(last)) return { attempt: true, waitMs: 0 };
  const waitMs = last + minGapMs(misses, inOpeningWindow, slowTrickle) - nowMs;
  return waitMs > 0 ? { attempt: false, waitMs } : { attempt: true, waitMs: 0 };
}

/**
 * Next state after an attempt. `result` is tryTbDirectUrl's return: found resets, a time-budget stop leaves the count
 * (but stamps the attempt, since the fetches were paid for), any other miss increments.
 */
function nextTbState(state, result, nowMs = Date.now()) {
  const stamp = new Date(nowMs).toISOString();
  if (result && result.found) return { misses: 0, lastAttemptAt: stamp };
  const budgetStop = !!(result && /time budget exhausted/.test(result.reason || ''));
  return { misses: ((state && state.misses) || 0) + (budgetStop ? 0 : 1), lastAttemptAt: stamp };
}

module.exports = { shouldAttemptTb, nextTbState, minGapMs, tbInOpeningWindow, tbSlowTrickle, tbObCandidatesExpired, TB_FREE_ATTEMPTS, OB_CANDIDATE_WINDOW_DAYS };
