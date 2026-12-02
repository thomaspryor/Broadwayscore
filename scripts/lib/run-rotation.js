'use strict';
/**
 * Start a capped daily run somewhere new each day (BRO-8698).
 *
 * A script that walks a list until a time budget runs out, then says the
 * rest is "deferred to next run", never reaches the tail if every run starts
 * at the same item: enrich-stubhub-prices.js reached only the first 4-11 of
 * 43 shows each night. Day d starts at item d*step mod n. With at least `step`
 * items done per run, every item is near the front within ceil(n / step) days.
 * The step is moved to the nearest value sharing no factor with n, so the start visits every
 * position: even a run that finishes one item reaches all of them within n
 * days. Best effort when n changes between runs (the start jumps).
 *
 * Pure: same date, same order (a dry run matches that day's real run).
 * @param items  list to order (not mutated)
 * @param today  YYYY-MM-DD or ISO string; unparseable = day 0
 * @param step   items the run reliably finishes (the floor, not the average)
 * @returns {{ ordered: any[], start: number, step: number }}
 */
const gcd = (a, b) => (b ? gcd(b, a % b) : a);

function rotateDaily(items, today, step) {
  const n = items.length;
  if (!n) return { ordered: [], start: 0, step: 0 };
  const t = Date.parse(String(today || '').slice(0, 10));
  const day = Number.isFinite(t) ? Math.floor(t / 86400000) : 0;
  const want = Math.min(n, Math.max(1, Math.floor(Number(step)) || 1));
  // Nearest step to `want` that shares no factor with n, trying below first:
  // 36 shows with step 4 gives 5 (3 and 2 share factors with 36), not 1.
  let s = 1;
  for (let k = 0; k < n; k++) {
    const hit = [want - k, want + k].find(c => c >= 2 && c <= n && gcd(c, n) === 1);
    if (hit) { s = hit; break; }
  }
  const start = (day * s) % n;
  return { ordered: items.slice(start).concat(items.slice(0, start)), start, step: s };
}

/**
 * The day's batch for a script with a fixed per-run cap (BRO-8702): rotate
 * first, then take `cap`. A bare `.slice(0, cap)` re-audits the same head every
 * run and never reaches the tail. The step is the cap, since the run finishes
 * `cap` items.
 */
function takeDaily(items, today, cap) {
  return rotateDaily(items, today, cap).ordered.slice(0, cap);
}

module.exports = { rotateDaily, takeDaily };
