'use strict';

/**
 * Title-gap revival resolver (BRO-7354).
 *
 * Why this exists: the daily "revival-unverified lifetime sweep" digest row
 * filed a card every time a live show gained a same-market, same-title
 * earlier production (a new current show added without isRevival, or a
 * historical backfill adding an older production of a current show). Each
 * card was closed by a worker hand-writing an isRevival plan: BRO-5439,
 * 6509, 6706, 7336, 8352, 8622, 8788, 8984.
 *
 * A same-house return within a year (BRO-7080) is checked first and only
 * inherits that run's flag. Then the shared titleHistoryVerdict
 * (revival-cross-reference.js) reads the title's history: an earlier revival,
 * a production 3+ years ago, or an earlier revival in another market makes
 * this one a revival. The one live exception among past calls (Hadestown West
 * End 2024) carries revivalVerifiedNot and is skipped.
 *
 * titleMatchStanding tells the sweep what a title match it still sees is
 * worth, so a run these rules already settled is never carded (BRO-9248).
 *
 * decideRevivalByTitleGap is pure. resolveTitleGapRevivals applies it and runs
 * inside shows-write-guard.js's beforeWrite, so every guarded writer's save
 * (discovery, historical backfills, approved fixes) settles the flag.
 */

const { sameMarketTitleSiblings, hasSameMarketTitleMatch, isTourShow } = require('./opening-night-completeness.js');
const { syncRevivalTags } = require('./revival-tags.js');
const {
  writersConflict, describesNewWork, isReturnEngagement, titleHistoryVerdict, UNDECIDED_REASONS, startOf, toTime, MIN_GAP_YEARS, YEAR_MS,
} = require('./revival-cross-reference.js');

const REVIVAL_SOURCE = 'same-title-prior';

const titleOf = s => (s.canonicalTitle || s.title || '').toLowerCase().trim();
const marketOf = s => s.category || s.market || 'broadway'; // legacy Broadway rows carry neither

/**
 * @param {Object} show
 * @param {Array} shows full shows.json array
 * @param {{now?: Date}} [opts] now stands in for an undated (announced) show's start
 * @returns {{revival: true, priorId: string, gapYears: number} | {revival: false, reason: string}}
 */
function decideRevivalByTitleGap(show, shows, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  if (!show) return { revival: false, reason: 'no-show' };
  // Same scope as revival-unverified.check.js: it never looks at closed shows.
  if (show.status === 'closed') return { revival: false, reason: 'closed' };
  if (isTourShow(show)) return { revival: false, reason: 'tour' };
  if (show.isRevival === true) return { revival: false, reason: 'already-revival' };
  // A person said no: never second-guess it.
  if (show.revivalVerifiedNot === true) return { revival: false, reason: 'verified-not' };
  if (show.revivalManualClear) return { revival: false, reason: 'manual-clear' };
  // An explicit false with provenance (Playbill "new work" tag, a manual
  // transfer note) is a deliberate call, not a default.
  if (show.isRevival === false && (show.revivalSource || show.isRevivalNote)) return { revival: false, reason: 'deliberate-false' };
  // Billed as a world premiere / new work: a reused title, not a revival.
  if (describesNewWork(show)) return { revival: false, reason: 'new-work' };
  if (!hasSameMarketTitleMatch(show, shows)) return { revival: false, reason: 'no-title-match' };

  // A sibling by different writers is a different work that shares the name.
  const siblings = sameMarketTitleSiblings(show, shows)
    .filter(s => !isTourShow(s) && !writersConflict(show.creativeTeam, s.creativeTeam));
  const ownStart = toTime(startOf(show));
  const targetTime = Number.isNaN(ownStart) ? now.getTime() : ownStart;
  const dated = siblings.filter(s => !Number.isNaN(toTime(startOf(s))));
  const byRecent = (a, b) => toTime(startOf(b)) - toTime(startOf(a));

  // Same title in another market. Regional rows are independent companies
  // matched by venue only (BRO-7336), so they neither read nor lend this.
  const elsewhere = marketOf(show) === 'regional' ? [] : shows.filter(s => s && s.id !== show.id
    && titleOf(s) === titleOf(show) && marketOf(s) !== marketOf(show) && marketOf(s) !== 'regional'
    && !isTourShow(s) && !writersConflict(show.creativeTeam, s.creativeTeam));
  // A same-house return within a year is the same production coming back: it
  // takes that run's flag, never an older revival's (BRO-7080's rule in
  // revival-cross-reference.js).
  const returnOf = dated
    .filter(s => toTime(startOf(s)) < targetTime && isReturnEngagement(show, s))
    .sort(byRecent)[0];
  if (returnOf) {
    // A run nobody ever classified (older rows have no flag) is judged by its
    // own history, so a yearly return of an old work is not called an original.
    const runMs = toTime(startOf(returnOf));
    const wasRevival = returnOf.isRevival === true || (typeof returnOf.isRevival !== 'boolean' && returnOf.revivalVerifiedNot !== true
      && titleHistoryVerdict({ targetMs: runMs, siblings: siblings.filter(s => s !== returnOf), elsewhere }).revival);
    if (!wasRevival) return { revival: false, reason: 'return-of-original' };
    const gapYears = (targetTime - runMs) / YEAR_MS;
    return { revival: true, rule: 'return-of-revival', priorId: returnOf.id, gapYears: Math.round(gapYears * 10) / 10 };
  }

  const v = titleHistoryVerdict({ targetMs: targetTime, targetUndated: Number.isNaN(ownStart), siblings, elsewhere });
  if (!v.revival) return v;
  return { revival: true, rule: v.rule, priorId: v.prior.id, gapYears: v.gapYears };
}

/**
 * What a same-title match is worth to the revival-unverified sweep.
 *  'open'        nobody has settled it: a revival no save has flagged yet, or
 *                missing dates that hide which run came first. Worth a person's time.
 *  'recent-run'  only a recent original run precedes it: a transfer or
 *                extension unless the reviews themselves call it a revival.
 *  'settled'     already ruled not a revival: a same-house return of the
 *                original, a Playbill "Original" tag or noted correction, a
 *                work billed as new, or a same-named work by other writers.
 */
function titleMatchStanding(show, shows, opts = {}) {
  const d = decideRevivalByTitleGap(show, shows, opts);
  if (d.revival || UNDECIDED_REASONS.has(d.reason)) return 'open';
  return d.reason === 'short-gap' ? 'recent-run' : 'settled';
}

/**
 * Apply the rule to a whole shows array: sets isRevival true (plus
 * revivalSource 'same-title-prior' and the revival tag) on every row it decides.
 * Groups by title first (all markets: rule earlier-revival-elsewhere) so a 6k-row save stays linear.
 * Mutates `shows`; returns [{id, priorId, gapYears}] for the rows it changed.
 */
function resolveTitleGapRevivals(shows, opts = {}) {
  if (!Array.isArray(shows)) return [];
  const groups = new Map();
  for (const s of shows) {
    if (!s || !(s.canonicalTitle || s.title)) continue;
    const k = titleOf(s);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const changed = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Oldest first: a row this pass flags is the earlier revival of the next one.
    const ordered = group.slice().sort((a, b) => {
      const ta = toTime(startOf(a));
      const tb = toTime(startOf(b));
      return (Number.isNaN(ta) ? Infinity : ta) - (Number.isNaN(tb) ? Infinity : tb);
    });
    for (const show of ordered) {
      const d = decideRevivalByTitleGap(show, group, opts);
      if (!d.revival) continue;
      show.isRevival = true;
      show.revivalSource = REVIVAL_SOURCE;
      // Which rule and run decided it, so a bad call can be found and undone.
      show.revivalSourceDetail = `${d.rule}: after ${d.priorId}`;
      // The flag now has evidence; "no evidence found" no longer holds.
      delete show.revivalStatusUnconfirmed;
      syncRevivalTags(show);
      changed.push({ id: show.id, rule: d.rule, priorId: d.priorId, gapYears: d.gapYears });
    }
  }
  return changed;
}

module.exports = { decideRevivalByTitleGap, titleMatchStanding, resolveTitleGapRevivals, MIN_GAP_YEARS, REVIVAL_SOURCE };
