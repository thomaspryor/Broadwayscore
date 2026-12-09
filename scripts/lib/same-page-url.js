'use strict';
/**
 * True when two URLs address the same page (origin + path; query, hash and a trailing
 * slash are ignored: a ?page=all or tracking-param rewrite is still the same article). Used by collect-review-texts.js's Playwright tier to
 * refuse text read after the browser navigated to a different post (BRO-8349).
 * Unparseable input fails open (true) so edge-case URLs never block a fetch.
 */
function key(u) {
  const p = new URL(u);
  return `${p.origin.toLowerCase()}${p.pathname.replace(/\/+$/, '')}`;
}
function samePageUrl(a, b) {
  try { return key(a) === key(b); } catch { return true; }
}
module.exports = { samePageUrl };
