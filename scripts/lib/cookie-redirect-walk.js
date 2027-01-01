/**
 * Follow a redirect chain the way a browser does: keep the cookies each hop sets
 * and send them on the next one.
 *
 * Why: global fetch follows redirects but throws Set-Cookie away. A subscriber
 * site that renews a stale session sets a fresh cookie and redirects to the same
 * page, so fetch asks again with the old cookie, is redirected again, and dies
 * with "redirect count exceeded". From 2026-12-27 17:24 UTC every Mail+ article
 * failed that way (BRO-10099).
 *
 * The jar is jsdom's (tough-cookie), so Domain, Path, expiry and shared suffixes
 * like co.uk follow the browser rules. It starts with ONE outlet's stored cookies,
 * so a redirect to another outlet never carries that outlet's sign-in, and it
 * lives for the process, so a run renews a session once, not once per article.
 */
'use strict';

const cookieLoader = require('./cookie-loader');

const MAX_HOPS = 12;
const HOP_TIMEOUT_MS = 20000; // the caller's own signal still caps the whole walk
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const _jars = new Map();

/**
 * The outlet's jar, seeded from its stored cookies; null when it has none. Each cookie goes in
 * under its own host, so one jar serves every host of the outlet whichever is asked for first.
 * Stored expiry is not applied: the first request has always sent these cookies and let the
 * site judge them.
 */
function jarForUrl(url, cookies = null) {
  // A caller that holds the cookies itself (renew-cookies.js tests the file it is about to
  // push) passes them: a jar for that list only, never the process-wide one.
  if (cookies) return cookies.length ? buildJar(url, cookies) : null;
  const key = cookieLoader.hasCookiesForUrl(url);
  const stored = key ? cookieLoader.loadCookiesForDomain(key) : null;
  if (!stored) return null;
  const known = _jars.get(key);
  // A cleared or reloaded cookie cache hands back a new list: start again from it.
  if (known && known.stored === stored) return known.jar;
  const jar = buildJar(url, stored);
  _jars.set(key, { jar, stored });
  return jar;
}

function buildJar(url, stored) {
  // Loaded on demand: jsdom is heavy and only these hosts need it.
  const { CookieJar } = require('jsdom');
  const jar = new CookieJar();
  const host = new URL(url).hostname;
  for (const c of stored) {
    if (!c.name || !c.value || !c.domain) continue;
    const domain = String(c.domain).replace(/^\./, '');
    // Some exports drop the leading dot; a cookie from a parent of this host is a domain cookie.
    const wide = c.hostOnly !== true && (String(c.domain).startsWith('.') || host.endsWith(`.${domain}`));
    jar.setCookieSync(`${c.name}=${c.value}; Path=${c.path || '/'}; Secure${wide ? `; Domain=${domain}` : ''}`,
      `https://${domain}/`, { ignoreError: true });
  }
  return jar;
}

/** Cookie names for a log line; anything that is not a plain short name could be a token. */
const safeName = (line) => (/^\s*([\w.-]{1,32})=/.exec(line) || [])[1] || '?';

/**
 * @param {string} url
 * @param {{headers: object, signal?: AbortSignal, cookies?: object[]}} opts request headers, minus
 *   Cookie; cookies: use this list instead of the outlet's stored one
 * @returns {Promise<Response>} the first answer that is not a redirect
 * @throws {Error} naming each hop's status, host and the cookie names it set (never values or urls)
 */
async function fetchWalkingRedirects(url, { headers, signal, cookies = null }) {
  const jar = jarForUrl(url, cookies);
  if (!jar) throw new Error('no stored cookies for this site');
  const trail = [];
  const seen = new Set();
  let current = url;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const cookie = jar.getCookieStringSync(current);
    const state = `${current}\n${cookie}`;
    if (seen.has(state)) throw new Error(`redirect loop with nothing new: ${trail.join(' > ')}`);
    seen.add(state);
    const resp = await fetch(current, {
      headers: cookie ? { ...headers, Cookie: cookie } : headers,
      redirect: 'manual',
      signal: AbortSignal.any([AbortSignal.timeout(HOP_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    });
    const set = resp.headers.getSetCookie();
    // ignoreError: a cookie its host may not set is dropped, as in a browser.
    for (const line of set) jar.setCookieSync(line, current, { ignoreError: true });
    trail.push(`${resp.status} ${new URL(current).hostname}${set.length ? ` sets ${set.map(safeName).join(',')}` : ''}`);
    const location = resp.headers.get('location');
    if (!REDIRECTS.has(resp.status) || !location) return resp;
    // Let the connection go back to the pool before the next hop.
    await resp.body?.cancel();
    const next = new URL(location, current);
    if (next.protocol !== 'https:') throw new Error(`redirect to ${next.protocol}// refused: ${trail.join(' > ')}`);
    current = next.href;
  }
  throw new Error(`more than ${MAX_HOPS} redirects: ${trail.join(' > ')}`);
}

/** undici reports every network failure as "fetch failed"; the reason is on error.cause. */
function fetchErrorReason(error) {
  const c = error && error.cause;
  return c ? `${error.message} (${c.code || c.message})` : String((error && error.message) || error);
}

const isRedirectLoop = (error) => /redirect count exceeded/i.test((error && error.cause && error.cause.message) || '');

/**
 * Drop-in for `fetch(url, { headers: { Cookie }, redirect: 'follow' })`. Same single request
 * normally; when the site answers with a loop because it is renewing the session by cookie plus
 * redirect, walk it and keep the cookies. Every signed-in fetch goes through here or
 * fetchWithCookiesPlain (tests/unit/signed-in-fetch-guard.test.mjs): Mail+ was fixed in one
 * of them on Dec 27 and kept failing in the other for five days (BRO-10500).
 */
async function fetchSignedIn(url, { headers, signal, cookies = null }) {
  try {
    return await fetch(url, { headers, redirect: 'follow', signal: signal || AbortSignal.timeout(HOP_TIMEOUT_MS) });
  } catch (error) {
    if (!isRedirectLoop(error) || !(headers.Cookie || headers.cookie)) throw error;
    const { Cookie: _c, cookie: _d, ...rest } = headers;
    return fetchWalkingRedirects(url, { headers: rest, signal, cookies });
  }
}

function _resetJarsForTests() { _jars.clear(); }

module.exports = { fetchWalkingRedirects, fetchSignedIn, fetchErrorReason, isRedirectLoop, jarForUrl, _resetJarsForTests };
