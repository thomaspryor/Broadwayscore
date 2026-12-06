'use strict';
/**
 * PURE. Did a CDN hand back a stale copy of a page? (BRO-7470)
 *
 * londontheatre.co.uk/reviews (and newyorktheatreguide.com, same platform) send
 *   cache-control: s-maxage=180, stale-while-revalidate=43200
 * so once the cached copy is 3 minutes old, Vercel serves the OLD copy
 * (x-vercel-cache: STALE, age: <seconds since the last render>) and only
 * re-renders in the background for the NEXT request. A poller that reads the
 * listing every few hours therefore sees the list as it was at its previous
 * read. Nine Night (2026-11-21): the review went up 09:43Z, the 09:46Z and
 * 11:01Z opening-window reads both got a list without it, and the hourly
 * aggregator-gap sweep filed it first (10:30Z).
 *
 * A stale answer is worth one short wait and a second read: the background
 * re-render it triggered is then what the CDN serves.
 */

function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const want = name.toLowerCase();
  for (const k of Object.keys(headers)) if (k.toLowerCase() === want) return headers[k];
  return null;
}

function cacheDirective(cacheControl, name) {
  const m = new RegExp(`(?:^|[,\\s])${name}=(\\d+)`, 'i').exec(String(cacheControl || ''));
  return m ? Number(m[1]) : null;
}

/**
 * { stale: boolean, reason: string|null } for one response's headers.
 * Stale when the CDN says so (x-vercel-cache / x-nextjs-cache STALE,
 * cf-cache-status STALE/UPDATING), or when the copy's `age` is past the
 * shared-cache lifetime (s-maxage) it was served under.
 */
function cdnStaleness(headers) {
  for (const h of ['x-vercel-cache', 'x-nextjs-cache', 'cf-cache-status']) {
    const v = String(header(headers, h) || '').trim().toUpperCase();
    if (v === 'STALE' || v === 'UPDATING') return { stale: true, reason: `${h}: ${v}` };
  }
  const age = Number(header(headers, 'age'));
  const cc = header(headers, 'cache-control');
  // Only the shared-cache lifetime: max-age=0 is the browser's, and a CDN HIT under it carries age > 0 while fresh.
  const ttl = cacheDirective(cc, 's-maxage');
  if (Number.isFinite(age) && age > 0 && ttl != null && age > ttl) {
    return { stale: true, reason: `age ${age}s > s-maxage ${ttl}s` };
  }
  return { stale: false, reason: null };
}

module.exports = { cdnStaleness };
