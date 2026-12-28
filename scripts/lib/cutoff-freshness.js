'use strict';
/**
 * Pure decisions for scripts/check-cutoff-freshness.js (BRO-3040).
 *
 * The Tony half used to default a missing `lastVerified` to today, so its
 * staleness was always 0 days and the alarm could never fire. Now every
 * record must carry the field: findMissingLastVerified() names the ones that
 * do not, and the CLI fails on them instead of passing silently.
 */

const FRESHNESS_WINDOW_DAYS = 60;
const STALE_THRESHOLD_DAYS = 60;
// A placeholder end date (cutoffProvisional: true) is looked at sooner and more often: stamping one
// 51 days out silenced the check until after the cutoff had passed (BRO-9923).
const PROVISIONAL_WINDOW_DAYS = 120;
const PROVISIONAL_STALE_DAYS = 30;
// In its last 30 days, and after it, a placeholder alarms on every weekly run until it is confirmed.
const PROVISIONAL_FINAL_STALE_DAYS = 6;
// The check runs on Mondays, so a missing next season is reported the week before it is needed.
const NEXT_SEASON_LEAD_DAYS = 7;

function daysBetween(isoA, isoB) {
  return Math.round((new Date(isoB) - new Date(isoA)) / 86400000);
}

/**
 * Records whose lastVerified is absent, not an ISO YYYY-MM-DD date, or (when
 * `today` is given) in the future: a typo like '2062-10-13' never ages, the
 * same dead alarm as a missing stamp (BRO-3040 retro-review, BRO-5261).
 */
function findMissingLastVerified(records, today) {
  // A real calendar date: '2026-02-30' matches the shape but never ages.
  const valid = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && Number.isFinite(Date.parse(`${s}T00:00:00Z`))
    && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
  return records.filter((r) => !valid(r.lastVerified) || (today && r.lastVerified > today));
}

/**
 * Stale records: `end` is 0..FRESHNESS_WINDOW_DAYS away and lastVerified is
 * more than STALE_THRESHOLD_DAYS old. A cutoffProvisional record uses 120 and 30
 * days, then 6 days from 30 days before its end until it is confirmed. Returns [{ record, daysToEnd, daysStale }].
 */
function findStaleCutoffs(records, today) {
  const stale = [];
  for (const r of records) {
    const daysToEnd = daysBetween(today, r.end);
    if (r.cutoffProvisional ? daysToEnd > PROVISIONAL_WINDOW_DAYS : daysToEnd < 0 || daysToEnd > FRESHNESS_WINDOW_DAYS) continue;
    const daysStale = daysBetween(r.lastVerified || '1970-01-01', today);
    const limit = !r.cutoffProvisional ? STALE_THRESHOLD_DAYS : daysToEnd <= 30 ? PROVISIONAL_FINAL_STALE_DAYS : PROVISIONAL_STALE_DAYS;
    if (daysStale > limit) stale.push({ record: r, daysToEnd, daysStale });
  }
  return stale;
}

/**
 * True when no record's window holds the day a week after `today`: the next season was never added,
 * so new openings would drop out of the "this season" ranking (BRO-9923).
 */
function isUncovered(records, today) {
  const day = new Date(Date.parse(`${today}T00:00:00Z`) + NEXT_SEASON_LEAD_DAYS * 86400000).toISOString().slice(0, 10);
  return !records.some((r) => r.start <= day && day <= r.end);
}

module.exports = { FRESHNESS_WINDOW_DAYS, STALE_THRESHOLD_DAYS, daysBetween, findMissingLastVerified, findStaleCutoffs, isUncovered };
