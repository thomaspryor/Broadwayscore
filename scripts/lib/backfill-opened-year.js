// BRO-9312: which shows the undated-date sweep covers. Pure helpers so the CLI and its test share one rule.

/** Parse "2026" or "2025,2026" into a Set of 4-digit year strings; null when empty or invalid. */
function parseOpenedYears(value) {
  if (!value) return null;
  const years = String(value).split(',').map((s) => s.trim()).filter(Boolean);
  if (!years.length || years.some((y) => !/^\d{4}$/.test(y))) return null;
  return new Set(years);
}

/** True when the show's openingDate year is in the set (a null set matches every show). */
function showOpenedIn(show, years) {
  if (!years) return true;
  return !!show && years.has(String(show.openingDate || '').slice(0, 4));
}

const FREE_RETRY_DAYS = 30;

/**
 * When the page-date readers (html-publish-date.js, printed-dateline.js) last learned a new page shape. A failed
 * attempt from before this says nothing about today's reader, so free runs try the page again. Move it forward
 * whenever a reader learns a shape; without that the pages it can now read wait up to FREE_RETRY_DAYS.
 */
const READER_SINCE = '2026-12-30T20:00:00Z';

/** True when a free-only run failed on this file less than FREE_RETRY_DAYS ago, with today's reader (BRO-9312). Paid runs ignore it. */
function freeAttemptFresh(iso, now = Date.now(), readerSince = READER_SINCE) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t) || t < Date.parse(readerSince)) return false;
  return now - t < FREE_RETRY_DAYS * 86400000;
}

/**
 * Should the undated sweep pass over this file because of an earlier failed attempt?
 *   - 'no-free-source' was stamped by free-only runs on the PAID marker until 2026-12-15 (110 files): it is a free
 *     attempt, so a free run retries it like any other free attempt. A paid run is still blocked, as before.
 *   - 'no-date-in-html' from before READER_SINCE: a free run reads the page again, a paid run does not.
 */
function attemptBlocksSweep(data, { freeOnly = false, now = Date.now(), readerSince = READER_SINCE } = {}) {
  const at = data.dateBackfillAttempted;
  const wasFree = data.dateBackfillAttemptReason === 'no-free-source';
  if (at && !wasFree) {
    const oldReader = data.dateBackfillAttemptReason === 'no-date-in-html' && Date.parse(at) < Date.parse(readerSince);
    if (!freeOnly || !oldReader) return true;
  }
  // A paid run never re-buys a page on the old marker: it records no failure, so it would pay every time.
  if (!freeOnly) return !!at;
  return freeAttemptFresh(data.dateBackfillFreeAttempted, now, readerSince) || (wasFree && freeAttemptFresh(at, now, readerSince));
}

/**
 * Is this record out of the site because of its flags? A wrongProduction / wrongShow flag a person overruled
 * (override or manual clear) is live, so it needs its date like any other: the raw flag kept seven live reviews
 * out of every sweep.
 */
function flaggedOut(data) {
  const { shouldSkipWrongProductionAudit, wrongShowExplicitlyCleared } = require('./review-guards');
  return !!((data.wrongProduction && !shouldSkipWrongProductionAudit(data)) || (data.wrongShow && !wrongShowExplicitlyCleared(data)));
}

module.exports = { parseOpenedYears, showOpenedIn, freeAttemptFresh, attemptBlocksSweep, flaggedOut, FREE_RETRY_DAYS, READER_SINCE };
