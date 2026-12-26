'use strict';
/**
 * WSJ is read only through a logged-in real browser (BRO-8813).
 *
 * A plain HTTPS request carrying valid WSJ subscriber cookies gets the paywall
 * teaser (~300-600 chars of article) or a bare 401: WSJ's edge gates on the
 * request fingerprint, and the article body is only filled in by client-side
 * hydration in a real browser (recover-wsj-browser.js header, task #779). The
 * same cookies pass the browser auth test ("Auth test PASSED - 5646 chars",
 * 2026-12-05), so a short plain-fetch body says nothing about the login.
 *
 * Two rules, shared by every fetch path and the cookie health check:
 *   - isBrowserOnlyUrl(url): never send this url down the plain-HTTPS cookie
 *     route (fetch-plain.js refuses it, fetchPage drops the cookies-plain tier,
 *     collect-review-texts skips its direct-cookie tier, the opening-night
 *     lane goes straight to its logged-in browser read).
 *   - isWsjTeaserBody(text): a WSJ article body under WSJ_TEASER_MAX_CHARS is
 *     the teaser, never a scoreable review text.
 */

const BROWSER_ONLY_HOSTS = Object.freeze(['wsj.com']);
// Same bar as recover-wsj-browser.js AUTH_MIN_CHARS and check-cookie-health's wsj minBodyChars.
const WSJ_TEASER_MAX_CHARS = 1500;

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

function hostIn(url, hosts) {
  const h = hostOf(url);
  return !!h && hosts.some((d) => h === d || h.endsWith(`.${d}`));
}

/** True when `url` must never take the plain-HTTPS cookie route (WSJ). */
function isBrowserOnlyUrl(url) {
  return hostIn(url, BROWSER_ONLY_HOSTS);
}

function isWsjUrl(url) {
  return hostIn(url, ['wsj.com']);
}

/** A WSJ article body shorter than WSJ_TEASER_MAX_CHARS (after trim) is the paywall teaser. */
function isWsjTeaserBody(text) {
  return String(text || '').trim().length < WSJ_TEASER_MAX_CHARS;
}

/**
 * 'teaser' | 'full' | 'not-wsj' for an extracted article body. A teaser is not
 * scoreable: it waits for the logged-in browser read.
 */
function classifyWsjBody(text, url) {
  if (!isWsjUrl(url)) return 'not-wsj';
  return isWsjTeaserBody(text) ? 'teaser' : 'full';
}

module.exports = { BROWSER_ONLY_HOSTS, WSJ_TEASER_MAX_CHARS, isBrowserOnlyUrl, isWsjUrl, isWsjTeaserBody, classifyWsjBody };
