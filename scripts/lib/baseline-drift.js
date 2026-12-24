/**
 * Review-count tolerance for the "Sync: baseline drift" health check (BRO-9844).
 *
 * The baseline only refreshes when validate-data.js runs, so routine dedupes and
 * flagged-review exclusions that remove a handful of reviews tripped a warn
 * every time (BRO-9829: 57901 vs 57904). validate-data.js already tolerates a
 * 10% decline; the health check warns once the drop passes max(10, 0.05%).
 */
const MIN_TOLERANCE = 10;
const TOLERANCE_PCT = 0.0005;

function reviewDropTolerance(baselineTotal) {
  return Math.max(MIN_TOLERANCE, Math.floor((baselineTotal || 0) * TOLERANCE_PCT));
}

/** True when the review count fell further than routine cleanup explains. */
function reviewDropExceedsTolerance(current, baselineTotal) {
  return baselineTotal - current > reviewDropTolerance(baselineTotal);
}

module.exports = { reviewDropTolerance, reviewDropExceedsTolerance, MIN_TOLERANCE, TOLERANCE_PCT };
