'use strict';
/**
 * BRO-4919: the per-file gates for rows the rebuild adds AFTER its per-file loop.
 *
 * rebuild-all-reviews.js judges every review-text file inside its loop
 * (decideEarlyFileExclusion, detectOtherProductionUrl), then adds more rows from
 * elsewhere: earlier-run rows (inheritPriorRunReviews), the lease carry-over, the
 * lane row floor, the url-wipe hold and hand rows (manualEntry). Those came from
 * the previous reviews.json or another show's folder, so a row for a production
 * cancelled before it opened, or whose url proves another production, stayed live.
 *
 * A reviews.json row does not carry the clears its file does, so judging the row
 * alone is wrong: on 2026-12-25 all 3 live rows whose url tripped the url guard were
 * kept on purpose, by a clear on the file or by the long-runner scope. So the row's
 * source file is consulted, with the loop's own stand-downs:
 *   - a human / operator clear, allowEarlyDate or a reroute on the file;
 *   - a verified lane review (laneBypasses), or a row the lane stamped laneSource;
 *   - a hand row that records why it was entered (manualEntryReason);
 *   - shows the url guard does not run for (long runners, no dates).
 *
 * previousUrl / urlCorrectedFrom / dtliUrl are deliberately NOT judged. Measured
 * 2026-12-25 on files behind live rows: 28 previousUrl and 21 urlCorrectedFrom
 * values trip the url guard, on files whose current url does not (the old address
 * is what was corrected). dtliUrl is a DTLI page: 0 hits. They are only used to
 * find a row's file.
 *
 * No I/O here: the caller supplies loadRecords.
 */

const { decideEarlyFileExclusion, shouldSkipWrongProductionAudit } = require('./review-guards');
const { shouldWithholdStaleExclusionFlag } = require('./stale-flag-after-url-correction');
const { detectOtherProductionUrl } = require('./other-production-signal');
const { laneBypasses, MANUAL_SOURCE } = require('./opening-night-lane/trust-model');
const { hasManualProvenance, criticKey } = require('./manual-entry-merge');

const OTHER_PRODUCTION_STAT_KEY = 'skippedPostLoopOtherProductionUrl';

const sameCritic = (row, d) => criticKey(row.criticName) === criticKey(d.criticName);

/**
 * The review-text file behind a row: its current url first, then an address it moved from.
 * Two files can hold one url (a misattributed copy beside the real one), so the same
 * outlet and critic win: on 2026-12-25 four live rows had an excluded twin listed first.
 */
function sourceRecordOf(row, records, canonicalizeUrl) {
  const want = row.url && canonicalizeUrl(row.url);
  if (!want) return null;
  const same = (u) => !!u && canonicalizeUrl(u) === want;
  const sameOutlet = (d) => String(d.outletId || '').toLowerCase() === String(row.outletId || '').toLowerCase();
  const pick = (hits) => hits.find((d) => sameOutlet(d) && sameCritic(row, d)) || hits.find(sameOutlet) || hits[0] || null;
  return pick(records.filter((d) => d && same(d.url)))
    || pick(records.filter((d) => d && (same(d.previousUrl) || same(d.urlCorrectedFrom) || same(d._urlChangedClear?.from))));
}

function urlGuardStandsDown(row, record, show) {
  if (row.allowCrossMarket === true) return true;
  if (row.laneSource && row.laneSource !== MANUAL_SOURCE) return true;
  if (row.manualEntry === true && hasManualProvenance(row)) return true;
  if (!record) return false;
  return !!record.wrongProductionCleared || shouldSkipWrongProductionAudit(record)
    || !!record.allowEarlyDate || !!record.routedFromShowId
    || laneBypasses(record, 'wrongProduction', show);
}

/**
 * An inherited row reviews the EARLIER entry's run, which passed the loop there. Judge it
 * against this show with that run declared, and trust the earlier entry when the same
 * signal fires on it too (its file carries the clear).
 */
function inheritedRowSignal(row, show, sibling) {
  if (!sibling) return null;
  // venue-write-guard-ok: a throwaway prior-run descriptor for the url check, never written to a show
  const run = { openingDate: sibling.previewsStartDate || sibling.openingDate, closingDate: sibling.closingDate, venue: sibling.venue };
  const sig = detectOtherProductionUrl(row, { ...show, priorRuns: [...(show.priorRuns || []), run] });
  return sig && !detectOtherProductionUrl(row, sibling) ? sig : null;
}

/**
 * @param {object} row   reviews.json row
 * @param {object} show  shows.json entry of row.showId
 * @param {object} [ctx]
 * @param {object|null} [ctx.record]   the row's review-text file, when there is one
 * @param {object|null} [ctx.sibling]  shows.json entry of row.inheritedFromShowId
 * @param {boolean} [ctx.urlGuardApplies] false for shows the loop's url guard skips
 * @returns {{statKey: string, detail: string}|null}
 */
function postLoopRowExclusion(row, show, { record = null, sibling = null, urlGuardApplies = true } = {}) {
  if (!row || !show) return null;
  // A hand row, an inherited row, or a file under another critic's name: only the row itself is judged.
  const fileIsRow = record && !row.manualEntry && !row.inheritedFromShowId && sameCritic(row, record);
  const own = fileIsRow ? record : row;
  const early = decideEarlyFileExclusion(own, show);
  if (early) return { statKey: early.statKey, detail: early.reason };
  if (!urlGuardApplies || urlGuardStandsDown(row, record, show)) return null;
  const sig = row.inheritedFromShowId
    ? inheritedRowSignal(row, show, sibling)
    : detectOtherProductionUrl(row, show, { urlOnly: !!record && shouldWithholdStaleExclusionFlag(record) });
  return sig ? { statKey: OTHER_PRODUCTION_STAT_KEY, detail: `${sig.signal}: ${sig.detail}` } : null;
}

/**
 * Split rows into those to add and those the gates refuse.
 * @param {object[]} rows
 * @param {object} deps
 * @param {Object<string, object>} deps.showById
 * @param {(showId: string) => object[]} deps.loadRecords  parsed review-text files of a show
 * @param {(url: string) => string|null} deps.canonicalizeUrl
 * @param {(showId: string) => boolean} [deps.urlGuardApplies]
 * @returns {{kept: object[], refused: Array<{row: object, statKey: string, detail: string}>}}
 */
function screenPostLoopRows(rows, { showById, loadRecords, canonicalizeUrl, urlGuardApplies = () => true }) {
  const cache = new Map();
  const recordsOf = (id) => {
    if (!cache.has(id)) cache.set(id, loadRecords(id) || []);
    return cache.get(id);
  };
  const kept = [];
  const refused = [];
  for (const row of rows || []) {
    const hit = postLoopRowExclusion(row, showById[row.showId], {
      record: sourceRecordOf(row, recordsOf(row.inheritedFromShowId || row.showId), canonicalizeUrl),
      sibling: row.inheritedFromShowId ? showById[row.inheritedFromShowId] : null,
      urlGuardApplies: urlGuardApplies(row.showId),
    });
    if (hit) refused.push({ row, ...hit }); else kept.push(row);
  }
  return { kept, refused };
}

module.exports = { OTHER_PRODUCTION_STAT_KEY, sourceRecordOf, postLoopRowExclusion, screenPostLoopRows };
