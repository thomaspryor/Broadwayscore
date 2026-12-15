'use strict';
/**
 * Production driver for the opening-night lane (BRO-4831): the one place that turns the lane on for a real night.
 *
 *   1. arm-check: the last rehearsal on a recorded fixture (never the synthetic one, BRO-6619) must have passed,
 *      recently, on this exact lane code (rehearsal.armDecision).
 *      A refusal is a safe fallback (the regular pipeline still runs), so it goes to the owner digest, not a page.
 *   2. claim the night lease. held-by-other is the normal answer for the second of the two armed starters, so it is
 *      logged, not alerted.
 *   3. heartbeat on a timer. A definitive loss (held-by-other / expired / no-lease) stops discovery and scoring through
 *      runLaneNight's shouldStop, since publish would refuse every row anyway; a transient failure (store unreadable,
 *      push failed) is reported once and the lane keeps going until the TTL decides.
 *   4. run the night; always release the lease, even when the night throws.
 *
 * LANE_STANDDOWN (BRO-6617, standdown.js) is checked before step 1 and at every heartbeat. Set before the start, the
 * lane exits 3 without claiming. Set mid-run, the lane stops, drops its unpublished queue (already in review-texts,
 * the regular pipeline publishes it), waits for in-flight publishes, then releases the lease in the usual `finally`.
 * The owner flips it on purpose, so neither case pages.
 *
 * Exit codes: 0 done, 1 failure, 3 not armed / lease held elsewhere / stood down, 4 finished with scored reviews
 * unpublished or the lease lost. Nothing schedules this yet; see scripts/opening-night-lane.js.
 */
const fs = require('fs');
const path = require('path');
const { beginPressNightSpend } = require('../spend-purpose');

const HEARTBEAT_MS = 10 * 60 * 1000;
const LEASE_TTL_MS = 30 * 60 * 1000;
const LEASE_LOST_REASONS = new Set(['held-by-other', 'expired', 'no-lease']);

async function runProductionLane({ show, night, holder, deps, heartbeatMs = HEARTBEAT_MS } = {}) {
  if (!show || !show.id || !night || !holder || !deps) throw new Error('driver: show, night, holder and deps are required');
  const { armCheck, claim, heartbeat, release, runNight, log = console.log } = deps;
  // An alert that fails must never take the night down with it (from inside the timer it would be an unhandled
  // rejection that kills the process before `finally` releases the lease).
  const page = async (p) => { try { await deps.page(p); } catch (e) { log(`opening-night lane: alert failed (${String(e && e.message).slice(0, 160)}): ${p.title}`); } };
  const setTimer = deps.setInterval || setInterval;
  const clearTimer = deps.clearInterval || clearInterval;
  const key = (what) => `opening-night-lane-${what}:${show.id}:${night}`;
  // A failed read never stands the lane down: readStanddownLive already falls back to the job-start value.
  // A degraded read (no token, 403, timeout) is logged once so a switch the lane cannot see is visible in the run log.
  let warnedFallback = false;
  const checkStanddown = async () => {
    if (typeof deps.standdown !== 'function') return null;
    try {
      const s = await deps.standdown();
      if (s && s.source === 'env-fallback' && !warnedFallback) {
        warnedFallback = true;
        log(`opening-night lane: cannot read LANE_STANDDOWN live (${s.detail || 'unknown'}); using the job-start value "${s.value}", so a change made during this run will not be seen`);
      }
      return s && s.standDown ? s : null;
    } catch (e) { log(`opening-night lane: stand-down check failed (${String(e && e.message).slice(0, 160)}); carrying on`); return null; }
  };

  const before = await checkStanddown();
  if (before) {
    log(`opening-night lane: LANE_STANDDOWN=${before.value} (${before.source}) stands ${show.id} down; not claiming`);
    return { exit: 3, reason: `stood-down:${before.value}` };
  }

  const decision = await armCheck();
  if (!decision || !decision.arm) {
    const reason = (decision && decision.reason) || 'unknown';
    await page({ conditionKey: key('arm-refused'), title: `Opening-night lane not armed for ${show.id} (${reason})`, description: `The lane refused to arm for ${show.id} on ${night}: ${reason}. The regular pipeline still covers the night. ${['no-recorded-rehearsal', 'no-rehearsal-record'].includes(reason) ? 'Only a rehearsal on a fixture recorded from a real opening arms the lane (BRO-6619); none has passed on this code, and rerunning the synthetic one cannot fix that.' : 'Rehearse with scripts/opening-night-lane-rehearse.js --rehearse.'}` });
    return { exit: 3, reason: `not-armed:${reason}` };
  }

  const claimed = await claim();
  if (!claimed || !claimed.ok) {
    const reason = (claimed && claimed.reason) || 'unknown';
    if (reason === 'held-by-other') { log(`opening-night lane: ${show.id} ${night} is held by ${claimed.holder}; standing down`); return { exit: 3, reason }; }
    await page({ conditionKey: key('claim-failed'), title: `Opening-night lane could not claim ${show.id} (${reason})`, description: `Lease claim for ${show.id} on ${night} failed: ${reason} ${String((claimed && claimed.detail) || '').slice(0, 200)}. The regular pipeline still covers the night.` });
    return { exit: 1, reason: `claim-failed:${reason}` };
  }

  let leaseLost = null;
  let stoodDown = null;
  let transientReported = false;
  let beat = null; // the heartbeat in progress; awaited before release so a late renew cannot read as a lost lease
  const timer = setTimer(() => {
    if (beat) return; // a slow store or variable read must not overlap the next tick
    beat = onHeartbeat().catch((e) => log(`opening-night lane: heartbeat handler failed: ${String(e && e.message).slice(0, 160)}`)).finally(() => { beat = null; });
  }, heartbeatMs);
  async function onHeartbeat() {
    // Keep renewing after a stand-down: the lease is released once, in `finally`, after in-flight publishes drain.
    if (!stoodDown && !leaseLost) {
      const s = await checkStanddown();
      if (s) {
        stoodDown = s.value;
        log(`opening-night lane: LANE_STANDDOWN=${s.value} (${s.source}) stands ${show.id} down mid-run; finishing in-flight publishes, then releasing the lease`);
      }
    }
    let hb;
    try { hb = await heartbeat(); } catch (e) { hb = { ok: false, reason: 'heartbeat-threw', detail: String(e && e.message) }; }
    if (hb && hb.ok) return;
    const reason = (hb && hb.reason) || 'unknown';
    if (LEASE_LOST_REASONS.has(reason)) {
      if (leaseLost) return;
      leaseLost = reason;
      await page({ conditionKey: key('lease-lost'), title: `Opening-night lane lost the lease for ${show.id} (${reason})`, description: `Heartbeat for ${show.id} on ${night} returned ${reason}; the lane stopped discovering and is flushing what it already scored.` });
    } else if (!transientReported) {
      transientReported = true;
      await page({ conditionKey: key('heartbeat-failing'), title: `Opening-night lane heartbeat failing for ${show.id} (${reason})`, description: `Heartbeat for ${show.id} on ${night} failed (${reason}); the lane keeps going and the lease expires in 30 minutes if this persists.` });
    }
  }

  let result;
  const restoreSpend = beginPressNightSpend(show);
  try {
    result = await runNight({ shouldStop: () => leaseLost !== null || stoodDown !== null, abandonPending: () => stoodDown !== null });
  } catch (e) {
    await page({ conditionKey: key('crashed'), title: `Opening-night lane crashed for ${show.id}`, description: String((e && e.message) || e).slice(0, 400) });
    return { exit: 1, reason: 'run-threw' };
  } finally {
    restoreSpend();
    clearTimer(timer);
    if (beat) await beat;
    try { await release(); } catch (e) { log(`opening-night lane: release failed (${String(e && e.message).slice(0, 160)}); the lease expires by TTL`); }
  }

  const unpublished = result.unpublished || [];
  const failed = result.failed || [];
  const errors = result.errors || [];
  const quoteless = result.quoteless || []; // BRO-7196: published with a card field missing (paywall: no text to read)
  // A lost lease outranks the stand-down: exit 4 and its summary page still apply.
  if (stoodDown !== null && !leaseLost) {
    log(`opening-night lane: stood down for ${show.id}; ${unpublished.length} scored reviews left to the regular pipeline`);
    if (failed.length || errors.length) {
      await page({ conditionKey: key('summary'), title: `Opening-night lane for ${show.id} (stood down): ${failed.length} failed, ${errors.length} errors`,
        description: [...failed.slice(0, 5).map((f) => `failed: ${f.key} (${f.reason})`), ...errors.slice(0, 5).map((e) => `error: ${e.adapter}: ${e.error}`)].join('\n') });
    }
    return { exit: 3, reason: `stood-down-mid-run:${stoodDown}`, result };
  }
  const awaiting = result.awaiting || [];
  // A paywall teaser still held at the end used to land in `failed` and page; held now, it pages the same way (BRO-7159).
  if (unpublished.length || failed.length || errors.length || quoteless.length || awaiting.length || leaseLost) {
    await page({ conditionKey: key('summary'), title: `Opening-night lane for ${show.id}: ${unpublished.length} unpublished, ${failed.length} failed, ${errors.length} errors${quoteless.length ? `, ${quoteless.length} incomplete card(s)` : ''}${awaiting.length ? `, ${awaiting.length} awaiting an excerpt` : ''}`,
      description: [`passes ${result.passes}, admitted ${(result.admitted || []).length}${leaseLost ? `, lease lost (${leaseLost})` : ''}`,
        ...unpublished.slice(0, 5).map((k) => `unpublished: ${k}`), ...quoteless.slice(0, 5).map((q) => `incomplete card (no ${q.missing.join(', ')}): ${q.key}`), ...failed.slice(0, 5).map((f) => `failed: ${f.key} (${f.reason})`),
        ...errors.slice(0, 5).map((e) => `error: ${e.adapter}: ${e.error}`),
        ...awaiting.slice(0, 5).map((k) => `paywall teaser still awaiting an excerpt (left to the regular pipeline): ${k}`)].join('\n') });
  }
  return { exit: unpublished.length || leaseLost ? 4 : 0, reason: leaseLost ? `lease-lost:${leaseLost}` : 'done', result };
}

/** URLs this show already has in reviews.json, so the lane does not fetch and score them again. */
function onDiskUrlsFor(reviewsFile, showId) {
  try { return JSON.parse(fs.readFileSync(reviewsFile, 'utf8')).reviews.filter((r) => r && r.showId === showId && r.url).map((r) => r.url); } catch { return []; }
}

/** BRO-8910: URLs of the earlier run's reviews (the transferOf show, and priorRuns that carry a showId): a veto for undated roundup-cited reviews. */
function priorRunUrlsFor(reviewsFile, show) {
  const ids = new Set([show.transferOf, ...((Array.isArray(show.priorRuns) ? show.priorRuns : []).map((r) => r && r.showId))].filter(Boolean));
  if (!ids.size) return [];
  try { return JSON.parse(fs.readFileSync(reviewsFile, 'utf8')).reviews.filter((r) => r && ids.has(r.showId) && r.url).map((r) => r.url); } catch { return []; }
}

/** BRO-8910: the venue of the transferOf show (shows.json), so a page naming only the earlier theatre is contradictory evidence. */
function priorRunVenuesFor(repoDir, show) {
  if (!show.transferOf) return [];
  try { const all = JSON.parse(fs.readFileSync(path.join(repoDir, 'data', 'shows.json'), 'utf8')); const o = (Array.isArray(all) ? all : all.shows || []).find((x) => x && x.id === show.transferOf); return o && o.venue ? [o.venue] : []; } catch { return []; }
}

/** {criticName, outletId, contentTier, assignedScore} (BRO-8904: the tier and score, so a teaser already on the site is seen as one) of this show's rows in reviews.json, so the lane's syndication check sees published primaries. */
function onDiskRowsFor(reviewsFile, showId) {
  try { return JSON.parse(fs.readFileSync(reviewsFile, 'utf8')).reviews.filter((r) => r && r.showId === showId).map((r) => ({ criticName: r.criticName, outletId: r.outletId, contentTier: r.contentTier, manualContentTier: r.manualContentTier, assignedScore: r.assignedScore })); } catch { return []; }
}

/** Show Score's same-title guards need the curated URL map and every show; without them the adapter refuses to run. */
function showScoreGuards(repoDir) {
  const ss = require('../show-score-discover');
  let allShows = [];
  try { allShows = JSON.parse(fs.readFileSync(path.join(repoDir, 'data', 'shows.json'), 'utf8')); allShows = Array.isArray(allShows) ? allShows : allShows.shows || []; } catch { /* guards stay off: the adapter refuses */ }
  return { urlMap: ss.loadShowScoreUrlMap(repoDir), allShows };
}

/** Site-restricted web search through the shared SERP chain (Bright Data, then ScrapingBee). Required lazily: it is only used after +3h. */
function realSerpSearch(env) {
  return async (query) => {
    // serpQuery returns nothing when no key is set; that must read as a failure, not as "no results".
    const sbKey = require('../sb-switch').scrapingBeeKey(env); // BRO-9399: always '' (ScrapingBee permanently off)
    if (!env.BRIGHTDATA_TOKEN && !sbKey) throw new Error('SERP: no BRIGHTDATA_TOKEN (ScrapingBee is off)');
    const { serpQuery } = require('../url-discovery');
    return (await serpQuery(query, { nbResults: 10, emptyAuthoritative: false, brightDataKey: env.BRIGHTDATA_TOKEN, scrapingBeeKey: sbKey, log: () => {} })) || [];
  };
}

/** BRO-6651: the discovery page recorder when LANE_RECORD_DIR is set and a key exists (otherwise null: nothing is recorded). */
function recorderFromEnv(env) {
  if (!env.LANE_RECORD_DIR) return null;
  const rec = require('./fetch-recording');
  const r = rec.createFetchRecorder({ dir: env.LANE_RECORD_DIR, key: rec.keyFromEnv(env), dateOf: require('./discovery').extractPublishDate });
  if (!r.enabled) console.error('lane recording: LANE_RECORD_DIR set but no LANE_RECORDING_KEY / REVIEW_TEXTS_TOKEN, so nothing is recorded (pages are copyrighted and the repo is public)');
  return r;
}

/**
 * BRO-7741: the real inbox ports. The read is async (a slow fetch never stalls the publish timers); the status write is
 * a compare-and-swap push, once a pass and only when something changed, and prints a notice per entry for the job log.
 */
/**
 * BRO-7891 review: a failed or rejected inbox URL must reach someone the same night. The press-night channel (the
 * signals notifier: Discord + the coordinator card, built by the CLI) carries it as an 'inbox-problem' line; routeAlert
 * 'digest' would only surface it the next morning, and 'human' is downgraded to digest for any key off the page-worthy
 * allowlist. With no notifier wired (replays), routeAlert digest is the fallback so it is still recorded.
 */
function inboxAlertRoute({ show, night, notifyPressSignals, routeAlert }) {
  // One alert per status flush (`items` = [{p, u}]), never one post per URL.
  const digest = (items) => {
    const one = items.length === 1;
    const key = one ? items[0].p.conditionKey
      : `opening-night-lane-inbox:batch:${require('crypto').createHash('sha1').update(items.map((x) => x.p.conditionKey).sort().join('\n')).digest('hex').slice(0, 12)}`;
    return routeAlert({ severity: 'warn', disposition: 'digest', cooldownHours: 12, conditionKey: key,
      title: one ? items[0].p.title : `${items.length} lane inbox URLs not published for ${show.id}`,
      description: items.slice(0, INBOX_ALERT_MAX_LINES).map((x) => x.p.description).join('\n') + (items.length > INBOX_ALERT_MAX_LINES ? `\n...and ${items.length - INBOX_ALERT_MAX_LINES} more (opening-night-lane-inbox.js list --show=${show.id})` : '') });
  };
  if (typeof notifyPressSignals !== 'function') return digest;
  return async (items) => {
    const out = await notifyPressSignals({ show, night, nearMisses: [], gaps: [], sourceHealth: items.map(({ p, u = {} }) => ({ kind: 'inbox-problem', key: p.conditionKey, url: u.url || null, status: u.status, reason: u.reason || null, description: p.description })) });
    // PRESS_SIGNALS_OFF=1 (text null) or no channel reached: the router still records it, so it is never silent.
    if (!out || !out.text || (!out.discord && !out.comment)) return digest(items);
    return out;
  };
}
const INBOX_ALERT_MAX_LINES = 10;

// BRO-7891: how long one inbox alert may take before the lane stops waiting on it (it is never awaited by the pass).
const INBOX_ALERT_TIMEOUT_MS = 20 * 1000;

function realManualInbox({ repoDir, show, log = console.log, env = process.env, alert = null, store = null, alertTimeoutMs = INBOX_ALERT_TIMEOUT_MS }) {
  // Kill switch (repo variable or env): the lane runs without reading the inbox.
  if (env.OPENING_NIGHT_LANE_INBOX_DISABLED === 'true') { log('::notice::lane manual inbox disabled (OPENING_NIGHT_LANE_INBOX_DISABLED)'); return null; }
  const inbox = require('./manual-inbox');
  const io = store || inbox; // tests pass {readForShow, markSync}
  // BRO-7891: a failed or rejected URL is alerted after its status is written, fire-and-forget and time-bounded. Its
  // error is swallowed: a throw here would make flushInbox re-queue the batch and alert again on the next pass.
  const fire = (items) => {
    if (typeof alert !== 'function' || !items.length) return;
    const what = items.map((x) => x.p.title).join('; ').slice(0, 200);
    let timer;
    const bounded = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), alertTimeoutMs); if (timer.unref) timer.unref(); });
    Promise.race([Promise.resolve().then(() => alert(items)), bounded])
      .then((r) => { if (r === 'timeout') log(`opening-night lane: inbox alert timed out: ${what}`); })
      .catch((e) => log(`opening-night lane: inbox alert failed (${String(e && e.message).slice(0, 160)}): ${what}`))
      .finally(() => clearTimeout(timer));
  };
  return {
    readInbox: () => io.readForShow({ repoDir, show: show.id }),
    markInbox: async (updates) => {
      const res = io.markSync({ repoDir }, updates);
      if (!res.ok) throw new Error(`inbox status write ${res.reason}: ${res.detail || ''}`);
      for (const u of updates) log(`::notice::lane inbox: ${u.id} ${u.status}${u.reason ? ` (${u.reason})` : ''}`);
      // Only statuses the store took (markStatus `applied`): an update for an expired entry or an earlier generation
      // changed nothing, so it alerts nothing.
      const applied = new Set(res.applied || []);
      try {
        const items = updates.filter((u) => applied.has(u.id)).map((u) => ({ p: inbox.inboxAlertFor(u), u })).filter((x) => x.p);
        fire(items); // one alert for the whole flush
      } catch { /* an alert never fails the write */ }
    },
  };
}

/**
 * Real dependencies. Checks the scorer keys before anything claims a lease. `routeAlert` and `ScorerClass`
 * (EnsembleReviewScorer, TypeScript, hence `npx tsx`) are passed in by the CLI rather than required here: anything this
 * folder requires joins rehearsal.laneCodeHash, and the alert router alone would pull ~44 Linear/notify files into it,
 * so an unrelated edit there would silently disarm the lane until the next rehearsal.
 */
function buildRealLaneDeps({
  show, night, openingDate, timeZone, holder, repoDir, coreDir, ledgerDir, recordFile, maxAgeMs, adaptersConfig = {}, env = process.env,
  routeAlert, ScorerClass, settleFor = null, notifyPressSignals = null,
}) {
  const missing = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`driver: missing scorer keys ${missing.join(', ')}`);
  if (typeof routeAlert !== 'function' || typeof ScorerClass !== 'function') throw new Error('driver: routeAlert and ScorerClass are required');
  const rehearsal = require('./rehearsal');
  const store = require('./lease-store');
  const storeOpts = { repoDir };
  const leaseArgs = { show: show.id, night, holder };
  return {
    armCheck: () => rehearsal.armDecision(rehearsal.readRehearsalRecord(recordFile), { laneHash: rehearsal.laneCodeHash(), ...(maxAgeMs ? { maxAgeMs } : {}) }),
    page: (opts) => routeAlert({ severity: 'warn', disposition: 'digest', cooldownHours: 12, ...opts }),
    claim: () => store.claim(storeOpts, { ...leaseArgs, ttlMs: LEASE_TTL_MS }),
    heartbeat: () => store.heartbeat(storeOpts, { ...leaseArgs, ttlMs: LEASE_TTL_MS }),
    release: () => store.release(storeOpts, leaseArgs),
    standdown: require('./standdown').createStanddownCheck({ show, repo: env.GITHUB_REPOSITORY, token: env.LANE_STANDDOWN_TOKEN, envValue: env.LANE_STANDDOWN }),
    runNight: ({ shouldStop, abandonPending }) => {
      const inline = require('./inline-score');
      const { createRealPublishPorts } = require('./real-ports');
      // One routed fetch for discovery and review fetch alike: Talkin' Broadway through one Browserbase session (BRO-6073).
      const laneFetch = require('./browserbase-fetch').createLaneFetch({ env });
      const scorer = new ScorerClass(env.ANTHROPIC_API_KEY, env.OPENAI_API_KEY, env.GEMINI_API_KEY, env.OPENROUTER_API_KEY);
      const reviewsFile = path.join(repoDir, 'data', 'reviews.json');
      // BRO-7740: the guard is on for the owner variable OR a market-default (guessed) embargo (auto-fallback.laneGuardMode).
      const preembargo = (() => { const pw = require('./preembargo-window'); const mode = require('./auto-fallback').laneGuardMode(show, night, pw.parseFlag(env[pw.VARIABLE])); const at = Date.parse(require('./lane-only-markets').embargoForNight(show, night) || ''); if (!(mode.enabled && Number.isFinite(at))) return null; const af = require('./auto-fallback'); const t = af.nightTimes(show, night, { preembargo: pw.parseFlag(env[pw.VARIABLE]) }); console.log(`::notice::lane guard for ${show.id} ${night}: ${af.guardStartText(t)}`); return { enabled: true, embargoMs: at, reason: mode.reason, startMs: t ? t.laneStartMs : undefined }; })();
      return wireLaneNight({
        show, night, openingDate, timeZone, ledgerDir, adaptersConfig, laneFetch,
        recorder: recorderFromEnv(env),
        scoreText: inline.ensembleScoreText(scorer),
        // One instance for the whole night: its push queue and pending merges must be shared by every batch.
        publishPorts: createRealPublishPorts({ show: show.id, repoDir, coreDir, holder }),
        now: Date.now, wait: (ms) => new Promise((r) => setTimeout(r, ms)),
        reviewTextsDir: path.join(repoDir, 'data', 'review-texts'),
        // BRO-7283: the comparative within-band pass, run at score time (built by the CLI: it is TypeScript).
        settleComparative: settleFor ? settleFor({ show, reviewTextsDir: path.join(repoDir, 'data', 'review-texts') }) : null,
        // BRO-7748: built by the CLI (Discord + coordinator-card comment) so its Linear/notify files stay out of laneCodeHash.
        onPressSignals: notifyPressSignals,
        claimSourceAlarm: (url) => store.casTransition({ repoDir, branch: 'opening-night-source-alarms', message: `source health ${night}` },
          (state) => require('./source-health').claimSource(state, { night, url, now: Date.now() })),
        onDiskUrls: onDiskUrlsFor(reviewsFile, show.id), priorRunUrls: priorRunUrlsFor(reviewsFile, show), priorRunVenues: priorRunVenuesFor(repoDir, show), onDiskRows: onDiskRowsFor(reviewsFile, show.id),
        showScoreGuards: showScoreGuards(repoDir),
        // BRO-7280: opt-in pre-embargo direct-only window (off unless LANE_PREEMBARGO_DIRECT_ONLY is on).
        preembargo,
        search: realSerpSearch(env), decodeImpl: require('../google-news-decode').decodeGoogleNewsLink,
        // BRO-7741: the manual-URL inbox (ingest-urls.yml routes a leased show's URLs there), read every pass.
        // BRO-7891: a failed/rejected inbox URL alerts through the CLI's router (kept out of laneCodeHash, see above).
        manualInbox: realManualInbox({ repoDir, show, env, alert: inboxAlertRoute({ show, night, notifyPressSignals, routeAlert }) }),
        // A CI job caps the lane step below the 6 h default window; without this it is always killed mid-run (BRO-4835).
        // BRO-8906: stop times come from the step cap (OPENING_NIGHT_LANE_STEP_CAP_MIN), so the drain never outlives the CI step.
        ...(() => { const m = Number(preembargo && env.OPENING_NIGHT_LANE_WINDOW_PREEMBARGO_MIN) || Number(env.OPENING_NIGHT_LANE_WINDOW_MIN); const t = require('./lane-stop-margin').laneStopTimes({ stepCapMin: env.OPENING_NIGHT_LANE_STEP_CAP_MIN, windowMin: m }); return { windowMs: t.windowMs, hardStopMs: t.hardStopMs }; })(),
      })({ shouldStop, abandonPending });
    },
  };
}

// runLaneNight tuning a replay may set. dryRun is deliberately not among them: a replay passes ports that answer the
// lease check, so it runs the same publish guard production does.
const TUNING_KEYS = ['passIntervalMs', 'maxPasses', 'startedAt', 'latency', 'pollMs', 'publishTimeoutMs', 'maxInflight'];

/**
 * One lane night with every port passed in (BRO-5201 S4-T2). buildRealLaneDeps passes the real ones; an offline replay
 * of a recorded night passes recorded pages, recorded scores and a virtual clock, and so runs this same wiring: the
 * adapter list, inline fetch-and-score, syndication rows and missing-outlet SERP gating. Nothing here reads env or the
 * wall clock, and there is no default for any port, so nothing real can be reached by forgetting one.
 *
 *   laneFetch {fetchPage(url, opts), close()}, recorder? (fetch-recording.js: wraps the discovery fetchText only), scoreText(text, meta), fetchPorts? {extractArticle, extractMeta}
 *   (default: the real extractors over laneFetch), publishPorts | makePublishPorts(clock) (+ forkClock), now, wait,
 *   reviewTextsDir, onDiskUrls, onDiskRows, showScoreGuards, search (SERP backend), decodeImpl (Google News; null = off),
 *   windowMs?, tuning? (TUNING_KEYS), onPressSignals? (BRO-7748 near-miss / found-not-live alert, built by the CLI)
 *   manualInbox? {readInbox, markInbox} (BRO-7741; null = no inbox: replays, rehearsals)
 * @returns {({shouldStop?, abandonPending?}) => Promise<runLaneNight result>}
 */
function wireLaneNight({
  show, night, openingDate, timeZone, ledgerDir, adaptersConfig = {}, laneFetch, recorder = null, scoreText, fetchPorts, publishPorts, makePublishPorts, forkClock,
  now, wait, reviewTextsDir, onDiskUrls, onDiskRows, priorRunUrls = [], priorRunVenues = [], showScoreGuards: guards, search: rawSearch, decodeImpl, windowMs, hardStopMs, tuning = {}, preembargo = null, settleComparative = null,
  onPressSignals = null, claimSourceAlarm = null,
  manualInbox = null,
} = {}) {
  const search = rawSearch;
  const required = { show, night, ledgerDir, laneFetch, scoreText, now, wait, reviewTextsDir, onDiskUrls, onDiskRows, showScoreGuards: guards, search };
  for (const [k, v] of Object.entries(required)) if (v === undefined || v === null) throw new Error(`driver: wireLaneNight needs ${k}`);
  if (typeof laneFetch.fetchPage !== 'function' || typeof laneFetch.close !== 'function') throw new Error('driver: laneFetch needs fetchPage and close');
  if (decodeImpl === undefined) throw new Error('driver: wireLaneNight needs decodeImpl (null turns Google News decoding off)');
  if (!publishPorts && !makePublishPorts) throw new Error('driver: wireLaneNight needs publishPorts or makePublishPorts');
  const unknown = Object.keys(tuning).filter((k) => !TUNING_KEYS.includes(k));
  if (unknown.length) throw new Error(`driver: unknown tuning ${unknown.join(', ')}`);
  // BRO-7280: opt-in pre-embargo window. Whole-object wrap so discovery, inline fetch/score and the SERP all see it.
  const pw = require('./preembargo-window');
  const pe = preembargo && preembargo.enabled && Number.isFinite(preembargo.embargoMs) ? preembargo : null;
  // BRO-7740: the first admitted review that is provably tonight's lifts the guard at once (full fetch chain from then on).
  let liftedAt = null;
  const onAdmitted = (admitted, stampMs) => {
    if (!pe || liftedAt != null) return;
    const d = pw.dropEvidence({ admitted, night, floorMs: Math.min(pe.embargoMs - pw.MAX_LEAD_MIN * 60 * 1000, Number.isFinite(pe.startMs) ? pe.startMs : Infinity), onDiskUrls: onDiskUrls instanceof Set ? onDiskUrls : new Set(onDiskUrls || []) });
    if (d.lifted) { liftedAt = stampMs; console.log(`::notice::embargo lifted for ${show.id} ${night} at ${new Date(stampMs).toISOString()} (assumed embargo ${new Date(pe.embargoMs).toISOString()}); first live review ${d.evidence.url || d.evidence.key}; pre-embargo guard closed`); }
  };
  const isActive = () => !!pe && liftedAt == null && pw.windowActive({ enabled: true, embargoMs: pe.embargoMs, nowMs: now() });
  const guarded = pw.guardPorts({ enabled: !!pe, fetchPage: laneFetch.fetchPage, search: rawSearch, isActive });
  const guardedFetch = pe ? { fetchPage: guarded.fetchPage, close: () => laneFetch.close() } : laneFetch;
  const adapterSearch = guarded.search;
  const guardedAdaptersConfig = pe && adaptersConfig && typeof adaptersConfig.search === 'function'
    ? { ...adaptersConfig, search: pw.guardPorts({ enabled: true, fetchPage: laneFetch.fetchPage, search: adaptersConfig.search, isActive }).search }
    : adaptersConfig;
  return ({ shouldStop, abandonPending } = {}) => {
    const { runLaneNight } = require('./lane-runner');
    const discovery = require('./discovery');
    const inline = require('./inline-score');
    const { laneAdapters } = require('./adapters');
    const scoring = inline.createInlineScoring({ show, night, ledgerDir, now, fetchPage: guardedFetch.fetchPage, ...(fetchPorts || inline.realFetchPorts({ fetchPage: guardedFetch.fetchPage })), scoreText, allShows: guards.allShows });
    return Promise.resolve().then(() => runLaneNight({
      show, night, openingDate, timeZone, ledgerDir, fetchText: recorder ? recorder.wrapFetchText(discovery.fetchTextFrom(guardedFetch.fetchPage)) : discovery.fetchTextFrom(guardedFetch.fetchPage), shouldStop, abandonPending,
      ...(windowMs > 0 ? { windowMs } : {}),
      ...(hardStopMs >= 0 ? { hardStopMs } : {}),
      ...(pe ? { serpClockStartMs: pe.embargoMs - pw.LANE_LEAD_MIN * 60 * 1000, onAdmitted } : {}),
      ...tuning,
      reviewTextsDir,
      ...(settleComparative ? { settleComparative } : {}),
      ...(onPressSignals ? { onPressSignals } : {}),
      claimSourceAlarm, allShows: guards.allShows, adaptersConfig: guardedAdaptersConfig,
      ...(manualInbox ? { readInbox: manualInbox.readInbox, markInbox: manualInbox.markInbox } : {}),
      adapters: laneAdapters({ showScoreGuards: guards, adaptersConfig: guardedAdaptersConfig, search: adapterSearch, decodeImpl, now, ledgerDir }),
      // Outlets already captured (any seen URL resolving to them) drop out, so SERP stops searching for them.
      missingOutlets: ({ seen }) => discovery.laneMissingOutlets({ show, seen, adaptersConfig }),
      fetchReview: scoring.fetchReview, scoreReview: scoring.scoreReview,
      ...(publishPorts ? { publishPorts } : { makePublishPorts, forkClock }),
      onDiskUrls, onDiskRows, priorRunUrls, priorRunVenues, now, wait,
    })).finally(() => laneFetch.close());
  };
}

module.exports = { realManualInbox, inboxAlertRoute, recorderFromEnv, HEARTBEAT_MS, LEASE_TTL_MS, TUNING_KEYS, runProductionLane, buildRealLaneDeps, wireLaneNight, priorRunUrlsFor, priorRunVenuesFor, onDiskUrlsFor, onDiskRowsFor };
