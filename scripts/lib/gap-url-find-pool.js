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
  const eligibleSet = new Set(idx);
  const kept = new Set(); // deferred by the loop: still wanted though the loop went past it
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
    while (!stopped && inFlight < conc && unconsumed() < ahead) {
      // the loop went past it (skipped): never start it; a kept (deferred) item still starts
      while (next < idx.length && idx[next] < pos && !kept.has(idx[next])) next++;
      if (next >= idx.length) break;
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
    /** Resolves when the first of these items' running searches finishes. */
    waitAny(list) { const ps = list.map((i) => jobs.get(i)).filter((j) => j && !j.done).map((j) => j.promise); return ps.length ? Promise.race(ps) : Promise.resolve(); },
    /** Planned for the pool, not started yet, and the pool will still start it. */
    queued(i) { return conc > 0 && !stopped && eligibleSet.has(i) && !jobs.has(i) && (i >= pos || kept.has(i)); },
    /** The loop set item i aside for later: start it even though the loop is past it. */
    keep(i) { if (eligibleSet.has(i)) { kept.add(i); pump(); } },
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

/**
 * How many searches may run ahead of the loop (started, not yet consumed).
 * GAP_URL_FIND_LOOKAHEAD overrides; default: every planned search (`eligible`,
 * already bounded by GAP_URL_FIND_FREE_MAX_PER_RUN), never below 3 x concurrency.
 *
 * Measured 2026-12-03 nightly: with the old 3 x concurrency (24) the pool did
 * its 24 searches in the first minutes, then sat idle ~40 min while the loop
 * worked on other strategies; the slice ran out before the loop reached them,
 * so URL_FIND did 52 of 120 planned. Pooled searches are free-only
 * (decide-only: no paid SERP, no Bright Data, no writes), so starting them all
 * early wastes at most free index lookups if the run stops early. Pure.
 */
function urlFindLookahead(env = process.env, { concurrency = urlFindConcurrency(env), eligible = 0 } = {}) {
  const floor = Math.max(0, concurrency) * 3;
  const raw = env.GAP_URL_FIND_LOOKAHEAD;
  const n = Number(raw);
  if (raw != null && String(raw).trim() !== '' && Number.isFinite(n) && n >= 0) return Math.max(Math.max(0, concurrency), Math.floor(n));
  return Math.max(floor, Math.floor(eligible) || 0);
}

/**
 * Optional index-method budgets for a search the loop runs IN PLACE
 * (paid-capable slots, or every search when the pool is off): the loop blocks
 * on it. Measured 2026-12-03: five in-place searches spent 157-284 s each in
 * Wayback CDX (~23 of 30 slice minutes). OFF by default (ship-check: a shorter
 * budget cuts the BRO-8740 retry, moves top-priority reviews to paid SERP with
 * less free coverage, and pacing add-back makes it no hard cap anyway); the
 * run-ahead lookahead above is what lifts throughput. Opt in per method with
 * GAP_URL_FIND_INPLACE_<METHOD>_BUDGET_MS (ms, > 0). Pure.
 */
const IN_PLACE_METHODS = Object.freeze(['OUTLET_SITEMAP', 'WAYBACK_CDX', 'COMMON_CRAWL']);
function inPlaceMethodBudgets(env = process.env) {
  const out = {};
  for (const m of IN_PLACE_METHODS) {
    const n = Number(env[`GAP_URL_FIND_INPLACE_${m}_BUDGET_MS`]);
    if (Number.isFinite(n) && n > 0) out[m] = n;
  }
  return Object.keys(out).length ? out : null;
}


/**
 * Which planned URL_FIND items the pool searches ahead (free methods only).
 * Every planned URL_FIND item, paid slot or not: the pooled search is always
 * free-only, and a paid-slot item gets its paid step in place afterwards
 * (paidStepPlan). Measured 2026-12-05: with the paid cap raised to 300 every
 * planned item held a paid slot, the old free-only-slot filter left the pool
 * empty, the loop went back to one search at a time, one search took ~25 min
 * and URL_FIND attempted 1 of 230. Pure.
 */
function poolEligible(c, earlierPending = new Set()) {
  return !!c && c.strategy === 'URL_FIND' && !earlierPending.has(c.reviewKey);
}

/**
 * The in-place paid step for a paid-slot item after its pooled free search
 * found nothing: the paid search (SERP, unless GAP_URL_FIND_METHODS leaves it
 * out) plus a Bright Data re-read of the links the free pass found but could
 * not read without a paid fetch (its paidRetry), each under the method that
 * found it, so a paid slot keeps the Bright Data reads it had when it searched
 * in place. null = no paid step. Pure.
 * @returns {{methods:string[], seeds:Object<string,string[]>, refused:string[]}|null}
 */
function paidStepPlan(got, { paidSlot, only = null }) {
  if (!paidSlot || !got || got.ok) return null;
  if (/^code_error/.test(String(got.reason || ''))) return null;
  const seeds = {};
  for (const r of got.paidRetry || []) {
    if (!r || !r.url || !r.method || r.method === 'SERP') continue;
    if (only && !only.includes(r.method)) continue;
    (seeds[r.method] = seeds[r.method] || []).includes(r.url) || seeds[r.method].push(r.url);
  }
  const serp = (!only || only.includes('SERP')) && (!got.methods || got.methods.SERP == null || got.methods.SERP === 'skipped_paid');
  const methods = [...Object.keys(seeds), ...(serp ? ['SERP'] : [])];
  if (!methods.length) return null;
  const seeded = new Set(Object.values(seeds).flat());
  // Every link the free pass already handled (refused, or found and unreadable) is not fetched again by SERP;
  // the seeded ones are re-read once, under their own method, before SERP runs.
  const refused = [...new Set([...(got.refusedCandidates || []), ...(got.foundUnreadable || []).map((u) => u.url)])].filter((u) => u && !seeded.has(u));
  return { methods, seeds, refused };
}

/**
 * One result from a pooled free search plus its in-place paid step.
 * A paid find wins. Otherwise SERP takes the paid status; a re-read (seeded)
 * method keeps its free status (a re-read of a few links never finishes a
 * method), links the re-read refused on evidence leave foundUnreadable, and
 * the outcome is recomputed over all methods, so the ledger row reads as one
 * full search and is never wrongly "all methods done". Pure.
 * @param {(status:object, foundUnreadable:Array)=>{outcome:string,reason:string}} outcomeOf gap-url-find.urlFindOutcome
 */
function mergePaidCompletion(free, paid, outcomeOf, { seeded = [] } = {}) {
  if (!paid) return free;
  const methods = { ...(free.methods || {}) };
  for (const [m, st] of Object.entries(paid.methods || {})) {
    if (seeded.includes(m)) { if (st === 'found') methods[m] = st; } else methods[m] = st;
  }
  const timings = { ...(free.timings || {}) };
  for (const [m, ms] of Object.entries(paid.timings || {})) timings[m] = (timings[m] || 0) + ms;
  const methodErrors = { ...(free.methodErrors || {}), ...(paid.methodErrors || {}) };
  const refusedCandidates = [...new Set([...(free.refusedCandidates || []), ...(paid.refusedCandidates || [])])];
  const refusedNow = new Set(paid.refusedCandidates || []);
  const seen = new Set();
  // BRO-8950 (Codex ship-check): the paid step's read of a link is the later, fuller one: its refusal replaces the free
  // pass's for the same link and method (a free 'garbage' teaser must not outlive a paid read judged not_longer).
  const key = (u) => `${u.url}|${u.method}`;
  const paidKeys = new Set((paid.foundUnreadable || []).filter(Boolean).map(key));
  const foundUnreadable = [...(free.foundUnreadable || []).filter((u) => !refusedNow.has(u.url) && !paidKeys.has(key(u))), ...(paid.foundUnreadable || [])]
    .filter((u) => { const k = key(u); if (seen.has(k)) return false; seen.add(k); return true; });
  // A re-read method's walled-fallback status stays the free pass's (it saw every candidate; the re-read saw a few).
  const methodsIfWalledRefused = { ...(free.methodsIfWalledRefused || {}) };
  for (const [m, st] of Object.entries(paid.methodsIfWalledRefused || {})) if (!seeded.includes(m)) methodsIfWalledRefused[m] = st;
  // BRO-8950 methodsOpen: a method the paid step re-ran takes the paid step's list. A seeded (re-read) method keeps the
  // free pass's list minus each 'retry <url>' the re-read settled: refused on evidence, or read in full and left
  // nothing open (it was found_unreadable there with no entry naming the url).
  const methodsOpen = Object.fromEntries(Object.entries(free.methodsOpen || {}).map(([m, l]) => [m, [...l]]));
  for (const m of Object.keys(paid.methods || {})) {
    if (!seeded.includes(m)) { if (paid.methodsOpen && m in paid.methodsOpen) methodsOpen[m] = [...paid.methodsOpen[m]]; else delete methodsOpen[m]; continue; }
    if (!methodsOpen[m]) continue;
    const pOpen = paid.methodsOpen && paid.methodsOpen[m];
    const settled = (u) => refusedNow.has(u) || (Array.isArray(pOpen) && !pOpen.some((e) => e.endsWith(` ${u}`)) && (paid.foundUnreadable || []).some((x) => x.url === u && x.method === m));
    methodsOpen[m] = methodsOpen[m].filter((e) => !(e.startsWith('retry ') && settled(e.slice(6))));
  }
  if (paid.ok) return { ...paid, methods, timings, methodErrors, refusedCandidates, foundUnreadable, methodsIfWalledRefused, methodsOpen };
  return { ...free, ...outcomeOf(methods, foundUnreadable), methods, timings, methodErrors, refusedCandidates, foundUnreadable, methodsIfWalledRefused, methodsOpen };
}

/**
 * The driver loop's URL_FIND scheduling decision for one visit of item i
 * (gap-recovery-driver.runLive; the throughput tests drive it too). Pure.
 *  - 'defer': its pooled search is running or queued and there is other work
 *    left: set it aside to the end of the pass, so the loop never blocks on a
 *    slow search (12-05: one took ~25 min). In the drain a deferred item that
 *    is still running is set aside again while a later one is already done.
 *  - 'ready': use its pooled search; the slice does not gate it (it is already
 *    paid for in free index time and costs the other strategies nothing).
 *  - 'wait': deferred and still running, later ones running too: wait for
 *    the first of them to finish (pool.waitAny), then set this one aside again.
 *  - 'skip': not pooled, and the slice is spent.
 *  - 'inplace': not pooled, slice left: search here, as before the pool.
 * @param {object} o
 * @param {'none'|'running'|'done'} o.poolState
 * @param {boolean} o.queued        planned for the pool, not started, pool still starting
 * @param {boolean} o.deferred      set aside earlier this run
 * @param {number}  o.workLeftAfter items after this one in the loop's order
 * @param {boolean} o.laterDone     a later item in the order has a finished pooled search
 * @param {boolean} o.sliceSpent
 */
function loopStep({ poolState, queued = false, deferred = false, workLeftAfter = 0, laterDone = false, laterRunning = false, sliceSpent = false }) {
  const pooled = poolState !== 'none' || queued;
  if (pooled && poolState !== 'done' && workLeftAfter > 0 && (!deferred || (poolState === 'running' && laterDone))) return 'defer';
  // In the drain, with later searches still running too: wait for whichever finishes first, then choose again.
  if (deferred && poolState === 'running' && laterRunning && workLeftAfter > 0) return 'wait';
  if (pooled) return 'ready';
  return sliceSpent ? 'skip' : 'inplace';
}

/**
 * Stop starting pooled searches once less than `reserveMs` of the run's time
 * budget is left: a search started then (up to ~10 min with its index budgets)
 * would likely not be consumed before the loop stops. Not tied to the URL_FIND
 * slice any more: the loop defers pooled items instead of waiting on them, so
 * they cost the other strategies no time (BRO-8690, 12-05). Pure.
 */
function poolShouldStop({ elapsedMs, budgetMs, reserveMs = 10 * 60000 }) {
  if (!(budgetMs > 0)) return false;
  return budgetMs - elapsedMs < Math.min(reserveMs, budgetMs / 3);
}

/**
 * BRO-8880: wait for `promise` at most `msLeft` ms. Resolves to its value, or
 * to DEADLINE when the time runs out first (the promise keeps running; the
 * caller stops the pool and leaves). A run's loop must never await a search
 * past its time budget: on 12-07 two shards waited on pooled searches 30 min
 * past budget and the sweep had to SIGTERM them (no summary written).
 */
const DEADLINE = Symbol('url-find-deadline');
function raceDeadline(promise, msLeft) {
  if (!(msLeft > 0)) { Promise.resolve(promise).catch(() => {}); return Promise.resolve(DEADLINE); }
  let t;
  // Not unref'd: the timer always fires or is cleared when the search settles, and an unref'd timer let the
  // process (and node --test with isolation=none) exit with the race still pending (land run 47797676401).
  const timer = new Promise((res) => { t = setTimeout(() => res(DEADLINE), msLeft); });
  return Promise.race([Promise.resolve(promise).finally(() => clearTimeout(t)), timer]);
}

module.exports = { DEADLINE, raceDeadline, createUrlFindPool, urlFindConcurrency, urlFindLookahead, inPlaceMethodBudgets, poolEligible, paidStepPlan, mergePaidCompletion, loopStep, poolShouldStop };
