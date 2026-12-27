'use strict';
/**
 * BRO-6621 (plan v2 step 6): start the opening-night lane and its watchdog with no cron on the critical path, and fall
 * back to the old path once when the lane dies.
 *
 *   Starter   The orchestrator ("Start lane night + watchdog") runs this on every tick. On a show's opening day,
 *             inside [embargo - 20h, embargo + 1h], it dispatches two separate workflow runs: the lane night run
 *             (opening-night-lane-live.yml mode=night) and the watchdog (opening-night-lane-watchdog.yml). Any one of
 *             the orchestrator's daily crons is enough, however late it fires. It starts nothing unless
 *             LANE_ONLY_MARKETS was read and covers the show: that variable being unset is the shadow hold, so a held
 *             night never starts night mode (planNightStart).
 *   Night     The lane run's night-wait job sleeps until lane start (embargo - 30 min) and re-dispatches itself when
 *             the wait is longer than one job may run, so every job stays under GitHub's 360-minute cap
 *             (planNightWait). The concurrency group is per show, so two shows on one night run side by side.
 *   Watchdog  A separate self-chaining run that checks the lease every 5 minutes (decideWatchdog). When the lane has
 *             been dead for the lease TTL it releases the dead lease FIRST (releaseDeadLease, a compare-and-swap that
 *             refuses a live lease), then dispatches the old path (opening-night-orchestrator.yml for the show) once,
 *             then stops. Paging per BRO-4603: a digest row and a red run, never a phone page.
 *   Stuck     BRO-6669: a lane that keeps its lease alive but publishes nothing. From 45 min after the release (the
 *             embargo, or the first time the census lists any review, whichever the watchdog saw), the night is stuck
 *             when the lane holds a live lease, the live site lacks reviews the census lists, and the live count has
 *             not risen for 30 min (stuckVerdict). The watchdog then releases that holder's lease (releaseStuckLease)
 *             and falls back exactly like a dead lane: same claim, one dispatch, same digest page. The census comes
 *             from the aggregators (scripts/lib/press-night-census.js), never from the lane's own ledger; no census
 *             yet, or a live count still rising, is never stuck.
 *
 * Pure decision functions plus runWatchdogTick with injected ports; scripts/lane-auto-fallback.js (starter, night-wait) and scripts/lane-watchdog.js are the CLIs.
 */
const { liveLeaseFor, embargoForNight, embargoInfoForNight, parseOnlyMarkets } = require('./lane-only-markets');
const { tokensMatchShow, standsDown } = require('./standdown');

const MIN = 60 * 1000;
const LEASE_TTL_MIN = 30;           // lease.js DEFAULT_TTL_MS
const LANE_LEAD_MIN = 30;           // the lane starts this long before the embargo
const LANE_WINDOW_PREEMBARGO_MIN = 275; // the same variable on: lane starts up to 60 min earlier (BRO-7786: up to 150 min with an observed early drop, window length unchanged, so the tail then ends at embargo +95), so the tail ends about 55 min sooner (the 355-min job cap leaves 5 min more window)
const LANE_WINDOW_MIN = 270;        // OPENING_NIGHT_LANE_WINDOW_MIN in opening-night-lane-live.yml (BRO-7740: only a confirmed embargo uses it; a market-default embargo takes the guard's start and 275 min, so the tail ends at embargo +185 instead of +240)
const START_BEFORE_MIN = 20 * 60;   // starter window opens 20h before the embargo (covers opening day's crons)
const START_AFTER_MIN = 60;         // and closes 1h after it; later than that the old path keeps the night
const WAIT_JOB_BUDGET_MIN = 330;    // longest sleep in one night-wait / watchdog job (job cap 350, GitHub 360)
const TICK_MIN = 5;
const STUCK_AFTER_RELEASE_MIN = 45; // BRO-6669: no stuck verdict before release + 45 min
const STUCK_FLAT_MIN = 30;          // and only after the live count has been flat this long
const OBSERVATION_FRESH_MIN = 10;   // a live/census reading older than this is not evidence

const nightRunTitle = (show, night) => `Opening-night lane night ${show} ${night}`;
const watchdogRunTitle = (show, night) => `Opening-night lane watchdog ${show} ${night}`;
const leaseKey = (show, night) => `${show}|${night}`;
// BRO-8878: null is "no time given" (now), never new Date(null) = 1970.
const toMs = (t) => (t == null ? Date.now() : new Date(t).getTime());

/** Lane start and the watchdog's window for one show-night, or null when the embargo is unknown. Pure. */
function nightTimes(show, night, { preembargo = false, dropProfiles } = {}) {
  const embargoMs = Date.parse(embargoForNight(show, night) || '');
  if (!Number.isFinite(embargoMs)) return null;
  // BRO-7280: with the pre-embargo guard the lane starts earlier (never before embargo - 90 min) and runs a longer window
  // (LANE_WINDOW_PREEMBARGO_MIN, the live workflow's value when the guard is on). BRO-7740: the guard is also on whenever the
  // embargo is only the market-default guess, so every caller (starter, night-wait, watchdog, driver) gets the same times.
  const pw = require('./preembargo-window');
  const mode = laneGuardMode(show, night, preembargo);
  // BRO-7786: with the guard on, the start follows the earliest drop observed on recorded nights for the market (embargo-drop-profiles.js);
  // a guess basis (too few nights) keeps the 90-min market default. `drop` says which basis was used, for the lane log and alerts.
  // Only for an ASSUMED embargo (the profile offsets are measured from the market hour, which a confirmed reviewEmbargoAt replaces).
  const drop = mode.enabled && mode.reason === 'assumed-embargo' ? dropBasisFor(show, night, dropProfiles) : null;
  const earliestDropMs = drop && drop.basis === 'observed' ? Date.parse(drop.fromAt) : undefined;
  const tz = mode.enabled ? require('../local-date').tzForMarket(show.category || show.market) : null;
  const defaultLaneStartMs = pw.laneStartMs({ embargoMs, timeZone: tz, enabled: mode.enabled }); // the start before any observed-drop adjustment (coverage windows anchor here)
  const laneStartMs = pw.laneStartMs({ embargoMs, timeZone: tz, enabled: mode.enabled, earliestDropMs });
  const windowMin = mode.enabled ? LANE_WINDOW_PREEMBARGO_MIN : LANE_WINDOW_MIN;
  return { embargoMs, laneStartMs, defaultLaneStartMs, watchEndMs: laneStartMs + (windowMin + LEASE_TTL_MIN) * MIN, guard: mode, drop };
}

let _benchProfiles;
/** BRO-7786: the drop window for a show-night from recorded nights. `profiles` undefined = the tracked test bench (cached); null = none. Never throws. */
function dropBasisFor(show, night, profiles) {
  try {
    const dp = require('../embargo-drop-profiles');
    if (profiles === undefined) { if (_benchProfiles === undefined) _benchProfiles = dp.loadBenchProfiles(); profiles = _benchProfiles; }
    const w = dp.dropWindow({ category: show.category || show.market, openingDate: night }, profiles);
    return { basis: w.basis, n: w.n, fromAt: w.fromAt, earliestMin: w.earliestMin, text: w.text };
  } catch { return { basis: 'none', n: 0, fromAt: null, earliestMin: null, text: 'drop profiles unavailable, so the market-hour default' }; }
}

/** BRO-7786: one line for the lane log and alert text: when the guard opens and which basis set it. Pure. */
function guardStartText(t) {
  if (!t || !t.guard || !t.guard.enabled) return 'pre-embargo guard off';
  const at = new Date(t.laneStartMs).toISOString();
  const d = t.drop || { basis: 'none' };
  const leadMin = Math.round((t.embargoMs - t.laneStartMs) / MIN);
  if (d.basis === 'observed' && t.laneStartMs < t.defaultLaneStartMs) {
    if (leadMin >= require('./preembargo-window').MAX_OBSERVED_LEAD_MIN) return `guard opens ${at} (embargo -${leadMin} min), CAPPED at the ${leadMin}-min maximum lead: the earliest of ${d.n} recorded nights (${d.earliestMin} min) would open it earlier`;
    return `guard opens ${at} (embargo -${leadMin} min), set by the earliest drop in ${d.n} recorded nights (${d.earliestMin} min vs the market hour)`;
  }
  if (d.basis === 'observed') return `guard opens ${at} (embargo -${leadMin} min), the default start; the earliest of ${d.n} recorded nights (${d.earliestMin} min) is not earlier`;
  return `guard opens ${at} (embargo -${leadMin} min), a GUESS: the market default, ${d.n || 0} recorded night(s) for this market`;
}

/** BRO-7740: the one place that decides whether the pre-embargo guard is on for a show-night. flagOn = the owner variable. */
function laneGuardMode(show, night, flagOn = false) {
  const info = show ? embargoInfoForNight(show, night) : { assumed: false };
  return require('./preembargo-window').guardMode({ flagOn: !!flagOn, assumed: !!info.assumed });
}

/** Does a read LANE_ONLY_MARKETS ({ok, value}) cover the show? Unread, unset or a typo = no. Pure. */
function laneOnlyCovers(onlyMarkets, show) {
  return !!(onlyMarkets && onlyMarkets.ok && tokensMatchShow(parseOnlyMarkets(onlyMarkets.value).tokens, show));
}

/**
 * Starter: should this tick dispatch the lane night run and the watchdog for `show`? Pure.
 * @param {{show:object, now?:any, onlyMarkets:{ok:boolean,value?:string}, standdown:{ok:boolean,value?:string},
 *          armed:boolean, seenTitles:string[]|null}} input  seenTitles: lane-night and watchdog run titles from the
 *          last day, any status (null = the run list failed).
 * @returns {{start:boolean, reason:string, night?:string, watchdogOnly?:boolean}}  watchdogOnly: dispatch only the watchdog
 */
function planNightStart({ show, now, onlyMarkets, standdown, armed, seenTitles, dropProfiles }) {
  const nowMs = toMs(now);
  const no = (reason) => ({ start: false, reason });
  if (!show || !show.id || !/^\d{4}-\d{2}-\d{2}$/.test(String(show.openingDate || ''))) return no('no opening night');
  const night = require('../press-night-record').pressNightDate(show);
  const t = nightTimes(show, night, { dropProfiles });
  if (!t) return no('embargo unknown');
  if (nowMs < t.embargoMs - START_BEFORE_MIN * MIN) return no('before the start window');
  if (nowMs > t.embargoMs + START_AFTER_MIN * MIN) return no('after the start window');
  // The shadow hold: only an owner-set LANE_ONLY_MARKETS naming the show starts night mode.
  if (!laneOnlyCovers(onlyMarkets, show)) return no('LANE_ONLY_MARKETS does not cover the show (shadow hold)');
  if (!standdown || !standdown.ok) return no('LANE_STANDDOWN unreadable');
  if (standsDown(standdown.value, show)) return no('LANE_STANDDOWN covers the show');
  if (!armed) return no('lane not armed');
  if (!Array.isArray(seenTitles)) return no('run list unreadable');
  // Once per show-night: a watchdog that already ran (and maybe fell back) must not be followed by a fresh lane.
  if (seenTitles.includes(watchdogRunTitle(show.id, night))) return no('watchdog already started for this night');
  // The lane run started but its watchdog dispatch failed: start the watchdog alone on this tick.
  if (seenTitles.includes(nightRunTitle(show.id, night))) return { start: true, watchdogOnly: true, reason: 'lane night run started without its watchdog', night };
  return { start: true, watchdogOnly: false, reason: 'opening day, lane-only, armed', night };
}

/**
 * night-wait job: how long to sleep before the lane starts. Pure.
 * @returns {{action:'go'|'sleep-go'|'sleep-chain'|'late'|'unknown', sleepMin:number, reason:string}}
 *   go          start the lane now
 *   sleep-go    sleep sleepMin, recheck the hold, then start
 *   sleep-chain sleep sleepMin (the whole budget), then dispatch the next hop and end without starting
 *   late        more than an hour past the embargo: do not start (the watchdog falls back)
 */
function planNightWait({ show, night, now, preembargo = false, dropProfiles }) {
  const nowMs = toMs(now);
  const t = show && nightTimes(show, night, { preembargo, dropProfiles });
  if (!t) return { action: 'unknown', sleepMin: 0, reason: 'embargo unknown' };
  if (nowMs > t.embargoMs + START_AFTER_MIN * MIN) return { action: 'late', sleepMin: 0, reason: 'more than 1h past the embargo' };
  const waitMin = Math.ceil((t.laneStartMs - nowMs) / MIN);
  if (waitMin <= 0) return { action: 'go', sleepMin: 0, reason: 'lane start reached' };
  if (waitMin <= WAIT_JOB_BUDGET_MIN) return { action: 'sleep-go', sleepMin: waitMin, reason: `lane starts in ${waitMin} min` };
  return { action: 'sleep-chain', sleepMin: WAIT_JOB_BUDGET_MIN, reason: `lane starts in ${waitMin} min; chaining` };
}

/**
 * Watchdog tick. Pure.
 * @param {{show:object, night:string, now?:any, leaseState:object|null, laneRun:{status:string, createdAt?:string}|null,
 *          sinceMs?:number, fallbackDone?:boolean, onlyMarkets?:{ok:boolean,value?:string},
 *          standdown?:{ok:boolean,value?:string}}} input
 *   leaseState null or {unknown:true} = unreadable. laneRun.status: 'active' (queued/in progress/waiting),
 *   'success', 'failure' (any other conclusion), 'none' (no run with the night title), 'unknown' (list failed).
 *   sinceMs: when the first watchdog hop started (a run that never appears is judged from then).
 *   leaseSeen: this watchdog (any hop) saw a live lease for the night. A lane run that ended green without ever
 *   holding one never ran the lane (a sleep-chain hop, a late start, a hold-check refusal), so it is not a stop.
 *   progress: the watchdog's own observations of the live site and the census (updateProgress), for the stuck check.
 * @returns {{action:'wait'|'stop'|'fallback', reason:string, release?:boolean, digest?:boolean, releaseStuck?:boolean,
 *            holder?:string, kind?:string}}
 *   fallback: release the dead lease when `release` (or `holder`'s live lease when `releaseStuck`), then dispatch the
 *   old path once; `digest` = page (digest row + red run).
 */
function decideWatchdog({ show, night, now, leaseState, laneRun, sinceMs, fallbackDone, leaseSeen, onlyMarkets, standdown, progress, preembargo = false, dropProfiles }) {
  const nowMs = toMs(now);
  const wait = (reason) => ({ action: 'wait', reason });
  const stop = (reason) => ({ action: 'stop', reason });
  const fallback = (reason, { release = false, digest = true, ...extra } = {}) => ({ action: 'fallback', reason, release, digest, ...extra });
  if (fallbackDone) return stop('old path already dispatched for this night');
  const t = show && show.id && nightTimes(show, night, { preembargo, dropProfiles });
  if (!t) return fallback('embargo unknown', { digest: true });
  if (nowMs >= t.watchEndMs) return stop('past the lane window');
  // Nothing can be dead before the lane is due to start; the old path is the default until then anyway.
  if (nowMs < t.laneStartMs) return wait('before lane start');

  const ttl = LEASE_TTL_MIN * MIN;
  const known = leaseState && !leaseState.unknown;
  const entry = known ? (leaseState.leases || {})[leaseKey(show.id, night)] : null;
  if (known && entry) {
    const live = liveLeaseFor({ leases: { [leaseKey(show.id, night)]: entry } }, show.id, nowMs);
    if (live) {
      // BRO-6669: alive but not publishing. An owner hold is left to the lane's own stand-down path.
      const s = holdReason({ show, onlyMarkets, standdown }) ? null : stuckVerdict(progress, { embargoMs: t.embargoMs, now: nowMs });
      if (s && s.stuck) return fallback(`stuck-but-alive: lane ${live.holder} holds the lease but ${s.reason}`, { releaseStuck: true, holder: live.holder, kind: 'stuck-but-alive', leaseLive: true });
      return { ...wait(`lane ${live.holder} holds the lease${s ? ` (${s.reason})` : ''}`), leaseLive: true };
    }
    // Expired: no heartbeat for the whole TTL, so the lane died holding it.
    const hold = holdReason({ show, onlyMarkets, standdown });
    return fallback(`lease of ${entry.holder} expired at ${entry.expiresAt} (no heartbeat for ${LEASE_TTL_MIN} min)`,
      { release: true, digest: !hold });
  }

  // From here: no lease for the night (or the lease state is unreadable).
  const status = laneRun && laneRun.status;
  if (status === 'success' && leaseSeen) return stop('lane run finished and released its lease');
  const hold = holdReason({ show, onlyMarkets, standdown });
  if (hold) return fallback(`${hold}; the old path keeps the night`, { digest: false });
  if (status === 'failure') return fallback('lane run failed without a lease (it already went red)', { digest: false });
  if (status === 'success') return fallback('lane run ended green without ever holding the lease (the lane never ran)');
  if (!known) return wait('lease state unreadable');
  if (status === 'active') {
    const createdMs = Date.parse((laneRun && laneRun.createdAt) || '');
    const startMs = Math.max(t.laneStartMs, Number.isFinite(createdMs) ? createdMs : 0);
    if (nowMs >= startMs + ttl) return fallback(`lane run never claimed the lease within ${LEASE_TTL_MIN} min of its start`);
    return wait('lane run starting');
  }
  if (status === 'none') {
    const startMs = Math.max(t.laneStartMs, Number.isFinite(sinceMs) ? sinceMs : 0);
    if (nowMs >= startMs + ttl) return fallback('no lane night run exists (the chain broke)');
    return wait('lane run not seen yet');
  }
  return wait('lane run status unknown');
}

/** An owner switch that means the lane is not meant to publish this show tonight, or null. Only read values count. Pure. */
function holdReason({ show, onlyMarkets, standdown }) {
  if (standdown && standdown.ok && standsDown(standdown.value, show)) return 'LANE_STANDDOWN covers the show';
  if (onlyMarkets && onlyMarkets.ok && !laneOnlyCovers(onlyMarkets, show)) return 'LANE_ONLY_MARKETS no longer covers the show';
  return null;
}

/**
 * Lease transition for lease-store.casTransition: delete the show-night lease only when it is no longer live. A lane
 * that heartbeated since the watchdog looked keeps its lease (refused), so a lane that came back is never cut off.
 * No lease = nothing to release (ok, idempotent). Pure.
 */
function releaseDeadLease(state, { show, night, now }) {
  const nowMs = toMs(now);
  const key = leaseKey(show, night);
  const leases = { ...((state && state.leases) || {}) };
  const entry = leases[key];
  if (!entry) return { ok: true, released: false, state: { ...(state || {}), leases } };
  if (Date.parse(entry.expiresAt) > nowMs) return { ok: false, reason: 'lease-live', holder: entry.holder };
  delete leases[key];
  return { ok: true, released: true, holder: entry.holder, state: { ...state, leases } };
}

/**
 * BRO-6669: lease transition that releases a live but stuck lease, only while `holder` still holds it. A lease taken
 * over by another holder since the watchdog looked is refused (never touched). No lease = the lane already let go (ok,
 * idempotent). Pure.
 */
function releaseStuckLease(state, { show, night, holder }) {
  const key = leaseKey(show, night);
  const leases = { ...((state && state.leases) || {}) };
  const entry = leases[key];
  // Gone already: the lane released it (finished, or exited) after the decision. Not stuck; the next tick decides.
  if (!entry) return { ok: false, reason: 'lease-gone' };
  if (entry.holder !== holder) return { ok: false, reason: 'other-holder', holder: entry.holder };
  delete leases[key];
  return { ok: true, released: true, holder: entry.holder, state: { ...state, leases } };
}

/**
 * BRO-6669: fold one observation into the watchdog's progress record. Pure.
 * @param {object|null} prev  the record so far ({} or null to start)
 * @param {{liveCount?:number|null, census?:{count:number, missing:string[]}|null}} obs  liveCount: reviews on the live
 *   site (null = the fetch failed: keeps the old reading, which then goes stale). census: the census as judged against
 *   the live site this tick (missing = census outlets not live, unfetchable ones already left out); null = none yet.
 * @returns {{liveCount?:number, liveSeenAt?:string, liveRiseAt?:string, census?:{count:number, missing:string[], at:string},
 *            releaseSeenAt?:string}}
 *   liveRiseAt: the first reading or the last time the count went up. releaseSeenAt: the first census listing any review.
 */
function updateProgress(prev, obs, now) {
  const at = new Date(toMs(now)).toISOString();
  const p = { ...(prev || {}) };
  const o = obs || {};
  if (Number.isFinite(o.liveCount)) {
    if (!Number.isFinite(p.liveCount) || o.liveCount > p.liveCount) p.liveRiseAt = at;
    p.liveCount = o.liveCount;
    p.liveSeenAt = at;
  }
  if (o.census && Number.isFinite(o.census.count)) {
    p.census = { count: o.census.count, missing: [...(o.census.missing || [])], at };
    if (o.census.count > 0 && !p.releaseSeenAt) p.releaseSeenAt = at;
  }
  return p;
}

/**
 * BRO-6669: is a lane that holds a live lease stuck? Stuck only when all of these hold:
 *   now >= release + 45 min (release = the first census listing a review, else the embargo);
 *   a census exists and lists reviews, judged against the live site within the last 10 min;
 *   the live site lacks at least one census review;
 *   the live count, read within the last 10 min, has not risen for 30 min.
 * Anything unknown is not stuck. Pure.
 * @returns {{stuck:boolean, reason:string}}
 */
function stuckVerdict(progress, { embargoMs, now }) {
  const nowMs = toMs(now);
  const no = (reason) => ({ stuck: false, reason });
  const p = progress || {};
  const c = p.census;
  if (!c || !(c.count > 0)) return no('no census yet');
  const fresh = (iso) => nowMs - Date.parse(iso || '') <= OBSERVATION_FRESH_MIN * MIN;
  if (!fresh(c.at)) return no('census reading stale');
  if (!Number.isFinite(p.liveCount) || !fresh(p.liveSeenAt)) return no('live count unknown');
  // The observed release only ever delays the clock: an early review (Talkin' Broadway can run a day ahead) never
  // starts it before the embargo.
  const seenMs = Date.parse(p.releaseSeenAt || '');
  const releaseMs = Number.isFinite(seenMs) ? (Number.isFinite(embargoMs) ? Math.max(seenMs, embargoMs) : seenMs) : embargoMs;
  if (!Number.isFinite(releaseMs)) return no('release unknown');
  if (nowMs < releaseMs + STUCK_AFTER_RELEASE_MIN * MIN) return no(`before release + ${STUCK_AFTER_RELEASE_MIN} min`);
  const missing = Array.isArray(c.missing) ? c.missing : [];
  if (!missing.length) return no(`live site has all ${c.count} census reviews`);
  // A census outlet the live site carries under another name shows up as missing; a count at or above the census
  // means the site is not behind.
  if (!(p.liveCount < c.count)) return no(`live site shows ${p.liveCount} reviews, not fewer than the census's ${c.count}`);
  const flatMin = Math.floor((nowMs - Date.parse(p.liveRiseAt || '')) / MIN);
  if (!(flatMin >= STUCK_FLAT_MIN)) return no(`live count rose ${Number.isFinite(flatMin) ? `${flatMin} min ago` : 'recently'}`);
  return { stuck: true, reason: `the live site shows ${p.liveCount} reviews, missing ${missing.length} of the census's ${c.count} (${missing.slice(0, 5).join(', ')}), and nothing new went live for ${flatMin} min` };
}

/** Branch holding the per-night fallback claims, apart from the lease branch: lease-store commits one file per tip. */
const FALLBACK_BRANCH = 'opening-night-lane-fallbacks';
/** A claim keeps its night for 3 days (lease-store sweeps expired entries); one not marked dispatched is retaken after 10 min. */
const CLAIM_TTL_MIN = 3 * 24 * 60;
const CLAIM_STALE_MIN = 10;

/**
 * Fallback claim transition for lease-store.casTransition on FALLBACK_BRANCH: the atomic once-per-night guard. Two
 * watchdogs for the same night (a re-dispatch, a stray manual run) race through compare-and-swap; only one gets the
 * claim and dispatches. Refused: already dispatched by anyone, or claimed by another holder in the last 10 min. Pure.
 */
function claimFallback(state, { show, night, holder, now }) {
  const nowMs = toMs(now);
  const key = leaseKey(show, night);
  const leases = { ...((state && state.leases) || {}) };
  const cur = leases[key];
  if (cur && Date.parse(cur.expiresAt) > nowMs) {
    if (cur.dispatched) return { ok: false, reason: 'already-dispatched', holder: cur.holder };
    if (cur.holder !== holder && nowMs - Date.parse(cur.acquiredAt) < CLAIM_STALE_MIN * MIN) return { ok: false, reason: 'claim-in-flight', holder: cur.holder };
  }
  const at = new Date(nowMs).toISOString();
  leases[key] = { holder, acquiredAt: at, heartbeatAt: at, expiresAt: new Date(nowMs + CLAIM_TTL_MIN * MIN).toISOString(), dispatched: false };
  return { ok: true, state: { ...(state || {}), leases } };
}

/** Marks this holder's claim dispatched, so no later watchdog dispatches again. Pure. */
function markFallbackDispatched(state, { show, night, holder, now }) {
  const key = leaseKey(show, night);
  const leases = { ...((state && state.leases) || {}) };
  const cur = leases[key];
  if (!cur || cur.holder !== holder) return { ok: false, reason: 'claim-lost' };
  leases[key] = { ...cur, dispatched: true, heartbeatAt: new Date(toMs(now)).toISOString() };
  return { ok: true, state: { ...state, leases } };
}

/** Ticks in a row a claim may fail to write (branch unreachable) before the watchdog dispatches without it. */
const CLAIM_FAILURES_BEFORE_DISPATCH = 3;

/**
 * One watchdog tick with injected ports. Order on fallback: release (the expired lease, or the stuck holder's live
 * lease, BRO-6669) -> claim the night ->
 * dispatch -> mark dispatched -> page. A refused release (the lane heartbeated in between) waits instead. A failed
 * release still goes on: an expired lease is already invisible to every reader (lane-only-markets liveLeaseFor,
 * lease-guard), so it cannot hold the old path off. A claim already dispatched by another watchdog stops without a
 * second dispatch; one in flight waits. A claim that cannot be written waits, and after 3 such ticks dispatches anyway
 * (a duplicate old-path run is cheaper than none). Returns the decision plus what was done.
 * @param {object} input decideWatchdog input minus leaseState/laneRun/onlyMarkets/standdown, plus holder and
 *   claimFailures (consecutive failed claim writes so far)
 * @param {{readLeaseState:()=>object|null, laneRunStatus:()=>object|null, readVars:()=>{onlyMarkets,standdown},
 *          release:(fn)=>{ok:boolean,reason?:string,released?:boolean}, claim:(fn)=>{ok:boolean,reason?:string},
 *          dispatchOldPath:()=>boolean, page:(decision)=>void, log?:(s:string)=>void}} ports
 */
function runWatchdogTick(input, ports) {
  const log = ports.log || (() => {});
  const vars = ports.readVars();
  const decision = decideWatchdog({ ...input, ...vars, leaseState: ports.readLeaseState(), laneRun: ports.laneRunStatus() });
  log(`watchdog ${input.show && input.show.id} ${input.night}: ${decision.action} (${decision.reason})`);
  if (decision.action !== 'fallback') return { ...decision, done: decision.action === 'stop' };
  const args = { show: input.show.id, night: input.night, now: input.now };
  if (decision.releaseStuck) {
    const r = ports.release((s) => releaseStuckLease(s, { ...args, holder: decision.holder }));
    if (!r.ok && r.reason === 'other-holder') {
      log(`lease now held by ${r.holder}, not the stuck ${decision.holder}; left untouched, no fallback`);
      return { action: 'wait', reason: 'lease changed hands before release', leaseLive: true, done: false };
    }
    if (!r.ok && r.reason === 'lease-gone') {
      log(`lease released by ${decision.holder} before the stuck release; no fallback, the next tick decides`);
      return { action: 'wait', reason: 'lease released before the stuck release', done: false };
    }
    if (!r.ok) {
      // A live lease that stays keeps the old path stood down, so dispatching now would only double the writers.
      log(`stuck lease release failed (${r.reason}); retrying next tick`);
      return { action: 'wait', reason: 'stuck lease not released', leaseLive: true, done: false };
    }
    log(`released stuck lease (${r.released ? r.holder : 'already gone'})`);
  } else if (decision.release) {
    const r = ports.release((s) => releaseDeadLease(s, args));
    if (!r.ok && r.reason === 'lease-live') {
      log('lease is live again (the lane heartbeated); no fallback');
      return { action: 'wait', reason: 'lease renewed before release', leaseLive: true, done: false };
    }
    log(r.ok ? `released dead lease (${r.released ? r.holder : 'already gone'})` : `release failed (${r.reason}); going on`);
  }
  const holder = input.holder || 'watchdog';
  const c = ports.claim((s) => claimFallback(s, { ...args, holder }));
  let claimFailures = input.claimFailures || 0;
  if (!c.ok) {
    if (c.reason === 'already-dispatched') {
      log(`old path already dispatched for this night by ${c.holder}; no second dispatch`);
      return { action: 'stop', reason: 'another watchdog already fell back', done: true, claimFailures: 0 };
    }
    if (c.reason === 'claim-in-flight') {
      log(`another watchdog (${c.holder}) is falling back; waiting`);
      return { action: 'wait', reason: 'fallback claimed by another watchdog', done: false, claimFailures: 0 };
    }
    claimFailures += 1;
    if (claimFailures < CLAIM_FAILURES_BEFORE_DISPATCH) {
      log(`fallback claim failed (${c.reason}); retrying next tick (${claimFailures}/${CLAIM_FAILURES_BEFORE_DISPATCH})`);
      return { action: 'wait', reason: 'fallback claim not written', done: false, claimFailures };
    }
    log(`fallback claim failed ${claimFailures} times (${c.reason}); dispatching without it`);
  }
  const dispatched = ports.dispatchOldPath();
  if (!dispatched) {
    log('old-path dispatch failed; retrying next tick');
    return { ...decision, dispatched: false, done: false, claimFailures };
  }
  if (c.ok) {
    const m = ports.claim((s) => markFallbackDispatched(s, { ...args, holder }));
    if (!m.ok) log(`could not mark the claim dispatched (${m.reason}); this chain still never dispatches again`);
  }
  if (decision.digest) ports.page(decision);
  return { ...decision, dispatched: true, done: true, claimFailures: 0 };
}

module.exports = {
  dropBasisFor, guardStartText,
  laneGuardMode,
  LANE_WINDOW_PREEMBARGO_MIN, LEASE_TTL_MIN, LANE_LEAD_MIN, LANE_WINDOW_MIN, START_BEFORE_MIN, START_AFTER_MIN, WAIT_JOB_BUDGET_MIN, TICK_MIN,
  nightRunTitle, watchdogRunTitle, nightTimes, laneOnlyCovers, planNightStart, planNightWait, decideWatchdog,
  releaseDeadLease, runWatchdogTick, FALLBACK_BRANCH,
  STUCK_AFTER_RELEASE_MIN, STUCK_FLAT_MIN, OBSERVATION_FRESH_MIN, releaseStuckLease, updateProgress, stuckVerdict, CLAIM_TTL_MIN, CLAIM_STALE_MIN, CLAIM_FAILURES_BEFORE_DISPATCH,
  claimFallback, markFallbackDispatched,
};
