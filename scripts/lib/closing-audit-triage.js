'use strict';
/**
 * closing-audit-triage.js (BRO-7275)
 *
 * Which closing-date audit findings deserve a review card, and when a press
 * announcement is strong enough to settle one. Replayed against every
 * "Closing date audit: N shows need review" finding of 2026-10-05..12-13
 * (tests/unit/closing-audit-triage.test.mjs): most of them said nothing was wrong.
 *
 * What the evidence actually means:
 *   - broadway.com sells about 157-160 days ahead. A schedule that stops there
 *     is the edge of the on-sale window, not a closing (Operation Mincemeat,
 *     stored 2028-01-16, schedule ends 2027-05-20).
 *   - The schedule is a LOWER bound on the run. Press naming a final performance
 *     later than the last date on sale agrees with it (Schmigadoon: three outlets
 *     said June 13, tickets on sale to May 16). The old rule wanted the two within
 *     7 days, so an announced date never got applied and a card was filed.
 *   - A star's last night is not the show's ("Bowen Yang will continue his run").
 *   - After an early closing is announced the calendar keeps the cancelled weeks for
 *     a while (Galileo: closes January 10, on sale to January 24).
 */

const { AMBIGUOUS_DELTA_THRESHOLD_DAYS, MAX_AUTO_EXTENSION_DAYS } = require('./closing-date-evidence');
const { possiblyClosedPressAgreement } = require('./closing-audit-classify');

const BOOKING_HORIZON_MIN_DAYS = 150;
// An extension seen only on the ticket calendar waits until the stored close is
// this near. The audit runs daily, so press or TodayTix normally settles it first.
const EXTENSION_CARD_WITHIN_DAYS = 45;
// Months on sale past the stored close is a wrong date on the site now, not a wait.
const SMALL_EXTENSION_MAX_DAYS = 45;
const PRESS_CONFIRMS_STORED_DAYS = 7;
// Press and the calendar this close name the same last performance.
const PRESS_CALENDAR_TOLERANCE_DAYS = 7;
// How far past an announced close the calendar may still list cancelled weeks.
const CANCELLED_WEEKS_MAX_DAYS = 45;
// Still on sale past an announced close this near: cancelled weeks would be gone by
// now, so it may be a late extension. Someone looks before the show is marked closed.
const ANNOUNCED_CLOSE_RECHECK_DAYS = 7;

function days(a, b) {
  return Math.round((new Date(a) - new Date(b)) / 86400000);
}

/** broadway.com and orlando.broadway.com are one publisher. */
function publisherOf(url) {
  try {
    const parts = new URL(url).hostname.toLowerCase().split('.');
    return parts.slice(/^(co|org)\.uk$/.test(parts.slice(-2).join('.')) ? -3 : -2).join('.');
  } catch {
    return '';
  }
}

/** True when the sentence dates a performer's stint, not the show's run. */
function isCastRunQuote(quote) {
  const q = String(quote || '');
  return /\b(?:his|her)\s+(?:[\w-]+\s+){0,3}(?:run|engagement|stint|role|(?:final|last) (?:performance|show|bow))\b/i.test(q)
    || /\btheir\s+(?:[\w-]+\s+){0,3}(?:stint|role)\b/i.test(q);
}

/**
 * True when the sentence itself dates the SHOW's run. Stricter than "not a cast run":
 * only its final performance, closing date or "extends its run" counts, because
 * a date is written to the site on this, so "Jane Smith will play the role through
 * June 13" must fail even though it says nothing like "her run".
 */
function isShowRunQuote(quote) {
  const q = String(quote || '');
  if (isCastRunQuote(q) || /\b(?:role|cast|star|steps?|stepping|joins?|joining)\b|\bas [A-Z]/.test(q)) return false;
  return /\bits (?:\w+ )?final (?:broadway )?(?:performance|bow)\b|\bclos(?:e|es|ing) (?:on|date)\b|\bextends? its (?:\w+ )?run\b/i.test(q);
}

/** Did the stored date come from an announcement of the final performance? */
function isAnnouncedClose(source) {
  return /\bfinal performance\b|\bto close\b|\bwill close\b|\bclosing (?:date|announcement|notice)\b/i.test(source || '');
}

function isCastRunCluster(sources) {
  return Array.isArray(sources) && sources.length > 0 && sources.every(s => isCastRunQuote(s && s.quote));
}

const MONTH = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * The newest day we know the stored close was checked: closingDateUpdatedAt, or a
 * later day named in closingDateSource ("Playbill (Dec 16, 2026): ..."). Hand fixes
 * often leave the stamp alone. Days after today are performance dates, not checks.
 * @returns {string|null} YYYY-MM-DD
 */
function storedCloseAsOf({ updatedAt, source, todayStr }) {
  const found = [String(updatedAt || '').slice(0, 10)];
  const text = String(source || '');
  for (const m of text.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) found.push(m[1]);
  for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2}),? (\d{4})\b/gi)) {
    found.push(`${m[3]}-${String(MONTH[m[1].toLowerCase()]).padStart(2, '0')}-${m[2].padStart(2, '0')}`);
  }
  return found.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= todayStr).sort().pop() || null;
}

/** Published after the stored close was last checked. Unknown on either side: no. */
function isNewerThanStored(source, storedAsOf) {
  return !!(source && source.publishedAt && storedAsOf && source.publishedAt > storedAsOf);
}

/**
 * Press names a later close than stored, and tickets are already on sale past the
 * stored date but not past the press date: both signals agree the run was extended.
 * Needs two different publishers whose sentence is about the show, both published
 * after the stored date was checked, and never replaces an announced final performance.
 */
function pressExtensionAgreement({ stored, storedSource, storedAsOf, latestScheduled, pressDate, sources }) {
  if (!stored || !latestScheduled || !pressDate || isAnnouncedClose(storedSource)) return false;
  if (!(days(latestScheduled, stored) > 0)) return false;
  const gain = days(pressDate, stored);
  if (!(gain > 0 && gain <= MAX_AUTO_EXTENSION_DAYS)) return false;
  if (!(days(pressDate, latestScheduled) >= 0)) return false;
  const showSources = (sources || []).filter(s => s && (!s.date || s.date === pressDate) && isShowRunQuote(s.quote) && isNewerThanStored(s, storedAsOf));
  return new Set(showSources.map(s => publisherOf(s.url)).filter(Boolean)).size >= 2;
}

/**
 * May the date press names be written over the stored one? The only place the audit
 * decides that; everything else goes to review as a tripleSignalConflict.
 * @param {object} row - ambiguous row (stored, storedSource, storedAsOf, latestScheduled, action, missingScheduleKind)
 * @param {{date: string, sources: object[]}} discovery
 * @returns {{apply: boolean, reason: string, dayDelta: number|null}}
 */
function decidePressWrite(row, discovery, { todayStr }) {
  const { date: pressDate, sources } = discovery;
  const possiblyClosed = row.action === 'POSSIBLY_CLOSED_NEEDS_REVIEW';
  const dayDelta = possiblyClosed || !row.latestScheduled ? null : Math.abs(days(pressDate, row.latestScheduled));
  const no = reason => ({ apply: false, reason, dayDelta });
  if (isCastRunCluster(sources)) return no('a-performer-not-the-show');
  if (row.stored && pressDate !== row.stored) {
    // Either direction, an old story can look like a new one: an extension story while the
    // cancelled weeks are still on the calendar, or a closing story from before the run was
    // extended while tickets are on sale only to about that date. Publication dates decide.
    if (isAnnouncedClose(row.storedSource)) return no('stored-close-was-announced');
    const fresh = (sources || []).some(s => (!s.date || s.date === pressDate) && isNewerThanStored(s, row.storedAsOf) && !isCastRunQuote(s.quote));
    if (!fresh) return no('press-not-newer-than-stored');
  }
  if (possiblyClosed) {
    // No schedule date exists: the missing page is itself the second signal, so
    // press must name an earlier close (and a past one for a removed page).
    return possiblyClosedPressAgreement(row.stored, pressDate, { kind: row.missingScheduleKind, todayStr })
      ? { apply: true, reason: 'press-confirms-closed', dayDelta } : no('press-does-not-confirm-closed');
  }
  if (dayDelta === null) return no('no-schedule-date');
  const gain = row.stored ? days(pressDate, row.stored) : 0;
  if (gain > 0 && (gain > MAX_AUTO_EXTENSION_DAYS || row.action === 'EXTENSION_EXCEEDS_CAP_NEEDS_REVIEW')) return no('extension-over-cap');
  // A calendar that stops at the edge of the on-sale window is no second signal for an earlier close.
  if (gain < 0 && days(row.latestScheduled, todayStr) >= BOOKING_HORIZON_MIN_DAYS) return no('calendar-ends-at-booking-horizon');
  if (dayDelta <= PRESS_CALENDAR_TOLERANCE_DAYS) return { apply: true, reason: 'press-matches-calendar', dayDelta };
  // The calendar is a lower bound: press may name a close tickets are not on sale for yet.
  return pressExtensionAgreement({ ...row, pressDate, sources })
    ? { apply: true, reason: 'press-extends-past-calendar', dayDelta } : no('press-and-calendar-disagree');
}

/**
 * @param {object} row - one ambiguous row from audit-closing-dates.js, after the press pass
 * @param {{todayStr: string}} opts
 * @returns {{card: boolean, reason: string}}
 */
function triageClosingFinding(row, { todayStr }) {
  if (row.tripleSignalWriteFailed) return { card: true, reason: 'confirmed-date-not-written' };
  // A story repeating the stored date can predate the change, so it never outweighs
  // a missing page or a schedule that stops short (below).
  if (row.action === 'POSSIBLY_CLOSED_NEEDS_REVIEW') return { card: true, reason: 'possibly-closed' };

  const conflict = row.tripleSignalConflict;
  const press = conflict && conflict.pressDate && !isCastRunCluster(conflict.sources) ? conflict.pressDate : null;
  const pressConfirmsStored = !!press && !!row.stored && Math.abs(days(press, row.stored)) <= PRESS_CONFIRMS_STORED_DAYS;
  if (press && !pressConfirmsStored) return { card: true, reason: 'press-names-another-date' };

  // A real early closing 150-160 days out is only delayed, not lost: its date stays
  // put while the horizon moves on a day each day, so it is carded within a week or so.
  if (row.action === 'NEEDS_HUMAN_REVIEW') {
    return days(row.latestScheduled, todayStr) >= BOOKING_HORIZON_MIN_DAYS
      ? { card: false, reason: 'schedule-ends-at-booking-horizon' }
      : { card: true, reason: `schedule-ends-over-${AMBIGUOUS_DELTA_THRESHOLD_DAYS}d-early` };
  }

  const looksLikeCancelledWeeks = days(row.latestScheduled, row.stored) <= CANCELLED_WEEKS_MAX_DAYS
    && days(row.stored, todayStr) > ANNOUNCED_CLOSE_RECHECK_DAYS;
  if (pressConfirmsStored && looksLikeCancelledWeeks) return { card: false, reason: 'press-confirms-stored-date' };
  if (isAnnouncedClose(row.storedSource) && looksLikeCancelledWeeks) return { card: false, reason: 'stored-date-is-an-announced-final-performance' };
  if (row.stored && days(row.stored, todayStr) > EXTENSION_CARD_WITHIN_DAYS
    && days(row.latestScheduled, row.stored) <= SMALL_EXTENSION_MAX_DAYS) {
    return { card: false, reason: 'extension-unannounced-stored-close-far-off' };
  }
  return { card: true, reason: 'on-sale-past-a-near-stored-close' };
}

module.exports = {
  triageClosingFinding,
  decidePressWrite,
  storedCloseAsOf,
  pressExtensionAgreement,
  isCastRunQuote,
  isCastRunCluster,
  isShowRunQuote,
  isAnnouncedClose,
  publisherOf,
  BOOKING_HORIZON_MIN_DAYS,
  EXTENSION_CARD_WITHIN_DAYS,
};
