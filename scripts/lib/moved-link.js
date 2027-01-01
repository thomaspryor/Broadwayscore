'use strict';
/**
 * moved-link.js (BRO-10446): where a page address that did not load really lives. Search links rebuilt from Google's
 * printed path often miss a piece ("/2026/10/21/review-x" for "/stages/2026/10/21/review-x"); the paid page readers
 * answer "not found", while the site itself redirects a plain visitor to the article. On 2026-12-31, 5 of 7 lost
 * regional reviews came back this way.
 */
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const lastSlug = (u) => { try { return new URL(u).pathname.replace(/\/+$/, '').split('/').pop().toLowerCase(); } catch { return ''; } };
// The same page written another way (www, https, a trailing slash, a query): reading it again would only pay twice.
const samePage = (a, b) => {
  const key = (u) => { try { return hostOf(u) + new URL(u).pathname.replace(/\/+$/, '').toLowerCase(); } catch { return String(u); } };
  return key(a) === key(b);
};

/**
 * One free GET. The address the site ends on, which is `url` itself when nothing moved; null when it opens nothing,
 * or lands on another site or page (a dead address sent to the home or section page has not found the article).
 */
async function findMovedLink(url, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  if (!lastSlug(url)) return null;
  try {
    const res = await fetchImpl(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecard/1.0)' }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    return res.ok && hostOf(res.url) === hostOf(url) && lastSlug(res.url) === lastSlug(url) ? res.url : null;
  } catch { return null; }
}

/** fetchPage(url), and once more at the address the site moved it to. Returns { page, url } or rethrows the first error. */
async function fetchPageOrMoved(url, fetchPageFn, { find = findMovedLink } = {}) {
  try { return { page: await fetchPageFn(url), url }; } catch (e) {
    const moved = await find(url);
    if (!moved || samePage(moved, url)) throw e;
    try { return { page: await fetchPageFn(moved), url: moved }; } catch { throw e; }
  }
}

module.exports = { findMovedLink, fetchPageOrMoved, hostOf };
