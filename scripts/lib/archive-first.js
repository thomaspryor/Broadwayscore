'use strict';
/**
 * Should collect-review-texts try Archive.org before the live page? Pure.
 *
 * The Stage with cookies loaded goes live first (BRO-10005): a Wayback snapshot of
 * its walled page is a 500-1500 char teaser that the fetch accepted as a success,
 * so the logged-in browser never ran (romeo-juliet-2024, showstopper). Archive.org
 * stays available as the later fallback tier.
 */
const LIVE_FIRST_WITH_COOKIES = /^https?:\/\/(?:www\.)?thestage\.co\.uk\//i;

const isLiveFirst = (url, hasCookiesLoaded) => !!hasCookiesLoaded && LIVE_FIRST_WITH_COOKIES.test(url || '');

/**
 * Put the logged-in browser at the head of the tier chain for live-first URLs.
 * The learned per-domain order (domain-tier-order.json) lists archive-cdx-final
 * first for thestage.co.uk, so the boolean below is not enough on its own.
 */
function pinLiveFirst(chain, url, hasCookiesLoaded, builtChain = chain) {
  if (!isLiveFirst(url, hasCookiesLoaded)) return chain;
  // From builtChain, so a learned skip list cannot drop the logged-in browser.
  const live = builtChain.filter(t => t.id === 'playwright');
  return live.length ? [...live, ...chain.filter(t => t.id !== 'playwright')] : chain;
}

function shouldArchiveFirst({ url, hasCookiesLoaded, forceArchiveFirst, archiveOrgDisabledForBatch,
  archiveFirstExplicitlyDisabled, isArchiveFirstSite, archiveFirstDefault, isOldReview }) {
  if (isLiveFirst(url, hasCookiesLoaded)) return false;
  if (forceArchiveFirst) return true;
  if (archiveOrgDisabledForBatch) return false;
  return !!((!archiveFirstExplicitlyDisabled && isArchiveFirstSite) || (archiveFirstDefault && isOldReview));
}

module.exports = { shouldArchiveFirst, pinLiveFirst, isLiveFirst };
