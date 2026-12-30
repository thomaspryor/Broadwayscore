'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DEFAULT_DISPATCH_DISK_FLOOR_GB, parseDispatchFloorGB } = require('./dispatch-disk-floor.js');

// BRO-9649: the admission numbers, in one place. mac-storage-budget.py admits a
// job when free >= size + floor + sum of live leases, where floor is its own or a
// running job's (counted up to HELD_FLOOR_GIB), whichever is higher. Every caller
// that needs to predict that bar (the low-disk card, the hourly keeper's floor)
// uses these functions instead of its own fixed 23 or 30. Drift guards in
// mac-storage-budget.test.mjs compare them with the Python budget, bsc-runner.js,
// gc-merged-worktrees.sh and (when checked out) the app repo.
const APP_BUILD_GIB = 18; // app repo scripts/mac-runner-storage.py BUILD_BUDGET
const APP_FLOOR_GIB = 5; // app repo scripts/mac-runner-storage.py RESERVE
const WORKER_FLOOR_GIB = DEFAULT_DISPATCH_DISK_FLOOR_GB; // bsc-runner.js dispatchFloorGB default
// The floor workers actually lease with: bsc-runner.js honours BSC_DISPATCH_DISK_FLOOR_GB.
const workerFloorGiB = (env = process.env) => parseDispatchFloorGB(env.BSC_DISPATCH_DISK_FLOOR_GB, () => {});
const WORKER_LEASE_GIB = Object.freeze({ slim: 3, full: 4 }); // bsc-runner.js acquireStorage sizeGiB
const HELD_FLOOR_GIB = 8; // mac-storage-budget.py HELD_FLOOR: the most a running job's floor asks of a new one
// The hourly keeper (gc-merged-worktrees.sh WORKTREE_GC_HEADROOM_FLOOR_GB) clears
// space until free reaches this: the app build, two full web leases plus one more
// of slack, and the web jobs' whole start floor. It uses that floor uncapped, so
// the admission cap above never makes cleaning less eager. Slack: measured free
// already counts bytes a running job has written while its lease still reserves
// them, so the keeper has to act before the bar, not on it. Capacity target, not
// a guarantee: two workers plus a 5 GiB acceptance-check lease need 46. Today
// mac-job-limit.js runs one web job at a time, so the real bar is lower.
const KEEPER_WORKERS = 2;
const keeperFloorGiB = (workers = KEEPER_WORKERS) =>
  APP_BUILD_GIB + (workers + 1) * WORKER_LEASE_GIB.full + Math.max(APP_FLOOR_GIB, workerFloorGiB());

/** Pure mirror of mac-storage-budget.py budget(): GiB a new job needs free.
 *  leases = live reservations on the same disk, [{ sizeGiB, floorGiB }]. */
function neededGiB({ sizeGiB, floorGiB, leases = [] }) {
  const floor = Math.max(floorGiB, ...leases.map((l) => Math.min(l.floorGiB, HELD_FLOOR_GIB)));
  const reserved = leases.reduce((sum, l) => sum + l.sizeGiB, 0);
  return sizeGiB + floor + reserved;
}

const workerLeases = (workers, mode = 'full') =>
  Array.from({ length: workers }, () => ({ sizeGiB: WORKER_LEASE_GIB[mode], floorGiB: workerFloorGiB() }));

/** GiB free an app simulator test needs while `workers` web jobs hold leases. */
function appTestNeedGiB(workers = KEEPER_WORKERS, mode = 'full') {
  return neededGiB({ sizeGiB: APP_BUILD_GIB, floorGiB: APP_FLOOR_GIB, leases: workerLeases(workers, mode) });
}

/** GiB free a new web worker needs beside `workers` running ones (and the app test, if running). */
function workerNeedGiB({ workers = 0, appTest = false, mode = 'full' } = {}) {
  const leases = workerLeases(workers, mode);
  if (appTest) leases.push({ sizeGiB: APP_BUILD_GIB, floorGiB: APP_FLOOR_GIB });
  return neededGiB({ sizeGiB: WORKER_LEASE_GIB[mode], floorGiB: workerFloorGiB(), leases });
}

/** The free-space line under which "Disk ready for a build" can be skipped:
 *  the larger of the app-test bar and the next-worker bar. */
function readyThresholdGiB({ workers = KEEPER_WORKERS, mode = 'full' } = {}) {
  return Math.max(appTestNeedGiB(workers, mode), workerNeedGiB({ workers, mode }));
}

// Only enrolled Macs share an on-disk budget. A Linux CI runner or an
// unenrolled developer machine keeps its existing job-admission behavior.
const cli = path.join(os.homedir(), '.bsc-mac-runner-storage', 'disk-budget.py');

function acquireStorage({ directory, sizeGiB, floorGiB }) {
  if (process.platform !== 'darwin') return () => {};
  try { fs.accessSync(cli, fs.constants.R_OK); } catch (error) {
    if (error.code === 'ENOENT') return () => {};
    throw error;
  }
  let token;
  try {
    token = execFileSync('/usr/bin/python3', [cli, 'acquire', '--path', directory,
      '--size-gib', String(sizeGiB), '--floor-gib', String(floorGiB), '--pid', String(process.pid)],
    { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (!/^[0-9a-f]{32}$/.test(token)) throw new Error('Storage reservation did not return a token');
  } catch (error) {
    const message = String(error.stderr || '').trim() || error.message;
    throw Object.assign(new Error(message), { code: 'BSC_DISK_PRESSURE' });
  }
  return () => {
    try {
      execFileSync('/usr/bin/python3', [cli, 'release', '--token', token],
        { timeout: 8000, killSignal: 'SIGKILL', stdio: 'ignore' });
    } catch (error) {
      console.warn('[storage-budget] Could not release a job reservation:', error.message);
    }
  };
}

module.exports = {
  acquireStorage, neededGiB, appTestNeedGiB, workerNeedGiB, readyThresholdGiB, keeperFloorGiB,
  workerFloorGiB, APP_BUILD_GIB, APP_FLOOR_GIB, WORKER_FLOOR_GIB, WORKER_LEASE_GIB, HELD_FLOOR_GIB, KEEPER_WORKERS,
};
