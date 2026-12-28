/**
 * Plain-HTTPS fetch with subscriber Cookie header.
 *
 * Extracted from scraper.js so lightweight callers (check-cookie-health.js,
 * small utilities) can use the paywalled-fetch path without requiring the
 * full scraper module graph (Playwright, Bright Data, ScrapingBee).
 *
 * Rationale: paywalled outlets (WSJ, FT, Telegraph, NYT, etc.) gate reviews
 * behind subscriber cookies. For WSJ specifically, BD/Playwright trigger
 * DataDome bot detection even WITH cookies — plain HTTP with cookies
 * bypasses detection entirely (proven by scripts/recover-wsj-subscriber.js).
 *
 * Uses global fetch (undici) instead of https.get because DataDome
 * fingerprints Node's https TLS handshake and returns HTTP 401 even with a
 * valid subscriber cookie jar. undici's HTTP/2 + TLS stack matches what
 * recover-wsj-subscriber.js uses and passes DataDome without a challenge.
 */

const { buildCookieHeaderForUrl } = require('./cookie-loader');
const { isBrowserOnlyUrl } = require('./wsj-route');
const { fetchWalkingRedirects } = require('./cookie-redirect-walk');

// Sites known to renew a session by cookie plus redirect: walk from the first request, so a run
// does not spend ~20 looping requests per article before getting there (BRO-10099). A site that
// loops once joins the set for the rest of the process.
const WALK_FIRST_HOSTS = new Set(['newspaper.dailymail.com']);

/**
 * @param {string} url
 * @param {{onHttpStatus?: (status:number) => void}} [opts] onHttpStatus hears a
 *   non-200 answer (BRO-8629: WSJ refuses a fetch it will not serve with 401;
 *   fetchPage keeps that on its error so a caller can tell a login wall from a
 *   broken fetch).
 */
async function fetchWithCookiesPlain(url, { onHttpStatus = null, _retried = false } = {}) {
  // BRO-8813: WSJ serves this route the paywall teaser (or a 401) even with valid
  // subscriber cookies; only a logged-in real browser reads the article. Refuse it
  // here so no caller scores a teaser or reads one as a dead login.
  if (isBrowserOnlyUrl(url)) {
    console.error(`⚠️  Cookie-plain refused for ${url}: browser-only host (plain HTTPS returns the WSJ teaser)`);
    return null;
  }
  const cookieHeader = buildCookieHeaderForUrl(url);
  if (!cookieHeader) return null;

  let referer;
  try {
    referer = new URL(url).origin + '/';
  } catch {
    return null;
  }

  const walk = WALK_FIRST_HOSTS.has(new URL(url).hostname);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': referer,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    };
    const resp = walk
      ? await fetchWalkingRedirects(url, { headers, signal: controller.signal })
      : await fetch(url, { headers: { ...headers, Cookie: cookieHeader }, redirect: 'follow', signal: controller.signal });

    clearTimeout(timeout);

    if (resp.status !== 200) {
      if (onHttpStatus) { try { onHttpStatus(resp.status); } catch { /* listener errors never break the fetch */ } }
      throw new Error(`HTTP ${resp.status}`);
    }

    const content = await resp.text();
    return {
      content,
      format: 'html',
      source: 'cookies-plain',
      finalUrl: resp.url || url,
    };
  } catch (error) {
    clearTimeout(timeout);
    // undici reports every network failure as "fetch failed" and keeps the reason on error.cause.
    const reason = error.cause ? ` (${error.cause.code || error.cause.message})` : '';
    console.error(`⚠️  Cookie-plain fetch failed: ${error.message}${reason}`);
    // A redirect loop is a site renewing the session by cookie: only a walk that keeps cookies gets through.
    if (/redirect count exceeded/i.test(error.cause?.message || '') && !walk) {
      WALK_FIRST_HOSTS.add(new URL(url).hostname);
      return fetchWithCookiesPlain(url, { onHttpStatus, _retried });
    }
    // A dropped connection gets one more try; an HTTP answer or our own timeout does not.
    if (error.cause && !_retried) return fetchWithCookiesPlain(url, { onHttpStatus, _retried: true });
    return null;
  }
}

module.exports = { fetchWithCookiesPlain };
