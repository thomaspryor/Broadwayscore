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

/**
 * BRO-9430: a page cache that says "x-cache: HIT" and gives no `age` served a saved copy of unknown age. WhatsOnStage's
 * feed does this (cache-control says 300 s), and the copy can be far older: the 2026-11-23 15:14Z read had neither the
 * 13:50Z nor the 14:23Z review (Nine Night), the 11-24 10:14Z read not the 09:57Z one (The Afronauts). `age` known and
 * long is not this case: Squarespace and the like keep a feed for days but drop the copy when a post goes up (checked
 * 2027-01-01, 93 of 94 readable feeds held the same posts either way, the other a 100-item news feed that moves constantly).
 */
function cacheAgeUnknown(headers) {
  const hit = /^\s*HIT\b/i.test(String(header(headers, 'x-cache') || ''));
  const age = header(headers, 'age');
  return hit && (age == null || String(age).trim() === '');
}

/**
 * The same address with a throwaway parameter, which no cache has a saved copy of. Null for a WordPress deep page
 * (?paged=N): WhatsOnStage redirects that plus any other parameter to itself forever, and its items are days old anyway.
 */
function cacheBustUrl(url, now = Date.now()) {
  const u = new URL(url);
  if (u.searchParams.has('paged')) return null;
  u.searchParams.set('bsc_fresh', String(now));
  return u.toString();
}

module.exports = { cdnStaleness, cacheAgeUnknown, cacheBustUrl };
