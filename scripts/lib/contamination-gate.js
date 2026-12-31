'use strict';

/**
 * contamination-gate.js — pure block/pass decision for
 * `audit-review-contamination.js --gate` (the per-push trunk catastrophe floor).
 *
 * Extracted (CLAUDE.md §15) so the gate logic is unit-tested independently of the
 * 39k-file corpus scan. The split exists because review-texts live in a separate
 * private repo that data bots mutate every ~2min: `--strict` (block on ANY
 * strict-class hit) therefore reddened the trunk for every unrelated code push
 * whenever a single pre-existing/parallel C/E/F file existed. `--gate` blocks only
 * on a genuine integrity CATASTROPHE:
 *   - a cross-market leak (class A: another show's reviews shown) — ZERO tolerance, or
 *   - a mass-contamination spike: strict-class total beyond `floor`.
 * Single-file C/E/F drift is surfaced in the log but does NOT block. Same philosophy
 * as audit-text-quality --gate and the check-corpus-drift.yml split.
 *
 * @param {{crossMarketLeaks:number, strictHits:number, floor:number}} counts
 * @returns {boolean} true if the trunk should be BLOCKED (exit 1)
 */
function shouldBlockContaminationGate({ crossMarketLeaks, strictHits, floor }) {
  return crossMarketLeaks > 0 || strictHits > floor;
}

// Classes counted toward `strictHits` above (BRO-65). "wrong data SHOWN to
// users" (integrity): A cross-market, C domain mismatch, E unflagged roundup,
// F empty junk. B (false-positive wrongProduction) and D (pre-opening feature)
// are deliberately excluded — see the long rationale next to this class's
// detector logic in audit-review-contamination.js. Single source of truth
// with that script (which requires this module rather than redefining the
// set) so the CI gate and its regression tests can never drift apart on
// which classes are "integrity" vs "report-only".
// A2 (same-season cross-market, BRO-5631; was PR #399) is strict too, but only
// its corroborated level='contamination' hits count. level='review' hits are
// uncorroborated date clusters (e.g. a dual-market outlet on the other
// market's opening) and stay report-only. Baked report-only since 2026-06-26;
// 0 A2 hits of either level on the full corpus at promotion (2026-10-18).
// C2 stays out: 'C2_url_multi_critic'.split('_')[0] is 'C2', not 'C'.
const STRICT_CLASSES = new Set(['A', 'A2', 'C', 'E', 'F']);

function countsTowardStrict(classLetter, hit) {
  if (classLetter === 'A2') return Boolean(hit) && hit.level === 'contamination';
  return true;
}

/**
 * Sums the `hits` buckets (keyed `<ClassLetter>_description`, e.g.
 * `C_domain_mismatch`) whose class letter is in STRICT_CLASSES.
 * @param {Record<string, unknown[]>} hits
 * @returns {number}
 */
function countStrictHits(hits) {
  return Object.entries(hits)
    .filter(([k]) => STRICT_CLASSES.has(k.split('_')[0]))
    .reduce((sum, [k, arr]) => {
      const cls = k.split('_')[0];
      return sum + arr.filter((h) => countsTowardStrict(cls, h)).length;
    }, 0);
}

/**
 * True when the canonical rebuild predicate already excludes this review file
 * from scoring (rejectionReason, wrongShow, noTextOrScoreSignal, ...). The
 * audit's shown-to-users classes (A/C/D/E) must not count such a file: it
 * cannot reach a score or a page, so a hit is noise that re-reddens
 * `--strict` every time a bot writes a flagless stub / ensemble-rejected /
 * "Wrong show" tier file (BRO-973: 6 of the 13 live strict hits). Delegates to
 * isIncludableForRebuild so it can never drift from what rebuild really
 * excludes. Lazy require keeps this module cheap for the gate-only callers.
 * Pass `show` and `filePath` exactly as rebuild-all-reviews.js does: without
 * them the predicate is stricter than rebuild (tour-stop text rules, duplicateOf
 * recovery and wrongShow/wrongProduction vetoes all depend on them).
 * @param {object} data parsed review-text file
 * @param {object} [show] shows.json entry
 * @param {string} [filePath] path.join(showDir, file)
 * @returns {boolean}
 */
function isAlreadyExcludedFromScoring(data, show, filePath) {
  const { isIncludableForRebuild } = require('./review-guards');
  return !isIncludableForRebuild(data, show, filePath);
}

/**
 * Class G (older production live) skip. "Live" means the canonical rebuild
 * predicate includes the file: a wrongProduction file whose flag the G helper
 * reads as cleared (stale allowEarlyDate / allowCrossMarket) but that rebuild
 * still drops is shown to no one (BRO-6842: all 3 G hits were this).
 * @param {object} data parsed review-text file
 * @param {object} [show] shows.json entry
 * @param {string} [filePath] absolute path, as rebuild passes it (sibling reads)
 * @param {() => boolean} [excluded] the caller's memoized
 *   isAlreadyExcludedFromScoring(data, show, filePath), so a per-file scan asks the
 *   rebuild predicate once (BRO-7068); defaults to calling it here
 * @returns {boolean}
 */
function isClassGExempt(data, show, filePath, excluded) {
  if (!data) return true;
  return !!(data.isRoundupArticle || data.wrongAttribution
    || data.contentVerification?.wrongArticle || data.isNonReview || data.nonReviewFlag
    || data.nonReviewContent || data.duplicateOf || data.rejectionReason)
    || (excluded ? excluded() : isAlreadyExcludedFromScoring(data, show, filePath));
}

/**
 * BRO-8229 (gate side). Is a class-A file possibly LIVE in reviews.json, the
 * rebuild's own output? Class A is zero-tolerance because it means another
 * run's review is SHOWN. A file a collector just wrote (or a stub that
 * Wayback recovery just gave text) is not in reviews.json yet, and the next
 * rebuild flags it before it gets there (rebuild-all-reviews.js class-A
 * sibling-run guard). Counting those reddened the per-push gate for the
 * minutes or hours between write and rebuild (the-secret-garden-1991,
 * arcadia-1995, the-master-builder-off-west-end-2026: 3 of 9 incidents) and
 * each red stretch filed a card.
 *
 * Fail closed: no index (reviews.json unreadable) or a file we cannot match
 * (no url, no named critic) counts as live. Not-live only when neither the
 * show+outlet+url key nor the show+outlet+named-critic key is in reviews.json.
 *
 * @param {{byUrl:Map<string,Set<string>>, byCritic:Set<string>}|null} index buildWpLiveIndex output
 * @param {{showId:string, outletId?:string, url?:string, criticName?:string}} file
 * @param {{normalizeOutlet:Function, normalizeUrl:Function, normalizeCritic:Function}} n
 * @returns {boolean}
 */
function isClassAPossiblyLive(index, { showId, outletId, url, criticName }, { normalizeOutlet, normalizeUrl, normalizeCritic }) {
  if (!index || !index.byUrl || !index.byCritic) return true;
  const canon = (fn, v, fb) => { try { return fn(v) || fb; } catch { return fb; } };
  const outlet = canon(normalizeOutlet, outletId, outletId);
  const critic = canon(normalizeCritic, criticName, 'unknown');
  // cannot key the lookup (rebuild resolves an 'unknown' outlet via the critic registry, so
  // the published row may carry another outlet id): fail closed
  if (!showId || !outlet || String(outlet).toLowerCase() === 'unknown') return true;
  if (!url && critic === 'unknown') return true;
  if (url && index.byUrl.has(`${showId}|||${outlet}|||${canon(normalizeUrl, url, url)}`)) return true;
  if (critic !== 'unknown') return index.byCritic.has(`${showId}|||${outlet}|||${critic}`);
  // Unnamed file whose url is not live: its live entry may carry another url (a
  // corrected url, a duplicate-fold winner). Fail closed if this show has ANY
  // live entry from the same outlet.
  const prefix = `${showId}|||${outlet}|||`;
  for (const k of index.byUrl.keys()) if (k.startsWith(prefix)) return true;
  return false;
}

/** Gate count: class-A hits not proven absent from reviews.json (hit.live !== false). */
function countLiveCrossMarketLeaks(classAHits) {
  return (classAHits || []).filter((h) => h && h.live !== false).length;
}

/** The same hits as review file paths, "show/file.json". */
function liveCrossMarketLeakFiles(classAHits) {
  return (classAHits || []).filter((h) => h && h.live !== false).map((h) => `${h.showId}/${h.file}`);
}

// Only identifiers from the audit's first five class-A samples, never review text.
function classASample(output) {
  const block = String(output).split('--- A_cross_market ---')[1]?.split(/\n--- /)[0];
  if (!block) return [];
  return block.split('\n').flatMap((line) => {
    try {
      const hit = JSON.parse(line.trim());
      if (hit.live === false || !hit.showId || !hit.file || !hit.sibId) return [];
      return [`${hit.showId}/${hit.file} (vs ${hit.sibId})`];
    } catch { return []; }
  });
}

module.exports = {
  classASample,
  isClassAPossiblyLive,
  countLiveCrossMarketLeaks,
  liveCrossMarketLeakFiles,
  shouldBlockContaminationGate, STRICT_CLASSES, countStrictHits, isAlreadyExcludedFromScoring,
  isClassGExempt,
};
