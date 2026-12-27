'use strict';

const { foldAttempts, laneOf, tsOf, CMUX_LANE, OTHER_LANE, PAIR_WINDOW_MS, DAY_MS } = require('./dispatch-attempts.js');
const { JOB_EVENTS, TERMINAL_JOB_EVENTS } = require('./dispatch-ledger.js');
const { isMachineRefusal, loginDeadJobIds, loginDeadResumedSessions } = require('./login-outage.js');
const FAILURE_ROW_EVENTS = new Set([JOB_EVENTS.FAILED, 'launch-failed', 'dead']);

/**
 * dispatch-health — the dead-dispatch RATE over a window.
 *
 * Card #1199. Roughly one bsc-next launch in five never runs the work it
 * seeded: the cmux workspace is created, its terminal surface never renders,
 * the injected command never fires, and the attempt is journaled dead in
 * data/audit/dispatch-ledger.jsonl. The retry layer (watchdog-redispatch,
 * bsc-prune breadcrumbs, the #1144 completion guard) recovers the WORK — no
 * task was actually lost — so every individual session sees only its own 1-3
 * failures, retries, succeeds, and truthfully reports success. Nothing ever
 * aggregated the ledger, so a chronic ~20% failure rate ran for a week
 * completely unseen.
 *
 * That invisibility is also why several previous "fixes" looked like they
 * worked: a 1-in-5 intermittent failure passes almost any single post-fix
 * verification. This module exists so a fix is judged by the rate across many
 * launches instead of by one clean dispatch.
 *
 * Pure — no I/O, no clock (CLAUDE.md rule 15: callers read the ledger and pass
 * `nowMs`; the required test require()s this directly rather than copying the
 * counting logic).
 *
 * The attempt-folding logic (foldAttempts and its shape-1/shape-2/shape-3
 * classification of a dead launch) moved to dispatch-attempts.js as of card
 * #1233 — dispatch-ledger.js's dead-attempt dispatch cap needed the same
 * per-attempt INFRA-vs-SUBSTANTIVE classification this module already
 * computed, which is exactly the "second consumer needs the attempts without
 * the rate" trigger this file's header used to name as the cue to split. See
 * dispatch-attempts.js's header for the full shape-1/2/3 explanation; this
 * file re-exports foldAttempts/PAIR_WINDOW_MS/etc. unchanged so no existing
 * caller here needed to change.
 */

// windowDays=7 because the card's own evidence is a 7-day span and a single
// day is far too small to read a ~20% rate off (2026-08-07 and 08-08 had 4
// launches each). deadRateFloor=0.10 per the card. minLaunches=20 keeps a
// quiet stretch from paging on 1-of-3.
const DEFAULTS = { windowDays: 7, deadRateFloor: 0.10, minLaunches: 20 };

const CHECK_NAME = 'Dispatch health: dead-launch rate';

const HINT = 'Each dead launch = a cmux workspace whose terminal surface never rendered, so the injected command never fired. '
  + 'Run `node scripts/audit-dispatch-dead-rate.js` for the per-day/per-lane breakdown and the affected task ids. '
  + 'Judge any fix by this rate over a week, never by one clean test dispatch — a 1-in-5 intermittent failure passes almost any single verification (card #1199).';

/**
 * Dead/launch counts over a trailing window, for ONE lane.
 *
 * @param {object[]} entries raw dispatch-ledger.jsonl rows
 * @param {object} opts
 * @param {number} opts.nowMs REQUIRED window anchor (epoch ms). No default: a
 *   lib that silently reaches for Date.now() can't be tested deterministically.
 * @param {number} [opts.windowDays=7]
 * @param {string} [opts.lane='workspace'] lane the headline rate covers.
 *   byLane always reports every lane regardless.
 * @returns {{lane:string, windowDays:number, windowStartIso:string,
 *            launches:number, dead:number, deadRate:number, unverified:number,
 *            byLane:Object<string,{launches:number,dead:number,unverified:number}>,
 *            deadTaskIds:string[], unverifiedTaskIds:string[],
 *            unattributedDeadCount:number,
 *            perDay:Array<{day:string, launches:number, dead:number}>,
 *            failureRows:{total:number, osKilled:number, noExitSignal:number,
 *                         byExitSignal:object}}}
 */
function computeDeadRate(entries, { nowMs, windowDays = DEFAULTS.windowDays, lane = CMUX_LANE } = {}) {
  if (!Number.isFinite(nowMs)) {
    throw new Error('dispatch-health.computeDeadRate: nowMs (epoch ms) is required — this module takes no clock of its own');
  }
  const windowStart = nowMs - windowDays * DAY_MS;
  // BRO-3058: count failure ROWS independently of the attempt rate. Monitor
  // launch-failed rows have no workspaceRef or matching launch; job-failed
  // rows can describe a failed pass followed by a successful retry. These
  // are all-lane observations dated by the failure itself, never additional
  // dead launches. Missing exitSignal on old rows is unknown, not proof of
  // an application failure.
  const failureRows = { total: 0, osKilled: 0, noExitSignal: 0, byExitSignal: {} };
  const signals = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !FAILURE_ROW_EVENTS.has(e.event)) continue;
    const t = tsOf(e);
    if (t === null || t < windowStart || t > nowMs) continue;
    failureRows.total++;
    const signal = typeof e.exitSignal === 'string' ? e.exitSignal.trim() : '';
    if (signal) {
      failureRows.osKilled++;
      signals.set(signal, (signals.get(signal) || 0) + 1);
    } else {
      failureRows.noExitSignal++;
    }
  }
  failureRows.byExitSignal = Object.fromEntries([...signals].sort(([a], [b]) => a.localeCompare(b)));
  const { attempts, unattributedDeadCount, supersededAttempts } = foldAttempts(entries);
  const inWindow = attempts.filter((a) => a.ts >= windowStart && a.ts <= nowMs);
  const supersededByRemapCount = supersededAttempts
    .filter((a) => a.ts >= windowStart && a.ts <= nowMs && a.lane === lane).length;

  const byLane = {};
  for (const a of inWindow) {
    const bucket = (byLane[a.lane] ||= { launches: 0, dead: 0, unverified: 0 });
    bucket.launches++;
    if (a.dead) bucket.dead++;
    // Shape 3 only: a claimed pair is a death, not an open question.
    if (a.unverified && !a.dead) bucket.unverified++;
  }

  const scoped = inWindow.filter((a) => a.lane === lane);
  const perDayMap = new Map();
  for (const a of scoped) {
    const day = a.tsIso.slice(0, 10);
    const d = perDayMap.get(day) || { day, launches: 0, dead: 0 };
    d.launches++;
    if (a.dead) d.dead++;
    perDayMap.set(day, d);
  }

  const launches = scoped.length;
  const deadAttempts = scoped.filter((a) => a.dead);
  const unverifiedAttempts = scoped.filter((a) => a.unverified && !a.dead);

  return {
    lane,
    windowDays,
    windowStartIso: new Date(windowStart).toISOString(),
    launches,
    dead: deadAttempts.length,
    deadRate: launches === 0 ? 0 : deadAttempts.length / launches,
    unverified: unverifiedAttempts.length,
    byLane,
    // The re-dispatch worklist, and what to eyeball for clustering: many
    // deaths on one task = the retry guard burning attempts; many distinct
    // tasks inside one minute = the burst-creation theory the card raises.
    deadTaskIds: [...new Set(deadAttempts.filter((a) => a.taskId).map((a) => a.taskId))],
    unverifiedTaskIds: [...new Set(unverifiedAttempts.filter((a) => a.taskId).map((a) => a.taskId))],
    unattributedDeadCount,
    supersededByRemapCount,
    perDay: [...perDayMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
    failureRows,
  };
}

/**
 * The daily-digest row. Pages ('error') when the dead rate is above the floor
 * on a large enough sample.
 *
 * Deliberately NOT change-suppressed the way computeDispatchOutcomeDigest is
 * (which returns null when abandonedCount === previousAbandonedCount). A
 * static COUNT is stale news; a RATE above the floor is a live, ongoing defect
 * every day it holds, and suppressing "same as yesterday" is precisely the
 * invisibility this card exists to end. Repeat-day email noise is already
 * handled a layer up: health-check.js routes actionable rows through
 * owner-alert-router's `conditionKey` (health-check.js:3278-3288), which files
 * one card per OPEN incident rather than one per run.
 */
function computeDispatchHealthDigest({
  entries,
  nowMs,
  windowDays = DEFAULTS.windowDays,
  deadRateFloor = DEFAULTS.deadRateFloor,
  minLaunches = DEFAULTS.minLaunches,
  lane = CMUX_LANE,
} = {}) {
  const stats = computeDeadRate(entries, { nowMs, windowDays, lane });
  const pct = (stats.deadRate * 100).toFixed(0);
  const floorPct = (deadRateFloor * 100).toFixed(0);
  const span = `last ${windowDays}d`;
  const detail = `${stats.dead}/${stats.launches} ${lane} launches never ran (${span})`;
  const unverifiedNote = stats.unverified > 0
    ? ` ${stats.unverified} further launch(es) were left unverified (outcome unknown, not counted either way).`
    : '';
  const signalDetail = Object.entries(stats.failureRows.byExitSignal)
    .map(([signal, count]) => `${signal}: ${count}`).join(', ');
  const failureNote = ` Failure/dead ledger rows (all lanes, ${span}): ${stats.failureRows.osKilled} OS-killed${signalDetail ? ` (${signalDetail})` : ''}, ${stats.failureRows.noExitSignal} without exitSignal.`;

  // Zero launches is NOT a pass — there is nothing to measure, and calling an
  // empty denominator "healthy" is the vacuous-gate class (#1063/#1069/#1075).
  if (stats.launches === 0) {
    return {
      name: CHECK_NAME,
      status: 'warn',
      message: `No ${lane} dispatch launches in the ${span}: the dead-launch rate cannot be measured from this ledger.${failureNote}`,
      hint: 'data/audit/dispatch-ledger.jsonl is per-machine and gitignored; run this where dispatches actually launch.',
      ...stats,
    };
  }

  if (stats.deadRate <= deadRateFloor) {
    return {
      name: CHECK_NAME,
      status: 'pass',
      message: `Dead-launch rate ${pct}%: ${detail}, at or under the ${floorPct}% floor.${unverifiedNote}${failureNote}`,
      ...stats,
    };
  }

  // Over the floor but too few launches to tell a real regression from one
  // unlucky pair. Still visible (warn), never a silent pass.
  if (stats.launches < minLaunches) {
    return {
      name: CHECK_NAME,
      status: 'warn',
      message: `Dead-launch rate ${pct}% (${detail}) is over the ${floorPct}% floor, but only ${stats.launches} launches: below the ${minLaunches}-launch minimum to call it.${unverifiedNote}${failureNote}`,
      hint: HINT,
      ...stats,
    };
  }

  const laneSummary = Object.entries(stats.byLane)
    .map(([name, v]) => `${name} ${v.dead}/${v.launches}`)
    .join(', ');

  return {
    name: CHECK_NAME,
    status: 'error',
    message: `Dead-launch rate ${pct}% is over the ${floorPct}% floor: ${detail}. By lane: ${laneSummary}. ${stats.deadTaskIds.length} task(s) affected.${unverifiedNote}${failureNote}`,
    hint: HINT,
    ...stats,
  };
}

// ── Job-lane (headless) outcome rate (card #1454) ───────────────────────────
// computeDeadRate above answers "did the cmux terminal surface render" — its
// `dead` signal is a cmux `dead` ROW, which is never written for the headless
// job lane (bsc-runner.js's job-* vocabulary reports outcomes a different
// way). Passing `--lane=headless` into computeDeadRate today silently reports
// 0% dead for every headless launch, regardless of how many actually failed —
// not because headless is healthy, but because this file was blind to job
// outcomes. That is the literal "reliability is unmeasurable" from the card
// title. This is the headless-lane equivalent, built on the SAME job-*
// vocabulary bsc-runner.js/bsc-reconcile.js already write (JOB_EVENTS,
// TERMINAL_JOB_EVENTS) rather than a new one.
const JOB_LANE = 'headless';

// One `launch` row does not always own its job-* events cleanly if the same
// task is redispatched — job events between one launch and the NEXT launch
// for that task belong to the earlier one (a resume/retry never writes a new
// `launch` row, so it stays correctly attributed without any extra logic).
function ownershipWindows(entries) {
  const byTask = new Map();
  for (const e of entries) {
    if (e.event !== 'launch' || e.taskId == null) continue;
    const t = tsOf(e);
    if (t === null) continue;
    const k = String(e.taskId);
    if (!byTask.has(k)) byTask.set(k, []);
    byTask.get(k).push({ ...e, ts: t });
  }
  for (const arr of byTask.values()) arr.sort((a, b) => a.ts - b.ts);
  return byTask;
}

/**
 * True when a `landed-acked` row for this exact job (same jobId) follows the
 * terminal job-* event `last`. A row with no jobId is not trusted: it cannot
 * be tied to this attempt rather than a sibling attempt on the same card.
 */
function isLandedAcked(rows, taskId, last) {
  if (!last || !last.jobId) return false;
  return rows.some((e) => e && e.event === 'landed-acked'
    && String(e.taskId) === String(taskId)
    && e.jobId === last.jobId
    && tsOf(e) !== null && tsOf(e) > last.ts);
}

/**
 * Job-lane (headless) launch outcomes over a trailing window — same shape and
 * window semantics as computeDeadRate, built on job-* events instead of cmux
 * `dead` rows.
 *
 * @param {object[]} entries raw dispatch-ledger.jsonl rows
 * @param {object} opts
 * @param {number} opts.nowMs REQUIRED window anchor (epoch ms) — no clock of
 *   its own, matching every other function in this file.
 * @param {number} [opts.windowDays=7]
 * @param {string} [opts.lane='headless']
 * @returns {{lane, windowDays, windowStartIso, launches, done, failed,
 *            inFlight, none, successRate, failureRate,
 *            failedTaskIds:string[]}}
 */

function computeJobLaneOutcomeRate(entries, { nowMs, windowDays = DEFAULTS.windowDays, lane = JOB_LANE, isStrandedShaLanded = null } = {}) {
  if (!Number.isFinite(nowMs)) {
    throw new Error('dispatch-health.computeJobLaneOutcomeRate: nowMs (epoch ms) is required — this module takes no clock of its own');
  }
  const rows = Array.isArray(entries) ? entries : [];
  const windowStart = nowMs - windowDays * DAY_MS;
  const byTask = ownershipWindows(rows);
  // BRO-9199: a leg that could not log in did no work, so the chain is judged by
  // its other legs. claude-auth-health.js pages about the login itself.
  const loginDead = loginDeadJobIds(rows);
  const loginDeadResumes = loginDeadResumedSessions(rows, loginDead);

  const results = [];
  for (const [taskId, launches] of byTask) {
    for (let i = 0; i < launches.length; i++) {
      const launch = launches[i];
      if (laneOf(launch.workspaceRef) !== lane) continue;
      if (launch.ts < windowStart || launch.ts > nowMs) continue;
      const upperBound = i + 1 < launches.length ? launches[i + 1].ts : Infinity;

      let last = null; // last job-* event for this task inside the ownership window
      let sawLoginDeath = false;
      let spawnedInWindow = false; // a worker actually ran under this launch (incl. a reconciler resume)
      for (const e of rows) {
        if (String(e.taskId) !== taskId || !String(e.event || '').startsWith('job-')) continue;
        const t = tsOf(e);
        if (t === null || t < launch.ts || t >= upperBound) continue;
        if (e.jobId && loginDead.has(e.jobId)) { sawLoginDeath = true; continue; }
        if (e.event === JOB_EVENTS.RETRIED && loginDeadResumes.has(e.sessionId)) continue; // that hand-out did no work
        if (!last || t >= last.ts) last = { ...e, ts: t };
        if (e.event === JOB_EVENTS.SPAWNED) spawnedInWindow = true;
      }

      let outcome;
      if (!last) outcome = sawLoginDeath ? 'abandoned' : 'none';
      else if (last.event === JOB_EVENTS.DONE) outcome = 'done';
      // BRO-3052: ORPHANED means "the supervisor lost track of the process",
      // not "the process failed" — measured live, orphaned rows include jobs
      // whose work had already merged successfully (the ledger's own job-done
      // write just never landed). Folding it into 'failed' understated the
      // real success rate and made every capacity/health decision read off
      // this number too pessimistic. Checked BEFORE the general
      // TERMINAL_JOB_EVENTS branch below so it never falls into 'failed'.
      else if (last.event === JOB_EVENTS.ORPHANED) outcome = 'orphaned';
      // BRO-3442: BLOCKED is a legitimate "only the owner can unblock this"
      // stop, not evidence the dispatch mechanism itself failed — same
      // "not evidence either way" treatment as ORPHANED just above, so it is
      // excluded from `resolved` too (see below). STOPPED_SHORT/STRANDED ARE
      // real dispatch defects (a silently abandoned turn, or real commits
      // that never landed) and join `failed`-shaped accounting, but are
      // still broken out by name so a fix can be judged against the right
      // bucket instead of a generic "failed" blob.
      else if (last.event === JOB_EVENTS.BLOCKED) outcome = 'blocked';
      // BRO-6430: ack-landed.js writes `landed-acked` after re-verifying a
      // stopped-short/stranded job's work reached origin/main and its
      // acceptance command exits 0. That is the explicit "this was a false
      // alarm" signal, but it is not a job-* event so the scan above never
      // saw it and the rate kept counting every acked job as a failure.
      else if ((last.event === JOB_EVENTS.STOPPED_SHORT || last.event === JOB_EVENTS.STRANDED)
        && isLandedAcked(rows, taskId, last)) outcome = 'done';
      // BRO-7664: job-stranded is judged the instant the session ends, but a
      // land/<name> push is still going through the Land run at that moment
      // (13 of 34 stranded rows in the 14d window had reached origin/main by
      // the time the rate was computed). The caller supplies a git-backed
      // predicate (kept out of this pure module) that says whether the
      // stranded row's tip has since landed; if so it was a late landing,
      // not a failure.
      else if (last.event === JOB_EVENTS.STRANDED && last.sha && !last.dirty && typeof isStrandedShaLanded === 'function'
        && isStrandedShaLanded(last.sha, { afterMs: launch.ts, taskId })) outcome = 'done';
      else if (last.event === JOB_EVENTS.STOPPED_SHORT) outcome = 'stoppedShort';
      else if (last.event === JOB_EVENTS.STRANDED) outcome = 'stranded';
      // BRO-6430: a disk-pressure ABANDONED means bsc-runner refused the
      // attempt before spawning anything (free disk under the dispatch
      // floor). No worker existed, so there is no outcome to judge; counting
      // these as failures made a 3-day low-disk window (727 refused
      // launches, 2026-10-29..31) read as a 21% success rate. Excluded from
      // `resolved` like orphaned/blocked; the disk condition itself is
      // alerted by bsc-runner's routeDiskPressureAlert (digest), and
      // dispatch-watchdog now holds instead of re-launching. ONLY this
      // reason: the other ABANDONED writers (lease held by a duplicate
      // dispatch, acquireLease throwing) have no other alarm, so they stay
      // counted as failures here.
      // ...and only when no worker ever ran under this launch: a resume chain
      // (SPAWNED -> FAILED -> RETRIED -> disk-refused) carries a real worker
      // failure the refusal must not erase.
      else if (last.event === JOB_EVENTS.ABANDONED && isMachineRefusal(last.reason) && !spawnedInWindow) outcome = 'abandoned';
      else if (TERMINAL_JOB_EVENTS.has(last.event)) outcome = 'failed'; // FAILED/ABANDONED/RETRIED-with-no-successor-spawn-yet
      else outcome = 'inFlight'; // SPAWNED — chain still open

      results.push({ taskId, launchTs: launch.tsIso || launch.ts, outcome });
    }
  }

  const done = results.filter((r) => r.outcome === 'done').length;
  const failed = results.filter((r) => r.outcome === 'failed').length;
  const orphaned = results.filter((r) => r.outcome === 'orphaned').length;
  // BRO-3442: broken out by name (not folded into `failed`) so a fix can be
  // judged against the right bucket — see the outcome-classification comment
  // above for why `blocked` gets ORPHANED's "not evidence either way"
  // treatment while `stoppedShort`/`stranded` are real failures.
  const blocked = results.filter((r) => r.outcome === 'blocked').length;
  const abandoned = results.filter((r) => r.outcome === 'abandoned').length;
  const stoppedShort = results.filter((r) => r.outcome === 'stoppedShort').length;
  const stranded = results.filter((r) => r.outcome === 'stranded').length;
  const inFlight = results.filter((r) => r.outcome === 'inFlight').length;
  const none = results.filter((r) => r.outcome === 'none').length;
  const launchesCount = results.length;
  // Resolved = the denominator a RATE can honestly be computed over.
  // 'orphaned' and 'blocked' are deliberately EXCLUDED, same "don't call an
  // unknown/non-defect outcome healthy [or unhealthy]" treatment this
  // function already gives inFlight/none: the supervisor losing track of a
  // process (ORPHANED, BRO-3052) or the job correctly recognizing an
  // owner-only stop condition (BLOCKED, BRO-3442) is not evidence the task
  // succeeded OR failed — the actual answer (did the work land?) is what
  // landed-but-open-reconciler.js's merge-commit + acceptance recheck exists
  // to determine, not a raw ledger tally. `stoppedShort`/`stranded` ARE real
  // dispatch defects, so they join `failed` in the denominator/failure rate.
  const resolved = done + failed + stoppedShort + stranded;
  const totalFailed = failed + stoppedShort + stranded;

  return {
    lane,
    windowDays,
    windowStartIso: new Date(windowStart).toISOString(),
    launches: launchesCount,
    done,
    failed,
    orphaned,
    blocked,
    abandoned,
    stoppedShort,
    stranded,
    inFlight,
    none,
    resolved,
    successRate: resolved === 0 ? null : done / resolved,
    failureRate: resolved === 0 ? null : totalFailed / resolved,
    failedTaskIds: [...new Set(results.filter((r) => r.outcome === 'failed').map((r) => r.taskId))],
    orphanedTaskIds: [...new Set(results.filter((r) => r.outcome === 'orphaned').map((r) => r.taskId))],
    blockedTaskIds: [...new Set(results.filter((r) => r.outcome === 'blocked').map((r) => r.taskId))],
    abandonedTaskIds: [...new Set(results.filter((r) => r.outcome === 'abandoned').map((r) => r.taskId))],
    stoppedShortTaskIds: [...new Set(results.filter((r) => r.outcome === 'stoppedShort').map((r) => r.taskId))],
    strandedTaskIds: [...new Set(results.filter((r) => r.outcome === 'stranded').map((r) => r.taskId))],
  };
}

/**
 * The daily-digest row for the headless (job) lane — card #1714. Same
 * windowDays=14 as audit-headless-outcome-rate.js's own default (a shorter
 * window flips on too little headless volume to read a rate off). The
 * "enough sample" guard gates on `resolved` (done+failed), not raw
 * `launches` — an in-flight/never-spawned launch has no verdict yet, so
 * gating on resolved count is what stops a pile of still-running jobs from
 * faking a big-enough sample.
 */
const HEADLESS_CHECK_NAME = 'Headless dispatch: success rate';
// orphanRateCeiling (BRO-3052, Codex adversarial ship-check catch): excluding
// orphaned from `resolved`/`successRate` (correct — see computeJobLaneOutcomeRate)
// has a blind spot on its own: a supervisor that starts mass-orphaning jobs
// (the exact failure this card is about — measured live at 23% of dispatches
// in 24h, ~6x the baseline rate) can still show a clean 100% successRate off
// a shrinking resolved pool while every OTHER launch silently falls into the
// unmeasured orphaned bucket. minResolved alone doesn't catch it, since a
// dozen genuinely-successful resolved launches can sit next to hundreds of
// orphaned ones. 30% mirrors this card's own "orphan rate roughly 6x [a
// healthy] baseline" framing as the alarm threshold, not an arbitrary number.
// BRO-7759: recentDays/recentMinResolved. A fix to a headless failure cause can
// only be judged over the 14d window after 14 days, because the pre-fix failures
// stay in it. Four cards (BRO-5446/6313/6430/7664) were each filed while the fix
// they needed had already landed, so each "fixed" the same thing again. The
// 14d floor now only raises 'error' while the trailing recentDays is NOT clearly
// back over the floor (floor + recentMargin, >= recentMinResolved resolved, so a
// borderline or small sample cannot flap); otherwise it is a 'warn' "recovering"
// row. A warn files no card and is not forwarded to the morning digest, so the
// recovery shows only in the health-check output. recoveringFloor: a 14d rate
// below it is never called recovering.
const HEADLESS_DEFAULTS = { windowDays: 14, successRateFloor: 0.80, minResolved: 10, orphanRateCeiling: 0.30, recentDays: 2, recentMinResolved: 20, recentMargin: 0.05, recoveringFloor: 0.60 };

const HEADLESS_HINT = 'Run `node scripts/audit-headless-outcome-rate.js` for the per-task breakdown of failed launches. '
  + 'Judge any fix by this rate over the window, never by one clean dispatch (same doctrine as the tab-lane dead-launch rate, card #1199).';

function computeHeadlessDispatchDigest({
  entries,
  nowMs,
  windowDays = HEADLESS_DEFAULTS.windowDays,
  successRateFloor = HEADLESS_DEFAULTS.successRateFloor,
  minResolved = HEADLESS_DEFAULTS.minResolved,
  orphanRateCeiling = HEADLESS_DEFAULTS.orphanRateCeiling,
  recentDays = HEADLESS_DEFAULTS.recentDays,
  recentMinResolved = HEADLESS_DEFAULTS.recentMinResolved,
  recentMargin = HEADLESS_DEFAULTS.recentMargin,
  recoveringFloor = HEADLESS_DEFAULTS.recoveringFloor,
  lane = JOB_LANE,
  isStrandedShaLanded = null,
} = {}) {
  const stats = computeJobLaneOutcomeRate(entries, { nowMs, windowDays, lane, isStrandedShaLanded });
  const span = `last ${windowDays}d`;
  const floorPct = (successRateFloor * 100).toFixed(0);
  // BRO-3052: orphaned is excluded from `resolved` (see computeJobLaneOutcomeRate),
  // so it must still be visible here — otherwise a supervisor that only ever
  // orphans jobs (never actually failing or succeeding them) would silently
  // sit outside minResolved forever with no sign anything is wrong.
  const detail = `${stats.done}/${stats.resolved} resolved ${lane} launches succeeded (${span}; ${stats.launches} total, ${stats.orphaned} orphaned (supervisor lost track, not counted as failure), ${stats.blocked} blocked (owner decision needed, not counted as failure), ${stats.abandoned} never ran: low disk, memory or a broken login (not counted as failure), ${stats.stoppedShort} stopped short, ${stats.stranded} stranded (unlanded work), ${stats.inFlight} in-flight, ${stats.none} with no job event yet)`;

  // Orphan-rate gate FIRST, before the vacuous-gate (resolved===0) check
  // (Codex adversarial ship-check catch, 2nd pass): the vacuous-gate branch
  // used to run first and unconditionally, so a window that is ENTIRELY
  // orphaned (resolved===0, orphaned large) hit it instead of this gate —
  // reporting "cannot be measured... all in-flight or unspawned", which is
  // both wrong (they're orphaned, not in-flight) and silent on the exact
  // mass-orphaning failure this gate exists to catch. Neither branch below
  // needs `stats.successRate` (null when resolved===0), so ordering this
  // first is safe regardless of which population is empty.
  const orphanPool = stats.resolved + stats.orphaned;
  const orphanRate = orphanPool > 0 ? stats.orphaned / orphanPool : 0;
  if (orphanPool >= minResolved && orphanRate >= orphanRateCeiling) {
    const successNote = stats.resolved > 0
      ? `Success rate ${(stats.successRate * 100).toFixed(0)}% looks clean because orphaned launches are excluded from it. `
      : '';
    return {
      name: HEADLESS_CHECK_NAME,
      status: 'warn',
      message: `${(orphanRate * 100).toFixed(0)}% of headless launches (${stats.orphaned}/${orphanPool}) are landing as orphaned rather than done/failed — the supervisor may be losing track of live processes (BRO-3052). ${successNote}${detail}.`,
      hint: HEADLESS_HINT,
      ...stats,
    };
  }

  // Vacuous-gate class (#1063/#1069/#1075): no resolved launches is not a
  // pass, it's "nothing to measure yet". Guard BEFORE any .toFixed() call —
  // successRate/failureRate are null (not 0) at this point.
  if (stats.resolved === 0) {
    return {
      name: HEADLESS_CHECK_NAME,
      status: 'warn',
      message: `No resolved ${lane} launches in the ${span} — the success rate cannot be measured (${stats.launches} launch(es), all in-flight, orphaned, blocked, never run (disk, memory or login), or unspawned): ${detail}.`,
      hint: 'data/audit/dispatch-ledger.jsonl is per-machine and gitignored; run this where headless dispatches actually launch.',
      ...stats,
    };
  }

  const pct = (stats.successRate * 100).toFixed(0);

  if (stats.successRate >= successRateFloor) {
    return {
      name: HEADLESS_CHECK_NAME,
      status: 'pass',
      message: `Success rate ${pct}% — ${detail}, at or over the ${floorPct}% floor.`,
      ...stats,
    };
  }

  // Under the floor but too few resolved launches to tell a real regression
  // from one unlucky run. Still visible (warn), never a silent pass.
  if (stats.resolved < minResolved) {
    return {
      name: HEADLESS_CHECK_NAME,
      status: 'warn',
      message: `Success rate ${pct}% (${detail}) is under the ${floorPct}% floor, but only ${stats.resolved} resolved launches — below the ${minResolved}-launch minimum to call it.`,
      hint: HEADLESS_HINT,
      ...stats,
    };
  }

  // BRO-7759: under the floor over 14d, but is it still happening?
  if (recentDays > 0 && recentDays < windowDays && stats.successRate >= recoveringFloor) {
    const recent = computeJobLaneOutcomeRate(entries, { nowMs, windowDays: recentDays, lane, isStrandedShaLanded });
    if (recent.resolved >= recentMinResolved && recent.successRate >= successRateFloor + recentMargin) {
      return {
        name: HEADLESS_CHECK_NAME,
        status: 'warn',
        message: `Success rate ${pct}% over ${windowDays}d is under the ${floorPct}% floor, but the last ${recentDays}d is back at ${(recent.successRate * 100).toFixed(0)}% (${recent.done}/${recent.resolved}): recovering, the old failures are still in the window (BRO-7759). ${detail}.`,
        hint: HEADLESS_HINT,
        recovering: true,
        ...stats,
      };
    }
  }

  return {
    name: HEADLESS_CHECK_NAME,
    status: 'error',
    message: `Success rate ${pct}% is under the ${floorPct}% floor — ${detail}. ${stats.failedTaskIds.length} task(s) affected.`,
    hint: HEADLESS_HINT,
    ...stats,
  };
}

module.exports = {
  foldAttempts,
  computeDeadRate,
  computeDispatchHealthDigest,
  computeJobLaneOutcomeRate,
  computeHeadlessDispatchDigest,
  JOB_LANE,
  CHECK_NAME,
  HEADLESS_CHECK_NAME,
  CMUX_LANE,
  OTHER_LANE,
  DEFAULTS,
  HEADLESS_DEFAULTS,
  PAIR_WINDOW_MS,
};
