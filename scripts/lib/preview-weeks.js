'use strict';

// Which preview weeks the recoupment model must estimate (BRO-5002, BRO-4989).
//
// Broadway weekly grosses start at the first preview, so a show whose weekly
// history begins before opening already has real rows for its previews. The
// live Tier 1 schedule (recoupment-model.js buildWeeklySchedule) still put
// `previewWeeks` estimated preview weeks in front of those rows, counting the
// previews twice. This decides how many are already covered.
//
// Weekly keys are week-ending dates (Sundays). A week ending before opening
// night is all previews; the week containing opening counts as a regular week,
// the same line the live schedule draws. Rows dated before the first preview
// belong to an earlier production (cabaret-2024 has a 2015 row) and are never
// counted; the week-ending date of the first preview week is on or after it.

const day = (d) => String(d || '').slice(0, 10);

/**
 * @param {string[]} weekDates - week-ending dates (YYYY-MM-DD) with gross rows, any order
 * @param {string|null} openingDate - YYYY-MM-DD
 * @param {number} previewWeeks - preview weeks the model assumes (already capped at 8)
 * @param {string|null} [previewsStartDate] - YYYY-MM-DD; rows before it are not this run's previews
 * @returns {{ covered: number, toEstimate: number, previewRowDates: Set<string> }}
 *   covered: preview weeks that have a real row; toEstimate: previewWeeks - covered;
 *   previewRowDates: the covered rows (the pre-opening rows nearest opening).
 */
function previewWeeksFromWeekly(weekDates, openingDate, previewWeeks, previewsStartDate) {
  const n = Math.max(0, Math.floor(previewWeeks || 0));
  const opening = day(openingDate);
  if (!n || !/^\d{4}-\d{2}-\d{2}$/.test(opening)) {
    return { covered: 0, toEstimate: n, previewRowDates: new Set() };
  }
  const first = day(previewsStartDate);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(first) ? first : '';
  const before = (weekDates || []).map(day).filter((d) => d < opening && d >= from).sort();
  const rows = before.slice(-n);
  return { covered: rows.length, toEstimate: n - rows.length, previewRowDates: new Set(rows) };
}

const DAY_MS = 86_400_000;
function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
}
const sunday = time => time + ((7 - new Date(time).getUTCDay()) % 7) * DAY_MS;
// Add integer cents so an exact $1 difference works in both directions.
// Reject sub-cent data instead of rounding each row toward a match.
function grossCents(dollars) {
  if (!Number.isFinite(dollars) || dollars <= 0) return NaN;
  const cents = Math.round(dollars * 100);
  return Number.isSafeInteger(cents) && cents / 100 === dollars ? cents : NaN;
}

// BRO-9964. A closed production's entire calendar and separate lifetime
// figure must reconcile before we can remove a synthetic week. The lookup
// already selects this production. Never use a sum of the same weekly rows
// as corroboration. Rows are USD and may include cents. Allow at most one
// dollar across the entire run. A larger difference leaves the run alone.
function completeGrossCalendar(show, allTime, weekly, now = Date.now()) {
  if (show?.category !== 'broadway' || show.status !== 'closed'
      || !weekly || typeof weekly !== 'object' || Array.isArray(weekly)
      || allTime?.fromWeekly) return false;
  const lifetime = grossCents(allTime?.gross);
  if (!Number.isFinite(lifetime)) return false;
  const start = parseDay(show.previewsStartDate);
  const opening = parseDay(show.openingDate);
  const end = parseDay(show.closingDate);
  if (!(start < opening && opening <= end)) return false;
  const first = sunday(start);
  const last = sunday(end);
  const dates = Object.keys(weekly).sort();
  // Beyond 520 rows a complete calendar would exceed MAX_SIMULATION_WEEKS.
  if (!(last + DAY_MS <= now) || !dates.length || dates.length > 520
      || first + (dates.length - 1) * 7 * DAY_MS !== last) return false;
  let sum = 0;
  for (const [i, date] of dates.entries()) {
    const cents = grossCents(weekly[date]?.gross);
    if (parseDay(date) !== first + i * 7 * DAY_MS || !Number.isFinite(cents)) return false;
    sum += cents;
  }
  return Number.isSafeInteger(sum) && Math.abs(sum - lifetime) <= 100;
}

module.exports = { previewWeeksFromWeekly, completeGrossCalendar };
