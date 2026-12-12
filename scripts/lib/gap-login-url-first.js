/**
 * gap-login-url-first.js — BRO-8630: for outlets whose stored review urls are
 * often stale (section pages, redirects, old slugs), the logged-in browser read
 * of the stored url gets nothing usable (re-pilots 2026-11-30: washpost 0/6
 * wrong pages / show_not_mentioned, newyorker 0/8 with 4 dead urls). So the
 * link search (URL_FIND: free AGG_LINK / sitemap / Wayback / Common Crawl first,
 * SERP only inside the run's own caps) runs BEFORE the BROWSER_SESSION fetch.
 * A link it finds behind the paywall goes to the same logged-in browser
 * (gap-url-find.walledHandoffLink), so the login still does the reading.
 *
 * One shot: once URL_FIND has made a real try for the review (an evidence
 * outcome in its live ledger rows), the normal order returns and the browser
 * reads whatever url is then stored. URL_FIND stays eligible for weeks (SERP
 * slots), so without this the browser would never be reached.
 *
 * Only when the browser route is planned at all (adapter usable tonight, route
 * open): the nightly keeps these adapters off (nightly:false), so the nightly
 * order is unchanged. Pure. Off: GAP_LOGIN_URL_FIRST_DISABLED=1.
 */
'use strict';

const LOGIN_URL_FIRST_OUTLETS = Object.freeze(['washpost', 'newyorker']);
// A URL_FIND row that counts as its one shot (not an index outage or a vanished file).
const URL_FIND_TRY_OUTCOMES = new Set(['no_evidence', 'rejected', 'recovered', 'pending_push']);

// BRO-8645: a free index (Wayback / Common Crawl) that errored means the search never really ran.
function indexErrored(r) {
  const m = r && r.detail && r.detail.methods;
  return !!m && (m.WAYBACK_CDX === 'error' || m.COMMON_CRAWL === 'error');
}

/** Has URL_FIND already made a real try for this review? Pure. */
function urlFindTried(liveRows) {
  return (liveRows || []).some((r) => r && r.strategy === 'URL_FIND' && URL_FIND_TRY_OUTCOMES.has(r.outcome) && !indexErrored(r));
}

/**
 * Should URL_FIND go before BROWSER_SESSION for this candidate?
 * @param {{outletId:string, hasUrl:boolean, browserPlanned:boolean, urlFindTried:boolean, order:string[], env?:object}} a
 * @returns {boolean}
 */
function loginUrlFirstApplies({ outletId, hasUrl, browserPlanned, urlFindTried: tried, order, env = process.env }) {
  if (env && env.GAP_LOGIN_URL_FIRST_DISABLED === '1') return false;
  if (!LOGIN_URL_FIRST_OUTLETS.includes(outletId)) return false;
  if (!hasUrl || !browserPlanned || tried) return false;
  return Array.isArray(order) && order.includes('BROWSER_SESSION');
}

/**
 * The strategy order with URL_FIND moved (or added) directly before
 * BROWSER_SESSION when loginUrlFirstApplies; otherwise `order` unchanged.
 * @returns {{order:string[], applied:boolean}}
 */
function loginUrlFirstOrder(a) {
  const order = a.order || [];
  if (!loginUrlFirstApplies(a)) return { order, applied: false };
  const rest = order.filter((s) => s !== 'URL_FIND');
  const i = rest.indexOf('BROWSER_SESSION');
  return { order: [...rest.slice(0, i), 'URL_FIND', ...rest.slice(i)], applied: true };
}

/**
 * A login-url-first row whose URL_FIND gets no slot tonight (paid + free caps,
 * or the URL_FIND time slice spent) must not lose the browser read it had
 * before BRO-8630: re-plan it with URL_FIND closed. `c.reselect` is the
 * driver's selectStrategy closure. Returns the replacement candidate or null.
 */
function noSlotFallback(c) {
  if (!c || !c.loginUrlFirst || typeof c.reselect !== 'function') return null;
  const sel = c.reselect({ URL_FIND: { ok: false, reason: 'url_find_no_slot' } });
  if (!sel || !sel.strategy || sel.strategy === 'URL_FIND') return null;
  return { ...c, strategy: sel.strategy, skipped: sel.skipped || [], loginUrlFirst: false, urlFindFreeOnly: undefined };
}

// Gate codes on a found link's FREE read that mean "right link, only the teaser":
// the logged-in browser can read the full article there.
const TEASER_CODES = new Set(['too_short', 'not_longer', 'not_materially_longer']);
function teaserHandoffCode(outletId, code) {
  return LOGIN_URL_FIRST_OUTLETS.includes(outletId) && TEASER_CODES.has(code);
}

module.exports = { LOGIN_URL_FIRST_OUTLETS, urlFindTried, loginUrlFirstApplies, loginUrlFirstOrder, noSlotFallback, teaserHandoffCode };
