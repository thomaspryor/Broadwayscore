// Day and month headings for the upcoming lists (BRO-9579), extracted like
// browse-sections.js so tests/unit can require the real rule.
//
// An upcoming page sorted by opening date reads as one long list. A reader
// scanning for "what opens this week" has to read every card's date. The list
// gets a small heading per opening day for the next two weeks ("Tomorrow ·
// Saturday, Dec 19"), then one per month. The card then stops repeating a date
// its heading already says (see `near`).
//
// Dates are calendar days (YYYY-MM-DD), compared as days, never as instants:
// "today" is the reader's day in the market's time zone, worked out in the
// browser, because the static page can be a day older than the visit.
//
// CommonJS on purpose (tsconfig `allowJs`), same as browse-sections.js.

const NEAR_DAYS = 14;
const DAY_MS = 86400000;
const NO_DATE = Object.freeze({ key: 'tba', label: 'Opening date to be announced', near: false });

/** Calendar day (YYYY-MM-DD) of `date` in `timeZone`. */
function calendarDay(date, timeZone) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function utcNoon(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day || '');
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], 12);
  // Reject 2027-02-31 and the like instead of rolling into March.
  return new Date(t).getUTCDate() === +m[3] ? t : null;
}

function fmt(t, options) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options }).format(new Date(t));
}

/**
 * Heading for one show on an upcoming list.
 * @param {string|undefined|null} openingDate YYYY-MM-DD (a time part is ignored)
 * @param {string} today YYYY-MM-DD, the reader's day
 * @returns {{ key: string, label: string, near: boolean }} key groups rows;
 *   near = the heading names the exact day, so the card need not repeat it.
 */
function upcomingHeading(openingDate, today) {
  const open = utcNoon(openingDate);
  const now = utcNoon(today);
  if (open === null || now === null) return NO_DATE;
  const days = Math.round((open - now) / DAY_MS);
  if (days <= NEAR_DAYS) {
    // A past date still on the list is a late status flip: show the plain day.
    const lead = days === 0 ? 'Today · ' : days === 1 ? 'Tomorrow · ' : '';
    const year = days < -300 ? { year: 'numeric' } : {};
    return {
      key: openingDate.slice(0, 10),
      label: lead + fmt(open, { weekday: 'long', month: 'short', day: 'numeric', ...year }),
      near: true,
    };
  }
  const monthKey = openingDate.slice(0, 7);
  // The month the day headings run into gets "Later in January", so a month
  // heading never sits under day headings of the same month looking like a repeat.
  const lastNear = new Date(now + NEAR_DAYS * DAY_MS).toISOString().slice(0, 7);
  return {
    key: monthKey,
    label: monthKey === lastNear ? `Later in ${fmt(open, { month: 'long' })}` : fmt(open, { month: 'long', year: 'numeric' }),
    near: false,
  };
}

/**
 * Whether headings may be drawn: every key must be one contiguous run in the
 * order on screen (true for any opening-date sort, false for A-Z or score).
 */
function headingKeysContiguous(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return false;
  const seen = new Set();
  let prev;
  for (const key of keys) {
    if (key === prev) continue;
    if (seen.has(key)) return false;
    seen.add(key);
    prev = key;
  }
  return true;
}

module.exports = { upcomingHeading, headingKeysContiguous, calendarDay, NEAR_DAYS };
