'use strict';
/**
 * BRO-8772: the embargo shot. Reviews should be ingested within minutes of the embargo lifting, but a poller run
 * takes ~58 min and the poller's concurrency group is per show, so a run dispatched at the embargo would queue
 * behind the orchestrator's running poller. The press-night clock (press-night-clock.js KINDS es1/es2) therefore
 * dispatches one targeted poller run at embargo -1 min and one at +12 min with embargo_shot=true, which puts the run
 * in its own concurrency group (opening-night-poller.yml). The poller's inline poll then covers about 15 min each.
 *
 * Pure decisions live here; scripts/embargo-shot.js does the I/O. Kill switch: repo variable EMBARGO_SHOT_DISABLED=true.
 */
const MIN = 60000;
/** Minutes after embargo (negative = before). Kept in sync with press-night-clock.js KINDS (pinned by the test). */
const SHOT_SLOTS = { es1: -1, es2: 12 };
const STALE_MIN = 10; // a slot that fires later than this after its time is skipped: the next regular poll is as good
const POLLER_WORKFLOW = 'opening-night-poller.yml';

const isShotKind = (kind) => Object.prototype.hasOwnProperty.call(SHOT_SLOTS, kind);
const slotAtMs = (embargoMs, kind) => (isShotKind(kind) ? embargoMs + SHOT_SLOTS[kind] * MIN : NaN);

/** The poller's run-name is "Opening Night Poller — <show>" (opening-night-poller.yml run-name). */
const isPollerRunFor = (run, showId) => {
  const t = String((run && run.displayTitle) || '').trim();
  return t.startsWith('Opening Night Poller') && t.endsWith(` ${showId}`);
};

/**
 * @param {{kind:string, showId:string, embargoMs:number, nowMs:number, runs?:object[], disabled?:boolean}} a
 *   runs: recent poller runs [{displayTitle, createdAt}] from `gh run list`; null/undefined = unreadable.
 * @returns {{action:'dispatch'|'skip', reason:string}}
 */
function decideEmbargoShot({ kind, showId, embargoMs, nowMs, runs, disabled = false }) {
  if (disabled) return { action: 'skip', reason: 'kill switch EMBARGO_SHOT_DISABLED' };
  if (!isShotKind(kind)) return { action: 'skip', reason: `unknown kind ${kind}` };
  if (!Number.isFinite(embargoMs) || !Number.isFinite(nowMs)) return { action: 'skip', reason: 'bad times' };
  const at = slotAtMs(embargoMs, kind);
  if (nowMs > at + STALE_MIN * MIN) return { action: 'skip', reason: `slot ${kind} is ${Math.round((nowMs - at) / MIN)} min stale` };
  // Another run for this show created since 5 min before the slot is a shot already sent (the clock may re-chain).
  // The orchestrator's own pollers share the title, so a regular poller started in that window also counts: it is
  // inside the same inline-poll window and would see the drop.
  const since = at - 5 * MIN;
  const dup = (runs || []).some((r) => isPollerRunFor(r, showId) && Date.parse(r.createdAt) >= since);
  if (dup) return { action: 'skip', reason: 'a poller run for the show started inside the slot window' };
  return { action: 'dispatch', reason: runs == null ? 'run list unreadable, dispatching' : 'due' };
}

function dispatchArgs(showId) {
  return ['workflow', 'run', POLLER_WORKFLOW, '-f', `show_id=${showId}`, '-f', 'fast_path=true', '-f', 'embargo_shot=true'];
}

module.exports = { SHOT_SLOTS, STALE_MIN, POLLER_WORKFLOW, isShotKind, slotAtMs, isPollerRunFor, decideEmbargoShot, dispatchArgs };
