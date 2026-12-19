// What the date tile on an upcoming card shows (BRO-9611).
//
// Owner, 2026-12-19: upcoming shows never have a critic score or an audience
// grade, so the score column on an upcoming list was a wall of "TBD". People
// come to that page for the date, so the column carries the date instead: a
// calendar tile with the month and a big day number, the weekday under it.
//
// Dates are calendar days (YYYY-MM-DD) and are never read as instants, so the
// tile says the same day in every time zone. CommonJS on purpose (tsconfig
// `allowJs`), like upcoming-day-headings.js, so the unit test requires the real rule.

const { upcomingHeading } = require('./upcoming-day-headings.js');

const UPCOMING_STATUSES = new Set(['upcoming', 'previews', 'announced']);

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
 * The browse pages that list shows before they open ("upcoming-broadway-shows",
 * "upcoming-west-end-shows", ...). Nothing on them has a score, so they get no
 * score sort and no Critics/Audience switch.
 */
function isUpcomingListSlug(slug) {
  return typeof slug === 'string' && slug.startsWith('upcoming-');
}

/** A show that cannot have a score yet: its card shows a date tile, not a score badge. */
function showsDateTile(show) {
  return !!show && UPCOMING_STATUSES.has(show.status);
}

/**
 * The one date an upcoming list goes by: opening night, or the first
 * performance when no opening night is announced (most Off-Broadway and
 * Off-West End runs never announce one). The tile, the order of the list and
 * its day headings all read this, so they cannot disagree.
 * @returns {{ iso: string|null, kind: 'opening'|'start'|null }}
 */
function listDate(show) {
  for (const [kind, raw] of [['opening', show && show.openingDate], ['start', show && show.previewsStartDate]]) {
    const t = utcNoon(raw);
    if (t !== null) return { iso: new Date(t).toISOString().slice(0, 10), kind };
  }
  return { iso: null, kind: null };
}

/** First performance already happened and no opening night is announced: the show is running. */
function hasStarted(show, today) {
  const d = listDate(show);
  return d.kind === 'start' && typeof today === 'string' && d.iso < today.slice(0, 10);
}

/**
 * @param {{ openingDate?: string|null, previewsStartDate?: string|null }} show
 * @param {string} [today] YYYY-MM-DD, the reader's day; without it nothing reads as past
 * @returns {{ label: string, month: string|null, day: string|null, weekday: string|null, iso: string|null, spoken: string }}
 *   label names the date: "Opens" for opening night, "Starts" for a first
 *   performance, past tense once the day has gone; month/day/weekday are null
 *   when no date is announced (the tile reads TBA).
 */
function dateTileParts(show, today) {
  const { iso, kind } = listDate(show);
  if (iso === null) return { label: 'Opens', month: null, day: null, weekday: null, iso: null, spoken: 'Opening date to be announced' };
  const past = typeof today === 'string' && iso < today.slice(0, 10);
  const label = kind === 'opening' ? (past ? 'Opened' : 'Opens') : (past ? 'Started' : 'Starts');
  const t = utcNoon(iso);
  return {
    label,
    month: fmt(t, { month: 'short' }),
    day: fmt(t, { day: 'numeric' }),
    weekday: fmt(t, { weekday: 'short' }),
    iso,
    spoken: `${label} ${fmt(t, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}`,
  };
}

const STARTED = Object.freeze({ key: 'started', label: 'Now playing', near: false });

/**
 * Day or month heading for one row of an upcoming list, by its list date.
 * Shows already running with no opening night share one "Now playing" heading.
 */
function upcomingListHeading(show, today) {
  if (hasStarted(show, today)) return STARTED;
  return upcomingHeading(listDate(show).iso, today);
}

/**
 * Order of an upcoming list. Soonest ('asc'): shows already running, then by
 * list date, undated last. Latest ('desc'): furthest date first, then the
 * running shows, undated last. Each heading key stays one run in both orders.
 */
function compareUpcoming(a, b, today, direction) {
  const rank = (show) => {
    if (hasStarted(show, today)) return direction === 'desc' ? 1 : 0;
    if (listDate(show).iso === null) return 2;
    return direction === 'desc' ? 0 : 1;
  };
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  const da = listDate(a).iso;
  const db = listDate(b).iso;
  if (da === db || da === null || db === null) return 0;
  return (da < db ? -1 : 1) * (direction === 'desc' ? -1 : 1);
}

module.exports = { dateTileParts, listDate, hasStarted, upcomingListHeading, compareUpcoming, showsDateTile, isUpcomingListSlug, UPCOMING_STATUSES };
