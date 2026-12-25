#!/usr/bin/env node
'use strict';
/**
 * check-mac-disk-free.js (BRO-9627): exit 0 when this machine has at least
 * --min-gb free (default readyThresholdGiB(), 41), 1 when it has less. Read-only and spawn-free, so
 * it can be the VERIFY line of the low-disk card (scripts/lib/low-disk-card.js).
 * Anywhere but a Mac it exits 3, which the nightly acceptance re-check reads as
 * "cannot verify here" (acceptance-check-core.js), not as a failed card.
 * Inside an acceptance checkout (Done gate, nightly recheck) the checkout's own
 * measured footprint, BSC_CHECKOUT_FOOTPRINT_GIB, is added back, capped at
 * MAX_CHECKOUT_CREDIT_GIB (BRO-9646): the card asks about the Mac, not about
 * the Mac minus the gate's temporary copy of the repo. Honored only when this
 * script itself sits in such a checkout (its parent holds the owner file), so a
 * stray exported variable cannot inflate a hand-run check.
 * --app-tests (BRO-9649) asks GitHub instead, from any machine: 0 when the newest
 * app heartbeat accepted simulator builds, 1 when it refused, 3 when unreadable or
 * too old to speak for now. Where GitHub is out of reach (the Done gate withholds
 * the login and refuses gh) it reads the hourly GC's record instead (BRO-9661).
 */
const fs = require('fs');
const path = require('path');

function freeGb(p) {
  const s = fs.statfsSync(p);
  return (s.bavail * s.bsize) / 1024 ** 3;
}

// makeFreshCheckout reserves 5 GiB for a checkout; anything past 6 is not a checkout.
const MAX_CHECKOUT_CREDIT_GIB = 6;
// acceptance-checkout-owner.js OWNER_FILE (not required here: that module pulls in the gc stack).
const ACCEPTANCE_OWNER_FILE = '.acceptance-owner.json';
function inAcceptanceCheckout(root = path.resolve(__dirname, '..')) {
  return fs.existsSync(path.join(root, '..', ACCEPTANCE_OWNER_FILE));
}
function checkoutCreditGb(env = process.env, inCheckout = inAcceptanceCheckout()) {
  if (!inCheckout) return 0;
  const v = Number(env.BSC_CHECKOUT_FOOTPRINT_GIB);
  return Number.isFinite(v) && v > 0 ? Math.min(v, MAX_CHECKOUT_CREDIT_GIB) : 0;
}

// A read-only acceptance check runs under node --permission, where even trying gh voids the result.
const sandboxed = () => Boolean(process.permission);

function checkAppTests({ repo = path.resolve(__dirname, '..'), nowMs = Date.now(), live, heartbeat = require('./lib/app-heartbeat.js') } = {}) {
  const { READY_STEP, FRESH_MS, readHeartbeats, usableBeat, readRecordedHeartbeat } = heartbeat;
  const readLive = live || (sandboxed() ? null : readHeartbeats);
  let beat = null;
  let source = '';
  if (readLive) try { [beat] = readLive(); } catch { /* the record may still answer */ }
  if (!usableBeat(beat, nowMs, FRESH_MS)) {
    // GitHub answered with an old or unreadable beat: that is the truth, an older record is not.
    if (beat) { console.error(`newest app heartbeat unusable (${beat.at}, ready: ${beat.ready})`); return 3; }
    beat = readRecordedHeartbeat(repo, nowMs);
    source = ' (recorded by the hourly cleanup)';
  }
  if (!beat) { console.error('newest app heartbeat unreadable, and no recent record of one on this machine'); return 3; }
  console.log(`heartbeat ${beat.at}${source}: "${READY_STEP}" ${beat.ready ? 'ran' : 'was skipped'}`);
  return beat.ready ? 0 : 1;
}

function main(argv, platform = process.platform, { env = process.env, measure = freeGb, inCheckout } = {}) {
  if (argv.includes('--app-tests')) return checkAppTests();
  const arg = argv.find((a) => a.startsWith('--min-gb='));
  const min = arg ? Number(arg.slice('--min-gb='.length)) : require('./lib/mac-storage-budget.js').readyThresholdGiB();
  if (!Number.isFinite(min) || min <= 0) { console.error('usage: check-mac-disk-free.js [--min-gb=N]'); return 2; }
  if (platform !== 'darwin') { console.error('not a Mac: this check only means something on the Mac Studio'); return 3; }
  const measured = measure(path.resolve(__dirname, '..'));
  const credit = checkoutCreditGb(env, inCheckout === undefined ? inAcceptanceCheckout() : inCheckout);
  const free = measured + credit;
  console.log(credit > 0
    ? `${free.toFixed(1)} GiB free (${measured.toFixed(1)} + ${credit.toFixed(1)} held by this check's own checkout), ${min} needed`
    : `${free.toFixed(1)} GiB free, ${min} needed`);
  return free >= min ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { freeGb, main, checkAppTests, checkoutCreditGb, inAcceptanceCheckout, ACCEPTANCE_OWNER_FILE, MAX_CHECKOUT_CREDIT_GIB };
