/**
 * Calendar-year Top 10 selection (BRO-9170). Pure: no fs, no data loading.
 *
 * Eligibility (stated on /top-10-of-2026, shared with the best-of-2026 tally
 * so both pages agree): a Broadway production whose opening date falls in the
 * calendar year, and whose Critic Score the site displays (the review minimum
 * from scripts/lib/min-reviews.js, applied by the caller via `displaysScore`).
 * Ranked by the rounded Critic Score; ties share a rank.
 */
function openedInYear(openingDate, year) {
  return typeof openingDate === 'string' && openingDate.startsWith(String(year) + '-');
}

function isEligibleForYearTopTen(show, year, displaysScore) {
  if (!show || show.category !== 'broadway') return false;
  if (!openedInYear(show.openingDate, year)) return false;
  if (typeof show.score !== 'number') return false;
  return displaysScore(show) === true;
}

function selectYearTopTen(shows, year, displaysScore, limit = 10, today = new Date().toISOString().slice(0, 10)) {
  // Rank by the rounded score the site displays; ties share a rank (competition
  // ranking: 1, 1, 3). Agrees with getCalendarYearRank in data-collections.ts
  // (BRO-9163). Every show whose rank is within `limit` is kept, so a tie at the
  // cut line keeps all tied shows.
  const pool = shows
    .filter(s => isEligibleForYearTopTen(s, year, displaysScore) && s.openingDate <= today)
    .sort((a, b) => Math.round(b.score) - Math.round(a.score) || b.score - a.score || String(a.title).localeCompare(String(b.title)));
  const ranked = pool.map(s => ({
    ...s,
    rank: 1 + pool.filter(o => Math.round(o.score) > Math.round(s.score)).length,
  }));
  return ranked.filter(s => s.rank <= limit).map(s => ({ ...s, tied: ranked.some(o => o !== s && o.rank === s.rank) }));
}

module.exports = { openedInYear, isEligibleForYearTopTen, selectYearTopTen };
