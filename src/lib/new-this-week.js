// "New This Week" page rules (BRO-9645), kept as pure functions so
// tests/unit/new-this-week.test.mjs requires the real thing (CLAUDE.md rule 15).
//
// WINDOW (decided and documented here, shown on the page footer):
//   "this week" = the 7 calendar days ending today, in New York time, so a day
//   is `today` and the six days before it. A date counts when
//   `today - 7 <= date <= today`. The "Closing soon" section looks forward
//   instead: today through today + 14 days.
// Everything is computed at build time from the build date; the static page is
// rebuilt every few hours by the deploy cron, so the window is at most a few
// hours stale. Dates are calendar days (YYYY-MM-DD), never instants.
//
// CommonJS on purpose (tsconfig `allowJs`), same as upcoming-day-headings.js.

const DAY_MS = 86400000;
const WINDOW_DAYS = 7;
const CLOSING_DAYS = 14;
const SECTION_CAP = 5;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

/** `day` (YYYY-MM-DD) moved by `days` calendar days. */
function shiftDay(day, days) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Middle review day (lower middle for an even count), or null with no dates. */
function medianDay(days) {
  const sorted = (days || []).filter(d => typeof d === 'string' && ISO_DAY.test(d)).map(d => d.slice(0, 10)).sort();
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
}

/** Group review rows ({ showId, publishDate }) into Map<showId, YYYY-MM-DD[]>. */
function reviewDaysByShow(reviews) {
  const byShow = new Map();
  for (const r of reviews || []) {
    if (!r || !r.showId || !r.publishDate || !ISO_DAY.test(r.publishDate)) continue;
    const list = byShow.get(r.showId) || [];
    list.push(r.publishDate.slice(0, 10));
    byShow.set(r.showId, list);
  }
  return byShow;
}

/**
 * Pick the rows of each section.
 *
 * @param {Array<{id:string,status:string,openingDate?:string,closingDate?:string|null,
 *   discoveredAt?:string|null,scored:boolean,reviewCount?:number}>} shows
 *   Already limited to the market and to what the site lists; `scored` is
 *   whether the card shows a critic score (displaysCriticScore).
 * @param {Map<string,string[]>} reviewDays review publish days per show
 * @param {string} today YYYY-MM-DD in the market's time zone
 * @returns {{newReviews:string[],opened:string[],added:string[],closing:string[],weekStart:string,closingEnd:string}}
 */
function selectNewThisWeek(shows, reviewDays, today, cap = SECTION_CAP) {
  const weekStart = shiftDay(today, -WINDOW_DAYS);
  const closingEnd = shiftDay(today, CLOSING_DAYS);
  const count = s => s.reviewCount || 0;
  // Scored shows first, then the most reviewed; id last so ties never reorder between builds.
  const byWeight = (a, b) => Number(b.scored) - Number(a.scored) || count(b) - count(a) || a.id.localeCompare(b.id);

  // 1. New reviews in: a show with a displayed score whose reviews mostly (median
  //    review day) landed in the window, i.e. its score is new this week.
  const newReviews = shows
    .filter(s => {
      if (!s.scored) return false;
      const median = medianDay(reviewDays.get(s.id));
      return median !== null && median >= weekStart && median <= today;
    })
    .sort((a, b) => count(b) - count(a) || a.id.localeCompare(b.id))
    .slice(0, cap);
  const taken = new Set(newReviews.map(s => s.id));

  // 2. Opened: opening night inside the window, not repeated from section 1.
  const opened = shows
    .filter(s => s.status === 'open' && !taken.has(s.id) && !!s.openingDate && s.openingDate >= weekStart && s.openingDate <= today)
    .sort(byWeight)
    .slice(0, cap)
    .sort((a, b) => (b.openingDate || '').localeCompare(a.openingDate || '') || a.id.localeCompare(b.id));

  // 3. New on the site: first listed in the window (discoveredAt), still not closed.
  const added = shows
    .filter(s => !!s.discoveredAt && ISO_DAY.test(s.discoveredAt) && s.discoveredAt.slice(0, 10) >= weekStart && s.discoveredAt.slice(0, 10) <= today && s.status !== 'closed')
    .sort((a, b) => (a.openingDate || '9999').localeCompare(b.openingDate || '9999') || a.id.localeCompare(b.id))
    .slice(0, cap);

  // 4. Closing soon: running or previewing, closing today through +14 days; the
  //    best-known ones, then soonest first.
  const closing = shows
    .filter(s => (s.status === 'open' || s.status === 'previews') && !!s.closingDate && s.closingDate >= today && s.closingDate <= closingEnd)
    .sort(byWeight)
    .slice(0, cap)
    .sort((a, b) => a.closingDate.localeCompare(b.closingDate) || a.id.localeCompare(b.id));

  return {
    newReviews: newReviews.map(s => s.id),
    opened: opened.map(s => s.id),
    added: added.map(s => s.id),
    closing: closing.map(s => s.id),
    weekStart,
    closingEnd,
  };
}

module.exports = { selectNewThisWeek, shiftDay, medianDay, reviewDaysByShow, WINDOW_DAYS, CLOSING_DAYS, SECTION_CAP };
