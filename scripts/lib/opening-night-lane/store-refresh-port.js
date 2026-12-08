'use strict';
/**
 * BRO-8909 W2a: the lane's best-effort ask to the show-refresh publisher (publish-show-refresh.yml).
 *
 * After a lane batch is pushed to core data, the full deploy (vercel-deploy.yml) still ships the whole site in
 * 12-16 minutes. The show page, its reviews.json and the homepage overlay are served from the show-refresh store, so
 * one extra workflow_dispatch of the publisher (median 187s, max 414s measured on 29 real runs) puts them live in
 * about 3 minutes while the deploy runs in parallel. Browse, lists and the iOS app stay on the deploy.
 *
 * Modes (env OPENING_NIGHT_LANE_STORE_REFRESH):
 *   off     (code default) never dispatches. opening-night-lane-live.yml sets shadow unless the repo variable says
 *           otherwise (BRO-8909 goal 1, 2026-12-08).
 *   shadow  dispatches with write=false: the publisher plans and reports (parity on targets) and writes nothing.
 *   on      dispatches with write=true. The workflow still refuses to write while repo variable
 *           SHOW_REFRESH_PUBLISH_WRITES is 'off' (the kill switch), SHOW_REFRESH_PUBLISH_DISABLED=true disables the
 *           run, and the store's own kill row stops the write.
 * Never throws into publish and never delays the deploy dispatch: a failure is logged and counted, because the full
 * deploy is already running and ships the same data.
 *
 * Coalescing: the publisher reads core data when it starts, and the concurrency group show-refresh-publish keeps one
 * pending run, so a second dispatch right behind the first costs nothing. A dispatch inside MIN_GAP_MS of the last one
 * is coalesced into it, and one trailing dispatch fires when the gap has passed (the earlier run may already have read
 * its data). Past the gap a batch always gets its own dispatch.
 *
 * Stage 3 (BRO-8909): a lane write run stays in the shared group (run beside a backstop with older data, its slice
 * would be dropped as unchanged), retries a CAS lost to rebuild-fast's inline publish, and shadow runs have a group per
 * run. A write for another show that replaces a pending one is carried by the next run (BRO-9013, lane-carry.js); the watchdog
 * keeps every URL any write
 * dispatch promised until it sees them; coalesced batches merge their URLs into the one trailing dispatch.
 * A removal-only batch is skipped here (removal-only-waits-for-deploy): the publisher's count-drop guard refuses it.
 * In mode on, a watchdog re-dispatches once when the reviews are not on the store-served page WATCHDOG_MS later.
 * BRO-9013: "on the page" means a review row in the published review list carrying the score the lane published
 * (checkLive(urls, scores)), not the URL anywhere in the HTML. A pending lane write that GitHub replaces is carried by
 * the next publisher run (scripts/lib/show-refresh/lane-carry.js), so the watchdog is the last resort, not the path.
 */
const deployPort = require('./deploy-port');

const WORKFLOW = 'publish-show-refresh.yml';
const SOURCE = 'lane-press-night';
const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ON: 'on' });
const MIN_GAP_MS = 30 * 1000;
// BRO-8909 stage 3: the publisher takes 3-7 min (median 187s, max 414s measured); a write dispatch whose reviews are not
// on the store-served page 15 min later is re-dispatched once (and logged), never more: the deploy ships them anyway.
const WATCHDOG_MS = 15 * 60 * 1000;

/** env value -> mode. Anything unknown is off: a typo must never turn writes on. */
function modeFromEnv(env = process.env) {
  const v = String((env && env.OPENING_NIGHT_LANE_STORE_REFRESH) || '').trim().toLowerCase();
  return v === MODES.SHADOW || v === MODES.ON ? v : MODES.OFF;
}

/**
 * The decision, pure.
 * @param {{mode:string, show:string, now:number, lastDispatchAt?:number|null}} a
 * @returns {{action:'skip'|'dispatch', write:boolean, reason:string}}
 */
function planStoreRefresh({ mode, show, now, lastDispatchAt = null, expectedUrls = null, absentUrls = null }) {
  if (mode !== MODES.SHADOW && mode !== MODES.ON) return { action: 'skip', write: false, reason: 'mode-off' };
  if (typeof show !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(show)) return { action: 'skip', write: false, reason: 'bad-show-id' };
  // A batch that only takes reviews down lowers the show's review count below the build's, which the publisher refuses
  // (REVIEW_COUNT_DROP), so the store cannot carry it: the removal waits for the deploy and no store-live is claimed.
  if (Array.isArray(expectedUrls) && !expectedUrls.length && Array.isArray(absentUrls) && absentUrls.length) {
    return { action: 'skip', write: false, reason: 'removal-only-waits-for-deploy' };
  }
  if (!Number.isFinite(now)) return { action: 'skip', write: false, reason: 'no-clock' };
  if (Number.isFinite(lastDispatchAt) && now - lastDispatchAt < MIN_GAP_MS) return { action: 'skip', write: false, reason: 'coalesced' };
  return { action: 'dispatch', write: mode === MODES.ON, reason: mode === MODES.ON ? 'dispatch-write' : 'dispatch-shadow' };
}

/**
 * @param {{show:string, mode?:string, exec?:Function, sleep?:Function, now?:()=>number, log?:(m:string)=>void}} o
 * @returns {{refresh:()=>Promise<{dispatched:boolean, reason:string, write?:boolean, error?:string}>, stats:()=>object}}
 */
/** Union of two refresh() argument sets (expectedUrls / absentUrls), keeping null when neither side had a list. Pure. */
function mergeArgs(a, b) {
  const out = {};
  for (const k of ['expectedUrls', 'absentUrls']) {
    if (Array.isArray(a[k]) || Array.isArray(b[k])) out[k] = [...new Set([...(a[k] || []), ...(b[k] || [])])];
  }
  // BRO-9013: the newer batch's score wins (a rescore of a URL an earlier batch published).
  if (a.expectedScores || b.expectedScores) out.expectedScores = { ...(a.expectedScores || {}), ...(b.expectedScores || {}) };
  return out;
}

function createStoreRefreshPort({ show, mode = MODES.OFF, exec, sleep, now = () => Date.now(), log = () => {}, setTimer, checkLive = null, watchdogMs = WATCHDOG_MS }) {
  let lastDispatchAt = null;
  let trailing = null; // merged args of every batch coalesced since the last dispatch (null = no trailing ask queued)
  let watchGen = 0;
  const watchUrls = new Set(); // every URL a write dispatch promised and the watchdog has not yet seen
  const watchScores = new Map(); // url -> the score the lane published for it (BRO-9013: the row must carry it)
  // unref'd: a trailing ask is best effort and must never keep the lane process alive.
  const timer = setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); });
  const stats = { dispatched: 0, coalesced: 0, failed: 0, skipped: 0, watchdogRedispatched: 0, watchdogOk: 0 };
  async function dispatch(write) {
    return deployPort.runGhWorkflow({
      workflow: WORKFLOW, fields: { source: SOURCE, shows: show, write: write ? 'true' : 'false' },
      ...(exec ? { exec } : {}), ...(sleep ? { sleep } : {}),
    });
  }
  // Watchdog (mode on only, needs checkLive(urls) -> true|false|null): one timer per latest write dispatch; a newer
  // dispatch supersedes it. Not seen after watchdogMs -> one re-dispatch past the coalescing gap, and a warning.
  // A newer dispatch restarts the timer but keeps the older dispatches' URLs in the watched set (BRO-8909 review).
  function armWatchdog(urls, scores) {
    if (typeof checkLive !== 'function' || !Array.isArray(urls) || !urls.length) return;
    for (const u of urls) watchUrls.add(u);
    for (const [u, v] of Object.entries(scores || {})) watchScores.set(u, v);
    const gen = ++watchGen;
    timer(async () => {
      if (gen !== watchGen) return;
      let seen = null;
      try { seen = await checkLive([...watchUrls], Object.fromEntries([...watchScores].filter(([u]) => watchUrls.has(u)))); } catch { seen = null; }
      if (seen !== false) { if (seen === true) { stats.watchdogOk++; watchUrls.clear(); watchScores.clear(); } return; }
      if (gen !== watchGen) return;
      stats.watchdogRedispatched++;
      log(`::warning::store-refresh: ${show} reviews not on the store-served page ${Math.round(watchdogMs / 60000)} min after the write dispatch; re-dispatching once (the deploy still ships them)`);
      try { const res = await dispatch(true); if (!res.ok) { stats.failed++; log(`store-refresh: watchdog re-dispatch failed for ${show}: ${res.error}`); } } catch { stats.failed++; }
    }, watchdogMs);
  }
  async function refresh(args = {}) {
    try {
      const plan = planStoreRefresh({ mode, show, now: now(), lastDispatchAt, expectedUrls: args.expectedUrls || null, absentUrls: args.absentUrls || null });
      if (plan.action !== 'dispatch') {
        if (plan.reason === 'coalesced') {
          stats.coalesced++;
          // The run the earlier dispatch started may already have read its data, so a batch that landed
          // inside the gap gets exactly one trailing dispatch once the gap has passed.
          // Every coalesced batch's URLs ride the one trailing ask, so the watchdog covers all of them.
          if (trailing) trailing = mergeArgs(trailing, args);
          else {
            trailing = mergeArgs({}, args);
            timer(() => { const merged = trailing; trailing = null; refresh(merged).catch(() => {}); }, Math.max(0, MIN_GAP_MS - (now() - lastDispatchAt)) + 1000);
          }
        } else stats.skipped++;
        return { dispatched: false, reason: plan.reason };
      }
      lastDispatchAt = now();
      const res = await dispatch(plan.write);
      if (!res.ok) { stats.failed++; log(`store-refresh: dispatch failed for ${show}: ${res.error}`); return { dispatched: false, reason: 'dispatch-failed', write: plan.write, error: res.error }; }
      stats.dispatched++;
      log(`store-refresh: ${plan.reason} for ${show}`);
      if (plan.write) armWatchdog(args.expectedUrls, args.expectedScores);
      return { dispatched: true, reason: plan.reason, write: plan.write };
    } catch (e) {
      stats.failed++;
      return { dispatched: false, reason: 'error', error: String((e && e.message) || e).slice(0, 300) };
    }
  }
  return { refresh, stats: () => ({ ...stats }) };
}

module.exports = { WORKFLOW, SOURCE, MODES, MIN_GAP_MS, WATCHDOG_MS, modeFromEnv, planStoreRefresh, mergeArgs, createStoreRefreshPort };
