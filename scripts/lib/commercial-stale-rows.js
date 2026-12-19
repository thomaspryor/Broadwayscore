'use strict';
/**
 * Stale / unsourced commercial.json row detectors (BRO-9017 item 7).
 * Pure: take the entries and a show resolver, return findings. Used by
 * scripts/audit-commercial-data.js (advisory first, CLAUDE.md rule 19).
 */

// A note that still describes the show as not yet open.
const NOT_YET_OPEN_RE = /\b(upcoming|(?:still|currently|now|is|are) in previews|not yet (?:open|opened)|has not (?:yet )?opened|will open|set to open|yet to open|pre-?opening)\b/i;
// A placeholder left by a research run that found nothing for this production.
const NO_DATA_RE = /\bno (?:broadway-specific |verified |public |reliable )*(?:financial |commercial )?(?:data|capitalization|figures?)\b[^.]{0,80}\b(?:found|available|located|identified)\b/i;
// Methodologies that claim a figure was reported; 'industry-estimate' already says it is not.
const CLAIMS_REPORTED = new Set(['deep-research', 'reddit-standard', 'trade-reported', 'sec-filing', 'producer-confirmed']);

function findStaleStatusNotes(entries, resolveShow) {
  const out = [];
  for (const [key, data] of entries) {
    const note = data && data.notes;
    if (typeof note !== 'string') continue;
    const show = resolveShow(key);
    const live = show && (show.status === 'open' || show.status === 'closed');
    if (live) {
      const m = note.match(NOT_YET_OPEN_RE);
      if (m) { out.push({ key, status: show.status, kind: 'not-yet-open', match: m[0] }); continue; }
    }
    // A "nothing found" placeholder note on an open show: it either hides that research found nothing, or contradicts
    // figures added since (paranormal-activity: a Form D capitalization sits next to a note saying none exists).
    if ((!show || show.status === 'open') && NO_DATA_RE.test(note)) {
      out.push({ key, status: show ? show.status : 'unresolved', kind: 'no-data-placeholder', match: (note.match(NO_DATA_RE) || [''])[0] });
    }
  }
  return out;
}

function findUnsourcedWeeklyCosts(entries, resolveShow) {
  const out = [];
  for (const [key, data] of entries) {
    if (!data || data.weeklyRunningCost == null) continue;
    if (!CLAIMS_REPORTED.has(data.costMethodology)) continue;
    if (data.isEstimate && data.isEstimate.weeklyRunningCost === true) continue;
    if (typeof data.weeklyRunningCostSource === 'string' && data.weeklyRunningCostSource.trim()) continue;
    const show = resolveShow(key);
    out.push({ key, status: show ? show.status : null, costMethodology: data.costMethodology });
  }
  return out;
}

module.exports = { findStaleStatusNotes, findUnsourcedWeeklyCosts, NOT_YET_OPEN_RE, NO_DATA_RE, CLAIMS_REPORTED };
