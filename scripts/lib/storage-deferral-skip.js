'use strict';

/**
 * storage-deferral-skip.js — test helper (BRO-8815).
 *
 * On an enrolled Mac, every real fixture checkout (makeFreshCheckout) first
 * reserves space in the machine-wide disk budget (mac-storage-budget.js). When
 * the Mac is short on space the budget refuses with "Storage deferred: ..."
 * (code BSC_DISK_PRESSURE). That is the budget working, not a code fault, and
 * on 2026-12-05 it turned 10 lib tests red on a clean origin/main, which made
 * the post-merge test floor unbaselinable and a land skipped the floor.
 *
 * Tests that build real checkouts call skipForStorageDeferral(t, x) on the
 * thrown error, the spawnSync result, or the makeVerifyCmdEvidence result. It
 * skips (with the budget's own message) only when the budget did not grant the
 * reservation: a "Storage deferred" refusal, or any BSC_DISK_PRESSURE error
 * (mac-storage-budget.js also wraps a timed-out or crashed budget CLI in that
 * code; still host state, not the code under test). Anything else returns
 * false and the test asserts as before. Linux CI never enrols, so CI
 * coverage is unchanged.
 */

const DEFERRED = /Storage deferred:[^\n]*/;

function storageDeferralDetail(x) {
  if (!x) return null;
  if (typeof x === 'string') return (x.match(DEFERRED) || [null])[0];
  if (x.code === 'BSC_DISK_PRESSURE') return String(x.message || 'BSC_DISK_PRESSURE');
  if (x.verdict === 'verify-cmd-disk-pressure') return String(x.reason || x.verdict);
  if (x.stderr) return (String(x.stderr).match(DEFERRED) || [null])[0];
  return null;
}

function skipForStorageDeferral(t, x) {
  const detail = storageDeferralDetail(x);
  if (!detail) return false;
  t.skip(`environment: this Mac's shared disk budget refused a fixture checkout (${detail})`);
  return true;
}

module.exports = { storageDeferralDetail, skipForStorageDeferral };
