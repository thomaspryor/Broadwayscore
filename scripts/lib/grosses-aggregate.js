'use strict';

/**
 * grosses-aggregate.js: market-wide sums over grosses-history.json weeks, shared
 * by the Sunday newsletter (WoW/YoY line) and the monthly money email (BRO-9015).
 * Pure: callers pass the loaded `weeks` map ({ "YYYY-MM-DD": { slug: { gross } } }).
 */

const DAY_MS = 864e5;

// Sum of every show's gross in one week, or null when the week is missing or empty.
function weekTotal(weeks, key) {
  const w = weeks && weeks[key];
  if (!w) return null;
  let t = 0;
  for (const s of Object.values(w)) if (s && typeof s.gross === 'number') t += s.gross;
  return t || null;
}

// The history week that compares with `key` `yearsBack` years earlier: the week
// key closest to the same calendar date that many years before, within `maxDays`.
// For one year this is the same pick as "closest to 364 days back" (both land on
// the Sunday 52 weeks earlier). `keys` must be the sorted week keys.
function priorYearWeekKey(keys, key, { yearsBack = 1, maxDays = 10 } = {}) {
  const [y, m, d] = String(key).split('-').map(Number);
  if (!y || !m || !d) return null;
  const targetMs = Date.UTC(y - yearsBack, m - 1, d);
  let best = null; let bestGap = Infinity;
  for (const k of keys) {
    const gap = Math.abs(Date.parse(`${k}T00:00:00Z`) - targetMs);
    if (gap < bestGap) { bestGap = gap; best = k; }
  }
  return best && bestGap <= maxDays * DAY_MS ? best : null;
}

module.exports = { weekTotal, priorYearWeekKey };
