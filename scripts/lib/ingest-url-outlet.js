'use strict';

const { resolveOutletFromUrl } = require('./review-normalization');
const { provisionalOutletForUrl } = require('./outlet-canonicalize');

// BRO-9850: the only caller that may file a review under an outlet nobody registered. Its URLs come
// from a search already filtered to review pages. A hand dispatch still gets the "unknown outlet"
// skip, so a pasted typo is reported instead of becoming an outlet.
const PROVISIONAL_CALLER = 'coverage-adversarial-probe';

/**
 * Outlet for an ingest-urls line that names none: the registered one, else a provisional one for
 * the coverage probe, else null (the caller applies --default-outlet or skips the URL).
 * @returns {{outletId: string, displayName: string, provisional?: true} | null}
 */
function ingestOutletForUrl(url, { caller = null, defaultOutlet = null, reviewTextsDir, stagedHosts } = {}) {
  const known = resolveOutletFromUrl(url);
  if (known) return known;
  if (defaultOutlet || caller !== PROVISIONAL_CALLER) return null;
  const minted = provisionalOutletForUrl(url, { reviewTextsDir, stagedHosts });
  return minted && { outletId: minted.outletId, displayName: minted.displayName, provisional: true };
}

module.exports = { ingestOutletForUrl, PROVISIONAL_CALLER };
