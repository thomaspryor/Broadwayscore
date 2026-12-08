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

function minGapMs(misses, inOpeningWindow) {
  const table = inOpeningWindow ? GAP_MINUTES_OPENING_WINDOW : GAP_MINUTES;
  let gap = 0;
  for (const [atLeast, minutes] of table) if (misses >= atLeast) gap = minutes;
  return gap * 60000;
}

/** Whether this pass should attempt TB discovery. `force` (--force-serp, an explicit URL) always attempts. */
function shouldAttemptTb(state, { nowMs = Date.now(), inOpeningWindow = false, force = false } = {}) {
  if (force) return { attempt: true, waitMs: 0 };
  const misses = (state && state.misses) || 0;
  if (misses < TB_FREE_ATTEMPTS) return { attempt: true, waitMs: 0 };
  const last = Date.parse(state && state.lastAttemptAt);
  if (!Number.isFinite(last)) return { attempt: true, waitMs: 0 };
  const waitMs = last + minGapMs(misses, inOpeningWindow) - nowMs;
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

module.exports = { shouldAttemptTb, nextTbState, minGapMs, TB_FREE_ATTEMPTS };
