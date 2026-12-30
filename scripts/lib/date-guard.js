/**
 * Pure decision function for the publish-date wrongProduction guard.
 *
 * Extracted from scripts/flag-wrong-production-by-date.js (2026-05-25) so the
 * guard's behavior — especially the UK-trusted-critic grace-period override —
 * can be unit-tested without I/O. Per project rule 15: test the real function.
 *
 * @param {object} args
 * @param {Date} args.pubDate - parsed publish date of the review
 * @param {object} args.show - the show record (uses previewDate / previewsStartDate / openingDate, closingDate, category/market)
 * @param {string|null} args.outletId - outletId on the review
 * @param {Array|null|undefined} [args.priorRuns] - show.priorRuns; a pubDate covered by a
 *   declared prior run is legitimate earlier-run coverage and is never flagged here
 * @param {Array|null|undefined} [args.tourLegs] - show.tourLegs; a pubDate covered by a
 *   declared tour leg is legitimate current-production coverage and is never flagged here
 * @returns {{ flag: boolean, issue: 'before_preview'|'after_close'|null, diffDays: number, daysAllowedBefore: number }}
 */
const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
// BRO-4855: re-exported so scoring-delta's per-side __dateGuard replays it.
const collectedBeforePreviewsLib = require('./collected-before-previews');
const { evaluateCollectedBeforePreviews, shouldFlagCollectedBeforePreviews } = collectedBeforePreviewsLib;

// Exported so the calling script can use the same constants in log messages
// without drift. See scripts/flag-wrong-production-by-date.js.
const DAYS_BEFORE_PREVIEW = 21;
const DAYS_AFTER_CLOSE = 7;
const UK_DAYS_BEFORE_PREVIEW = 35;

// Inclusion-time pre-window thresholds (rebuild-all-reviews.js + scoring-delta.js
// sim — parity by construction, both call evaluatePreWindowInclusion below).
// PRE_WINDOW_DAYS: off-Broadway / London markets, and the rebuild file-flagging
// pass for all categories. Tightened 90→60 (card 386637c5): no legitimate review
// publishes >60d before the earliest show date, and the standalone 21d/35d
// flagger above stays the fine-grained layer.
// PRE_WINDOW_DAYS_BROADWAY: Broadway embargo grace, unchanged.
const PRE_WINDOW_DAYS = 60;
const PRE_WINDOW_DAYS_BROADWAY = 14;

/**
 * Earliest plausible start of a production's run — the window anchor for the
 * pre-opening/date guard. Returns the MIN (not first-non-null) of previewDate /
 * previewsStartDate / openingDate so an out-of-order date (e.g. a stale
 * previewsStartDate recorded AFTER openingDate) can never push the window start
 * later than opening and mis-flag a genuine review filed around opening.
 * Defends against the inverted-date data bug surfaced 2026-06-17 (Three Houses:
 * previewsStartDate 2024-12-04 vs openingDate 2024-05-22). Pure; returns a
 * YYYY-MM-DD string or null.
 */
function earliestShowDate(show) {
  if (!show) return null;
  const cands = [show.previewDate, show.previewsStartDate, show.openingDate]
    .filter(Boolean)
    .map(String);
  if (cands.length === 0) return null;
  return cands.reduce((min, d) => (d < min ? d : min));
}

function evaluateDateGuard({ pubDate, show, outletId, priorRuns, tourLegs }) {
  // The show's own declared runs apply when the caller does not pass them, so
  // a review of a declared prior run (Amélie at The Other Palace, 2019) is not
  // read as out of window by a caller that forgot them (BRO-4884). Only an
  // omitted argument falls back: callers that must judge the current run alone
  // pass null or [] (the rebuild's stale-guard auto-clear, whose prior-run
  // clears belong to shouldAutoClearWrongProductionPriorRun and its operator /
  // CV refusals; flag-wrong-production-by-date, which counts its own skips).
  if (priorRuns === undefined && show) priorRuns = show.priorRuns;
  if (tourLegs === undefined && show) tourLegs = show.tourLegs;
  // NOTE: 'observer' deliberately excluded. observer.com is flagged
  // isDualMarket:true in outlet-registry.json — both NY Observer (US/Broadway
  // critics like David Cote) and The Observer UK share the outletId. Giving
  // them a 35d UK grace on WE shows would widen the wrongProduction window
  // in the wrong direction for the US-side reviews. Dual-market routing
  // handles them separately.
  const UK_TRUSTED_OUTLETS = new Set([
    'thestage', 'financialtimes', 'guardian', 'times-uk', 'sunday-times', 'telegraph',
    'standard', 'bbc', 'whatsonstage', 'independent',
  ]);
  const UK_MARKETS = new Set(['west-end', 'off-west-end']);

  const earliestStr = earliestShowDate(show);
  if (!earliestStr) return { flag: false, issue: null, diffDays: 0, daysAllowedBefore: DAYS_BEFORE_PREVIEW };

  const isUkMarket = UK_MARKETS.has(show.category) || UK_MARKETS.has(show.market);
  const isUkTrustedOutlet = outletId && UK_TRUSTED_OUTLETS.has(String(outletId).toLowerCase());
  const daysAllowedBefore = (isUkMarket && isUkTrustedOutlet) ? UK_DAYS_BEFORE_PREVIEW : DAYS_BEFORE_PREVIEW;

  const windowStart = new Date(earliestStr);
  windowStart.setDate(windowStart.getDate() - daysAllowedBefore);

  let windowEnd = null;
  if (show.closingDate) {
    windowEnd = new Date(show.closingDate);
    windowEnd.setDate(windowEnd.getDate() + DAYS_AFTER_CLOSE);
  }

  if (pubDate < windowStart) {
    // Production-continuity exemption: pubDate falls inside a declared
    // priorRuns/tourLegs window — legitimate coverage of an earlier run (or
    // tour stop) of THIS production, not a different one. Baked into the
    // pure decision function itself (rather than left to each caller to
    // remember) so no guard built on top of evaluateDateGuard can forget it
    // (BRO-222: the rebuild's reverse cross-market guard was exactly that
    // kind of forgotten caller).
    if (isWithinPriorRun(pubDate, priorRuns) || isWithinTourLeg(pubDate, tourLegs)) {
      return { flag: false, issue: null, diffDays: 0, daysAllowedBefore };
    }
    return {
      flag: true,
      issue: 'before_preview',
      diffDays: Math.round((windowStart - pubDate) / 86400000),
      daysAllowedBefore,
    };
  }
  if (windowEnd && pubDate > windowEnd) {
    if (isWithinPriorRun(pubDate, priorRuns) || isWithinTourLeg(pubDate, tourLegs)) {
      return { flag: false, issue: null, diffDays: 0, daysAllowedBefore };
    }
    return {
      flag: true,
      issue: 'after_close',
      diffDays: Math.round((pubDate - windowEnd) / 86400000),
      daysAllowedBefore,
    };
  }
  return { flag: false, issue: null, diffDays: 0, daysAllowedBefore };
}

/**
 * Pure decision for the dateless-revival wrongProduction guard.
 *
 * The dated date guards (above) only fire when a review HAS a publishDate; a
 * review with NO date escapes them entirely and defaults to includable. On a
 * much-produced title (Glengarry, Equus, War Horse), prior-production reviews
 * get mis-linked to the current production's dir by title-matching aggregators,
 * and the ones lacking a parsed date then score — polluting a fresh revival
 * with old coverage (Glengarry WE 2026 showed 2017 Playhouse reviews).
 *
 * SCOPE — pre-opening only. This guard fires ONLY while the current production
 * has NOT yet opened (opening date today-or-future, or status previews/
 * upcoming). The reason is correctness, not caution: before a production opens,
 * critics have not filed for it, so EVERY dateless review on a revival title is
 * necessarily mis-linked prior-production coverage. The instant a flag is
 * written it persists (the rebuild skips already-flagged files), so the hold
 * survives the previews→open flip; it only releases when a usable date or human
 * override arrives (see shouldAutoClearDatelessRevival).
 *
 * We deliberately do NOT fire post-opening. Once a show is open, genuine
 * reviews that merely failed date-parsing coexist with contamination, and a
 * date-only signal cannot separate them — e.g. Joe Turner's WSJ + Culture Sauce
 * reviews are dateless but real. A blunt post-opening hold would drop those
 * (verified 2026-06-17: 4/4 Joe Turner and 3/3 R&J dateless reviews were
 * genuine current-production coverage). Post-opening contamination is left to
 * the dated guards + content verification + URL-year cross-production guard.
 *
 * CV/LLM cannot be trusted to rescue here even pre-opening — the verifier
 * false-negatives same-title prior productions as valid/high-confidence
 * (cannot tell 2017 Glengarry from 2026 Glengarry from text alone), so the only
 * reliable rescue is a real in-window date or an explicit human clear.
 *
 * @param {object} args
 * @param {boolean} args.hasUsableDate - true if the review has any usable date
 *   (parsed publishDate OR a YYYYMMDD URL date). When true the dated guard owns
 *   the decision and this guard abstains.
 * @param {boolean} args.isMultiProductionTitle - true if the show's title has
 *   ≥2 productions in the dataset (a revival where mis-linking is possible).
 * @param {{ openingDate?: string, previewsStartDate?: string, status?: string }} args.show
 * @param {Date|string|null} [args.now] - reference "now" (defaults to current time)
 * @returns {{ flag: boolean, reason: string|null }}
 */
// Show Score prints "For a previous production" in place of a date when a
// critic review on a show's page belongs to an earlier staging. Ingest stores
// that string as publishDate, it parses to null, and so no date guard ever saw
// these rows (BRO-4884: A View from the Bridge West End 2024 carried the 2014
// Young Vic reviews; The Play That Goes Wrong Off-Broadway 2019 carried tour
// and Broadway reviews, two of them scored and live). A show with declared
// priorRuns or tourLegs abstains: there the earlier staging may be one we count.
const SHOW_SCORE_PREVIOUS_PRODUCTION_RE = /^\s*for a previous production\s*$/i;

function evaluateShowScorePreviousProduction({ review, show }) {
  const pd = review && review.publishDate;
  if (typeof pd !== 'string' || !SHOW_SCORE_PREVIOUS_PRODUCTION_RE.test(pd)) return { flag: false, reason: null };
  if (show && ((show.priorRuns || []).length || (show.tourLegs || []).length)) {
    return { flag: false, reason: 'prior_runs_declared' };
  }
  return { flag: true, reason: 'show_score_previous_production' };
}

function evaluateDatelessRevivalGuard({ hasUsableDate, isMultiProductionTitle, show, now }) {
  if (hasUsableDate) return { flag: false, reason: null };
  if (!isMultiProductionTitle) return { flag: false, reason: null };
  if (!show) return { flag: false, reason: null };

  const ref = now ? new Date(now) : new Date();
  if (isNaN(ref.getTime())) return { flag: false, reason: null };

  const opening = show.openingDate ? new Date(show.openingDate) : null;
  const openingValid = opening && !isNaN(opening.getTime());

  // "Not yet opened": opening date is today-or-future, OR (no opening date and
  // the show is not already open/closed), OR the show is still in previews/
  // upcoming. Anything that has demonstrably opened (a past openingDate, or
  // status open/closed) is OUT — post-opening we never blanket-hold.
  const isUpcomingStatus = show.status === 'previews' || show.status === 'upcoming';
  const notYetOpened = openingValid
    ? opening.getTime() >= ref.getTime()
    : (show.status !== 'open' && show.status !== 'closed');

  if (!isUpcomingStatus && !notYetOpened) return { flag: false, reason: null };

  return { flag: true, reason: 'dateless_pre_opening_revival' };
}

// BRO-8973: an announced show with no dates had no window, so every old article passed. 13 Mail pieces from
// 2021-2024 were filed on 2026 announcements through a common word ("Michael Fentiman's direction" -> Michael).
// It has not been staged, so an article older than this cannot review it.
const UNDATED_SHOW_ARTICLE_DAYS = 180;
function isBeforeUndatedShow(show, pubDate, now = Date.now()) {
  if (show.status !== 'announced' || show.openingDate || show.previewsStartDate) return false;
  if (now - pubDate.getTime() <= UNDATED_SHOW_ARTICLE_DAYS * 86400000) return false;
  return !isWithinPriorRun(pubDate, show.priorRuns) && !isWithinTourLeg(pubDate, show.tourLegs);
}

/**
 * True when an externally-fetched article's publication date falls outside THIS
 * production's window (before previews − grace, or after close + grace) and is NOT
 * within any declared priorRun.
 *
 * fetch-guardian-reviews.js uses this to refuse storing a prior-production article
 * body that the Guardian Open Platform API returns when a revival's stored URL still
 * points at an earlier production's slug — the 2026 Glengarry WE entry was served the
 * 2017 Christian Slater review this way, which then masqueraded as the current review
 * (correctly flagged wrongProduction, but the real 2026 review was never fetched).
 * Pure + deterministic (no I/O).
 *
 * @param {object} show - show record (previewsStartDate/openingDate/closingDate/category/priorRuns)
 * @param {string} dateStr - article publication date (YYYY-MM-DD or ISO 8601)
 * @returns {boolean}
 */
function isArticleOutsideProductionWindow(show, dateStr, { now = Date.now() } = {}) {
  if (!show || !dateStr) return false;
  const pubDate = new Date(dateStr);
  if (isNaN(pubDate.getTime())) return false;
  if (isBeforeUndatedShow(show, pubDate, now)) return true;
  const decision = evaluateDateGuard({ pubDate, show, outletId: 'guardian' });
  if (!decision.flag) return false;
  // priorRun coverage is legitimate same-production history, not contamination.
  if (isWithinPriorRun(pubDate, show.priorRuns)) return false;
  // tourLeg coverage is the same current production at a different venue stop.
  if (isWithinTourLeg(pubDate, show.tourLegs)) return false;
  return true;
}

/**
 * Pure inclusion-time pre-window decision — the single source of truth for
 * "is this review published implausibly far before the show's run?" used by
 * rebuild-all-reviews.js (main inclusion pass + duplicate-reference replica)
 * and the scoring-delta.js simulator. Before extraction (card 386637c5) each
 * site duplicated the threshold math, and the sim had already drifted (no
 * priorRuns exemption).
 *
 * The caller keeps ownership of the bypass fields that differ per site
 * (allowEarlyDate, routedFromShowId, long-run-WE exemption, manual clears) —
 * this predicate decides only the date-vs-window question.
 *
 * @param {object} args
 * @param {Date|null} args.pubDate - parsed review publish date
 * @param {Date|null} args.showEarliest - parsed earliest show date (see earliestShowDate)
 * @param {boolean} args.isFlexCategory - off-broadway or London market (90d legacy family)
 * @param {Array|null|undefined} args.priorRuns - show.priorRuns; a covered date is
 *   legitimate earlier-run coverage, never excluded here
 * @param {Array|null|undefined} args.tourLegs - show.tourLegs; a covered date is
 *   legitimate current-production coverage at another venue stop, never excluded here
 * @returns {{ exclude: boolean, daysBefore: number|null, threshold: number, reason: 'pre-window date'|'prior-run window'|'tour-leg window'|null }}
 */
function evaluatePreWindowInclusion({ pubDate, showEarliest, isFlexCategory, priorRuns, tourLegs }) {
  const threshold = isFlexCategory ? PRE_WINDOW_DAYS : PRE_WINDOW_DAYS_BROADWAY;
  if (!pubDate || isNaN(pubDate.getTime()) || !showEarliest || isNaN(showEarliest.getTime())) {
    return { exclude: false, daysBefore: null, threshold, reason: null };
  }
  const daysBefore = Math.ceil((showEarliest - pubDate) / 86400000);
  if (daysBefore <= threshold) {
    return { exclude: false, daysBefore, threshold, reason: null };
  }
  if (isWithinPriorRun(pubDate, priorRuns)) {
    return { exclude: false, daysBefore, threshold, reason: 'prior-run window' };
  }
  if (isWithinTourLeg(pubDate, tourLegs)) {
    return { exclude: false, daysBefore, threshold, reason: 'tour-leg window' };
  }
  return { exclude: true, daysBefore, threshold, reason: 'pre-window date' };
}

/**
 * Pure decision: is this review's publishDate a scoring-model year guess that
 * is provably one year early? Returns { corrected: 'YYYY-MM-DD', original }
 * or null.
 *
 * Background (BRO-4185, 2026-09-27): ensemble-scorer.ts fills a MISSING
 * publishDate with the scoring model's guess and stamps dateSource:
 * 'llm-scoring'. For posts whose text gives "September 25" with no year
 * (This Week in New York writes this way), the model guesses the PREVIOUS
 * year. The date guard then reads a review of a show that opened days ago as
 * "327 days before previews" and stamps wrongProduction, and the rebuild's
 * pre-window guard re-excludes it on every run. Delirium (twi-ny, scored 90),
 * Shifters, The Bathroom Attendant (twi-ny) and The Story (Islington Tribune)
 * were all lost this way.
 *
 * Only corrects when the evidence is decisive:
 *   - the date is the model's guess (dateSource 'llm-scoring'), never a date
 *     read from the page, a URL, JSON-LD or an archive;
 *   - the title has ONE production in the dataset and no priorRuns/tourLegs,
 *     so a review dated before that production existed cannot be about it:
 *     the date, not the review, is wrong. Revival titles are left alone (a
 *     year-old date there is plausibly a real prior-production review);
 *   - the same month/day one year later falls inside the run window;
 *   - the text was fetched inside the run window and the corrected date is
 *     not after the fetch (a review can't be fetched before it's published).
 *
 * @param {object} args
 * @param {object} args.review - review-text JSON (publishDate, dateSource, textFetchedAt|firstSeenAt)
 * @param {object} args.show - shows.json record
 * @param {boolean} args.isMultiProductionTitle
 * @returns {{ corrected: string, original: string } | null}
 */
function evaluateLlmYearMisdate({ review, show, isMultiProductionTitle }) {
  if (!review || !show || isMultiProductionTitle) return null;
  if (review.dateSource !== 'llm-scoring') return null;
  if ((show.priorRuns && show.priorRuns.length) || (show.tourLegs && show.tourLegs.length)) return null;
  const m = String(review.publishDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const DAY = 86400000;
  const pd = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const shifted = Date.UTC(+m[1] + 1, +m[2] - 1, +m[3]);
  if (new Date(shifted).getUTCDate() !== +m[3]) return null; // Feb 29 has no next-year twin
  const fetched = Date.parse(review.textFetchedAt || review.firstSeenAt || '');
  const earliestStr = earliestShowDate(show);
  if (Number.isNaN(fetched) || !earliestStr) return null;
  const winStart = Date.parse(earliestStr) - UK_DAYS_BEFORE_PREVIEW * DAY;
  const winEnd = show.closingDate ? Date.parse(show.closingDate) + DAYS_AFTER_CLOSE * DAY : Infinity;
  if (Number.isNaN(winStart)) return null;
  if (pd >= winStart) return null; // not early: nothing to correct
  const inWindow = t => t >= winStart && t <= winEnd;
  if (!inWindow(shifted) || !inWindow(fetched)) return null;
  if (shifted > fetched + DAY) return null;
  return { corrected: new Date(shifted).toISOString().slice(0, 10), original: review.publishDate };
}

/**
 * The date a date-guard note names (BRO-6702): the record's publishDate, else the
 * date the guard actually used (a full URL date for a file with no publishDate).
 * The note used to print "review undefined", which left wrong-production-autoclear
 * nothing to match a priorRuns window against.
 * @param {object} review - review-text JSON
 * @param {Date} pubDate - the date the guard evaluated
 * @returns {string}
 */
function guardNoteDate(review, pubDate) {
  if (review && review.publishDate) return String(review.publishDate);
  return pubDate instanceof Date && !isNaN(pubDate.getTime()) ? pubDate.toISOString().slice(0, 10) : 'unknown date';
}

const DATELINE_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * A full publication date printed at the top of the article text ("Tuesday, August 7
 * 2018", "Oct 25, 2024", "11 August 2019"). Only the first 400 characters are read, and
 * only a complete day-month-year, so a bare year or a run date ("until 6 September")
 * cannot match. Returns YYYY-MM-DD or null. BRO-5000.
 */
function textDateline(text) {
  if (typeof text !== 'string' || !text) return null;
  const head = text.slice(0, 400);
  const mon = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  const a = new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d{2})\\b`, 'i').exec(head);
  const b = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${mon},?\\s+((?:19|20)\\d{2})\\b`, 'i').exec(head);
  let mo; let day; let year;
  if (a && (!b || a.index <= b.index)) { mo = a[1]; day = +a[2]; year = +a[3]; }
  else if (b) { day = +b[1]; mo = b[2]; year = +b[3]; }
  else return null;
  const m = DATELINE_MONTHS.indexOf(mo.toLowerCase()) + 1;
  const t = Date.UTC(year, m - 1, day);
  if (!m || day < 1 || new Date(t).getUTCDate() !== day) return null;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * Every complete numeric date (dd/mm/yyyy or yyyy-mm-dd) in the first 600 characters
 * of the article text, as YYYY-MM-DD. Used by guardPublishDate to find a page byline
 * that disagrees with a widget/schedule date the scoring model copied (BRO-4198:
 * boxofficeradio "09 JUL 2024" radio-schedule line above a "18/09/2026" byline).
 */
function textNumericDates(text) {
  if (typeof text !== 'string' || !text) return [];
  const head = text.slice(0, 600);
  const out = [];
  const re = /\b(\d{1,2})[\/.](\d{1,2})[\/.]((?:19|20)\d{2})\b|\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/g;
  let m;
  while ((m = re.exec(head))) {
    const [y, mo, d] = m[4] ? [+m[4], +m[5], +m[6]] : [+m[3], +m[2], +m[1]];
    const t = Date.UTC(y, mo - 1, d);
    // Unambiguous day-first only (day > 12), and never a run/booking/updated stamp.
    if (d <= 12 && !m[4]) continue;
    const before = head.slice(Math.max(0, m.index - 25), m.index);
    const after = head.slice(m.index + m[0].length, m.index + m[0].length + 4);
    // Whole words only ("Toronto 18/09/2026" is a byline), and a dash marks a
    // range only after another date or a month ("By Jane Doe – 18/09/2026" is a
    // byline; "10 Sept – 18/09/2026" is a range).
    if (/(?:\b(?:updated|modified|edited|until|through|from|tickets?|previews?|on sale|runs?|to)|(?:\d|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?)\s*[-\u2013\u2014])\s*:?\s*$/i.test(before) || /^\s*[-\u2013\u2014]/.test(after)) continue;
    if (mo >= 1 && mo <= 12 && new Date(t).getUTCDate() === d) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Date the wrongProduction date guards should read for a review (BRO-4473).
 *
 * ensemble-scorer fills a MISSING publishDate with the model's guess
 * (dateSource 'llm-scoring'). A guess is never evidence a review belongs to
 * another production: WAOVW West End 2026 (opened 2026-10-01) got a review
 * dated 2024-10-01 (2y early) and the guards stamped wrongProduction +
 * contentTier invalid. evaluateLlmYearMisdate cannot help (skips revival
 * titles, shifts only +1y). So when the date is an LLM guess that sits BEFORE
 * the pre-window AND the text was fetched inside the run window, the fetch
 * date is the best evidence of "when this review exists": use it instead.
 * Content-based production checks still decide revival contamination.
 * Any non-llm dateSource (page, URL, JSON-LD, archive) is returned untouched.
 *
 * @param {object} review - review-text JSON
 * @param {object} show - shows.json record
 * @returns {{ publishDate: string|undefined, substituted: boolean, original?: string }}
 */
function guardPublishDate(review, show) {
  const orig = review && review.publishDate;
  const keep = { publishDate: orig, substituted: false };
  if (!review || !show || review.dateSource !== 'llm-scoring' || !orig) return keep;
  const m = String(orig).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return keep;
  const DAY = 86400000;
  const pd = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const fetched = Date.parse(review.textFetchedAt || review.firstSeenAt || '');
  const earliestStr = earliestShowDate(show);
  if (Number.isNaN(fetched) || !earliestStr) return keep;
  const winStart = Date.parse(earliestStr) - UK_DAYS_BEFORE_PREVIEW * DAY;
  const winEnd = show.closingDate ? Date.parse(show.closingDate) + DAYS_AFTER_CLOSE * DAY : Infinity;
  if (Number.isNaN(winStart) || pd >= winStart) return keep;
  if (fetched < winStart || fetched > winEnd) return keep;
  // BRO-5000: the fetch date is only a stand-in when the page prints no date. A dateline
  // before the run window (arias-with-a-twist, "through December 31" under a 2008 review;
  // horrible-histories "Tuesday, August 7 2018") is the page's own evidence and wins.
  // BRO-4198: a byline date inside the run window (and not after the fetch) outranks a
  // pre-window dateline: that dateline is a widget/schedule line, the byline is the post.
  // Only when the model's date is the text's own pre-window dateline (it copied the widget).
  const byline = textDateline(review.fullText) !== String(orig).slice(0, 10) ? undefined : textNumericDates(review.fullText).find(d => {
    const t = Date.parse(d);
    return t >= winStart && t <= winEnd && t <= fetched + DAY;
  });
  if (byline) return { publishDate: byline, substituted: true, original: orig, bylineFromText: true };
  const dateline = textDateline(review.fullText);
  if (dateline && Date.parse(dateline) < winStart) return { publishDate: dateline, substituted: false, original: orig, datelineFromText: true };
  return { publishDate: new Date(fetched).toISOString().slice(0, 10), substituted: true, original: orig };
}

module.exports = {
  textDateline,
  guardNoteDate,
  textNumericDates,
  guardPublishDate,
  evaluateLlmYearMisdate,
  evaluateDateGuard,
  evaluateDatelessRevivalGuard,
  evaluateCollectedBeforePreviews,
  shouldFlagCollectedBeforePreviews,
  collectedBeforePreviewsLib,
  evaluateShowScorePreviousProduction,
  earliestShowDate,
  isArticleOutsideProductionWindow,
  evaluatePreWindowInclusion,
  DAYS_BEFORE_PREVIEW,
  DAYS_AFTER_CLOSE,
  UK_DAYS_BEFORE_PREVIEW,
  PRE_WINDOW_DAYS,
  PRE_WINDOW_DAYS_BROADWAY,
};
