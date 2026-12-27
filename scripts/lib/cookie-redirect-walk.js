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
function jarForUrl(url) {
  const key = cookieLoader.hasCookiesForUrl(url);
  const stored = key ? cookieLoader.loadCookiesForDomain(key) : null;
  if (!stored) return null;
  const known = _jars.get(key);
  // A cleared or reloaded cookie cache hands back a new list: start again from it.
  if (known && known.stored === stored) return known.jar;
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
  _jars.set(key, { jar, stored });
  return jar;
}

/** Cookie names for a log line; anything that is not a plain short name could be a token. */
const safeName = (line) => (/^\s*([\w.-]{1,32})=/.exec(line) || [])[1] || '?';

/**
 * @param {string} url
 * @param {{headers: object, signal?: AbortSignal}} opts request headers, minus Cookie
 * @returns {Promise<Response>} the first answer that is not a redirect
 * @throws {Error} naming each hop's status, host and the cookie names it set (never values or urls)
 */
async function fetchWalkingRedirects(url, { headers, signal }) {
  const jar = jarForUrl(url);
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

function _resetJarsForTests() { _jars.clear(); }

module.exports = { fetchWalkingRedirects, jarForUrl, _resetJarsForTests };
