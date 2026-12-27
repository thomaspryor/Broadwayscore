/**
 * Follow a redirect chain the way a browser does: keep the cookies each hop sets
 * and send them on the next one.
 *
 * Why: global fetch follows redirects but throws Set-Cookie away. A subscriber
 * site renews a stale session by setting a fresh cookie and redirecting to the
 * same page, so fetch asks again with the old cookie, is redirected again, and
 * dies with "redirect count exceeded". From 2026-12-27 17:24 UTC every Mail+
 * article failed that way while the sign-in itself was still valid for a year.
 *
 * Cookie scope: a stored cookie goes only to hosts cookie-loader maps it to (the
 * same rule as the first request); a cookie received on the way goes only to the
 * host that set it, or to its Domain when that covers the setting host.
 */
'use strict';

const cookieLoader = require('./cookie-loader');

const MAX_HOPS = 12;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const covers = (domain, host) => host === domain || host.endsWith(`.${domain}`);

/** One Set-Cookie line, or null when it is malformed or names a Domain its host may not set. */
function parseSetCookie(line, host, now = Date.now()) {
  const [pair, ...attrs] = String(line).split(';');
  const eq = pair.indexOf('=');
  if (eq < 1) return null;
  const out = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: host, hostOnly: true, gone: false };
  let maxAge = null;
  let expires = null;
  for (const a of attrs) {
    const [k, ...rest] = a.split('=');
    const key = k.trim().toLowerCase();
    const val = rest.join('=').trim();
    if (key === 'domain' && val) {
      const d = val.replace(/^\./, '').toLowerCase();
      if (!d.includes('.') || !covers(d, host)) return null;
      out.domain = d;
      out.hostOnly = false;
    } else if (key === 'max-age' && /^-?\d+$/.test(val)) maxAge = Number(val);
    else if (key === 'expires') expires = Date.parse(val);
  }
  // Max-Age wins over Expires (RFC 6265).
  out.gone = maxAge !== null ? maxAge <= 0 : Number.isFinite(expires) && expires <= now;
  return out;
}

/** The Cookie header for one hop: stored cookies, overlaid by what earlier hops set or removed. */
function headerFor(url, received) {
  const host = new URL(url).hostname.toLowerCase();
  const jar = new Map();
  for (const part of String(cookieLoader.buildCookieHeaderForUrl(url) || '').split('; ')) {
    const eq = part.indexOf('=');
    if (eq > 0) jar.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const c of received.values()) {
    if (c.hostOnly ? c.domain !== host : !covers(c.domain, host)) continue;
    if (c.gone) jar.delete(c.name); else jar.set(c.name, c.value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * @param {string} url
 * @param {{headers: object, signal?: AbortSignal}} opts request headers, minus Cookie
 * @returns {Promise<Response>} the first answer that is not a redirect
 * @throws {Error} naming each hop's status, host and the cookie NAMES it set (never values or urls)
 */
async function fetchWalkingRedirects(url, { headers, signal }) {
  const received = new Map();
  const trail = [];
  const seen = new Set();
  let current = url;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const cookie = headerFor(current, received);
    const state = `${current}\n${cookie}`;
    if (seen.has(state)) throw new Error(`redirect loop with nothing new: ${trail.join(' > ')}`);
    seen.add(state);
    const resp = await fetch(current, {
      headers: cookie ? { ...headers, Cookie: cookie } : headers, redirect: 'manual', signal,
    });
    const host = new URL(current).hostname.toLowerCase();
    const names = [];
    for (const line of resp.headers.getSetCookie()) {
      const c = parseSetCookie(line, host);
      if (!c) continue;
      received.set(`${c.domain}|${c.hostOnly}|${c.name}`, c);
      names.push(c.gone ? `-${c.name}` : c.name);
    }
    trail.push(`${resp.status} ${host}${names.length ? ` sets ${names.join(',')}` : ''}`);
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

module.exports = { fetchWalkingRedirects, parseSetCookie };
