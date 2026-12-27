'use strict';
/**
 * scoring-lane.js — which scoring work is urgent, and which runs are plain
 * catch-up (BRO-5047, owner decision 2026-10-11).
 *
 * Owner: routine catch-up scoring waits for the half-price vendor Batch API
 * runs (scheduled crons in llm-ensemble-score.yml); opening-night scoring
 * stays immediate. 992 of 1,000 scoring runs were workflow_dispatch at full
 * price, almost all corpus-wide catch-up from rebuild/collect/gather.
 *
 * - urgentScoringShowIds(): shows in or near their opening-night window. The
 *   same predicate as the opening-night orchestrator, broadened like the local
 *   monitor (untrusted dates, any status, fresh review evidence) and with a
 *   72h look-ahead, so it errs toward "urgent". Reviews for these shows are
 *   never put in a batch.
 * - isPlainBacklogDispatch(): a workflow_dispatch that names no show, no
 *   rescore reason and no action flag. Such a run scores ONLY urgent shows
 *   (and does nothing when there are none); the rest waits for the next cron.
 */
const { selectOpeningNightShows } = require('./opening-night-selection');

function urgentScoringShowIds(shows, { now = new Date(), evidence = null } = {}) {
  const list = Array.isArray(shows) ? shows : [];
  const selected = selectOpeningNightShows(list, {
    now,
    lookAheadHours: 72,
    includeUntrusted: true,
    ignoreStatus: true,
    evidence,
  });
  return new Set(selected.map((s) => s.id).filter(Boolean));
}

/**
 * @param {object} p
 * @param {string} p.eventName  github.event_name
 * @param {string} [p.showId]
 * @param {string} [p.rescoreReason]
 * @param {boolean|string} [p.forceRun]  check-needed's FORCE_RUN (any action flag set)
 * @param {boolean|string} [p.sync]      human escape hatch input
 * @param {object} [p.vars]              { DISABLE_BACKLOG_BATCH, DISABLE_BATCH_SCORING }
 */
function isPlainBacklogDispatch({ eventName, showId, rescoreReason, forceRun, sync, vars = {} } = {}) {
  const on = (v) => v === true || v === 'true' || v === '1';
  if (eventName !== 'workflow_dispatch') return false;
  if (showId || rescoreReason) return false;
  if (on(forceRun) || on(sync)) return false;
  // Kill switches: with batching off there is no cheaper lane to wait for.
  if (on(vars.DISABLE_BACKLOG_BATCH) || on(vars.DISABLE_BATCH_SCORING)) return false;
  return true;
}

/**
 * Is one show urgent right now, read from data/shows.json and the review
 * evidence file (BRO-6532: callers that may defer a show's work). The path is
 * resolved from the repo root, not the cwd. If the data cannot be read the
 * answer is false with a warning: every CI dispatcher has the data, and
 * answering true would switch the cap off for every show in a session or
 * worktree that lacks it.
 */
const DEFAULT_SHOWS_PATH = require('path').join(__dirname, '..', '..', 'data', 'shows.json');
function isUrgentShowId(showId, { showsPath = DEFAULT_SHOWS_PATH, now = new Date(), log = console.log } = {}) {
  try {
    const fs = require('fs');
    const { loadReviewEvidence } = require('./review-evidence');
    const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    const shows = Array.isArray(raw) ? raw : (raw.shows || []);
    return urgentScoringShowIds(shows, { now, evidence: loadReviewEvidence() }).has(showId);
  } catch (e) {
    log(`::warning::isUrgentShowId: could not read ${showsPath} (${String(e.message).split('\n')[0]}); treating ${showId} as not urgent`);
    return false;
  }
}

/**
 * The run's slots, with a share kept for the reviews that have waited longest (BRO-10085).
 *
 * The queue is sorted newest show first, and a run takes the first `limit`. With the queue always longer than one run,
 * reviews of older shows never reached the front: on 2026-12-27, 41 had waited over 30 days, some since September.
 * @param {Array} sorted  the queue in priority order
 * @param {number|undefined} limit  slots in this run (none: the whole queue)
 * @param {{waitingSince:(f)=>number|null, isUrgent?:(f)=>boolean, share?:number, minDays?:number, now?:number}} opts
 *   waitingSince: ms the review was first seen; null (no date on record) counts as the longest wait
 */
function takeWithLongestWaiting(sorted, limit, { waitingSince, isUrgent = () => false, share = 0.25, minDays = 7, now = Date.now() }) {
  if (!limit || sorted.length <= limit) return sorted.slice(0, limit || sorted.length);
  const at = (f) => { const t = waitingSince(f); return Number.isFinite(t) ? t : 0; };
  const waiting = sorted.slice(limit).filter((f) => now - at(f) >= minDays * 864e5).sort((a, b) => at(a) - at(b));
  const head = sorted.slice(0, limit);
  let room = Math.min(Math.floor(limit * share), waiting.length);
  const kept = [];
  // Give up slots from the back of the line, never an urgent review's.
  for (let i = head.length - 1; i >= 0; i--) { if (room > 0 && !isUrgent(head[i])) room--; else kept.unshift(head[i]); }
  return [...kept, ...waiting.slice(0, limit - kept.length)];
}

/**
 * When a review joined the scoring queue. A re-homed review (reroutedAt) joined when it moved: on 2026-12-27 an import
 * of about 1,100 re-homed files with no firstSeenAt counted as waiting for ever and took all the oldest-first slots.
 */
function waitingSinceMs(d) {
  for (const v of [d.reroutedAt, d.firstSeenAt, d.textFetchedAt, d.addedAt]) {
    const t = Date.parse(v || '');
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

module.exports = { urgentScoringShowIds, isPlainBacklogDispatch, isUrgentShowId, takeWithLongestWaiting, waitingSinceMs };

// CLI for the workflow: prints "true"/"false" from the env the step sets.
if (require.main === module) {
  require('./cli-help').exitOnHelp(module);
  console.log(String(isPlainBacklogDispatch({
    eventName: process.env.EVENT_NAME,
    showId: process.env.SHOW_ID,
    rescoreReason: process.env.RESCORE_REASON,
    forceRun: process.env.FORCE_RUN,
    sync: process.env.SYNC,
    vars: {
      DISABLE_BACKLOG_BATCH: process.env.DISABLE_BACKLOG_BATCH,
      DISABLE_BATCH_SCORING: process.env.DISABLE_BATCH_SCORING,
    },
  })));
}
