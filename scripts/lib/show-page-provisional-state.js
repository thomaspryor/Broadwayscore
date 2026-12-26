'use strict';

// Before opening night there are no critic reviews to collect, so a show
// that is announced, upcoming or in previews must never say "Reviews syncing" (BRO-9030).
const PRE_OPENING_STATUSES = new Set(['announced', 'upcoming', 'previews']);

/**
 * @param {{ provisional?: boolean, discoverySource?: string, status?: string | null,
 *   criticScore?: { score?: number | null, reviewCount?: number } | null }} show
 * @returns {boolean}
 */
function shouldShowReviewsSyncing(show) {
  if (show.criticScore?.score != null) return false;
  if (show.status && PRE_OPENING_STATUSES.has(show.status)) return false;
  return show.provisional === true || (
    (show.criticScore?.reviewCount ?? 0) === 0 &&
    (show.discoverySource?.startsWith('audit-') ?? false)
  );
}

module.exports = { shouldShowReviewsSyncing, PRE_OPENING_STATUSES };
