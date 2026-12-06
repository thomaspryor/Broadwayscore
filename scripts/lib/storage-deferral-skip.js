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
 * skips (with the budget's own message) only on the explicit "Storage
 * deferred:" capacity refusal. Other BSC_DISK_PRESSURE errors (budget CLI
 * crashed or timed out) and anything else return false and the test asserts
 * as before. Linux CI never enrols, so CI
 * coverage is unchanged.
 */

const DEFERRED = /Storage deferred:[^\n]*/;

function storageDeferralDetail(x) {
  if (!x) return null;
  // Only the budget's explicit capacity refusal. A BSC_DISK_PRESSURE error without
  // it (budget CLI crashed, timed out, bad token) stays red: that is a broken budget.
  const text = typeof x === 'string' ? x
    : [x.message, x.stderr, x.verdict === 'verify-cmd-disk-pressure' ? x.reason : ''].filter(Boolean).map(String).join('\n');
  return (text.match(DEFERRED) || [null])[0];
}

function skipForStorageDeferral(t, x) {
  const detail = storageDeferralDetail(x);
  if (!detail) return false;
  t.skip(`environment: this Mac's shared disk budget refused a fixture checkout (${detail})`);
  return true;
}

module.exports = { storageDeferralDetail, skipForStorageDeferral };
