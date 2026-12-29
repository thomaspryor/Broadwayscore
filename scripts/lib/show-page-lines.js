/** Show-page sentences that must stay true for old and closed runs (BRO-10189). */

/** Critic coverage starts here; a run on or after it is not "before our coverage". */
const COVERAGE_START = { 'west-end': 2020, 'off-west-end': 2020 };
const coverageStartYear = category => COVERAGE_START[category] || 2005;

/** The "coverage begins in <year>" box is only true for runs that opened before that year. */
function openedBeforeCoverage(show) {
  const year = Number(String(show.openingDate || '').slice(0, 4));
  return year > 0 && year < coverageStartYear(show.category);
}

/** A closed run cannot still transfer, so it does not get the "could transfer" promise. */
function usRegionalLine(show) {
  return show.status === 'closed'
    ? ': staged outside New York, scored from its own critic reviews.'
    : ': tracked as a buzzy, well-reviewed show that could transfer to Broadway.';
}

module.exports = { coverageStartYear, openedBeforeCoverage, usRegionalLine };
