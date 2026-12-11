/**
 * Calendar-year Top 10 selection (BRO-9170). Pure: no fs, no data loading.
 *
 * Eligibility (stated on /top-10-of-2026, shared with the best-of-2026 tally
 * so both pages agree): a Broadway production whose opening date falls in the
 * calendar year, and whose Critic Score the site displays (the review minimum
 * from scripts/lib/min-reviews.js, applied by the caller via `displaysScore`).
 * Ranked by the unrounded canonical Critic Score, ties broken by review count
 * then title so the order is stable.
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

function selectYearTopTen(shows, year, displaysScore, limit = 10) {
  return shows
    .filter(s => isEligibleForYearTopTen(s, year, displaysScore))
    .sort((a, b) => b.score - a.score || (b.reviewCount || 0) - (a.reviewCount || 0) || String(a.title).localeCompare(String(b.title)))
    .slice(0, limit)
    .map((s, i) => ({ ...s, rank: i + 1 }));
}

module.exports = { openedInYear, isEligibleForYearTopTen, selectYearTopTen };
