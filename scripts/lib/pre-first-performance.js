/**
 * BRO-8668: a production with no performances yet cannot have audience ratings.
 * The title-matched scrapers (seatplan, lbo, ltd, theatr) attach an EARLIER
 * production's ratings to an announced show with the same title (Billy Elliot,
 * Miss Saigon, Cinderella, Christmas Carol Goes Wrong...). One shared predicate
 * so the combine step, the recalculation and the audit agree on "before first
 * performance".
 *
 * Explicit exception: `transferOf` (a declared transfer of the SAME production).
 * A `priorRuns` return engagement is NOT exempt: its earlier run's ratings are
 * still another production's, and title matching cannot tell them apart (owner
 * decision on BRO-8668: Christmas Carol Goes Wrong / Choir of Man are wrong too).
 */

function firstPerformanceDate(show) {
  if (!show) return null;
  return show.previewsStartDate || show.openingDate || null;
}

/** @param {object} show shows.json entry (or showInfo with the same date fields) @param {string} today YYYY-MM-DD */
function isPreFirstPerformance(show, today) {
  const first = firstPerformanceDate(show);
  if (!first || String(first) <= today) return false;
  if (show.transferOf) return false;
  return true;
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Drop every audience source and the derived grade from buzz records of
 * unopened shows. Mutates `buzzShows`; returns [{id, sources}] for what changed.
 */
function purgePreFirstPerformance(buzzShows, shows, today) {
  const changed = [];
  for (const sh of shows) {
    const rec = buzzShows && buzzShows[sh.id];
    if (!rec || !isPreFirstPerformance(sh, today)) continue;
    const srcs = Object.keys(rec.sources || {});
    if (srcs.length === 0 && rec.combinedScore == null) continue;
    // Plain delete, no sourcesRemoved tombstone: tombstones are permanent and would block this
    // show's OWN ratings once it opens. The ratings scrapers skip unopened shows, so nothing refills these.
    rec.sources = {};
    delete rec.combinedScore; delete rec.designation; delete rec.weights;
    changed.push({ id: sh.id, sources: srcs });
  }
  return changed;
}

module.exports = { firstPerformanceDate, isPreFirstPerformance, todayISO, purgePreFirstPerformance };
