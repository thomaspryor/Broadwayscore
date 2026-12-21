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
  // Full verdict, with the sibling id the review clusters with (BRO-8229 flag
  // path names it in wrongProductionNote). Same inputs, same opt-outs as the
  // boolean veto below, so the flagger and the clear-veto can never disagree.
  function classify(data, show) {
    const none = { isClassA: false, sibId: null, thisDiff: null, sibDiff: null };
    if (!data || !show || data._auditAllowCrossMarket || !data.publishDate || !classAApplies(show)) return none;
    if (!siblings) {
      siblings = buildSiblingOpeningsMap(shows, parseDate);
      siblingIds = buildSiblingIdsMap(shows, parseDate);
    }
    const openings = siblings.get(show.id);
    if (!openings || !openings.length) return none;
    const v = classifyClassAContamination(parseDate(data.publishDate), parseDate(show.openingDate), openings);
    const ids = siblingIds.get(show.id) || [];
    return { isClassA: v.isClassA, sibId: v.sibIndex >= 0 ? (ids[v.sibIndex] || null) : null, thisDiff: v.thisDiff, sibDiff: v.sibDiff };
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
function shouldFlagClassALeak(data, { classA, laneHeld = false, humanCleared = false, dateUnreliable = false } = {}) {
  if (!data || !classA) return false;
  // A date that may describe another article (awaiting refetch after a url swap) or
  // that a model guessed is not evidence enough to exclude a review on its own.
  if (dateUnreliable || data.dateSource === 'llm-scoring') return false;
  if (data.wrongProduction === true || data.wrongShow === true) return false;
  if (laneHeld || humanCleared) return false;
  if (data.wrongProductionManualClear === true || data.wrongProductionOverride === true
    || data.wrongProductionCleared === true) return false;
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
  shouldFlagClassALeak,
  shouldReleaseClassALeakFlag,
  CLASS_A_FLAG_REASON,
  buildSiblingIdsMap,
  classAApplies,
  classifyClassAContamination,
  normalizeShowTitle,
  toEpoch,
  buildSiblingOpeningsMap,
  NEAR_SIBLING_DAYS,
  FAR_OWN_SHOW_DAYS,
};
