'use strict';
/**
 * we-closing-audit-decision.js (BRO-7275)
 *
 * What audit-we-closing-dates.js does with one fetched booking page: the whole
 * decision, no network, so every route to a WRITE is testable. An EXTENSION is the
 * only action the audit writes (routeWeAuditResult), and a westendtheatre.com page
 * earns it only when the page is provably about our run: same theatre, a date range
 * that has not started after ours ends, and one end date.
 */

const { classifyMissingSchedule } = require('./closing-audit-classify');
const { classifyWeClosingDelta } = require('./we-closing-date-classify');
const { otherProductionReason, identityDoubt } = require('./wet-page-evidence');

const AMBIGUOUS_DELTA_THRESHOLD_DAYS = 30;
const MAX_AUTO_EXTENSION_DAYS = 180;
// Mirrors audit-closing-dates.js's POSSIBLY_CLOSED_MIN_DAYS: a page that no
// longer confirms the show (or confirms it with no bookable date) is only a
// meaningful "possibly closed" signal if the show claims to still be running
// for a clear stretch. Below this, an empty page during a show's final days
// is normal (last performances sell out / drop off the booking site).
const POSSIBLY_CLOSED_MIN_DAYS = 5;
const SAME_RUN_TOLERANCE_DAYS = 7;

/**
 * @param {object} o
 * @param {object} o.show - shows.json record
 * @param {{url: string, source: string}} o.resolved
 * @param {{date: string|null, kind?: string, quote?: string}} o.extraction
 * @param {object} o.run - parseWetRun(page text)
 * @param {boolean} o.allowlisted - stored date verified by hand
 * @param {string} o.todayStr
 * @returns {object} audit row; `otherProduction` is set when the page must be forgotten
 */
function decideWeRow({ show, resolved, extraction, run, allowlisted, todayStr }) {
  const stored = show.closingDate || null;
  const isWet = resolved.source === 'westendtheatre.com';
  const base = { id: show.id, name: show.name, stored, url: resolved.url, urlSource: resolved.source };
  const delta = extraction.date && stored
    ? Math.round((new Date(extraction.date) - new Date(stored)) / 86400000) : null;

  // A page about another production of the title says nothing about this one.
  // A date that agrees with ours is kept.
  const agreesWithStored = delta !== null && Math.abs(delta) <= SAME_RUN_TOLERANCE_DAYS;
  const otherProduction = isWet && !agreesWithStored ? otherProductionReason(run, show) : null;
  if (otherProduction) {
    return { ...base, action: 'ERROR', reason: `wet_page_is_another_production: ${otherProduction}`, otherProduction };
  }

  if (!extraction.date) {
    // 'title_mismatch' (page fetched but doesn't confirm the show) maps straight onto
    // classifyMissingSchedule's own kind vocabulary; 'no_date_found' (page confirms the
    // show but has no anchored date) is the WE analogue of Broadway's 'empty_schedule',
    // which the classifier string-matches, so it is reused verbatim.
    const kind = extraction.kind === 'title_mismatch' ? 'title_mismatch' : 'empty_schedule';
    const verdict = classifyMissingSchedule({
      closingDate: stored,
      todayStr,
      minDays: POSSIBLY_CLOSED_MIN_DAYS,
      allowlisted,
      kind,
      openingDate: show.openingDate || null,
      // A westendtheatre.com page is not a calendar: only "No longer booking" means
      // closed. Unknown layout or another site: undefined, so it is still reviewed.
      closedMarker: isWet && run.found ? run.noLongerBooking : undefined,
    });
    if (verdict.action === 'POSSIBLY_CLOSED_NEEDS_REVIEW') {
      return {
        ...base,
        delta: verdict.daysUntilStored == null ? null : -verdict.daysUntilStored,
        action: 'POSSIBLY_CLOSED_NEEDS_REVIEW',
        missingKind: kind,
      };
    }
    return { ...base, action: 'ERROR', reason: kind === 'title_mismatch' ? 'wet_title_mismatch' : 'no_date_found_on_page' };
  }

  const row = { ...base, extracted: extraction.date, quote: extraction.quote };
  if (stored && allowlisted && delta < -AMBIGUOUS_DELTA_THRESHOLD_DAYS) {
    return { ...row, delta, action: 'MATCH', allowlistedFalsePositive: true };
  }

  const doubt = isWet ? identityDoubt(run, show, extraction.date) : null;
  const cls = classifyWeClosingDelta({
    stored,
    extracted: extraction.date,
    ambiguousDeltaThresholdDays: AMBIGUOUS_DELTA_THRESHOLD_DAYS,
    maxAutoExtensionDays: MAX_AUTO_EXTENSION_DAYS,
  });
  if (doubt) {
    // Nothing stored: stays blank and unconfirmed, as any new-closing candidate does.
    if (!stored) return { ...row, ...cls, identityDoubt: doubt };
    // A later date, or one well off ours: a person decides which page or venue is right.
    if (delta > 0 || !agreesWithStored) {
      return { ...row, delta, action: 'NEEDS_HUMAN_REVIEW', identityDoubt: doubt, quote: `${doubt}. ${extraction.quote || ''}` };
    }
  }
  return { ...row, ...cls };
}

module.exports = { decideWeRow };
