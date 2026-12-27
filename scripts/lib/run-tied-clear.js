/**
 * Marks a review whose "another production" flag was lifted because its text or address ties it to this run
 * (import-date-piles.js). Dependency-free so review-guards.js can read it. BRO-10036.
 */
const IMPORT_CLEAR = 'import, update or defaulted date';
const STRANDED_CLEAR = 'stranded copy';

/** True when this copy has earned its place: guesses from publication years must not hide it again. */
function isTiedToRun(review) {
  const clear = String((review && review.wrongProductionAutoCleared) || '');
  return clear.startsWith(`${IMPORT_CLEAR}: `) || clear.startsWith(`${STRANDED_CLEAR}: `);
}

module.exports = { IMPORT_CLEAR, STRANDED_CLEAR, isTiedToRun };
