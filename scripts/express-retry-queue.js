#!/usr/bin/env node
/**
 * express-retry-queue.js — CLI for the Opening Night Express same-night
 * retry (card #1889).
 *
 *   evaluate --show=ID --market=broadway [--is-retry=true] [--retry-delay-hours=16]
 *     Called by opening-night-express.yml right after its "Collect review
 *     texts" step. Reads data/review-texts/{show}/*.json off local disk and
 *     decides whether this run's coverage looks too thin to trust:
 *       - first run + thin  -> enqueue a retry into data/audit/express-retry-queue.json
 *       - retry run + still thin -> route an alert (weekly recollect-for-scores.yml
 *         is the ultimate backstop, but the operator should know sooner)
 *       - coverage already complete (isShowCoverageComplete) -> no-op either way
 *     No-ops otherwise. Never throws — prints its decision and exits 0.
 *
 *   dispatch-due
 *     Called by opening-night-express-retry-check.yml's hourly cron. Reads
 *     the queue, and for every entry due (dueAt <= now) and not yet
 *     attempted: skips if isShowCoverageComplete() already (some other path —
 *     the hourly poller, audit-aggregator-gap, or the local opening-night
 *     monitor — already closed the gap), else dispatches
 *     opening-night-express.yml with is_retry=true. Marks attempted ONLY
 *     after a successful dispatch or skip decision; a failed dispatch call
 *     leaves the entry un-attempted so the next hourly tick retries the
 *     DISPATCH itself (never silently swallowed — memory/
 *     feedback_silent_workflow_failures.md). Prunes entries older than 3
 *     days, alerting first for any that never successfully dispatched
 *     (persistent failure, not a transient blip). Writes the queue back to
 *     disk.
 *
 * The queue file is only committed AFTER a dispatch call succeeds (same
 * dispatch-then-mark tradeoff as scripts/dispatch-orphan-rescore-requeue.js):
 * if this job dies between a successful dispatch and the commit landing, the
 * next tick sees the entry as still due and dispatches again. A duplicate
 * Express run for the same show is wasted scraper spend, not data corruption
 * — Express's own per-show concurrency group queues it rather than racing.
 *
 * showId is whatever value opening-night-express.yml was originally invoked
 * with (inputs.show_id) — it flows unchanged from the auto-fire dispatch
 * through evaluate's enqueue into dispatch-due's re-dispatch, so it's never
 * independently re-resolved as an id vs. a slug mid-flight. loadShow()'s
 * id-or-slug lookup is only for the isShowCoverageComplete() guard's `show`
 * argument, not the queue key.
 */

'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const {
  shouldRetryExpress,
  pressNightRetryDueAt,
  enqueueRetry,
  selectDueRetries,
  markAttempted,
  pruneStale,
  DEFAULT_RETRY_DELAY_HOURS,
  isThinCoverageEntry,
  isTruncatedRefetchEntry,
  findTruncatedT1Shows,
  planTruncatedRefetches,
  markEntryAttempted,
} = require('./lib/express-retry-decision');
const { isShowCoverageComplete } = require('./lib/opening-night-readiness');
const { shouldRetryForThinPressNight, PRESS_NIGHT_RETRY_DELAY_HOURS } = require('./lib/opening-night-retry-decision');
const { computeWindow } = require('./lib/opening-night-windows');
const { isIncludableForRebuild } = require('./lib/review-guards');
const { dispatchExpressRetry } = require('./lib/dispatch-express-retry');
const { recoverStillThinAlerts } = require('./lib/express-retry-alert-recovery');

const REPO_ROOT = path.resolve(__dirname, '..');
const QUEUE_PATH = path.join(REPO_ROOT, 'data', 'audit', 'express-retry-queue.json');
const REVIEW_TEXTS_DIR = path.join(REPO_ROOT, 'data', 'review-texts');
const SHOWS_PATH = path.join(REPO_ROOT, 'data', 'shows.json');
const REVIEWS_PATH = path.join(REPO_ROOT, 'data', 'reviews.json');

function readQueueEntries() {
  try {
    const parsed = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

function writeQueueEntries(entries) {
  fs.mkdirSync(path.dirname(QUEUE_PATH), { recursive: true });
  const tmp = `${QUEUE_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 2) + '\n');
  fs.renameSync(tmp, QUEUE_PATH);
}

function loadShow(showId) {
  try {
    const shows = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    const list = Array.isArray(shows.shows) ? shows.shows : shows;
    return list.find((s) => s.id === showId || s.slug === showId) || null;
  } catch {
    return null;
  }
}

function loadReviewFiles(showId, strict = false) {
  const dir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(dir)) return strict ? null : [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        // Non-enumerable, so it is never written back (BRO-7080: the inclusion
        // predicate needs the path for syndication-secondary/duplicateOf).
        Object.defineProperty(d, '__filePath', { value: path.join(dir, f), enumerable: false });
        return d;
      } catch (err) {
        if (strict) throw err;
        return null;
      }
    })
    .filter(Boolean);
}

function loadShowsList() {
  try {
    const shows = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
    return Array.isArray(shows.shows) ? shows.shows : shows;
  } catch {
    return [];
  }
}

function loadReviewsList() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REVIEWS_PATH, 'utf8'));
    return Array.isArray(parsed.reviews) ? parsed.reviews : Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** BRO-4334: shows in their opening window with truncated Tier-1 reviews. */
function currentTruncatedT1Shows(nowIso) {
  const { getTier } = require('./lib/outlet-tiers');
  return findTruncatedT1Shows({ reviews: loadReviewsList(), shows: loadShowsList(), nowIso, getTier });
}

function arg(name, def) {
  const pfx = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pfx));
  return hit ? hit.slice(pfx.length) : def;
}

async function routeStillThinAlert(showId, market, reason) {
  try {
    const { routeAlert } = require('./lib/owner-alert-router');
    await routeAlert({
      conditionKey: `express-retry-still-thin:${showId}`,
      title: `Opening Night Express retry still found thin review coverage for ${showId}`,
      description: `The early auto-fire found next to nothing, and the same-night retry (${reason}) still hasn't closed the gap. Full-text upgrade will otherwise wait on the weekly recollect-for-scores.yml cron.`,
      hint: `node scripts/verify-review-recovery.js --show=${showId} --production   # check what's still missing, then collect/ingest manually`,
      severity: 'warn',
      disposition: 'digest',
      cooldownHours: 24 * 7,
    });
  } catch (err) {
    console.error(`[express-retry-queue] routeAlert failed: ${err.message}`);
  }
}

async function routeRefetchNeverFiredAlert(showId, lostEntries) {
  try {
    const { routeAlert } = require('./lib/owner-alert-router');
    const outlets = [...new Set(lostEntries.flatMap((e) => e.outletIds || []))].join(', ') || 'Tier-1 outlets';
    await routeAlert({
      conditionKey: `truncated-t1-refetch-never-fired:${showId}`,
      title: `Truncated Tier-1 review refetch never dispatched for ${showId}`,
      description: `The +${lostEntries.map((e) => e.offsetHours).join('h/+')}h refetch(es) of truncated ${outlets} text failed to dispatch on every hourly attempt for 3 days — those reviews may still be scored off partial text.`,
      hint: `node scripts/verify-review-recovery.js --show=${showId} --production   # prints the fix command for each step that failed`,
      severity: 'warn',
      disposition: 'digest',
      cooldownHours: 24 * 7,
    });
  } catch (err) {
    console.error(`[express-retry-queue] routeAlert failed: ${err.message}`);
  }
}

// Recheck THIS show's open still-thin incident and resolve it when its coverage
// is no longer thin. Scoped to one show on purpose: the evaluate run has this
// show's fresh review texts, while other shows' texts may be stale in this run
// and the hourly dispatch-due job has no review texts at all (BRO-8738 review).
// Never throws: a ledger or require failure must not stop the evaluation.
function sweepStillThinAlerts(showId) {
  try {
    const router = require('./lib/owner-alert-router');
    const key = `express-retry-still-thin:${showId}`;
    const mine = router.loadLedger().conditions || {};
    const resolved = recoverStillThinAlerts({
      conditions: mine[key] ? { [key]: mine[key] } : {},
      loadShow,
      loadReviews: (id) => loadReviewFiles(id, true),
      resolveCondition: router.resolveCondition,
    });
    for (const k of resolved) console.log(`[express-retry-queue] resolved ${k}`);
  } catch (err) {
    console.error(`[express-retry-queue] still-thin alert sweep failed: ${err.message}`);
  }
}

async function cmdEvaluate() {
  const showId = arg('show');
  const market = arg('market', 'broadway');
  const isRetry = arg('is-retry', 'false') === 'true';
  const delayHours = Number(arg('retry-delay-hours', String(DEFAULT_RETRY_DELAY_HOURS))) || DEFAULT_RETRY_DELAY_HOURS;
  if (!showId) {
    console.error('[express-retry-queue] --show is required');
    process.exit(1);
  }

  sweepStillThinAlerts(showId);
  const show = loadShow(showId);
  const nowIso = new Date().toISOString();
  // Ran before press night: reviews have not dropped yet, so queue the retry for
  // the press-night slot regardless of coverage (pressNightRetryDueAt).
  const pressNightDue = isRetry ? null : pressNightRetryDueAt(show, nowIso);
  if (pressNightDue) {
    const delayHours = (new Date(pressNightDue).getTime() - new Date(nowIso).getTime()) / 3600000;
    const { entries, changed } = enqueueRetry(readQueueEntries(), { showId, market, nowIso, delayHours });
    if (changed) writeQueueEntries(entries);
    console.log(`[express-retry-queue] ${showId}: ran before press night — ${changed ? 'queued' : 'already has'} a retry due ${changed ? entries[entries.length - 1].dueAt : '(outstanding)'}`);
    return;
  }
  if (isShowCoverageComplete(showId, market, show)) {
    console.log(`[express-retry-queue] ${showId}: coverage already complete — nothing to do`);
    return;
  }

  const reviewFiles = loadReviewFiles(showId);
  const decision = shouldRetryExpress({ reviewFiles, show, isRetry });
  console.log(`[express-retry-queue] ${showId}: retry=${decision.retry} thin=${decision.thin} — ${decision.reason}`);

  if (isRetry) {
    if (decision.thin) await routeStillThinAlert(showId, market, decision.reason);
    return;
  }
  // BRO-5953: inside the press-night window, fewer than 3 scored reviews is a
  // retry even when the real-text ratio looks fine (Billy Crystal 860, 1/1).
  const pressNight = shouldRetryForThinPressNight({
    scoredCount: reviewFiles.filter((r) => isIncludableForRebuild(r, show || {}, r.__filePath)).length,
    window: show ? computeWindow({ ...show, category: show.category || 'broadway' }, { now: new Date(nowIso) }) : null,
    now: new Date(nowIso),
    isRetry,
  });
  if (pressNight.retry) console.log(`[express-retry-queue] ${showId}: ${pressNight.reason}`);
  if (!decision.retry && !pressNight.retry) return;

  const current = readQueueEntries();
  // In-window thin count: reviews are landing now, so retry soon, not after the 16h early-fire delay.
  const retryDelayHours = decision.retry ? delayHours : PRESS_NIGHT_RETRY_DELAY_HOURS;
  const { entries, changed } = enqueueRetry(current, { showId, market, nowIso, delayHours: retryDelayHours });
  if (changed) {
    writeQueueEntries(entries);
    console.log(`[express-retry-queue] queued retry for ${showId}, due ${entries[entries.length - 1].dueAt}`);
  } else {
    console.log(`[express-retry-queue] ${showId} already has an outstanding retry queued — not duplicating`);
  }
}

/** showId -> true when the old path stands down for it (scripts/lib/opening-night-lane/lane-only-markets.js). */
function laneHoldCheck() {
  let decider;
  try {
    decider = require('./lib/opening-night-lane/lane-only-markets').createDecider({ findShow: loadShow });
  } catch (e) {
    console.log(`::warning::[express-retry-queue] lane-only markets check failed (${String(e.message).slice(0, 160)}); dispatching as usual`);
    return () => false;
  }
  return (showId) => {
    let d;
    try { d = decider.decide(showId); } catch (e) {
      console.log(`::warning::[express-retry-queue] ${showId}: lane-only markets check failed (${String(e.message).slice(0, 160)}); dispatching as usual`);
      return false;
    }
    if (d.standDown) console.log(`::notice::[express-retry-queue] ${showId}: ${d.reason}; Express retry held until the lane releases (LANE_ONLY_MARKETS, BRO-6620)`);
    return d.standDown;
  };
}

async function cmdDispatchDue() {
  const nowIso = new Date().toISOString();
  // This hourly job revisits old incidents even after their retry left the queue.
  let entries = readQueueEntries();

  // BRO-4334: schedule +1h/+3h/+12h refetches for truncated T1 reviews of
  // shows in their opening window (idempotent per show).
  const truncatedShows = currentTruncatedT1Shows(nowIso);
  const plan = planTruncatedRefetches(entries, truncatedShows, nowIso);
  let dirty = plan.changed;
  entries = plan.entries;
  for (const showId of plan.planned) {
    const c = truncatedShows.find((x) => x.showId === showId);
    console.log(`[express-retry-queue] ${showId}: truncated T1 text (${c.outletIds.join(', ')}) — scheduled refetches at +1h/+3h/+12h`);
  }

  const due = selectDueRetries(entries, nowIso);
  if (!due.length) {
    console.log('[express-retry-queue] nothing due');
    if (dirty) writeQueueEntries(pruneStale(entries, nowIso));
    return;
  }

  // BRO-6620: a show whose press night a lane holds (LANE_ONLY_MARKETS) is not dispatched; its entries stay
  // un-attempted, so they fire on the first tick after the lane releases. Any doubt leaves dispatch on.
  const laneHeld = laneHoldCheck();
  const dispatchedShows = new Set();
  for (const entry of due.filter(isThinCoverageEntry)) {
    if (laneHeld(entry.showId)) continue;
    const show = loadShow(entry.showId);
    if (isShowCoverageComplete(entry.showId, entry.market, show)) {
      console.log(`[express-retry-queue] ${entry.showId}: coverage already complete — skipping retry dispatch`);
      entries = markAttempted(entries, entry.showId, entry.queuedAt, nowIso, {
        skipped: true,
        skipReason: 'coverage-already-complete',
      });
      continue;
    }
    console.log(`[express-retry-queue] dispatching retry for ${entry.showId} (queued ${entry.queuedAt}, due ${entry.dueAt})`);
    const result = await dispatchExpressRetry(entry.showId, entry.market);
    if (!result.ok) {
      console.error(`[express-retry-queue] dispatch failed for ${entry.showId}: ${result.error} — leaving un-attempted for next tick`);
      continue;
    }
    dispatchedShows.add(entry.showId);
    entries = markAttempted(entries, entry.showId, entry.queuedAt, nowIso);
  }

  // Truncated-T1 refetches: one Express retry run per show per tick,
  // however many of its offsets are due; skipped once nothing is truncated.
  const stillTruncated = new Set(truncatedShows.map((c) => c.showId));
  const refetchDue = due.filter(isTruncatedRefetchEntry);
  for (const showId of [...new Set(refetchDue.map((e) => e.showId))]) {
    const showEntries = refetchDue.filter((e) => e.showId === showId);
    let extra = {};
    if (!stillTruncated.has(showId)) {
      console.log(`[express-retry-queue] ${showId}: no truncated T1 reviews left — skipping refetch`);
      extra = { skipped: true, skipReason: 'no-truncated-t1' };
    } else if (dispatchedShows.has(showId)) {
      console.log(`[express-retry-queue] ${showId}: Express retry already dispatched this tick — refetch rides along`);
      extra = { skipped: true, skipReason: 'express-retry-same-tick' };
    } else if (laneHeld(showId)) {
      continue;
    } else {
      console.log(`[express-retry-queue] dispatching truncated-T1 refetch for ${showId} (+${showEntries.map((e) => e.offsetHours).join('h/+')}h)`);
      // Plain is_retry Express run (gather + collect + score). The collector
      // re-fetches truncated reviews (and, in the opening window, hard-paywall
      // texts that fail the completeness check) while skipping complete ones.
      const result = await dispatchExpressRetry(showId, showEntries[0].market);
      if (!result.ok) {
        console.error(`[express-retry-queue] refetch dispatch failed for ${showId}: ${result.error} — leaving un-attempted for next tick`);
        continue;
      }
      dispatchedShows.add(showId);
    }
    for (const e of showEntries) entries = markEntryAttempted(entries, e, nowIso, extra);
  }

  const pruned = pruneStale(entries, nowIso);
  // An entry can only reach here un-attempted if EVERY hourly dispatch
  // attempt failed for 3 straight days (a persistently broken token/API, not
  // a transient blip) — pruneStale would otherwise have silently dropped it
  // with zero operator visibility right as this tick was about to try again.
  const droppedWithoutDispatch = entries.filter(
    (e) => isThinCoverageEntry(e) && !e.attempted && !pruned.some((p) => p.showId === e.showId && p.queuedAt === e.queuedAt)
  );
  for (const entry of droppedWithoutDispatch) {
    console.error(`[express-retry-queue] ${entry.showId}: queued ${entry.queuedAt} never dispatched after 3 days — dropping and alerting`);
    await routeStillThinAlert(entry.showId, entry.market, 'retry dispatch failed on every attempt for 3 days — never fired');
  }
  // BRO-4334: same visibility for truncated-T1 refetches that never fired.
  const droppedRefetches = entries.filter((e) => isTruncatedRefetchEntry(e) && !e.attempted && !pruned.includes(e));
  for (const showId of [...new Set(droppedRefetches.map((e) => e.showId))]) {
    const lost = droppedRefetches.filter((e) => e.showId === showId);
    console.error(`[express-retry-queue] ${showId}: ${lost.length} truncated-T1 refetch(es) never dispatched after 3 days — dropping and alerting`);
    await routeRefetchNeverFiredAlert(showId, lost);
  }

  writeQueueEntries(pruned);
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'evaluate') return cmdEvaluate();
  if (cmd === 'dispatch-due') return cmdDispatchDue();
  console.error('Usage: express-retry-queue.js <evaluate|dispatch-due> [...args]');
  process.exit(1);
}

main().catch((err) => {
  console.error(`[express-retry-queue] fatal: ${err.message}`);
  process.exit(1);
});
