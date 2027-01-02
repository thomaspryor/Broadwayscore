/**
 * image-trigger-guard.js
 *
 * Decision functions for card #1456 (new shows going live with images:{} for
 * up to 3.5 days because image fetch was cron-only). No I/O here — callers do
 * the shows.json/reviews.json/disk reads (per CLAUDE.md §15 test-extraction
 * rule) and pass in plain data.
 *
 * buildImageDispatchInputs / findImagelessScoredShows / planSelfHealDispatch
 * are pure. executeSelfHealDispatch is the one exception and is deliberately
 * NOT an I/O function either: every effect it performs (dispatch, onAlert,
 * log) is injected by the caller, so the module still reads and writes
 * nothing itself. It lives here rather than in the caller because the two
 * properties worth guarding — "N shows produce at most ONE dispatch" and "a
 * FAILED dispatch starts no cooldown" — are only reachable by a test with a
 * stubbed dispatcher if the loop is gone from the caller entirely.
 *
 * hasImages should be computed by callers via hasRealImage() from
 * scripts/lib/show-images.js — the same disk-existence predicate
 * auto-fix-show-data.js's checkMissingImages() already uses — so this file
 * doesn't invent a third definition of "has an image".
 */

'use strict';

const DEFAULT_THRESHOLD_HOURS = 24;

/**
 * Normalizes a list of show ids into a SINGLE fetch-all-image-formats.yml
 * workflow_dispatch input, all ids joined comma-separated into one
 * show_id (fetch-show-images-auto.js's --show= filter splits on comma).
 *
 * BRO-2672: this used to return one dispatch PER show id. The job's
 * concurrency group (group: fetch-images, cancel-in-progress: false) only
 * keeps ONE run queued at a time — GitHub Actions silently CANCELS every
 * extra run fired into it rather than queueing them, so N per-show
 * dispatches fired in a burst meant at most 2 of N ever ran (one running,
 * one queued, the rest cancelled within seconds) while the dispatcher
 * logged "success" for all N because the workflow_dispatch API call itself
 * had been accepted. A single dispatch carrying every id can't be cancelled
 * by its OWN siblings — this eliminates fan-out self-cancellation, which was
 * the entire observed incident. It does NOT make the group contention-free:
 * a concurrent dispatch from a different caller (a second promotion run, the
 * twice-weekly cron, a manual dispatch) still shares the same single-slot
 * group and can still cancel this batch or be cancelled by it. The job
 * loops over the comma list internally.
 *
 * @param {Array<string>} showIds
 * @returns {Array<{workflow_id: string, inputs: {show_id: string, only_missing: string}}>}
 *   Zero or one entry — never one per id.
 */
function buildImageDispatchInputs(showIds) {
  const seen = new Set();
  for (const raw of showIds || []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id) seen.add(id);
  }
  if (!seen.size) return [];
  return [{
    workflow_id: 'fetch-all-image-formats.yml',
    inputs: { show_id: [...seen].join(','), only_missing: 'true' },
  }];
}

/**
 * Flags shows that have reviews (are live/scored) but no image on disk,
 * past a grace threshold. Input shape is pre-normalized by the caller:
 *   { id, title, hasImages, reviewCount, sinceMs }
 * sinceMs should be the earliest known "this show went live" timestamp
 * (discoveredAt / openingDate / previewsStartDate, whichever the caller
 * resolves) in epoch ms; entries with no resolvable sinceMs are skipped
 * rather than guessed at.
 *
 * @param {Array<{id:string,title?:string,hasImages:boolean,reviewCount:number,sinceMs:?number}>} shows
 * @param {{nowMs: number, thresholdHours?: number}} opts
 * @returns {Array<object>} the flagged entries, unchanged
 */
function findImagelessScoredShows(shows, { nowMs, thresholdHours = DEFAULT_THRESHOLD_HOURS } = {}) {
  const thresholdMs = thresholdHours * 60 * 60 * 1000;
  return (shows || []).filter((s) => {
    if (!s || s.hasImages) return false;
    if (!(s.reviewCount > 0)) return false;
    if (s.sinceMs == null || Number.isNaN(s.sinceMs)) return false;
    return (nowMs - s.sinceMs) >= thresholdMs;
  });
}

/**
 * Decide what one self-heal cycle of audit-imageless-scored-shows.js should do.
 *
 * BRO-2672 batched dispatch-new-show-images.js but left this second caller
 * dispatching one workflow_dispatch per show inside its loop. Every dispatch
 * lands in fetch-all-image-formats.yml's single-slot concurrency group
 * (`group: fetch-images`, `cancel-in-progress: false`), which keeps ONE run
 * queued and silently CANCELS the rest — so a cap of 5 produced bursts of five
 * runs seconds apart of which at most one survived. Worse, the caller recorded
 * lastDispatchedAt for every one of them, so the cooldown then suppressed the
 * retry: the ledger showed five self-heal attempts for images that were never
 * fetched. Observed 2026-09-07 at 08:44 and 16:48 UTC, five dispatches each,
 * zero successes.
 *
 * Returning `dispatchInputs` through buildImageDispatchInputs() is what makes
 * the fan-out structurally impossible rather than a rule to remember: that
 * function collapses any number of ids into at most ONE dispatch entry.
 *
 * Pure — no I/O, no clock, no network. `prevById` is a Map of id -> ledger row.
 */
function planSelfHealDispatch({ orderedFlagged, prevById, nowMs, cooldownHours, maxDispatchesPerRun }) {
  const prev = prevById instanceof Map ? prevById : new Map(Object.entries(prevById || {}));
  const due = [];
  const deferred = [];
  const entries = [];
  for (const f of orderedFlagged || []) {
    const row = prev.get(f.id) || {
      firstFlaggedAt: new Date(nowMs).toISOString(),
      dispatchAttempts: 0,
      lastDispatchedAt: null,
    };
    const cooldownOk = !row.lastDispatchedAt
      || (nowMs - Date.parse(row.lastDispatchedAt)) >= cooldownHours * 3600 * 1000;
    if (cooldownOk) {
      if (due.length < maxDispatchesPerRun) due.push(f);
      else deferred.push(f);
    }
    entries.push({ ...row, id: f.id, title: f.title });
  }
  return {
    due,
    deferred,
    entries,
    // BRO-5506: the fetcher drops national tours (they inherit their parent's
    // art), so a tour is healed by dispatching its PARENT. `dispatchId` is that
    // override; absent, the show's own id is dispatched.
    dispatchIdById: new Map(due.map((f) => [f.id, f.dispatchId || f.id])),
    dispatchInputs: buildImageDispatchInputs(due.map((f) => f.dispatchId || f.id)),
  };
}

/**
 * Execute a plan from planSelfHealDispatch(): fire the batch (at most one
 * workflow_dispatch), and advance attempt/cooldown state ONLY for shows a
 * successful dispatch actually carried.
 *
 * Lives here rather than in the caller so the "N shows, ONE dispatch" property
 * and the "a failed dispatch must not start a cooldown" property are both
 * reachable by a test with a stubbed dispatcher. A pre-ship review of the first
 * version of this fix pointed out that planner-only tests stay green if the
 * caller reverts to its own per-show loop — the loop has to be gone from the
 * caller entirely for the guard to mean anything.
 *
 * @param {object}   plan       from planSelfHealDispatch()
 * @param {Function} dispatch   async (showIdOrCsv) => {ok, error?}
 * @param {number}   nowMs
 * @param {Function} [onAlert]  async ({show, error, batchIds}) => void, called
 *                              once PER DUE SHOW when the dispatch fails, so
 *                              alert dedup keys stay per-show and a later batch
 *                              of different shows is not silenced behind an
 *                              earlier one's cooldown (review finding).
 * @param {Function} [log]
 * @returns {Promise<{dispatchCalls: number, ok: boolean|null, dispatched: string[]}>}
 */
async function executeSelfHealDispatch({ plan, dispatch, nowMs, onAlert, log = () => {} }) {
  const entryById = new Map(plan.entries.map((e) => [e.id, e]));
  let dispatchCalls = 0;
  let ok = null;
  const dispatched = [];

  for (const input of plan.dispatchInputs) {
    const batchIds = input.inputs.show_id;
    dispatchCalls += 1;
    const result = await dispatch(batchIds);
    ok = Boolean(result && result.ok);
    if (ok) {
      // Advance state from the ids the dispatch ACTUALLY carried (the batch
      // string), not from plan.due. buildImageDispatchInputs() drops empty /
      // non-string ids, so the two sets can diverge — and a show marked
      // dispatched here that was never in the payload gets a 12h cooldown for
      // work that never happened, which is precisely the ledger corruption
      // this whole fix exists to stop (see planSelfHealDispatch's BRO-2672
      // note). Deriving from batchIds makes the two impossible to diverge.
      const carried = new Set(String(batchIds).split(','));
      const dispatchIdById = plan.dispatchIdById || new Map();
      for (const entry of plan.entries) {
        const id = entry.id;
        if (!carried.has(dispatchIdById.get(id) || id)) continue;
        if (plan.dispatchIdById && !dispatchIdById.has(id)) continue;
        entry.dispatchAttempts = (entry.dispatchAttempts || 0) + 1;
        entry.lastDispatchedAt = new Date(nowMs).toISOString();
        dispatched.push(id);
        log(`✓ self-heal dispatched for ${id} (attempt ${entry.dispatchAttempts})`);
      }
    } else {
      const error = (result && result.error) || 'unknown';
      log(`✗ self-heal dispatch failed for ${plan.due.length} show(s): ${error}`);
      if (onAlert) {
        for (const show of plan.due) {
          // eslint-disable-next-line no-await-in-loop
          await onAlert({ show, error, batchIds });
        }
      }
    }
  }

  return { dispatchCalls, ok, dispatched };
}

/**
 * Ids tracked in the PREVIOUS run's ledger that now have POSITIVE proof of a
 * real image (hasImageById.get(id) === true) — i.e. a show self-healed since
 * the last cycle. Pure — no I/O.
 *
 * BRO-2765/BRO-2651: the caller uses this to resolveCondition() any
 * escalation alert that fired for the id. Without it, a show whose image
 * lands via a path OTHER than this script's own dispatch loop (e.g. the
 * twice-weekly archive cron) self-prunes out of this ledger silently, but the
 * alert-ledger.json entry — and the Linear card it filed — stays open
 * forever, because nothing else was ever going to call resolveCondition()
 * for it.
 *
 * Deliberately requires POSITIVE evidence (=== true), not merely "absent
 * from flagged" — adversarial pre-ship review (2026-09-24) caught that an id
 * can drop out of `flagged` for reasons that are NOT "image landed": a
 * malformed/unreadable shows.json or reviews.json read falls back to an
 * empty list (loadJson's catch), a show's review count can drop to 0, or its
 * dates can become unresolvable. Any of those would silently mark every
 * open incident "resolved" with a fabricated "image landed on disk" reason
 * while the real problem (missing image, or broken data) persists. Keying
 * off hasImageById instead means a data-read failure just produces an empty
 * map — nothing gets falsely resolved, it only gets skipped for a cycle.
 *
 * @param {Map<string, object>} prevById ids tracked in the previous run's ledger
 * @param {Map<string, boolean>|Object<string, boolean>} hasImageById id -> hasRealImage() this run
 * @returns {Array<string>} ids with confirmed real images now (self-healed)
 */
function idsClearedSinceLastRun(prevById, hasImageById) {
  const prev = prevById instanceof Map ? prevById : new Map(Object.entries(prevById || {}));
  const hasImage = hasImageById instanceof Map ? hasImageById : new Map(Object.entries(hasImageById || {}));
  return [...prev.keys()].filter((id) => hasImage.get(id) === true);
}

/**
 * How many shows ONE self-heal dispatch carries. Was 5, which at the ~4 real
 * runs/day (GitHub drifts the every-4-hours cron) drained ~20 shows/day against a
 * 771-show backlog of closed regional/West End/Broadway rows: >5 weeks, and the
 * twice-weekly sweep the old comment leaned on never touches closed shows
 * (`--missing` drops them unless --include-closed). fetch-all-image-formats.yml
 * runs a batch at concurrency 5 in roughly 1.5 min/show inside a 180 min job, so
 * 30 is ~10-15 min of work: far from the timeout, and ~90-150 shows/day.
 */
const SELF_HEAL_BATCH_SIZE = 30;

/** An untouched show waiting longer than this means the drain is not keeping up. */
const BACKLOG_STALL_DAYS = 10;

/**
 * Self-heal queue order: shows never dispatched first, newest-first inside each
 * attempt count. Pure newest-first starved the backlog: the newest shows are the
 * ones whose search keeps failing (short generic titles like "Iron"/"Contact"),
 * so after each 12h cooldown they re-took the front slots and the older, easily
 * healed shows never got a turn (761 of 771 flagged rows had zero attempts).
 *
 * Within an attempt count, shows still running come before closed ones (BRO-10576): 37 open UK
 * Christmas shows waited behind 305 closed rows, two to three days of batches, and most close Jan 3.
 *
 * @param {Array<{id:string,status?:string,sinceMs:number}>} flagged
 * @param {Map<string, object>|Object<string, object>} prevById ledger rows by id
 */
function orderFlaggedForSelfHeal(flagged, prevById) {
  const prev = prevById instanceof Map ? prevById : new Map(Object.entries(prevById || {}));
  const attempts = (f) => (prev.get(f.id) && prev.get(f.id).dispatchAttempts) || 0;
  // Among never-attempted rows, serve the longest-waiting first (oldest firstFlaggedAt). That is the
  // same clock findStalledBacklog alerts on, so a healthy drain cannot trip the stall alert. Rows
  // with no ledger entry yet (flagged this run) sort last; ties fall back to newest sinceMs.
  const flaggedAt = (f) => {
    const t = Date.parse((prev.get(f.id) && prev.get(f.id).firstFlaggedAt) || '');
    return Number.isNaN(t) ? Infinity : t;
  };
  return [...(flagged || [])].sort((a, b) => {
    const byAttempts = attempts(a) - attempts(b);
    if (byAttempts) return byAttempts;
    const byRunning = (a.status === 'closed') - (b.status === 'closed');
    if (byRunning) return byRunning;
    if (attempts(a) === 0) {
      const fa = flaggedAt(a), fb = flaggedAt(b);
      if (fa !== fb) return fa < fb ? -1 : 1;
    }
    return (b.sinceMs || 0) - (a.sinceMs || 0);
  });
}

/**
 * Ledger rows that have never been dispatched and have been waiting longer than
 * stallDays. Non-empty means the drain rate is below the arrival rate (or the
 * dispatcher is broken in a way that does not fail loudly).
 *
 * @param {Array<{id:string,title?:string,dispatchAttempts?:number,firstFlaggedAt?:string}>} entries
 * @returns {Array<{id:string,title?:string,waitingDays:number}>} longest-waiting first
 */
function findStalledBacklog(entries, nowMs, stallDays = BACKLOG_STALL_DAYS) {
  const out = [];
  for (const e of entries || []) {
    if ((e.dispatchAttempts || 0) > 0) continue;
    const since = Date.parse(e.firstFlaggedAt || '');
    if (Number.isNaN(since)) continue;
    const waitingDays = Math.floor((nowMs - since) / 86400000);
    if (waitingDays >= stallDays) out.push({ id: e.id, title: e.title, waitingDays });
  }
  return out.sort((a, b) => b.waitingDays - a.waitingDays);
}

// BRO-5496: one rollup alert per kind per run instead of one card per show.
const IMAGELESS_DISPATCH_FAILED_KEY = 'imageless-scored-show:dispatch-failed:all';
const IMAGELESS_STILL_IMAGELESS_KEY = 'imageless-scored-show:still-imageless:all';
const IMAGELESS_BACKLOG_STALLED_KEY = 'imageless-scored-show:backlog-stalled:all';
const imagelessName = (s) => s.title || s.id;

/** items: [{id, title}] shown in the failed batch; error: dispatch error text. */
function buildDispatchFailedAlert(items, error) {
  const { buildRollupAlert } = require('./rollup-alert');
  return buildRollupAlert({
    key: IMAGELESS_DISPATCH_FAILED_KEY,
    items,
    itemBlock: (s) => `- ${imagelessName(s)} (${s.id})`,
    title: (xs) => `Image-fetch self-heal dispatch failed for ${xs.length} show(s)`,
    intro: (xs) => `${xs.length} show(s) have reviews but no usable image (recorded in shows.json and resolvable), and the automatic fetch-all-image-formats.yml dispatch itself failed: ${error}.`,
    hint: (xs) => `Check GITHUB_TOKEN/GH_TOKEN scope for actions:write, then re-run: gh workflow run fetch-all-image-formats.yml -f show_id=${xs.map((s) => s.id).join(',')}`,
    severity: 'error',
    cooldownHours: 24,
  });
}

/** items: [{id, title, attempts}] that are still imageless after repeated self-heal. */
function buildStillImagelessAlert(items) {
  const { buildRollupAlert } = require('./rollup-alert');
  return buildRollupAlert({
    key: IMAGELESS_STILL_IMAGELESS_KEY,
    items,
    itemBlock: (s) => `- ${imagelessName(s)} (${s.id}): ${s.attempts} self-heal attempts, still no image`,
    title: (xs) => `${xs.length} show(s) still have no image after repeated self-heal attempts`,
    intro: (xs) => `Self-heal has dispatched fetch-all-image-formats.yml repeatedly for ${xs.length} show(s) but none has a usable image (recorded in shows.json and resolvable). Likely no discoverable poster, needs a manual source. Files left in public/images/shows/<id>/ while shows.json images are null are usually rejected art: check the show's rejectedImageUrls before re-pointing shows.json at them (BRO-7560).`,
    hint: (xs) => `node scripts/fetch-show-images-auto.js --show=${xs[0].id} --dry-run   # inspect why no candidate image is found`,
    severity: 'warn',
    cooldownHours: 48,
  });
}

/** items: [{id, title, waitingDays}] never dispatched for >= BACKLOG_STALL_DAYS. */
function buildBacklogStalledAlert(items) {
  const { buildRollupAlert } = require('./rollup-alert');
  return buildRollupAlert({
    key: IMAGELESS_BACKLOG_STALLED_KEY,
    items,
    itemBlock: (s) => `- ${imagelessName(s)} (${s.id}): waiting ${s.waitingDays} days, never attempted`,
    title: (xs) => `${xs.length} imageless show(s) have waited ${BACKLOG_STALL_DAYS}+ days without a single fetch attempt`,
    intro: (xs) => `The image self-heal is draining slower than shows arrive: ${xs.length} show(s) with reviews have no image and have never been dispatched (batch size ${SELF_HEAL_BATCH_SIZE}). Either the dispatcher is not running, or the batch size needs raising.`,
    hint: () => 'node scripts/audit-imageless-scored-shows.js --dry-run   # inspect the queue; check the Audit Imageless Scored Shows workflow runs',
    severity: 'warn',
    cooldownHours: 48,
  });
}

module.exports = {
  IMAGELESS_DISPATCH_FAILED_KEY,
  IMAGELESS_STILL_IMAGELESS_KEY,
  IMAGELESS_BACKLOG_STALLED_KEY,
  SELF_HEAL_BATCH_SIZE,
  BACKLOG_STALL_DAYS,
  orderFlaggedForSelfHeal,
  findStalledBacklog,
  buildBacklogStalledAlert,
  buildDispatchFailedAlert,
  buildStillImagelessAlert,
  buildImageDispatchInputs,
  planSelfHealDispatch,
  executeSelfHealDispatch,
  findImagelessScoredShows,
  idsClearedSinceLastRun,
  DEFAULT_THRESHOLD_HOURS,
};
