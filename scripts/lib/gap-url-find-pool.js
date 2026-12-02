'use strict';
/**
 * gap-url-find-pool.js — run the nightly's URL_FIND searches ahead of the
 * driver loop, a bounded number at a time (BRO-8690).
 *
 * The search half of URL_FIND (gap-strategies.urlFind: index lookups,
 * candidate fetches, the gate in decide-only mode) writes nothing, so it can
 * run while the loop works on other strategies. The loop still handles each
 * result in its own place (ledger row, the real locked write, the walled
 * browser hand-off), so ordering, the ceiling and the browser stay serial.
 *
 * Measured 2026-12-02: 8 searches one at a time took 282/54/54/8/238/39/64/224 s
 * and the 15-min slice ran out at 8 reviews. Searches mostly wait on the
 * network (Wayback CDX, Playwright page loads), so N in flight is ~N times
 * the throughput; the per-index pacing (gap-url-find.reserveIndexSlot) keeps
 * the archive load where it was.
 *
 * Bounds: at most `concurrency` searches in flight, and at most `lookahead`
 * started-but-not-yet-consumed (a run that stops early on its ceiling or time
 * budget wastes at most `lookahead` searches; paid slots are already capped
 * per process in gap-strategies).
 */

/**
 * @param {Array<object>} work            the run's ordered work list
 * @param {object} o
 * @param {(c:object)=>boolean} o.eligible  which items to search ahead
 * @param {(c:object)=>Promise<any>} o.start  start one search (never rejects into the pool: errors become a result)
 * @param {number} [o.concurrency=8]
 * @param {number} [o.lookahead]          default 3 x concurrency
 */
function createUrlFindPool(work, { eligible, start, concurrency = 8, lookahead = null }) {
  const conc = Math.max(0, Math.floor(concurrency) || 0);
  const ahead = Math.max(conc, lookahead == null ? conc * 3 : Math.floor(lookahead));
  const idx = [];
  work.forEach((c, i) => { if (c && eligible(c)) idx.push(i); });
  const jobs = new Map(); // work index -> { promise, done, value }
  let pos = 0; // loop position (work index)
  let next = 0; // next entry of idx to consider starting
  let inFlight = 0;
  let stopped = false;
  const stats = { started: 0, consumed: 0, maxInFlight: 0 };

  const unconsumed = () => { let n = 0; for (const [i, j] of jobs) if (i >= pos && !j.consumed) n++; return n; };
  function launch(i) {
    const j = { done: false, value: undefined, consumed: false };
    inFlight++; stats.started++; stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    j.promise = Promise.resolve().then(() => start(work[i])).then(
      (v) => v,
      (e) => ({ ok: false, outcome: 'non_evidence', reason: `code_error: ${String((e && e.message) || e).slice(0, 160)}`, methods: {} }),
    ).then((v) => { j.done = true; j.value = v; inFlight--; pump(); return v; });
    jobs.set(i, j);
    return j;
  }
  function pump() {
    if (stopped || conc === 0) return;
    while (next < idx.length && idx[next] < pos) next++; // the loop went past it (skipped): never start it
    while (!stopped && inFlight < conc && next < idx.length && unconsumed() < ahead) {
      const i = idx[next++];
      if (!jobs.has(i)) launch(i);
    }
  }
  return {
    /** The loop is at work index i (call before handling item i). */
    advance(i) { pos = Math.max(pos, i); pump(); },
    /** 'none' | 'running' | 'done' for work index i. */
    state(i) { const j = jobs.get(i); return !j ? 'none' : j.done ? 'done' : 'running'; },
    /** The search result for work index i: its prefetch, or started now. */
    take(i) {
      let j = jobs.get(i);
      if (!j) { j = launch(i); }
      j.consumed = true; stats.consumed++;
      return j.promise;
    },
    /** Start no new searches (slice spent, ceiling hit). In-flight ones finish on their own. */
    stop() { stopped = true; },
    get inFlight() { return inFlight; },
    stats,
    eligibleCount: idx.length,
  };
}

/**
 * Bounded concurrency from env (GAP_URL_FIND_CONCURRENCY, default 8, 0 = serial
 * as before, max 12). 8: a review's Wayback lookup is ~3 queries of up to ~60s
 * (2026-12-02), so 8 in flight is ~8 queries a minute, under the 15 a minute
 * the index pacing has always allowed, and ~100 reviews in ~40 min. Pure.
 */
function urlFindConcurrency(env = process.env) {
  const raw = env.GAP_URL_FIND_CONCURRENCY;
  const n = Number(raw);
  if (raw == null || String(raw).trim() === '' || !Number.isFinite(n) || n < 0) return 8;
  return Math.min(12, Math.floor(n));
}

module.exports = { createUrlFindPool, urlFindConcurrency };
