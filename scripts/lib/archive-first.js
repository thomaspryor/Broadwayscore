'use strict';
/**
 * Should collect-review-texts try Archive.org before the live page? Pure.
 *
 * The Stage with cookies loaded goes live first (BRO-10005): a Wayback snapshot of
 * its walled page is a 500-1500 char teaser that the fetch accepted as a success,
 * so the logged-in browser never ran (romeo-juliet-2024, showstopper). Archive.org
 * stays available as the later fallback tier.
 */
const { COOKIE_PROBES } = require('./cookie-probes');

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

/**
 * The Stage sometimes answers a saved login with the reader's account page (200, no
 * article, canonical = home page, reader's name in <title>). It must be refused before
 * the title can reach the public log, an archive or the review file.
 */
const STAGE_HOME = /^https?:\/\/(?:www\.)?thestage\.co\.uk\/?(?:[?#]|$)/i; // its canonical IS the home page
const isStageAccountPage = (url, html) =>
  LIVE_FIRST_WITH_COOKIES.test(url || '') && !STAGE_HOME.test(url) && COOKIE_PROBES.thestage.accountMarker.test(html || '');

/** Throw when any tier's result is the account page, so the chain moves to the next tier. */
function refuseStageAccountPage(url, result) {
  refuseStageAccountHtml(url, result && result.html);
  return result;
}

/** The same refusal for a caller holding the HTML itself: returns it, or throws (never with page text). */
function refuseStageAccountHtml(url, html) {
  if (isStageAccountPage(url, html)) throw new Error('The Stage served an account page instead of the article');
  return html;
}

function shouldArchiveFirst({ url, hasCookiesLoaded, forceArchiveFirst, archiveOrgDisabledForBatch,
  archiveFirstExplicitlyDisabled, isArchiveFirstSite, archiveFirstDefault, isOldReview }) {
  if (isLiveFirst(url, hasCookiesLoaded)) return false;
  if (forceArchiveFirst) return true;
  if (archiveOrgDisabledForBatch) return false;
  return !!((!archiveFirstExplicitlyDisabled && isArchiveFirstSite) || (archiveFirstDefault && isOldReview));
}

module.exports = { shouldArchiveFirst, pinLiveFirst, isLiveFirst, isStageAccountPage, refuseStageAccountPage, refuseStageAccountHtml };
