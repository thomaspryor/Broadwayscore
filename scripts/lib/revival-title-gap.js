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
 * Two rules, measured on 363 past human calls (shows.json, 2026-12-08), for a
 * live show with a same-title production in the same market (same sibling
 * set as hasSameMarketTitleMatch, minus rows whose writers differ):
 *  1. an EARLIER sibling is itself a revival: the work already existed, so
 *     this production is a revival too, whatever the gap. 222 fired, 0
 *     disagreed (it also covers the 4 latest cards: Stick Man, The Truth
 *     2027, Aida 2027, Hamlet 2027).
 *  2. the most recent earlier sibling started MIN_GAP_YEARS+ before: 348 of
 *     349 were called revivals; the 1 exception (Hadestown West End 2024)
 *     carries revivalVerifiedNot and is skipped.
 * A same-house return within a year (BRO-7080) is checked first and only
 * inherits that run's flag. Anything else (a short gap after an original: return runs, continuing
 * runs, new panto scripts) stays with the sweep for a person.
 *
 * decideRevivalByTitleGap is pure. resolveTitleGapRevivals applies it and runs
 * inside shows-write-guard.js's beforeWrite, so every guarded writer's save
 * (discovery, historical backfills, approved fixes) settles the flag.
 */

const { sameMarketTitleSiblings, hasSameMarketTitleMatch, isTourShow } = require('./opening-night-completeness.js');
const { syncRevivalTags } = require('./revival-tags.js');
const { writersConflict, describesNewWork, isReturnEngagement } = require('./revival-cross-reference.js');

const MIN_GAP_YEARS = 3;
const REVIVAL_SOURCE = 'same-title-prior';
const YEAR_MS = 365.25 * 24 * 3600 * 1000;

// First parseable of openingDate / previewsStartDate: a junk openingDate
// ("TBA") must not hide a real previews date.
const startOf = s => {
  if (!s) return null;
  for (const d of [s.openingDate, s.previewsStartDate]) if (!Number.isNaN(toTime(d))) return d;
  return null;
};

function toTime(d) {
  if (!d || typeof d !== 'string') return NaN;
  return Date.parse(d.length === 10 ? `${d}T00:00:00Z` : d);
}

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

  // A same-house return within a year is the same production coming back: it
  // takes that run's flag, never an older revival's (BRO-7080's rule in
  // revival-cross-reference.js). A return of an original stays with a person.
  const returnOf = dated
    .filter(s => toTime(startOf(s)) < targetTime && isReturnEngagement(show, s))
    .sort(byRecent)[0];
  if (returnOf) {
    if (returnOf.isRevival !== true) return { revival: false, reason: 'return-of-original' };
    const gapYears = (targetTime - toTime(startOf(returnOf))) / YEAR_MS;
    return { revival: true, rule: 'return-of-revival', priorId: returnOf.id, gapYears: Math.round(gapYears * 10) / 10 };
  }

  // Rule 1: an earlier production that was itself a revival.
  const earlierRevival = dated
    .filter(s => s.isRevival === true && toTime(startOf(s)) < targetTime)
    .sort(byRecent)[0];
  if (earlierRevival) {
    const gapYears = (targetTime - toTime(startOf(earlierRevival))) / YEAR_MS;
    return { revival: true, rule: 'earlier-revival', priorId: earlierRevival.id, gapYears: Math.round(gapYears * 10) / 10 };
  }

  // Rule 2: a long gap. An undated sibling could be a recent run: no gap can be proven.
  if (dated.length !== siblings.length) return { revival: false, reason: 'undated-sibling' };
  const prior = dated.filter(s => toTime(startOf(s)) <= targetTime).sort(byRecent)[0];
  if (!prior) return { revival: false, reason: 'no-earlier-sibling' };
  const gapYears = (targetTime - toTime(startOf(prior))) / YEAR_MS;
  if (gapYears < MIN_GAP_YEARS) return { revival: false, reason: 'short-gap' };
  return { revival: true, rule: 'long-gap', priorId: prior.id, gapYears: Math.round(gapYears * 10) / 10 };
}

const titleKey = s => `${(s.canonicalTitle || s.title || '').toLowerCase().trim()}|${s.category || s.market || ''}`;

/**
 * Apply the rule to a whole shows array: sets isRevival true (plus
 * revivalSource 'same-title-prior' and the revival tag) on every row it decides.
 * Groups by title+market first so a 6k-row save stays linear.
 * Mutates `shows`; returns [{id, priorId, gapYears}] for the rows it changed.
 */
function resolveTitleGapRevivals(shows, opts = {}) {
  if (!Array.isArray(shows)) return [];
  const groups = new Map();
  for (const s of shows) {
    if (!s || !(s.canonicalTitle || s.title)) continue;
    const k = titleKey(s);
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

module.exports = { decideRevivalByTitleGap, resolveTitleGapRevivals, MIN_GAP_YEARS, REVIVAL_SOURCE };
