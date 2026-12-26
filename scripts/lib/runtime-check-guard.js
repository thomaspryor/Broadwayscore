/**
 * Long-runtime check (BRO-9258, owner rule 2026-12-12): a runtime over 3.5
 * hours is rare enough that models check it before it is published (settle-long-runtimes.js, owner rule 2026-12-15).
 *
 * Why: Rope (off-Broadway 2026, ~95 minutes) was published as "5h" after the
 * Show Score parser read a review date as a runtime. Three other shows got
 * "5h" the same way. Every scraper path (TodayTix, Show Score, Wikipedia,
 * TheaterMania, tour pages) ends at shows-write-guard, so the hold lives there.
 *
 * What the save does: when a save sets a show's runtime to more than
 * RUNTIME_CHECK_MINUTES and the show has no runtimeVerified, the new value is
 * held, not published. The row keeps its previous runtime (or none) and gets
 *   runtimeHeld: { value: "5h", heldAt: "2026-12-12" }
 * validate-data.js lists held and unverified long runtimes for someone to check.
 * A person who confirms one sets, in a fix plan, runtimeVerified FIRST and then
 * runtime (each plan action is its own save):
 *   runtimeVerified: { runtime: "4h 50m", source: "<URL or note>" }
 *   runtime: "4h 50m"
 * The check covers that exact value only: a scraper that later writes a
 * different long runtime is held again.
 *
 * Only values this save CHANGES are held, so the long runtimes already on
 * disk (operas, Cursed Child) are reported by validate-data, never deleted.
 * Kill switch: RUNTIME_CHECK_GUARD_DISABLED=true.
 */

const RUNTIME_CHECK_MINUTES = 210;

/**
 * Minutes in a runtime string, with NO upper clamp (parse-runtime.js returns
 * null above 8h, which would let "12h" through unchecked).
 */
function runtimeMinutesUnclamped(runtime) {
  if (runtime == null || runtime === '') return null;
  const s = String(runtime).trim().toLowerCase();
  const colon = s.match(/^(\d{1,2}):([0-5]\d)$/);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  const h = s.match(/(\d+(?:\.\d+)?)\s*h(?:rs?|ours?)?(?![a-z])/); // no \b: "4h30m" must read as 270
  const m = s.match(/(\d+)\s*m(?:ins?|inutes?)?\b/);
  if (!h && !m) return null;
  let mins = m ? Number(m[1]) : 0;
  if (h && !m) {
    const bare = s.match(/\d\s*h(?:rs?|ours?)?\s*(\d{1,2})(?!\d)/); // "3h45" (discover-new-shows accepts it)
    if (bare) mins = Number(bare[1]);
  }
  return (h ? Math.round(parseFloat(h[1]) * 60) : 0) + mins;
}

/** True when a check (model vote or a fix plan) confirmed exactly this runtime value for the show. */
function isVerifiedRuntime(runtime, show) {
  const v = show && show.runtimeVerified;
  if (!(v && typeof v === 'object' && v.source)) return false;
  if (v.runtime === runtime) return true;
  const a = runtimeMinutesUnclamped(v.runtime);
  return a != null && a === runtimeMinutesUnclamped(runtime); // "4h 50m" === "290m"
}

/** True when this runtime needs a model check before it is published. */
function runtimeNeedsCheck(runtime, show) {
  const minutes = runtimeMinutesUnclamped(runtime);
  if (minutes == null || minutes <= RUNTIME_CHECK_MINUTES) return false;
  return !isVerifiedRuntime(runtime, show);
}

/**
 * Hold every long, unverified runtime that this save sets. Mutates `shows`.
 * @param {Object[]} shows - rows about to be written
 * @param {() => Object[]} onDiskRows - thunk returning the rows being replaced
 * @param {object} [opts]
 * @param {string} [opts.today] - YYYY-MM-DD
 * @returns {{id: string, value: string, kept: string|null}[]} held values
 */
function holdUncheckedLongRuntimes(shows, onDiskRows, opts = {}) {
  const env = opts.env || process.env;
  if (env.RUNTIME_CHECK_GUARD_DISABLED === 'true') return [];
  const today = opts.today || new Date().toISOString().slice(0, 10);
  let before = null;
  const held = [];
  const prevOf = (id) => {
    if (!before) {
      before = new Map();
      for (const s of onDiskRows() || []) if (s && s.id) before.set(s.id, s);
    }
    return before.get(id);
  };
  for (const show of shows || []) {
    if (!show) continue;
    if (show.runtimeHeld && show.runtime && !runtimeNeedsCheck(show.runtime, show)) {
      // Verified, or a person/scraper set a normal runtime since: the hold is done.
      const prev = prevOf(show.id);
      const heldNowPublished = isVerifiedRuntime(show.runtime, show)
        && runtimeMinutesUnclamped(show.runtime) === runtimeMinutesUnclamped(show.runtimeHeld.value);
      if (heldNowPublished || !prev || prev.runtime !== show.runtime) {
        // A checked hold publishes with the intermission count it was held with.
        if (heldNowPublished && show.intermissions == null && show.runtimeHeld.intermissions != null) show.intermissions = show.runtimeHeld.intermissions;
        delete show.runtimeHeld;
      }
    }
    if (!show.runtime || !runtimeNeedsCheck(show.runtime, show)) continue;
    const prev = prevOf(show.id);
    const prevRuntime = prev ? prev.runtime || null : null;
    if (prevRuntime === show.runtime) continue; // already on disk: report-only
    const value = show.runtime;
    // Re-holding the same value keeps its first heldAt (no daily churn).
    const prevHeld = show.runtimeHeld || (prev && prev.runtimeHeld);
    show.runtimeHeld = { value, heldAt: prevHeld && prevHeld.value === value && prevHeld.heldAt ? prevHeld.heldAt : today };
    // Keep whatever was published before (never delete an on-disk runtime), and
    // its intermission count: writers set the two together from one listing.
    show.runtime = prevRuntime;
    const prevIntermissions = prev ? (prev.intermissions ?? null) : null;
    if ('intermissions' in show && (show.intermissions ?? null) !== prevIntermissions) {
      show.runtimeHeld.intermissions = show.intermissions;
      show.intermissions = prevIntermissions;
    }
    // Same for the source the value came from (tour-runtime.js writes runtimeSource with it).
    const prevSource = prev ? prev.runtimeSource : undefined;
    if ('runtimeSource' in show && show.runtimeSource !== prevSource) {
      show.runtimeHeld.source = show.runtimeSource;
      if (prevSource === undefined) delete show.runtimeSource; else show.runtimeSource = prevSource;
    }
    // The model check already dropped this exact value (settle-long-runtimes.js): refuse it again without a new
    // hold, so a scraper re-writing it daily neither churns shows.json nor re-queues the check.
    const rc = show.runtimeCheck || (prev && prev.runtimeCheck);
    if (rc && rc.done && rc.value === value && /^dropped/.test(rc.result || '')) {
      if (prevHeld && prevHeld.value !== value) show.runtimeHeld = prevHeld; else delete show.runtimeHeld;
      continue;
    }
    held.push({ id: show.id, value, kept: show.runtime });
  }
  return held;
}

/**
 * Rows awaiting the model check: a held value, or a published long runtime with
 * no runtimeVerified.
 * @param {Object[]} shows
 * @returns {{id: string, title: string, runtime: string, kind: 'held'|'unverified'}[]}
 */
function runtimesToCheck(shows) {
  const out = [];
  for (const s of shows || []) {
    if (!s) continue;
    // The model check (settle-long-runtimes.js, BRO-9400) already ran to the end for this value: not waiting.
    const v = s.runtimeHeld && s.runtimeHeld.value ? s.runtimeHeld.value : s.runtime;
    if (s.runtimeCheck && s.runtimeCheck.done && s.runtimeCheck.value === v) continue;
    if (s.runtimeHeld && s.runtimeHeld.value) {
      out.push({ id: s.id, title: s.title, runtime: s.runtimeHeld.value, kind: 'held' });
    } else if (s.runtime && runtimeNeedsCheck(s.runtime, s)) {
      out.push({ id: s.id, title: s.title, runtime: s.runtime, kind: 'unverified' });
    }
  }
  return out;
}

module.exports = { RUNTIME_CHECK_MINUTES, runtimeMinutesUnclamped, isVerifiedRuntime, runtimeNeedsCheck, holdUncheckedLongRuntimes, runtimesToCheck };
