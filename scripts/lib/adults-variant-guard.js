'use strict';
/**
 * adults-variant-guard (BRO-9780): one company can run a family show and an
 * adults-only version side by side (King's Head's two Dick Whittington pantos).
 * The titles differ by one tag, so title matching filed adults-only reviews
 * under the family row and they counted toward its score.
 *
 * Fires only when shows.json links the two rows with `distinctFrom`, the OTHER
 * row's title says "adults only" and the review URL says adults-only /
 * adult-version / adult-panto. URL only: family reviews mention the adults
 * version in their text ("after the triumph of the adults-only version").
 */
const ADULT_TITLE = /\badults?[\s-]+(only|version)\b/i;
const ADULT_URL = /[/-]adults?-(only|version|panto|pantomime)(?![a-z])/i;

function linkedIds(show) {
  return (Array.isArray(show && show.distinctFrom) ? show.distinctFrom : []).map((d) => (typeof d === 'string' ? d : d && d.id));
}

/** @returns {null | {routeTo: string, reason: string}} */
function findAdultsVariantMismatch(url, show, allShows) {
  if (!show || ADULT_TITLE.test(show.title || '')) return null;
  let pathname;
  try { pathname = new URL(url).pathname; } catch { return null; }
  if (!ADULT_URL.test(pathname)) return null;
  const twin = (allShows || []).find((s) => s && s.id !== show.id && ADULT_TITLE.test(s.title || '')
    && (linkedIds(show).includes(s.id) || linkedIds(s).includes(show.id)));
  if (!twin) return null;
  return { routeTo: twin.id, reason: `Review URL says adults-only; it reviews ${twin.id}, not ${show.id}` };
}

module.exports = { findAdultsVariantMismatch };
