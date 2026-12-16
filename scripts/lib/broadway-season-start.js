/**
 * The one Broadway season rule (owner decision 2026-12-15, BRO-9451).
 *
 * The site follows the Broadway League season: week 1 is the week ending the
 * Sunday after Memorial Day (the last Monday in May), so season Y-(Y+1) starts
 * on Memorial Day of year Y and runs to the day before Memorial Day of Y+1.
 * A show belongs to the season its opening night falls in.
 *
 * Example: Call Me Izzy opened 2025-06-12, after Memorial Day (2025-05-26),
 * so it is a 2025-2026 show (it was 2024-2025 under the old July 1 rule).
 *
 * Every season calculation on the site (src/ and scripts/) goes through this
 * file. Dates are read from their "YYYY-MM-DD" text, never through local-time
 * Date getters (a UTC-midnight Date reads as the previous day west of UTC).
 */

/** "YYYY-MM-DD" of Memorial Day (last Monday in May) for a year. */
function memorialDayIso(year) {
  const may31 = new Date(Date.UTC(year, 4, 31));
  const back = (may31.getUTCDay() + 6) % 7; // days since Monday
  return `${year}-05-${String(31 - back).padStart(2, '0')}`;
}

/** First day of the season that starts in `startYear` ("YYYY-MM-DD"). */
function seasonStartIso(startYear) {
  return memorialDayIso(startYear);
}

/** Last day of the season that starts in `startYear` ("YYYY-MM-DD"). */
function seasonEndIso(startYear) {
  const next = new Date(`${memorialDayIso(startYear + 1)}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() - 1);
  return next.toISOString().slice(0, 10);
}

/** A date input as "YYYY-MM-DD", or null. Strings keep their own date part; Date objects use local time. */
function toIsoDate(input) {
  if (input == null || input === '') return null;
  if (typeof input === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(input);
    if (m) {
      const mo = Number(m[2]);
      const d = Number(m[3]);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
  }
  const date = input instanceof Date ? input : new Date(input);
  if (isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Start year of the season a date falls in, or null for an unreadable date. */
function seasonStartYearOf(input) {
  const iso = toIsoDate(input);
  if (!iso) return null;
  const y = Number(iso.slice(0, 4));
  return iso >= memorialDayIso(y) ? y : y - 1;
}

/** Season label "YYYY-YYYY" for a date, or null. */
function seasonOf(input) {
  const y = seasonStartYearOf(input);
  return y == null ? null : `${y}-${y + 1}`;
}

/** First day of the season running on `asOf` (default today, local date). */
function currentSeasonStartIso(asOf = new Date()) {
  return seasonStartIso(seasonStartYearOf(asOf));
}

module.exports = { currentSeasonStartIso, memorialDayIso, seasonStartIso, seasonEndIso, toIsoDate, seasonStartYearOf, seasonOf };
