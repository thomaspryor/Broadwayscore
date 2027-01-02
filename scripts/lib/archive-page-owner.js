'use strict';

/**
 * archive-page-owner.js (BRO-9865)
 *
 * Which OTHER production does a refused aggregator-archive page belong to?
 *
 * A page can turn wrong long after it was saved: the catalogue gains the earlier
 * run it really covers (Ushers 2024 under the 2015 show), or a date guard is
 * tightened. Readers refuse such a page at once, but it stayed on disk and kept
 * corpus-drift:aggregator-archive-integrity firing until someone moved it by hand.
 *
 * An owner is named only on positive evidence: the page's own dates fall outside
 * the filed show's run and inside the dated run of another production of the same
 * title (or of the longer title the guard matched), and that production passes the
 * archive guard. Undated pages, and pages with no owner in the catalogue, return
 * null and keep alerting: a wrong guard or a wrong show date looks like that
 * (The Lightning Thief 2019), and must be seen by a person.
 *
 * BRO-10504: two kinds of page prove they are not the filed show's without an owner in the
 * catalogue (pageRulesOutShow). Slave Play at the Mark Taper Forum was filed under Broadway,
 * and that Los Angeles run is not a show we list.
 */

const { coreTitle } = require('./title-containment');
const { checkArchiveCategory } = require('./archive-cache-guard');
const { extractStageArticleDate, canonicalUrlFromHtml } = require('./aggregator-page-production');
const { checkShowScoreProduction } = require('./show-score-production-window');
const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
const { extractJsonLdReviews } = require('./audience-text-store');
const { parseDate } = require('./date-utils');
const { isLondonMarket } = require('./venue-classification');

const DAY_MS = 86400000;
const LEAD_DAYS = 60;
const TRAIL_DAYS = 60;
// An owner with no closing date is only claimed near its opening, never open-endedly.
const OPEN_RUN_DAYS = 365;
const MIN_REVIEW_DATES = 3;
const INSIDE_SHARE = 0.9;

const toMs = (v) => { const d = v ? parseDate(String(v)) : null; return d ? d.getTime() : NaN; };

/**
 * The dates (YYYY-MM-DD) that say when this page was written: its publish date, or a Show Score
 * page's structured Review entries. Never other dates on the page, which can be a sidebar's or a related article's.
 */
function pageDates(source, html) {
  if (source === 'show-score') {
    const dates = extractJsonLdReviews(html).map((r) => String((r && r.datePublished) || '').slice(0, 10)).filter((d) => Number.isFinite(toMs(d)));
    return dates.length >= MIN_REVIEW_DATES ? dates : [];
  }
  const own = extractStageArticleDate(html)
    || require('./article-extractor').extractPublishDate(html, undefined, { strictMetadata: true });
  return Number.isFinite(toMs(own)) ? [own] : [];
}

/**
 * Share of `dates` inside the show's own dated run (`openRunDays` past opening when it has no
 * closing date), or null when the show has no start date and so no run to judge.
 */
function shareInsideRun(dates, show, openRunDays) {
  const start = toMs(show.previewsStartDate || show.openingDate);
  if (!dates.length || !Number.isFinite(start)) return null;
  const opening = toMs(show.openingDate);
  const closing = toMs(show.closingDate);
  const from = start - LEAD_DAYS * DAY_MS;
  const to = closing >= start ? closing + TRAIL_DAYS * DAY_MS : (Number.isFinite(opening) ? opening : start) + openRunDays * DAY_MS;
  return dates.filter((d) => toMs(d) >= from && toMs(d) <= to).length / dates.length;
}

/** Do nearly all dates sit in this candidate owner's run? */
const datesFitOwner = (dates, show) => shareInsideRun(dates, show, OPEN_RUN_DAYS) >= INSIDE_SHARE;

/** Are nearly all dates outside the filed show's run, its declared earlier runs and its tour legs? */
function datesRuleOutShow(dates, show) {
  const inside = shareInsideRun(dates, show, Infinity);
  if (inside === null || inside > 1 - INSIDE_SHARE) return false;
  return !dates.some((d) => isWithinPriorRun(new Date(d), show.priorRuns) || isWithinTourLeg(new Date(d), show.tourLegs));
}

/** Guard reasons that are themselves a date mismatch with the filed show. */
const isDateReason = (reason) => /outside[- ](?:this[- ])?run$/.test(String(reason || ''));

/**
 * @param {{source:string, html:string, show:object, verdict:object, shows:object[], siblingCategoriesById?:object}} args
 *   verdict: the failing checkArchiveCategory() result for `show`.
 * @returns {object|null} a show the page belongs to; with two matching rows the first, which is enough to rule the filed show out
 */
function findArchivePageOwner({ source, html, show, verdict, shows, siblingCategoriesById = {} }) {
  if (!verdict || verdict.ok) return null;
  const dates = pageDates(source, html);
  if (!datesRuleOutShow(dates, show)) return null;
  if (!isDateReason(verdict.reason)) {
    if (source !== 'show-score' || checkShowScoreProduction(dates, show, canonicalUrlFromHtml(html)).ok) return null;
  }
  const titles = new Set([coreTitle(show.title), verdict.sibling].filter(Boolean));
  return shows.find((s) => s && s.id !== show.id && typeof s.title === 'string' && titles.has(coreTitle(s.title))
    && datesFitOwner(dates, s)
    && checkArchiveCategory(html, s, siblingCategoriesById[s.id]).ok) || null;
}

const VENUE_REASONS = new Set(['roundup-venue-other-city', 'roundup-venue-market-mismatch']);
const LONG_BEFORE_DAYS = 365;
// "Opens On Broadway; Transfers After Hit Run At The Harold Pinter Theatre" names an older house on this run's own page.
const NAMES_A_MOVE = /\b(transfer|after|follow|previous|original|prior|former|return|direct from|fresh from|ahead of|before|heads? to|moves?|moving|bound)/i;

/** Could the house in this headline be where the show came from or goes next, rather than where it was reviewed? */
function mayNameAnotherStop(title, show) {
  const t = String(title || '').replace(/\boff[- ]broadway\b/gi, 'OB').replace(/\|[\s\S]*$|\bBroadwayWorld\b/gi, '');
  const own = { broadway: /\b(?:on|to) broadway\b/i, 'off-broadway': /\bOB\b/ }[show.category]
    || (isLondonMarket(show.category) ? /\b(?:west end|london)\b/i : null);
  return !t.trim() || NAMES_A_MOVE.test(t) || Boolean(own && own.test(t));
}

/**
 * Why the refused page cannot be the filed show's, or null:
 *  - its headline puts the show in a house we list only in another city (roundup-link-coverage.js),
 *    and nothing in it says the show moved between houses;
 *  - it was written over a year before a run that has still not started. No wrong date on our side
 *    can make a run that has not begun have reviews.
 * Any other refusal needs an owner.
 */
function pageRulesOutShow({ source, html, show, verdict, now = Date.now() }) {
  if (!verdict || verdict.ok) return null;
  if (VENUE_REASONS.has(verdict.reason) && verdict.pageVenue) {
    return mayNameAnotherStop(verdict.pageTitle, show) ? null : `the run at ${verdict.pageVenue}`;
  }
  const start = toMs(show.previewsStartDate || show.openingDate);
  if (!isDateReason(verdict.reason) || !(start > now)) return null;
  const own = pageDates(source, html);
  const dates = own.length ? own : [verdict.pageDate].filter(Boolean);
  if (!dates.length || !dates.every((d) => toMs(d) < start - LONG_BEFORE_DAYS * DAY_MS)) return null;
  if (dates.some((d) => isWithinPriorRun(new Date(d), show.priorRuns) || isWithinTourLeg(new Date(d), show.tourLegs))) return null;
  return `an earlier production (${dates[0]})`;
}

module.exports = { pageRulesOutShow, findArchivePageOwner, datesFitOwner, datesRuleOutShow, pageDates };
