'use strict';
// Days and weeks of the owner's dashboard (BRO-9749). Every day is a New York day; a week is
// Monday to Sunday, the same weeks as the owner's emails.
const { TZ, dayIndex, nyDay } = require('../monday-report-gather');

const EPOCH_MS = Date.parse('2026-01-01T00:00:00Z');
const isoOf = (i) => new Date(EPOCH_MS + i * 864e5).toISOString().slice(0, 10);
const addDays = (iso, n) => isoOf(dayIndex(iso) + n);
/** A stamp with no zone (PostHog, Resend) is UTC. */
const parseTs = (s) => Date.parse(/Z$|[+-]\d\d(:?\d\d)?$/.test(String(s)) ? String(s).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00') : `${String(s).replace(' ', 'T')}Z`);

/** The instant a New York day begins (4 or 5 AM UTC, by the season). */
const nyMidnight = (iso) => ['04', '05'].map((h) => `${iso}T${h}:00:00Z`).find((t) => nyDay(Date.parse(t)) === iso && nyDay(Date.parse(t) - 1) !== iso);

/** The last full week, and how many full days of the current one have passed (0 on a Monday). */
function windowFor(now = new Date()) {
  const today = nyDay(now);
  const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday 0
  return { today, end: addDays(today, -dow - 1), yesterday: addDays(today, -1), soFar: dow };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const day = (iso) => `${MONTHS[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}`;
const dayLong = (iso) => `${LONG[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}`;
const mon = (iso) => MONTHS[+iso.slice(5, 7) - 1];
const monLong = (iso) => LONG[+iso.slice(5, 7) - 1];

/** Weeks whose traffic and sales are odd for a reason everyone knows, or null. */
function holidayIn(end) {
  const start = addDays(end, -6); const y = +end.slice(0, 4);
  const nov1 = new Date(Date.UTC(y, 10, 1)).getUTCDay();
  const thanksgiving = `${y}-11-${String(1 + ((4 - nov1 + 7) % 7) + 21).padStart(2, '0')}`;
  const has = (d) => d >= start && d <= end;
  if (has(thanksgiving)) return 'Thanksgiving week';
  if (has(`${y}-12-25`)) return 'Christmas week';
  if (has(`${y}-01-01`) || has(`${y}-12-31`)) return 'New Year’s week';
  if (has(`${y}-07-04`)) return 'July 4 week';
  return null;
}

module.exports = { TZ, dayIndex, nyDay, isoOf, addDays, parseTs, nyMidnight, windowFor, day, dayLong, mon, monLong, holidayIn };
