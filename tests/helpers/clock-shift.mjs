/**
 * Clock-shift preload for time-bomb detection.
 *
 * Loaded via `node --import ./tests/helpers/clock-shift.mjs` (see
 * scripts/audit-time-bomb-tests.js). When BSC_CLOCK_SHIFT_DAYS is set to a
 * non-zero number, every subsequent `Date.now()` and argument-less `new Date()`
 * reports a time that many days in the future. Everything else about Date —
 * Date.parse, Date.UTC, explicit `new Date(x)` construction, instance methods —
 * is untouched, so only genuinely *now-relative* logic changes behaviour.
 *
 * WHY THIS EXISTS
 * A test that stamps a hardcoded literal (`clearedAt: '2026-08-04'`) and asserts
 * the code treats it as "fresh" passes on the day it is written and fails
 * silently N days later, where N is whatever rolling window the production code
 * uses. No commit causes the failure, so nothing in review, lint, or the test
 * suite itself can catch it — it detonates on a calendar date.
 *
 * On 2026-08-11 exactly this happened: two review-guards tests hardcoded
 * 2026-08-04 against review-write-guard.js's AUTO_CLEAR_FRESH_DAYS = 7 window.
 * They expired, and because main takes ~300 commits/day (90% of them bot data
 * commits, each triggering test.yml), the same two failures re-reported across
 * 160 consecutive red runs over 8 days.
 *
 * Running the suite under a forward clock shift surfaces this class before it
 * detonates: any test that passes at +0d and fails at +Nd is time-dependent by
 * construction. Fix by making the stamp relative to run time
 * (`daysAgoISO(1)`), not by widening the assertion.
 *
 * FILE TIMES (BRO-9895), opt-in with BSC_CLOCK_SHIFT_FILES=1. Files are stamped by the
 * real system clock, so shifting Date alone makes every file look N days old here, and
 * every mtime a test computes from Date.now() land N days in the future for the bash or
 * git child reading it. 9 of the 10 "time bombs" filed on 2026-12-24 were only that.
 * With it on, a stat reads N days later and a utimes writes N days earlier, so files and
 * clock agree; audit-time-bomb-tests.js uses it to confirm what the plain run found.
 */

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

/**
 * The real system clock, immune to already running inside a process this
 * same preload has shimmed (BRO-1987 — tests/unit/time-bomb-detector.test.mjs
 * spawns further clock-shifted children to test THIS mechanism, and reading
 * plain Date.now() there double-applied whatever shift was already active in
 * the outer process to every date it computed for its own children). Export
 * this instead of re-deriving it locally — any other meta-test that needs to
 * know "what time is it really" while this preload may already be active
 * would otherwise be one Date.now() away from the identical bug.
 */
export function realNowMs() {
  const inheritedShiftDays = Number(process.env.BSC_CLOCK_SHIFT_DAYS || 0);
  return Date.now() - inheritedShiftDays * 86400000;
}

const SHIFT_DAYS = Number(process.env.BSC_CLOCK_SHIFT_DAYS || 0);

if (Number.isFinite(SHIFT_DAYS) && SHIFT_DAYS !== 0) {
  const SHIFT_MS = SHIFT_DAYS * 86400000;
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);

  // Subclassing preserves Date.parse / Date.UTC / prototype methods via normal
  // static+prototype inheritance, so only the two now-relative entry points
  // (argument-less construction and Date.now) are redirected.
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) {
        super(realNow() + SHIFT_MS);
      } else {
        super(...args);
      }
    }

    static now() {
      return realNow() + SHIFT_MS;
    }
  }

  Object.defineProperty(ShiftedDate, 'name', { value: 'Date' });
  globalThis.Date = ShiftedDate;
  if (process.env.BSC_CLOCK_SHIFT_FILES === '1') shiftFileTimes(SHIFT_MS, RealDate);
}

/** Stats read SHIFT_MS later, utimes writes SHIFT_MS earlier, for fs, its callbacks and fs.promises. */
function shiftFileTimes(shiftMs, RealDate) {
  const later = (st) => {
    if (!st || typeof st !== 'object') return st;
    const big = typeof st.mtimeMs === 'bigint';
    for (const k of ['atime', 'mtime', 'ctime', 'birthtime']) {
      const ms = st[`${k}Ms`];
      if (ms === undefined) continue;
      const v = big ? ms + BigInt(shiftMs) : ms + shiftMs;
      Object.defineProperty(st, `${k}Ms`, { value: v, writable: true, enumerable: true, configurable: true });
      Object.defineProperty(st, k, { value: new globalThis.Date(Number(v)), writable: true, enumerable: true, configurable: true });
      if (st[`${k}Ns`] !== undefined) st[`${k}Ns`] += BigInt(shiftMs) * 1000000n;
    }
    return st;
  };
  // Numbers and numeric strings are seconds; anything else is a Date.
  const earlier = (t) => (t instanceof RealDate ? new RealDate(t.getTime() - shiftMs) : Number(t) - shiftMs / 1000);
  for (const api of [fs, fs.promises]) {
    for (const name of ['stat', 'lstat', 'fstat', 'statSync', 'lstatSync', 'fstatSync']) {
      const real = api[name];
      if (typeof real !== 'function') continue;
      if (api === fs.promises) api[name] = async (...a) => later(await real.apply(api, a));
      else if (name.endsWith('Sync')) api[name] = (...a) => later(real.apply(api, a));
      else {
        api[name] = (...a) => {
          const cb = a.pop();
          return real.call(api, ...a, (err, st) => cb(err, later(st)));
        };
      }
    }
    for (const name of ['utimes', 'lutimes', 'futimes', 'utimesSync', 'lutimesSync', 'futimesSync']) {
      const real = api[name];
      if (typeof real === 'function') api[name] = (p, atime, mtime, ...rest) => real.call(api, p, earlier(atime), earlier(mtime), ...rest);
    }
  }
  syncBuiltinESMExports();
}
