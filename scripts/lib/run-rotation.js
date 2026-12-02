'use strict';
/**
 * Start a capped daily run somewhere new each day (BRO-8698).
 *
 * A script that walks a list until a time budget runs out, then says the
 * rest is "deferred to next run", never reaches the tail if every run starts
 * at the same item: enrich-stubhub-prices.js reached only the first 4-11 of
 * 43 shows each night. Day d starts at item d*step mod n. With at least `step`
 * items done per run, every item is near the front within ceil(n / step) days.
 * The step is lowered to share no factor with n, so the start visits every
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
  let s = Math.min(n, Math.max(1, Math.floor(Number(step)) || 1));
  while (s > 1 && gcd(s, n) !== 1) s--;
  const start = (day * s) % n;
  return { ordered: items.slice(start).concat(items.slice(0, start)), start, step: s };
}

module.exports = { rotateDaily };
