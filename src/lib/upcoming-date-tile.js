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
 * @param {{ openingDate?: string|null, previewsStartDate?: string|null }} show
 * @returns {{ label: string, month: string|null, day: string|null, weekday: string|null, iso: string|null, spoken: string }}
 *   label names the date ("Opens", or "Previews" when only a first preview is
 *   known); month/day/weekday are null when no date is announced (the tile reads TBA).
 */
function dateTileParts(show) {
  const opening = utcNoon(show && show.openingDate);
  const previews = opening === null ? utcNoon(show && show.previewsStartDate) : null;
  const t = opening !== null ? opening : previews;
  const label = opening !== null ? 'Opens' : previews !== null ? 'Previews' : 'Opens';
  if (t === null) return { label, month: null, day: null, weekday: null, iso: null, spoken: 'Opening date to be announced' };
  const iso = new Date(t).toISOString().slice(0, 10);
  return {
    label,
    month: fmt(t, { month: 'short' }),
    day: fmt(t, { day: 'numeric' }),
    weekday: fmt(t, { weekday: 'short' }),
    iso,
    spoken: `${label} ${fmt(t, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}`,
  };
}

module.exports = { dateTileParts, showsDateTile, isUpcomingListSlug, UPCOMING_STATUSES };
