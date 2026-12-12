'use strict';
/**
 * Deploy port for the opening-night lane (BRO-6649, plan v2 Step 3).
 *
 * A lane publish used to wait for the 5-minute deploy cron, which fired hours late on Oct 29-30. Now the publish
 * dispatches vercel-deploy.yml itself with `source=lane-press-night`. should-deploy-gate.js treats
 * "lane-press-night" as an urgent source (BRO-8028: empty/unknown sources are routine and throttled), i.e. "ship now" (deduped only when HEAD is
 * live and core data has not advanced; the lane's core-data push has advanced it). The gate only decides, it cannot
 * deploy, so the explicit source value is the press-night reason and the audit trail. The dispatch is made only from a
 * leased lane publish, at most one open dispatch per show (CLAUDE.md section 2: no routine manual deploys).
 *
 * deploy() never blocks: publish.js polls the live site for the batch's URLs anyway. "In flight" means a dispatch is
 * open until the URLs it covers are seen live through observe() (fed by the cache-busted live fetch) or CEILING_MS
 * passes. Waiting inside deploy() would spend the batch's 20 minute verify budget, so it does not.
 *
 * BRO-8657: a batch that lands after the open dispatch's `gh workflow run` returned gets its OWN dispatch at once (up to
 * MAX_OPEN open at a time). It used to queue behind the open one until that build was seen live: on Inter Alia
 * (2026-12-01) 15 reviews pushed at 04:40:42Z waited for the 04:38 build, dispatched at 04:50:38 and went live ~05:04.
 * That build had pulled core data before their push, so it could never carry them, and vercel-deploy.yml runs each
 * dispatch in its own concurrency group (the 04:50 and 04:56 builds overlapped and both shipped in 12-14 minutes).
 * A batch arriving while a dispatch call is still in progress rides that dispatch (its build has not started); past
 * MAX_OPEN a batch queues, and when an open dispatch ends one trailing dispatch goes out for queued URLs still not live.
 */
const { execFileSync } = require('child_process');
const { canonicalUrl } = require('./discovery');

const WORKFLOW = 'vercel-deploy.yml';
const SOURCE = 'lane-press-night';
const CEILING_MS = 13 * 60 * 1000; // a Vercel build is ~9 minutes (vercel-deploy.yml)
const MAX_OPEN = 3; // open dispatches per show; a burst beyond this queues for the trailing dispatch
// BRO-8908: the same cap across ALL shows of the night. Every show's lane runs in its own process on its own runner, so
// MAX_OPEN cannot see the others; on 2026-12-07 the duplicate deploy runs piled up to 20 at once and starved the runner
// pool. The count comes from the Actions API (lane-press-night runs are titled LANE_RUN_TITLE_MARK, vercel-deploy.yml
// run-name). Soft cap: two shows can read the same count at once, so it can overshoot by up to the number of shows.
const NIGHT_MAX_OPEN = 6;
const NIGHT_MAX_HOLD_MS = 8 * 60 * 1000; // a held review never waits longer than this: past it the dispatch goes ahead even over the cap. 8 min hold + ~9 min build stays inside the 20-minute live-verification budget
const NIGHT_RECHECK_MS = 60 * 1000; // after the cap holds a dispatch, look again no sooner than this (bounds API calls)
const LANE_RUN_TITLE_MARK = 'lane press-night';
const MAX_DISPATCHES_PER_URL = 3; // a URL that is still not live after this many builds is not a deploy problem; the live-timeout page covers it
const IN_FLIGHT_MAX_AGE_MS = 60 * 60 * 1000; // above vercel-deploy.yml's 45-min job timeout (a build is ~9 min): an older run is a ghost, not a build
const EXEC_TIMEOUT_MS = 30 * 1000; // execFileSync blocks the event loop (and the lease heartbeat); never let gh hang it
const BACKOFF_MS = [5000, 15000, 45000]; // same shape as scripts/lib/dispatch-with-retry.sh (4 attempts)
// Only real rate limits retry. A 403 "Resource not accessible by integration" is a permissions error and will not clear.
const RETRYABLE = /rate.?limit|HTTP 429|secondary/i;

/**
 * `gh workflow run <workflow> --ref <ref> -f k=v ...` with the dispatch-with-retry.sh backoff on rate limits.
 * Returns {ok, error?}. Shared by the deploy dispatcher and the store-refresh port (BRO-8909 W2a).
 */
async function runGhWorkflow({ workflow, ref = 'main', fields = {}, exec = execFileSync, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const args = ['workflow', 'run', workflow, '--ref', ref];
  for (const [k, v] of Object.entries(fields)) args.push('-f', `${k}=${v}`);
  let last = '';
  for (let i = 0; i <= BACKOFF_MS.length; i++) {
    try {
      exec('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS });
      return { ok: true };
    } catch (e) {
      last = String((e && (e.stderr || e.message)) || e).slice(0, 300);
      if (!RETRYABLE.test(last) || i === BACKOFF_MS.length) break;
      await sleep(BACKOFF_MS[i]);
    }
  }
  return { ok: false, error: last };
}

/** gh workflow run vercel-deploy.yml with the dispatch-with-retry.sh backoff on rate limits. Returns {ok, error?}. */
function ghDispatcher({ exec = execFileSync, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ref = 'main' } = {}) {
  return () => runGhWorkflow({ workflow: WORKFLOW, ref, fields: { source: SOURCE }, exec, sleep });
}

/**
 * BRO-8908: how many lane deploy runs are in flight (queued or running) across every show of the night. Returns null when
 * the count cannot be read: the caller then dispatches anyway (never strand a review to save a build).
 */
function ghInFlightCounter({ exec = execFileSync, repo = process.env.GITHUB_REPOSITORY, now = () => Date.now() } = {}) {
  return async () => {
    if (!repo) return null;
    // A run older than IN_FLIGHT_MAX_AGE_MS is a GitHub ghost (queued with no jobs; 4 such Deploy runs sat 6.5h on
    // 2026-12-07), not a build: counting it would hold every review behind the cap for the whole night.
    const cutoff = new Date(now() - IN_FLIGHT_MAX_AGE_MS).toISOString();
    let total = 0;
    for (const status of ['queued', 'in_progress']) {
      try {
        const out = exec('gh', ['api', `repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&status=${status}&per_page=100`,
          '--jq', `[.workflow_runs[] | select(((.display_title // "") | contains("${LANE_RUN_TITLE_MARK}")) and ((.created_at // "") >= "${cutoff}"))] | length`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS });
        const n = Number(String(out).trim());
        if (!Number.isFinite(n)) return null;
        total += n;
      } catch { return null; }
    }
    return total;
  };
}

/**
 * @param {{show:string, night?:string, dispatch:()=>Promise<{ok:boolean,error?:string}>, page?:(o:object)=>any,
 *          now?:()=>number, ceilingMs?:number, log?:(m:string)=>void}} o
 */
function createDeployPort({ show, night, dispatch, page, now = () => Date.now(), ceilingMs = CEILING_MS, maxOpen = MAX_OPEN, nightMaxOpen = NIGHT_MAX_OPEN, inFlight = null, log = (m) => console.warn(m) } = {}) {
  if (!show || typeof dispatch !== 'function') throw new Error('deploy-port: show and dispatch are required');
  let opens = []; // [{at, urls:Set, absent:Set, pending:boolean}]; pending = the dispatch call itself is still running
  let queuedAbsent = new Set(); // BRO-7958: URLs a take-down removed that still must be seen gone (the mirror of `queued`)
  let queued = new Set(); // URLs from batches that arrived while a dispatch was open, or whose dispatch failed
  const attempts = new Map(); // url -> dispatches that covered it
  const dispatches = [];
  let running = Promise.resolve();
  let nightHeldSince = 0; // when the current continuous hold began (0 = not held)
  let nightHoldUntil = 0; // BRO-8908: the night-wide cap held a dispatch; no new dispatch is tried before this
  const nightHeld = () => !!inFlight && now() < nightHoldUntil;

  const pageSafe = async (title, description) => {
    if (!page) return;
    try { await page({ conditionKey: `lane-deploy-dispatch:${show}:${night || 'night'}`, disposition: 'digest', title, description }); } catch (e) { log(`deploy-port: page failed (${String((e && e.message) || e).slice(0, 120)})`); } // paging must not break a publish
  };

  /** Start a dispatch for `urls`. The slot is open before the call, so a batch arriving during the call queues instead. */
  function fire(urls, absentUrls = new Set()) {
    const cover = new Set([...urls].filter((u) => (attempts.get(u) || 0) < MAX_DISPATCHES_PER_URL));
    const absent = new Set([...absentUrls].filter((u) => (attempts.get(`absent:${u}`) || 0) < MAX_DISPATCHES_PER_URL));
    if (!cover.size && !absent.size) return { dispatched: false, reason: urls.size || absentUrls.size ? 'dispatch cap per URL reached; the cron and the live-timeout page cover it' : 'nothing landed' };
    for (const u of cover) attempts.set(u, (attempts.get(u) || 0) + 1);
    for (const u of absent) attempts.set(`absent:${u}`, (attempts.get(`absent:${u}`) || 0) + 1);
    const slot = { at: now(), urls: cover, absent, pending: true };
    opens.push(slot);
    running = running.then(async () => {
      // BRO-8908: the night-wide cap. The slot above is already open, so a batch arriving during this await rides it.
      if (inFlight) {
        let n = null;
        try { n = await inFlight(); } catch { n = null; }
        if (!Number.isFinite(n)) log('deploy-port: lane build count unreadable; the night cap is off for this dispatch');
        if (Number.isFinite(n) && n < nightMaxOpen) nightHeldSince = 0;
        if (Number.isFinite(n) && n >= nightMaxOpen && !(nightHeldSince && now() - nightHeldSince >= NIGHT_MAX_HOLD_MS)) {
          if (!nightHeldSince) nightHeldSince = now();
          nightHoldUntil = now() + NIGHT_RECHECK_MS;
          opens = opens.filter((o) => o !== slot);
          for (const u of slot.urls) { queued.add(u); attempts.set(u, Math.max(0, (attempts.get(u) || 1) - 1)); }
          for (const u of slot.absent || []) { queuedAbsent.add(u); attempts.set(`absent:${u}`, Math.max(0, (attempts.get(`absent:${u}`) || 1) - 1)); }
          log(`deploy held: ${n} lane builds in flight across the night (cap ${nightMaxOpen}); queued for the trailing dispatch`);
          return;
        }
      }
      nightHeldSince = 0; // the hold ended (room, or the bound was reached): the next full night starts a fresh clock
      let res;
      try { res = await dispatch(); } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
      dispatches.push({ at: now(), urls: [...cover], ...(absent.size ? { absent: [...absent] } : {}), ok: !!(res && res.ok) });
      if (res && res.ok) { slot.pending = false; slot.at = now(); log(`deploy dispatched (${cover.size + absent.size} url(s))`); return; }
      opens = opens.filter((o) => o !== slot);
      for (const u of cover) queued.add(u);
      for (const u of absent) queuedAbsent.add(u); // a failed dispatch still counts toward the per-URL cap, so the retry on the next batch or poll is bounded
      await pageSafe(`Lane deploy dispatch failed for ${show}`, `gh workflow run ${WORKFLOW} failed: ${(res && res.error) || 'unknown'}. The 5-minute deploy cron still ships the data; the live poll keeps running.`);
    });
    return { dispatched: true };
  }

  const expired = (o) => !o.pending && now() - o.at >= ceilingMs;
  const done = (o, live) => [...o.urls].every((u) => live.has(u)) && [...(o.absent || [])].every((u) => !live.has(u));

  /** Close `slot` (its URLs not seen live go round again), then fire one trailing dispatch for what is still queued. */
  function closeAndMaybeTrail(liveSet, slot) {
    if (slot) {
      opens = opens.filter((o) => o !== slot);
      // BRO-8657 review: only what the live site still lacks (or still shows, for a take-down) goes round again, so a
      // trail that has to wait for a slot does not keep URLs that are already live queued for a needless rebuild.
      for (const u of slot.urls) if (!(liveSet && liveSet.has(u))) queued.add(u);
      for (const u of slot.absent || []) if (!liveSet || liveSet.has(u)) queuedAbsent.add(u);
    }
    if (opens.some((o) => o.pending) || opens.length >= maxOpen || nightHeld()) return null; // the trail waits for a slot
    const rest = new Set([...queued].filter((u) => !(liveSet && liveSet.has(u))));
    const restAbsent = new Set([...queuedAbsent].filter((u) => !liveSet || liveSet.has(u))); // still live: the removal has not shipped
    queued = new Set(); queuedAbsent = new Set();
    return rest.size || restAbsent.size ? fire(rest, restAbsent) : null;
  }

  return {
    /** Never blocks on the dispatch or the build. */
    deploy({ expectedUrls = [], absentUrls = [], night: n } = {}) {
      if (n) night = n;
      const urls = new Set(expectedUrls.map(canonicalUrl).filter(Boolean));
      const gone = new Set(absentUrls.map(canonicalUrl).filter(Boolean));
      for (const o of opens.filter(expired)) closeAndMaybeTrail(null, o);
      // A dispatch call still in progress: its build starts after this batch's push, so the batch rides it (and is
      // tracked by it: a URL it misses goes round again when it closes).
      const riding = opens.find((o) => o.pending);
      if (riding) {
        // riding counts as a dispatch for each URL, so a URL that keeps missing builds still stops at MAX_DISPATCHES_PER_URL
        const capOk = (k) => (attempts.get(k) || 0) < MAX_DISPATCHES_PER_URL;
        for (const u of urls) if (capOk(u)) { attempts.set(u, (attempts.get(u) || 0) + 1); riding.urls.add(u); }
        for (const u of gone) if (capOk(`absent:${u}`)) { attempts.set(`absent:${u}`, (attempts.get(`absent:${u}`) || 0) + 1); (riding.absent = riding.absent || new Set()).add(u); }
        return { dispatched: false, coalesced: true };
      }
      if (opens.length >= maxOpen || nightHeld()) { for (const u of urls) queued.add(u); for (const u of gone) queuedAbsent.add(u); return { dispatched: false, coalesced: true }; }
      const all = new Set([...urls, ...queued]); queued = new Set();
      const allGone = new Set([...gone, ...queuedAbsent]); queuedAbsent = new Set();
      return fire(all, allGone);
    },
    /** Called with the live show doc after every cache-busted fetch. */
    observe(doc) {
      const live = new Set(((doc && doc.rv) || []).map((x) => canonicalUrl(x && x.u)).filter(Boolean));
      // a queued URL that is already live (another build or the cron shipped it) needs no dispatch; nor a take-down already gone
      for (const u of [...queued]) if (live.has(u)) queued.delete(u);
      for (const u of [...queuedAbsent]) if (!live.has(u)) queuedAbsent.delete(u);
      // anything a closed dispatch covered that is still not live goes round again (closeAndMaybeTrail re-queues it)
      for (const o of opens.filter((x) => !x.pending && (done(x, live) || expired(x)))) closeAndMaybeTrail(live, o);
      // a failed dispatch, or a trail that waited for a slot, left URLs queued: retry them while they are still not live
      if ([...queued].some((u) => !live.has(u)) || [...queuedAbsent].some((u) => live.has(u))) closeAndMaybeTrail(live);
    },
    /** Resolves when every dispatch started so far has finished (tests, shutdown). */
    idle: async () => { let p; do { p = running; await p; } while (p !== running); },
    isOpen: () => opens.length > 0,
    dispatches: () => dispatches.slice(),
  };
}

// BRO-8908: kill switch for the per-night cap. Only the exact string '0' turns it off (an unset repo variable renders as '').
function nightCapEnabled(env) { return (env || {}).OPENING_NIGHT_LANE_NIGHT_CAP !== '0'; }

module.exports = { nightCapEnabled, IN_FLIGHT_MAX_AGE_MS, WORKFLOW, SOURCE, CEILING_MS, MAX_OPEN, NIGHT_MAX_OPEN, NIGHT_MAX_HOLD_MS, NIGHT_RECHECK_MS, LANE_RUN_TITLE_MARK, MAX_DISPATCHES_PER_URL, runGhWorkflow, ghDispatcher, ghInFlightCounter, createDeployPort };
