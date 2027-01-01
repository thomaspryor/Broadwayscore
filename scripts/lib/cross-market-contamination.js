'use strict';

/**
 * cross-market-contamination.js
 *
 * Single source of truth for the STRICT Category-A cross-market /
 * cross-production contamination predicate. A review is class-A contaminated
 * when its publishDate clusters with a same-title SIBLING production's opening
 * (within NEAR_SIBLING_DAYS) yet is far (> FAR_OWN_SHOW_DAYS) from its OWN
 * show's opening — i.e. the review almost certainly belongs to the sibling run,
 * not the folder it is filed under.
 *
 * Extracted per CLAUDE.md rule 15 (test-extraction) so the two callers cannot
 * drift:
 *   - scripts/audit-review-contamination.js — the zero-tolerance CI gate (class A).
 *   - scripts/fix-circular-duplicate-pairs.js — canonical selection, which must
 *     NEVER clear the duplicateOf of a class-A member (doing so un-suppressed a
 *     cross-market review and reddened main on 2026-07-12).
 *
 * Pure — no I/O. Accepts Date objects, epoch numbers, or null/undefined.
 */

const MS_PER_DAY = 86400000;

// A review dated within this many days of a same-title sibling's opening...
const NEAR_SIBLING_DAYS = 30;
// ...but more than this many days from its OWN show's opening is class-A.
const FAR_OWN_SHOW_DAYS = 180;

// Use the runtime router's title relation for the audit and fix-circular's
// sibling maps, so all three measure the same production families.
const { normalizeRoutingTitle: normalizeShowTitle } = require('./routing-title');

/**
 * Build a Map<showId, epoch[]> of same-title siblings' opening epochs.
 * @param {Array<{id:string,title:string,openingDate:*}>} shows
 * @param {(v:*)=>*} parseDate  date parser (returns Date|number|null)
 */
function buildSiblingOpeningsMap(shows, parseDate) {
  const byTitle = new Map();
  for (const s of shows) {
    if (!s || !s.id) continue;
    const t = normalizeShowTitle(s.title);
    if (!t) continue;
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(s);
  }
  const out = new Map();
  for (const s of shows) {
    if (!s || !s.id) continue;
    const t = normalizeShowTitle(s.title);
    const group = (t && byTitle.get(t)) || [];
    const openings = [];
    for (const sib of group) {
      if (sib.id === s.id) continue;
      const e = toEpoch(parseDate(sib.openingDate));
      if (Number.isFinite(e)) openings.push(e);
    }
    out.set(s.id, openings);
  }
  return out;
}

/** Coerce a Date | number | date-string | null into an epoch (ms), or NaN. */
function toEpoch(v) {
  if (v == null || v === '') return NaN; // guard "" — +"" is 0 (epoch 1970), not "no date"
  const n = +v; // +Date -> epoch, +number -> number
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Classify a review against the strict Category-A predicate.
 *
 * @param {Date|number|null} pubDate          the review's publishDate
 * @param {Date|number|null} showOpening      the folder show's openingDate
 * @param {Array<Date|number|null>} siblingOpenings same-title siblings' opening dates
 * @returns {{ isClassA: boolean, thisDiff: number|null, sibDiff: number|null, sibIndex: number }}
 *   isClassA — trips the gate; thisDiff / sibDiff — days from own / nearest-sibling
 *   opening (null when not computable); sibIndex — position of the nearest sibling
 *   in siblingOpenings (-1 if none), so a caller can map it back to a sibling id
 *   for reporting parity with the audit.
 */
function classifyClassAContamination(pubDate, showOpening, siblingOpenings) {
  const pub = toEpoch(pubDate);
  const own = toEpoch(showOpening);
  if (!Number.isFinite(pub) || !Number.isFinite(own) || !Array.isArray(siblingOpenings)) {
    return { isClassA: false, thisDiff: null, sibDiff: null, sibIndex: -1 };
  }
  let best = Infinity, bestIndex = -1;
  for (let i = 0; i < siblingOpenings.length; i++) {
    const e = toEpoch(siblingOpenings[i]);
    if (!Number.isFinite(e)) continue;
    const diff = Math.abs(pub - e) / MS_PER_DAY;
    if (diff < best) { best = diff; bestIndex = i; }
  }
  if (!Number.isFinite(best)) return { isClassA: false, thisDiff: null, sibDiff: null, sibIndex: -1 };
  const thisDiff = Math.abs(pub - own) / MS_PER_DAY;
  const isClassA = best <= NEAR_SIBLING_DAYS && thisDiff > FAR_OWN_SHOW_DAYS;
  return { isClassA, thisDiff, sibDiff: best, sibIndex: bestIndex };
}

/**
 * Category A compares a review's publishDate with the show's own opening and a
 * same-title sibling's opening. A touring production's reviews are published at
 * each stop, years after opening, so a new sibling opening near one stop's
 * reviews is a coincidence, not a leak (BRO-6114: Utah stop reviews of
 * harry-potter-tour-2024 flagged against the 2026 West End one-part production).
 */
function classAApplies(show) {
  return !!show && show.category !== 'tour' && show.market !== 'tour';
}

/**
 * BRO-10152: the same coincidence for a UK tour, stored as a regional show whose venue says it tours
 * (BRO-10023). Only inside the tour's own dates: London reviews filed on a tour page, dated before the
 * tour opened, are real leaks (Dear England). No closing date fails closed.
 */
function isUkTourStopReview(pubDate, show, parseDate) {
  if (!show || show.category !== 'regional' || !require('./market-label').isUkTourVenue(show.venue)) return false;
  const pub = toEpoch(parseDate(pubDate));
  // closingDate is midnight, so a review stamped later that day still counts.
  return pub >= toEpoch(parseDate(show.openingDate)) && pub < toEpoch(parseDate(show.closingDate)) + MS_PER_DAY;
}

/**
 * The one exemption question. Every caller of classifyClassAContamination asks it, or it hides tour reviews.
 * Callers that hold the review itself pass `{ data, shows }` so a New York re-review is recognised too.
 */
function isClassAExempt(show, pubDate, parseDate, { data = null, shows = null } = {}) {
  if (!classAApplies(show) || isUkTourStopReview(pubDate, show, parseDate)) return true;
  if (data && isVotedOwnRunReview({ ...data, publishDate: pubDate }, show, parseDate)) return true;
  if (!data || !shows || !data.fullText) return false;
  const title = normalizeShowTitle(show.title);
  const pub = toEpoch(parseDate(pubDate));
  let near = null, best = Infinity;
  for (const s of shows) {
    if (!s || s.id === show.id || normalizeShowTitle(s.title) !== title) continue;
    const diff = Math.abs(pub - toEpoch(parseDate(s.openingDate)));
    if (diff < best) { best = diff; near = s; }
  }
  return isNewYorkOwnRunReview({ ...data, publishDate: pubDate }, show, near, parseDate)
    || textNamesThisRunOnly({ ...data, publishDate: pubDate }, show, near);
}

/**
 * BRO-9677: New York Stage Review re-reviewed Anastasia and Come From Away on Broadway in the
 * weeks their national tours opened elsewhere. Adding the tour pages turned both real Broadway
 * reviews into "the tour's review" and hid them. A national tour or a regional run opening
 * during a long Broadway run is a coincidence when the review says where it was seen, so this
 * needs all of: a New York outlet, a date inside this Broadway run, this theater named as the
 * place in the text, no talk of a tour, and nothing naming the other run's theater or city.
 * Broadway and London pairs never qualify: London reviews routinely name the Broadway house.
 */
function isNewYorkOwnRunReview(data, show, sibling, parseDate) {
  if (!sibling || !['tour', 'regional'].includes(sibling.category)) return false;
  if (!namesOwnVenueInOwnRun(data, show, parseDate)) return false;
  const text = String(data.fullText);
  if (/\btour(s|ing)?\b|\bon the road\b/i.test(text)) return false;
  // "Curran Theatre, San Francisco, CA" -> the theater and the city. A tour's venue is only a label.
  const places = String(sibling.venue || '').split(',').map(p => baseVenue(p).trim()).filter(p => p.length > 3);
  if (sibling.category === 'regional' && !places.length) return false;
  return !places.some(p => text.toLowerCase().includes(p.toLowerCase()));
}

/**
 * BRO-10427: the same question the router asks when it files a review (market-routing textPicksShowOver). The Verdict's review
 * of the London Producers names the Garrick Theatre, and was quarantined because an
 * Illinois staging had opened four weeks before. Any outlet, but only a review someone added to this show by hand: for
 * scraped ones the stricter rules above and below stand. The text must not name the other run's house or city, and a tour
 * (whose reviews recall the home theatre) never qualifies.
 */
function textNamesThisRunOnly(data, show, sibling) {
  return Boolean(data && data.fullText) && (data.ingestOrigin === 'manual' || data.ingestSource === 'manual')
    && require('./market-routing').textPicksShowOver(data.fullText, show, sibling, data.publishDate);
}

let newYorkOutlets = null;
/** Outlets whose standing beat is Broadway. Lazy; an unreadable registry means no exemption. */
function isNewYorkOutlet(outletId) {
  if (!newYorkOutlets) {
    try {
      const reg = require('../../data/outlet-registry.json');
      newYorkOutlets = new Set(require('./standing-outlets').standingOutletIds(reg.outlets || reg, 'broadway'));
    } catch (e) {
      console.warn(`[class-a] outlet registry unreadable, New York re-reviews not recognised: ${e.message}`);
      newYorkOutlets = new Set();
    }
  }
  return newYorkOutlets.has(outletId);
}

function namesOwnVenueInOwnRun(data, show, parseDate) {
  if (!data || !data.fullText || !show || show.category !== 'broadway' || !isNewYorkOutlet(data.outletId)) return false;
  const pub = toEpoch(parseDate(data.publishDate));
  const start = toEpoch(parseDate(show.previewsStartDate || show.openingDate));
  // No closing date is an open-ended run only while the show is actually open.
  const end = show.closingDate ? toEpoch(parseDate(show.closingDate)) + MS_PER_DAY : (show.status === 'open' ? Infinity : NaN);
  if (!(pub >= start && pub < end)) return false;
  const venue = String(show.venue || '').trim();
  if (baseVenue(venue).length < 4 || /^(the )?broadway\b/i.test(venue)) return false; // "Broadway Theatre" is not a place name in prose
  // "Studio 54" has no Theatre to look for; every other name must be followed by it.
  const suffix = baseVenue(venue) === venue ? '' : '\\s+(?:Theatre|Theater)';
  const name = baseVenue(venue).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\bat (?:the )?(?:Broadway['’]s )?${name}${suffix}\\b`, 'i').test(String(data.fullText));
}

/**
 * BRO-9676: a class-A date clash that is a coincidence. Time Out re-reviewed the
 * Bridge Theatre Guys and Dolls 398 days into its run, 4 days before an unrelated
 * Illinois revival opened. Dates alone cannot tell the two apart, so this needs both:
 * the date inside this show's own closed run, and a high-confidence content check that
 * read this show's venue, not the sibling's, in the text. Any missing piece keeps the
 * strict verdict (a wrong closingDate on a same-venue annual show must still trip it).
 */
function isVerifiedOwnRunReview(data, show, sibling, parseDate) {
  if (isNewYorkOwnRunReview(data, show, sibling, parseDate) || isVotedOwnRunReview(data, show, parseDate)
    || textNamesThisRunOnly(data, show, sibling)) return true;
  const cv = data && data.contentVerification;
  if (!cv || cv.isValid !== true || cv.confidence !== 'high' || cv.wrongProduction !== false
    || cv.wrongArticle === true || !cv.reviewedVenue) return false;
  // A clearer that overrules a verdict rewrites it to valid but keeps the old confidence and
  // venue ("Superseded by ..."): that is not a positive check. Nor is a check of older text.
  if (/^\s*Superseded by/i.test(String(cv.reasoning || ''))) return false;
  if (!data.fullText || !cv.contentHash || cv.contentHash !== require('./content-verifier').contentHash(data.fullText)) return false;
  if (!show || !show.venue || !sibling || !sibling.venue) return false;
  const pub = toEpoch(parseDate(data.publishDate));
  const start = toEpoch(parseDate(show.previewsStartDate || show.openingDate));
  const end = toEpoch(parseDate(show.closingDate));
  if (!(pub >= start && pub <= end)) return false; // NaN on either side fails closed
  const { venuesMatch } = require('./deduplication');
  return venuesMatch(cv.reviewedVenue, show.venue) && !venuesMatch(cv.reviewedVenue, sibling.venue);
}

/**
 * BRO-9676 (2026-12-30): the model vote read the article and put it on this page (settle-hidden-sibling-reviews.js,
 * settle-held-out-reviews.js), and the date rule then called three of its answers leaks. A vote about this exact url
 * and text beats a date coincidence, but only inside a run whose end is known: The Constant Wife was voted onto the
 * RSC's Stratford page, which has no closing date, when the reviews were of the later tour.
 */
function isVotedOwnRunReview(data, show, parseDate) {
  if (!show || !require('./approved-fix-flag').votedReviewOfThisRun(data, show.id)) return false;
  const pub = toEpoch(parseDate(data.publishDate));
  const start = toEpoch(parseDate(show.previewsStartDate || show.openingDate));
  const end = show.closingDate ? toEpoch(parseDate(show.closingDate)) + MS_PER_DAY : (show.status === 'open' ? Infinity : NaN);
  return pub >= start && pub < end;
}

/**
 * BRO-9676: does this sibling's page cover the declared earlier run (priorRuns / tourLegs)
 * that holds the review's date? Class A alone only says some same-title show opened nearby,
 * which an unrelated revival also satisfies.
 */
function siblingCoversDeclaredRun(pubDate, show, sibling, parseDate) {
  const pub = toEpoch(parseDate(pubDate));
  const sibOpen = toEpoch(parseDate(sibling && sibling.openingDate));
  if (!show || !Number.isFinite(pub) || !Number.isFinite(sibOpen)) return false;
  const near = NEAR_SIBLING_DAYS * MS_PER_DAY;
  return (require('./declared-runs').declaredRunsForPrompt(show) || []).some(run => {
    const open = toEpoch(parseDate(run.openingDate));
    const close = toEpoch(parseDate(run.closingDate));
    return pub >= open - near && pub <= close + near && Math.abs(sibOpen - open) <= near
      && require('./deduplication').venuesMatch(baseVenue(run.venue), baseVenue(sibling.venue));
  });
}
// "Barbican Theatre" (our declared run) and "Barbican Centre" (the listing) are one building.
const baseVenue = (v) => String(v || '').replace(/\s+(theatre|theater|centre|center)\s*$/i, '');

/**
 * Build a `(reviewData, show) => boolean` class-A check for callers that decide
 * per file whether a human-approval bypass (allowCrossMarket / allowEarlyDate)
 * may strip a wrongProduction flag (BRO-8229). Sibling openings are computed
 * once, lazily, from `shows`. `_auditAllowCrossMarket` (the audit's own manual
 * allowlist) opts a file out, exactly as the audit and the write guard do.
 *
 * @param {Array<object>} shows  shows.json entries
 * @param {(v:*)=>*} parseDate   date parser
 * @returns {(data:object, show:object)=>boolean}
 */
function makeClassAVeto(shows, parseDate) {
  let siblings = null;
  let siblingIds = null;
  let byId = null;
  // Full verdict, with the sibling id the review clusters with (BRO-8229 flag
  // path names it in wrongProductionNote). Same inputs, same opt-outs as the
  // boolean veto below, so the flagger and the clear-veto can never disagree.
  function classify(data, show) {
    const none = { isClassA: false, sibId: null, thisDiff: null, sibDiff: null, declaredRunHasPage: false };
    if (!data || !show || data._auditAllowCrossMarket || !data.publishDate || !classAApplies(show)) return none;
    if (!siblings) {
      siblings = buildSiblingOpeningsMap(shows, parseDate);
      siblingIds = buildSiblingIdsMap(shows, parseDate);
      byId = new Map(shows.filter(s => s && s.id).map(s => [s.id, s]));
    }
    const openings = siblings.get(show.id);
    if (!openings || !openings.length) return none;
    const v = classifyClassAContamination(parseDate(data.publishDate), parseDate(show.openingDate), openings);
    const ids = siblingIds.get(show.id) || [];
    const sibling = byId.get(ids[v.sibIndex]);
    if (v.isClassA && (isUkTourStopReview(data.publishDate, show, parseDate) || isVerifiedOwnRunReview(data, show, sibling, parseDate))) v.isClassA = false;
    const declaredRunHasPage = v.isClassA && siblingCoversDeclaredRun(data.publishDate, show, sibling, parseDate);
    return { isClassA: v.isClassA, sibId: v.sibIndex >= 0 ? (ids[v.sibIndex] || null) : null, thisDiff: v.thisDiff, sibDiff: v.sibDiff, declaredRunHasPage };
  }
  function isClassAContaminated(data, show) {
    return classify(data, show).isClassA;
  }
  isClassAContaminated.classify = classify;
  return isClassAContaminated;
}

/**
 * Map<showId, siblingId[]> aligned index-for-index with buildSiblingOpeningsMap
 * (same grouping, same skip of siblings with no parseable opening), so a
 * classifyClassAContamination sibIndex maps back to a show id.
 */
function buildSiblingIdsMap(shows, parseDate) {
  const byTitle = new Map();
  for (const s of shows) {
    if (!s || !s.id) continue;
    const t = normalizeShowTitle(s.title);
    if (!t) continue;
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(s);
  }
  const out = new Map();
  for (const s of shows) {
    if (!s || !s.id) continue;
    const t = normalizeShowTitle(s.title);
    const group = (t && byTitle.get(t)) || [];
    const ids = [];
    for (const sib of group) {
      if (sib.id === s.id) continue;
      if (Number.isFinite(toEpoch(parseDate(sib.openingDate)))) ids.push(sib.id);
    }
    out.set(s.id, ids);
  }
  return out;
}

function isSupersededPriorRunClear(data) {
  // clear-stale-wrong-production-flags.js clears a review "dated inside a declared earlier
  // run/tour leg" of this show. Once that run has a page of its own (the caller checks:
  // classify().declaredRunHasPage) the review belongs there, so the clear no longer holds
  // (BRO-9676), unless an approved fix or a lock has since confirmed it.
  if (!data || data.wrongProductionOverrideSetBy !== 'clear-stale-wrong-production-flags.js') return false;
  const { canChangeApprovedField } = require('./approved-fix-writer-guards');
  if (!canChangeApprovedField(data, 'wrongProduction', true) || !canChangeApprovedField(data, 'wrongProductionManualClear', null)) return false;
  return /dated inside a declared earlier run\/tour leg/.test(
    String(data.wrongProductionOverrideReason || data.wrongProductionClearedNote || ''));
}

/**
 * BRO-8229 (flag side). Should the rebuild stamp wrongProduction on this file
 * because it is a strict class-A leak (dated next to a same-title sibling run,
 * far from its own)? The clear side was closed by the veto above; this closes
 * the other half: a NEW or newly-dated file that no date guard catches (the
 * show's own window is open-ended or wrong, e.g. a 2023 regional run whose
 * closingDate was copied from the 2026 run) used to stay live until a human
 * moved it, and the zero-tolerance audit gate stayed red the whole time.
 *
 * allowCrossMarket / allowEarlyDate are deliberately NOT exemptions (same
 * reasoning as the veto: a reroute/early-date rescue never approved showing a
 * sibling run's review). Human verdicts and opening-night lane holds are.
 * `_auditAllowCrossMarket` is handled inside classify().
 *
 * @param {object} data review file
 * @param {{classA:boolean, laneHeld?:boolean, humanCleared?:boolean}} ctx
 */
function shouldFlagClassALeak(data, { classA, laneHeld = false, humanCleared = false, dateUnreliable = false, declaredRunHasPage = false } = {}) {
  if (!data || !classA) return false;
  // A date that may describe another article (awaiting refetch after a url swap) or
  // that a model guessed is not evidence enough to exclude a review on its own.
  // A superseded prior-run clear was itself granted on this date, so the date is good enough.
  const superseded = declaredRunHasPage && isSupersededPriorRunClear(data);
  if (dateUnreliable || (data.dateSource === 'llm-scoring' && !superseded)) return false;
  if (data.wrongProduction === true || data.wrongShow === true) return false;
  if (laneHeld || humanCleared) return false;
  if (data.wrongProductionCleared === true) return false;
  if (!superseded && (data.wrongProductionManualClear === true || data.wrongProductionOverride === true)) return false;
  return true;
}

/**
 * Release our own flag once the file is no longer class A (a sibling's
 * openingDate was corrected, the sibling was removed, or the file was given
 * `_auditAllowCrossMarket`). Only touches flags this guard wrote.
 */
function shouldReleaseClassALeakFlag(data, { classA, computable = false, held = false }) {
  if (!data || data.wrongProduction !== true || data.wrongProductionReason !== CLASS_A_FLAG_REASON) return false;
  if (held || classA) return false; // a human verdict on the flag outranks this guard
  // Release on affirmative evidence only: the audit's own allowlist, or a classification
  // that could actually be computed (both dates and a sibling opening present) and
  // came back clean. A missing/unparseable date or a vanished sibling is not proof.
  return data._auditAllowCrossMarket === true || computable === true;
}

const CLASS_A_FLAG_REASON = 'class-a-sibling-run';

module.exports = {
  makeClassAVeto,
  isVerifiedOwnRunReview,
  isNewYorkOwnRunReview,
  isVotedOwnRunReview,
  siblingCoversDeclaredRun,
  isSupersededPriorRunClear,
  shouldFlagClassALeak,
  shouldReleaseClassALeakFlag,
  CLASS_A_FLAG_REASON,
  buildSiblingIdsMap,
  classAApplies,
  isUkTourStopReview,
  isClassAExempt,
  classifyClassAContamination,
  normalizeShowTitle,
  toEpoch,
  buildSiblingOpeningsMap,
  NEAR_SIBLING_DAYS,
  FAR_OWN_SHOW_DAYS,
};
