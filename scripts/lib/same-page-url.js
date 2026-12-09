'use strict';
/**
 * True when two URLs address the same article: origin + path + query, ignoring
 * the hash, a trailing slash and tracking/pagination params (utm_*, fbclid, gclid,
 * mc_*, ref, amp, page, output). Article-id queries (post.cfm?p=29281 vs ?p=29282)
 * stay distinct. Used by collect-review-texts.js's Playwright tier to refuse text
 * read after the browser navigated to a different post (BRO-8349). Unparseable
 * input fails open (true) so edge-case URLs never block a fetch.
 *
 * pageKey is mirrored inside dismiss-paywall-overlays.js (it runs in the browser
 * and must be self-contained); tests/unit/dismiss-paywall-overlays.test.mjs
 * checks the two agree.
 */
const IGNORED_PARAM = /^(utm_.*|fbclid|gclid|mc_cid|mc_eid|ref|amp|page|output)$/i;
function pageKey(u, base) {
  const p = new URL(u, base);
  const q = [...p.searchParams.entries()].filter(([k]) => !IGNORED_PARAM.test(k))
    .map(([k, v]) => `${k}=${v}`).sort().join('&');
  return `${p.origin.toLowerCase()}${p.pathname.replace(/\/+$/, '')}${q ? `?${q}` : ''}`;
}
function samePageUrl(a, b) {
  try { return pageKey(a) === pageKey(b); } catch { return true; }
}
module.exports = { samePageUrl, pageKey };
