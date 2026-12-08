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
 * Known limits (stage 3 must close them before mode on): the concurrency group keeps one pending run, so a dispatch for
 * another show or a backstop can displace a pending lane write run, and that show then waits for the full deploy
 * (shadow runs have their own group since 2026-12-08, so they displace nothing);
 * a removal-only batch is not carried by this path (the count-drop guard compares against the build).
 */
const deployPort = require('./deploy-port');

const WORKFLOW = 'publish-show-refresh.yml';
const SOURCE = 'lane-press-night';
const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ON: 'on' });
const MIN_GAP_MS = 30 * 1000;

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
function planStoreRefresh({ mode, show, now, lastDispatchAt = null }) {
  if (mode !== MODES.SHADOW && mode !== MODES.ON) return { action: 'skip', write: false, reason: 'mode-off' };
  if (typeof show !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(show)) return { action: 'skip', write: false, reason: 'bad-show-id' };
  if (!Number.isFinite(now)) return { action: 'skip', write: false, reason: 'no-clock' };
  if (Number.isFinite(lastDispatchAt) && now - lastDispatchAt < MIN_GAP_MS) return { action: 'skip', write: false, reason: 'coalesced' };
  return { action: 'dispatch', write: mode === MODES.ON, reason: mode === MODES.ON ? 'dispatch-write' : 'dispatch-shadow' };
}

/**
 * @param {{show:string, mode?:string, exec?:Function, sleep?:Function, now?:()=>number, log?:(m:string)=>void}} o
 * @returns {{refresh:()=>Promise<{dispatched:boolean, reason:string, write?:boolean, error?:string}>, stats:()=>object}}
 */
function createStoreRefreshPort({ show, mode = MODES.OFF, exec, sleep, now = () => Date.now(), log = () => {}, setTimer }) {
  let lastDispatchAt = null;
  let trailing = false;
  // unref'd: a trailing ask is best effort and must never keep the lane process alive.
  const timer = setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); });
  const stats = { dispatched: 0, coalesced: 0, failed: 0, skipped: 0 };
  async function refresh() {
    try {
      const plan = planStoreRefresh({ mode, show, now: now(), lastDispatchAt });
      if (plan.action !== 'dispatch') {
        if (plan.reason === 'coalesced') {
          stats.coalesced++;
          // The run the earlier dispatch started may already have read its data, so a batch that landed
          // inside the gap gets exactly one trailing dispatch once the gap has passed.
          if (!trailing) {
            trailing = true;
            timer(() => { trailing = false; refresh().catch(() => {}); }, Math.max(0, MIN_GAP_MS - (now() - lastDispatchAt)) + 1000);
          }
        } else stats.skipped++;
        return { dispatched: false, reason: plan.reason };
      }
      lastDispatchAt = now();
      const res = await deployPort.runGhWorkflow({
        workflow: WORKFLOW, fields: { source: SOURCE, shows: show, write: plan.write ? 'true' : 'false' },
        ...(exec ? { exec } : {}), ...(sleep ? { sleep } : {}),
      });
      if (!res.ok) { stats.failed++; log(`store-refresh: dispatch failed for ${show}: ${res.error}`); return { dispatched: false, reason: 'dispatch-failed', write: plan.write, error: res.error }; }
      stats.dispatched++;
      log(`store-refresh: ${plan.reason} for ${show}`);
      return { dispatched: true, reason: plan.reason, write: plan.write };
    } catch (e) {
      stats.failed++;
      return { dispatched: false, reason: 'error', error: String((e && e.message) || e).slice(0, 300) };
    }
  }
  return { refresh, stats: () => ({ ...stats }) };
}

module.exports = { WORKFLOW, SOURCE, MODES, MIN_GAP_MS, modeFromEnv, planStoreRefresh, createStoreRefreshPort };
