'use strict';
/**
 * BRO-7181: worker-card decisions for scripts/audit-star-band-drift.js --alert.
 * Pure. Two conditions, two keys, so a missing input never closes the
 * findings card:
 *   star-band-drift:no-join          no published score joined a review file
 *                                    (reviews.json or the review-texts checkout
 *                                    missing). The out-of-band key is left alone.
 *   star-band-drift:published-out-of-band  published scores outside the critic's
 *                                    own star band or the unanimous model bucket.
 * BRO-8245: the audit reads two things from two moments: the review file as it is NOW and the score the last rebuild
 * published. A rating saved after that rebuild scanned the files reads as a contradiction until the next one (about
 * 20 minutes), and each such row was filed as a wrong score. splitByRebuild() counts a row only once a rebuild has
 * scanned the files after the row was first seen and still published outside the band. It replaces the BRO-8973 rule
 * ("the previous run saw it too"), which asked nothing about rebuilds and only covered the card, not the health row.
 * Rows carry the review-file path, score, scoreSource, kind and the band text
 * from publishedScoreViolation() (numbers only): never review text.
 */
const crypto = require('crypto');
const { buildAuditAlert } = require('./audit-alert');
const { publishedScoreViolation } = require('./published-score-star-band');

const NO_JOIN_KEY = 'star-band-drift:no-join';
const OUT_OF_BAND_KEY = 'star-band-drift:published-out-of-band';
const DONE = 'Done when node scripts/audit-star-band-drift.js --strict exits 0.';

/** Stable id for a finding, safe for the committed counts file (no file names there). */
const rowKey = (r) => crypto.createHash('sha1').update(String(r.file)).digest('hex').slice(0, 12);

/** Does the published row already print the rating this file holds? Then the rebuild had it: no waiting (BRO-8245). */
function publishedCarriesRating(data, publishedRating) {
  const norm = (v) => String(v === null || v === undefined ? '' : v).toLowerCase().replace(/\bstars?\b/g, '').replace(/\s+/g, '');
  const pub = norm(publishedRating);
  return !!pub && [data.originalScore, data.originalRating, data.starRating].some((v) => norm(v) === pub);
}

/**
 * PURE. Would a rebuild run with today's code publish this file inside its band? Then the published score is older than a
 * rule, and the same clock applies as for a rating newer than the rebuild (BRO-10065, Jan 2 2027: page-read letter grades
 * became binding 27 minutes after the last rebuild and 14 rows were filed as wrong scores). Anything else stays proof.
 */
function nextRebuildSettles(data, tol, getBestScore) {
  const next = getBestScore(data);
  return !!next && typeof next.score === 'number' && !publishedScoreViolation(data, next.score, { tol, unanimousTol: Infinity });
}

// reviewTextsScannedAt is stamped after the rebuild's own checkout, so a scan just after a row's first sighting may
// still have read the older file.
const SCAN_MARGIN_MS = 30 * 60 * 1000;
// No rebuild for this long means the next one is not coming: the visitor sees the wrong score, so say so.
const REBUILD_STALLED_MS = 24 * 60 * 60 * 1000;

// A row whose file could not be judged this run (unreadable, not joined) keeps its clock this long.
const SEEN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * PURE. Which rows did a rebuild have its chance at?
 * @param {Array<{file:string, rebuildHadRating?: boolean}>} rows out-of-band rows found by this run
 * @param {{scannedAt?: string|null, previous?: object|null, now?: number, cleanKeys?: Set<string>, unscannedShows?: string[]}} ctx
 *   scannedAt: reviews.json _meta.reviewTextsScannedAt; previous: the last counts file (null/unreadable = no history);
 *   cleanKeys: rowKey of every file judged this run and found in band or queued (only these are forgotten);
 *   unscannedShows: shows that scan may have skipped (opening-night lease), so it proves nothing about them
 * @returns {{confirmed: object[], awaiting: object[], seen: Object<string,string>}}
 * Unknown always means confirmed (shown): no history, or no scan stamp on reviews.json. The clock is the file's, not
 * the finding's wording: "2/5" re-read as "2/5 stars", or a wrong score that moves to another wrong score, is one row.
 */
function splitByRebuild(rows, { scannedAt = null, previous = null, now = Date.now(), cleanKeys = new Set(), unscannedShows = [] } = {}) {
  const scan = Date.parse(scannedAt || '');
  const skipped = new Set(unscannedShows);
  const tracked = !!(previous && previous.seen && typeof previous.seen === 'object');
  // Counts files written before BRO-8245 hold rowKeys only: those rows were first seen by that run at the latest.
  const before = tracked ? previous.seen
    : Object.fromEntries(((previous && Array.isArray(previous.rowKeys) && previous.rowKeys) || []).map((k) => [k, previous.generatedAt]));
  const history = tracked || !!(previous && Array.isArray(previous.rowKeys));
  const seen = {};
  for (const [k, first] of Object.entries(before)) {
    if (!cleanKeys.has(k) && now - Date.parse(first) <= SEEN_KEEP_MS) seen[k] = first;
  }
  const confirmed = [];
  const awaiting = [];
  for (const r of rows || []) {
    const key = rowKey(r);
    const first = Number.isFinite(Date.parse(before[key])) ? before[key] : new Date(now).toISOString();
    seen[key] = first;
    const at = Date.parse(first);
    const rebuildHadIt = r.rebuildHadRating === true
      || (scan > at + SCAN_MARGIN_MS && !skipped.has(String(r.file).split('/')[0]));
    const unknown = !history || !Number.isFinite(scan);
    (unknown || rebuildHadIt || now - at > REBUILD_STALLED_MS ? confirmed : awaiting).push(r);
  }
  return { confirmed, awaiting, seen };
}

/** @param {{publishedJoined:number, publishedOutOfBand:Array<{file,score,source,kind,detail}>, publishedAwaitingRebuild?: Array}} out
 *  publishedOutOfBand holds confirmed rows only (splitByRebuild) */
function decideStarBandAlerts(out) {
  if (!out || !(out.publishedJoined > 0)) {
    return [buildAuditAlert({
      conditionKey: NO_JOIN_KEY,
      rows: ['published scores joined to review files: 0'],
      title: () => 'Star-band audit could not join any published score (input missing)',
      intro: 'The daily star-band audit joined 0 published scores from data/reviews.json to review-text files, so it checked nothing. Either reviews.json was unreadable or the review-texts checkout was missing in data-health-check.yml.',
      hint: `Check the "Checkout review-texts" step and data/reviews.json in the failing run; this is an input problem, not a scoring one. ${DONE}`,
    })];
  }
  const found = out.publishedOutOfBand || [];
  const joinOk = { action: 'resolve', conditionKey: NO_JOIN_KEY, reason: `joined ${out.publishedJoined} published scores` };
  // Only rows the next rebuild may settle: neither file nor resolve; the run after it decides.
  if (!found.length && (out.publishedAwaitingRebuild || []).length) return [joinOk];
  const rows = found.map((r) => `${r.file}: published ${r.score} (${r.source}), ${r.kind}: ${r.detail}`);
  return [
    joinOk,
    buildAuditAlert({
      conditionKey: OUT_OF_BAND_KEY,
      rows,
      title: (n) => `Star-band drift: ${n} published score${n === 1 ? '' : 's'} outside the critic's own rating`,
      intro: `The daily star-band audit found ${rows.length} published score${rows.length === 1 ? '' : 's'} outside the band of the critic's printed rating (or all scoring models' bucket), not already queued for rescore.`,
      hint: `For each row read the whole article for the rating (CLAUDE.md section 3: stars are score bands). If the stored rating is wrong, fix it; if the score is wrong, set needsRescore. ${DONE}`,
      resolveReason: 'no published score out of band',
    }),
  ];
}

module.exports = { decideStarBandAlerts, splitByRebuild, publishedCarriesRating, nextRebuildSettles, rowKey, SCAN_MARGIN_MS, REBUILD_STALLED_MS, NO_JOIN_KEY, OUT_OF_BAND_KEY };
