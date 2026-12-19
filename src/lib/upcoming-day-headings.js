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

/**
 * Calendar day (YYYY-MM-DD) of `date` in `timeZone`. Built from the parts, not
 * from a locale's formatted string: a runtime whose en-CA is not ISO-shaped
 * would otherwise turn every row into "date to be announced".
 */
function calendarDay(date, timeZone, formatter = Intl.DateTimeFormat) {
  const parts = {};
  for (const p of new formatter('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date)) {
    parts[p.type] = p.value;
  }
  const day = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

function utcNoon(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day || '');
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], 12);
  // Reject 2027-02-31, 2027-13-01 and the like instead of rolling into another day.
  const d = new Date(t);
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? t : null;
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
  // The rest of the reader's own month reads "Later in December": a bare
  // "December 2026" under December day headings looks like a repeat. Only the
  // current month gets it; "Later in January" in December reads as a riddle.
  return {
    key: monthKey,
    label: monthKey === today.slice(0, 7) ? `Later in ${fmt(open, { month: 'long' })}` : fmt(open, { month: 'long', year: 'numeric' }),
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

/**
 * Whether a row draws its day heading. prevHead: the row above (undefined for
 * the first row). sectionStart: a section heading ("Coming Soon") is drawn
 * above this row.
 *  - Within a section: only when the key changes.
 *  - At a section start: always, so the first rows are not left unlabeled,
 *    except "date to be announced": undated rows sort last, so a section that
 *    starts undated is undated throughout and its own heading says so.
 *    Same for "Now playing" (BRO-9611): running shows sort first, under a
 *    section heading that already says so ("In Previews Now").
 */
function dayHeadingShown(head, prevHead, sectionStart) {
  if (!head) return false;
  if (sectionStart) return head.key !== 'tba' && head.key !== 'started';
  return !prevHead || head.key !== prevHead.key;
}

module.exports = { upcomingHeading, headingKeysContiguous, dayHeadingShown, calendarDay, utcNoon, fmt, DAY_MS, NEAR_DAYS };
