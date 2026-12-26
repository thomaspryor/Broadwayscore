'use strict';

/**
 * land-main-red.js — which land.yml lanes are main-red fix lanes.
 *
 * A main-red lane (branch `land/**main-red**`, e.g. land/main-red-bro-5079) is
 * queued first in the landing mutex (scripts/lib/land-mutex.js ticketName) and
 * is re-run first by the stranded-run sweep (land-queue-backoff.decideSweep).
 *
 * History: BRO-5096 added an `admit` job that held ordinary lanes in a
 * sleep-poll while a main-red lane was ahead, to protect the single pending
 * seat of the old global `landing` group. BRO-5112 made that group per-branch
 * and put the priority in the mutex, so the seat is gone; BRO-5194 removed
 * the job because its ~6 sleeping runners starved test.yml on main.
 * Priority is by ticket order only: a lane still in Checks holds no ticket, so
 * a main-red fix waits at most for the one landing already holding the lock.
 */

const isMainRedBranch = (branch) => /^land\/.*main-red/i.test(branch || '');

// BRO-9336: the priority lane (queued first, re-run first by the sweep, never parked) is main-red
// plus three explicit, anchored prefixes for work that cannot wait behind a code queue: opening-night
// data fixes (land/opening-night-fix-*), plan-only data/pending-fixes lands (land/plan-only-*,
// land/pending-fix-*). Anchored on purpose: a substring match would catch incidental names
// (land/opening-night-guards-2026-09-29 is an ordinary code branch). land-train.js keeps its own
// rules: a priority ticket (p=0) still means no train while it waits, as for main-red.
const PRIORITY_LANE_RE = /^land\/(opening-night-fix|plan-only|pending-fix)-/i;
const isPriorityLaneBranch = (branch) => isMainRedBranch(branch) || PRIORITY_LANE_RE.test(branch || '');

module.exports = { isMainRedBranch, isPriorityLaneBranch, PRIORITY_LANE_RE };
