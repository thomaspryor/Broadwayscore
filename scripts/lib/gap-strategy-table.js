'use strict';
/**
 * gap-strategy-table.js — which recovery strategy the gap-recovery driver tries
 * for each gap class, in cost order (zero-gap plan §2.2, revised plan Stage 2).
 * Pure: the caller injects eligibility.
 *
 * STRATEGY_FLAGS is the config switch the Stage 2 decision rule flips: if the
 * NO_URL pilot accepts <30% through URL rediscovery, URL_REDISCOVER and AGG_LINK
 * are set enabled:false here and the driver stops planning them.
 */

const STRATEGY_FLAGS = Object.freeze({
  REFETCH_FREE: Object.freeze({ enabled: true, cost: 'F', note: 'fetchPage free tiers only (cookies-plain, playwright)' }),
  BROWSER_SESSION: Object.freeze({ enabled: true, cost: 'B', note: 'headed subscriber Chrome via browser-outlet-adapters' }),
  // Stage 3 live pilots 2026-11-09: shows opened within ~a month had 0/20
  // accepted (17 archive_empty: Wayback has no capture of a review this new);
  // historic shows 9/20 = 45%. BRO-7943: that pilot measured brand-new reviews
  // but the flag switched ARCHIVE off for the whole 730-day "recent" window
  // (604 gaps, disabled_recent). Now a minimum show age instead.
  // Re-pilot 2026-11-21 (BRO-7943): 20 recent gaps from shows 193-673 days
  // old, 8/20 = 40% accepted (8 archive_empty, 4 extractor_null) -> ON for
  // shows opened >= 60 days ago.
  ARCHIVE: Object.freeze({ enabled: true, minShowAgeDays: 60, cost: 'F', note: 'earliest non-teaser 200 Wayback capture (pre-paywall); shows opened >= minShowAgeDays ago' }),
  // DISABLED 2026-11-09 by the Stage 2 decision rule: the NO_URL pilot (20
  // daily-mail / mail-on-sunday files) accepted 0/20, and The Stage
  // URL_WRONG_PAGE run 0/14, all no_serp_match. Part of that is a provider
  // defect, not an absence of articles: Scrapingdog now returns many organic
  // `link`s as opaque google.com/url?q=CAES... tokens (no target url inside;
  // the redirect answers 200, not a 302), which url-discovery blocks as
  // non-review hosts. Re-measure after that is fixed before turning this on.
  // RE-MEASURED 2026-11-09 after the opaque-link fix (BRO-7171 Stage 2b, same 20
  // Mail files, empty SERP cache): 35 opaque links seen, 18 recovered, 17
  // dropped, 0 reached the matcher; still 1 candidate / 0 fetched / 0 accepted,
  // under the 30% bar, so this stays off. The Mail pool is proven-zero for
  // another reason (serp-text-recovery-candidates.js: not indexed as reviews).
  // RE-PILOT 2026-11-21 on non-Mail NO_URL gaps (BRO-7943; times-uk, wsj,
  // washpost via GAP_PILOT_ENABLE=URL_REDISCOVER, 20 items): 0/20 accepted
  // (15 no_serp_match, 5 extractor_null). Under the 30% bar: stays off.
  URL_REDISCOVER: Object.freeze({ enabled: false, cost: 'S', note: 'discoverCorrectUrl + identity proof; search budget enforced in url-discovery' }),
  AGG_LINK: Object.freeze({ enabled: false, cost: 'F', note: 'superseded by URL_FIND (its AGG_LINK method)' }),
  // BRO-7171 owner challenge 2026-11-09: free-first url finding for reviews we
  // hold no (or an invented, dead) url for: aggregator links, outlet sitemap,
  // Wayback CDX, Common Crawl, then a capped SERP and slug guess
  // (scripts/lib/gap-url-find.js). Ramp on 30 diverse NO_URL files: see
  // gap-url-find.js header for the per-method yield.
  URL_FIND: Object.freeze({ enabled: true, cost: 'F', note: 'gap-url-find methods + acceptance gate; SERP capped by GAP_URL_FIND_SERP_MAX' }),
  // Bright Data web unlocker on the stored url, last route for a paywalled
  // page (BD_REQ_BUDGET caps spend). One of the routes PAYWALL_NO_ACCESS needs.
  PAID_FETCH: Object.freeze({ enabled: true, cost: 'P', note: 'fetchPage brightdata tier only' }),
});

// Order per class. FALSE_TRUNCATION_SUSPECT is fixed by the classifier at the
// next rebuild; UNCLASSIFIED has no route.
const CLASS_STRATEGIES = Object.freeze({
  SHORT_UNVERIFIED: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'],
  TRUNCATED_OTHER: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'],
  PAYWALL_TRUNCATED: ['BROWSER_SESSION', 'ARCHIVE', 'REFETCH_FREE', 'PAID_FETCH'],
  PAYWALL_PAGE: ['BROWSER_SESSION', 'ARCHIVE', 'REFETCH_FREE', 'PAID_FETCH'],
  NEVER_FETCHED: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'],
  BLOCKED: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'],
  DEFERRED: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'],
  // A garbage page whose stored url keeps returning garbage (refetch abandoned)
  // is usually the wrong url (BRO-7702: variety a-few-good-men, washpost ha-ha),
  // so URL_FIND looks for the real one last instead of leaving the row unrouted.
  GARBAGE_PAGE: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE', 'URL_REDISCOVER', 'URL_FIND'],
  // A dead url is often one an old web-search recovery invented (Stage 4: 56
  // of 64 dead links); URL_FIND looks for the real one.
  URL_DEAD: ['ARCHIVE', 'URL_FIND', 'URL_REDISCOVER'],
  // Stage 4: most URL_WRONG_PAGE rows hold the RIGHT url and failed the
  // show-mention check on a bad earlier fetch (teaser, registration wall):
  // The Stage 60 recent rows extract fine in the subscriber browser;
  // theupcoming / city-am / theatre-reviews-limited / herald / standard pass on
  // a free refetch. So the stored url is re-tried first, but only when
  // storedUrlWorthRetry passes (selectStrategy's `storedUrlOk`); the
  // acceptance gate still decides identity from the text.
  URL_WRONG_PAGE: ['REFETCH_FREE', 'BROWSER_SESSION', 'URL_REDISCOVER', 'URL_FIND'],
  NO_URL: ['URL_FIND', 'AGG_LINK', 'URL_REDISCOVER'],
  FALSE_TRUNCATION_SUSPECT: [],
  UNCLASSIFIED: [],
});

// REFETCH_FREE skip reasons that mean the free route is done for this review (not a cooldown).
// route_exhausted* (BRO-8736): K clean empty refetches; without it URL_FIND waited on refetch_not_spent forever.
const REFETCH_SPENT = /^(?:abandoned|max_retries_reached|superseded_at_url|lost_loop_at_url|no_free_tier|subscriber_read_wrong_page|route_exhausted|route_exhausted_recheck)$/;

const URL_STRATEGIES = new Set(['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE', 'PAID_FETCH']);
// Classes the blanket PAID_FETCH fallback must not reach (BRO-7943 review).
const NO_PAID_CLASSES = new Set(['URL_DEAD']);

/** Can the logged-in browser route run tonight? (flag on, run gate open) */
function browserRouteUsable(flags, runGates) {
  const f = flags && flags.BROWSER_SESSION;
  if (!f || !f.enabled) return false;
  const g = runGates && runGates.BROWSER_SESSION;
  return !(g && !g.ok);
}

/**
 * Pick the first usable strategy for one candidate.
 * @param {object} a
 * @param {string} a.gapClass
 * @param {boolean} a.hasUrl
 * @param {boolean} a.hasAdapter     a browser adapter exists for the outlet
 * @param {boolean} [a.hasAnyAdapter] an adapter exists even if the unattended run does not use it (nightly:false); paid cannot log in there either (BRO-7997)
 * @param {boolean} [a.freeTierOk]   a free fetch tier can run for the stored url (default true)
 * @param {boolean} [a.paidTierOk]   Bright Data can be asked for the stored url (default true)
 * @param {(strategy:string) => {ok:boolean, reason:string}} [a.eligible] ledger/file gates
 * @param {Record<string, {ok:boolean, reason:string}>} [a.runGates] run-level gates, e.g.
 *        {BROWSER_SESSION: {ok:false, reason:'browser_unavailable'}, URL_REDISCOVER: {ok:false, reason:'no_serp_key'}}
 * @param {object} [a.flags] STRATEGY_FLAGS override (tests)
 * @param {string|null} [a.only] restrict to one strategy
 * @returns {{strategy: string|null, skipped: Array<{strategy:string, reason:string}>}}
 */
/** BRO-8628: `only` is one strategy or a comma list (the batch's free-only rounds pass several). */
function onlyAllows(only, s) { return String(only).split(',').map((x) => x.trim()).includes(s); }

function selectStrategy({ gapClass, hasUrl, hasAdapter, outletId = null, urlFindTried = false, hasAnyAdapter = hasAdapter, freeTierOk = true, paidTierOk = true, paidTierHostSkipped = false, recency = null, showAgeDays = null, storedUrlOk = { ok: true, reason: 'not_gated' }, eligible = () => ({ ok: true, reason: 'not_gated' }), runGates = {}, flags = STRATEGY_FLAGS, only = null }) {
  let order = CLASS_STRATEGIES[gapClass] || [];
  // Subscriber outlet (Stage 4): a free refetch of a hard-paywalled page
  // returns the teaser, so the browser goes first; the free refetch stays as
  // the fallback when the browser is unavailable or auth fails.
  if (hasAdapter && order.indexOf('REFETCH_FREE') >= 0 && order.indexOf('BROWSER_SESSION') > order.indexOf('REFETCH_FREE')) {
    order = ['BROWSER_SESSION', ...order.filter((s) => s !== 'BROWSER_SESSION')];
  }
  // No free fetch tier can run for this url (scraper.freeTiersForUrl is
  // empty: BroadwayWorld has Playwright tier-skipped and no cookie jar), so a
  // free refetch makes zero requests and its "fetch_error" says nothing about
  // the page (BRO-7171, 31 such rows on 2026-11-16). Skip it, and keep the
  // capped paid fetch (BD_REQ_BUDGET) as this url's last route.
  // BRO-7943: PAID_FETCH goes last in EVERY url-class order, not only for urls
  // with no free tier (346 rows, 323 recent, dead-ended once REFETCH_FREE was
  // abandoned). Spend stays capped by BD_REQ_BUDGET + the ledger cooldown.
  // Never for a url already classified dead (URL_DEAD): paying to fetch a 404
  // is no evidence (gap-url-find.js applies the same rule after a hard 404).
  if (hasUrl && !NO_PAID_CLASSES.has(gapClass) && order.some((x) => URL_STRATEGIES.has(x)) && !order.includes('PAID_FETCH')) order = [...order, 'PAID_FETCH'];
  // Free sites with no route (broadwayworld, timeout, chicago-reader, blogs):
  // once the free refetch is spent for good, look for the real url (BRO-7943).
  // After a free refetch that RAN and got nowhere, the free url search goes
  // before the paid fetch. A url with no free tier at all (Talkin' Broadway,
  // BroadwayWorld) is usually right but unreachable for free: paid goes first.
  if (hasUrl && order.includes('REFETCH_FREE') && !order.includes('URL_FIND')) {
    const iPaid = order.indexOf('PAID_FETCH');
    order = freeTierOk && iPaid >= 0 ? [...order.slice(0, iPaid), 'URL_FIND', ...order.slice(iPaid)] : [...order, 'URL_FIND'];
  }
  // No stored url: every url-based route skips, so a row of any routed class
  // would sit unattempted forever (BRO-7702: 2 floor gaps older than 7 days had
  // no route at all). URL_FIND needs no url; it is the last route for such rows.
  if (!hasUrl && order.length && !order.includes('URL_FIND')) order = [...order, 'URL_FIND'];
  // BRO-8630: washpost / newyorker stored urls are often stale; find the right link
  // (one URL_FIND try) before the logged-in browser reads the stored one.
  const luf = require('./gap-login-url-first').loginUrlFirstOrder({
    outletId, hasUrl, order, urlFindTried, browserPlanned: !!hasAdapter && browserRouteUsable(flags, runGates),
  });
  order = luf.order;
  const skipped = [];
  for (const s of order) {
    if (only && !onlyAllows(only, s)) continue;
    const f = flags[s];
    if (!f || !f.enabled) { skipped.push({ strategy: s, reason: 'disabled' }); continue; }
    if (f.historicOnly && recency === 'recent') { skipped.push({ strategy: s, reason: 'disabled_recent' }); continue; }
    // A capture needs time to exist: waiting, not permanent (show_too_new is not in gap-terminal PERMANENT_SKIPS).
    if (f.minShowAgeDays && showAgeDays != null && showAgeDays < f.minShowAgeDays) { skipped.push({ strategy: s, reason: 'show_too_new' }); continue; }
    if (URL_STRATEGIES.has(s) && !hasUrl) { skipped.push({ strategy: s, reason: 'no_url' }); continue; }
    if (gapClass === 'URL_WRONG_PAGE' && URL_STRATEGIES.has(s) && storedUrlOk && !storedUrlOk.ok) {
      skipped.push({ strategy: s, reason: storedUrlOk.reason }); continue;
    }
    // BRO-8529: an adapter that exists but is off for the unattended run (nightly:false,
    // measured under the 30% bar) is not "no adapter": ~140 wsj/nyt/newyorker rows read as
    // "no route" forever under that label. adapter_nightly_off names the switch that holds them.
    if (s === 'BROWSER_SESSION' && !hasAdapter) { skipped.push({ strategy: s, reason: hasAnyAdapter ? 'adapter_nightly_off' : 'no_adapter' }); continue; }
    if (s === 'REFETCH_FREE' && !freeTierOk) { skipped.push({ strategy: s, reason: 'no_free_tier' }); continue; }
    // same for the paid route: no token, or Bright Data tier-skipped for the host
    // BRO-8949: a token is present but the host's domain config skips Bright Data: a setting, not an outage.
    if (s === 'PAID_FETCH' && !paidTierOk) { skipped.push({ strategy: s, reason: paidTierHostSkipped ? 'paid_tier_host_skipped' : 'no_paid_tier' }); continue; }
    // BRO-7997: Bright Data cannot log in. On an outlet with a usable subscriber
    // browser it went 0/19 (wsj, thestage, times-uk, nytimes); the browser is the
    // route that can read the page, so paid stays only as the fallback when the
    // browser route is unusable (flag off, or a run gate such as auth expired /
    // no GUI, which the driver re-applies after a mid-run session failure).
    // An explicit --strategy=PAID_FETCH run is the operator's choice and passes.
    if (s === 'PAID_FETCH' && !only && (hasAdapter || hasAnyAdapter) && browserRouteUsable(flags, runGates)) { skipped.push({ strategy: s, reason: 'subscriber_outlet_paid_blind' }); continue; }
    if (s === 'URL_FIND' && hasUrl && !luf.applied && order.includes('REFETCH_FREE') && !CLASS_STRATEGIES[gapClass].includes('URL_FIND')) {
      // Judged from REFETCH_FREE's own state, not the skipped list, so a
      // --strategy=URL_FIND run (which never visits REFETCH_FREE) still sees it.
      const rfReason = !freeTierOk ? 'no_free_tier' : eligible('REFETCH_FREE').reason;
      if (!REFETCH_SPENT.test(String(rfReason))) { skipped.push({ strategy: s, reason: 'refetch_not_spent' }); continue; }
    }
    const g = runGates[s];
    if (g && !g.ok) { skipped.push({ strategy: s, reason: g.reason }); continue; }
    const e = eligible(s);
    if (!e.ok) { skipped.push({ strategy: s, reason: e.reason }); continue; }
    return { strategy: s, skipped, loginUrlFirst: luf.applied && s === 'URL_FIND' };
  }
  return { strategy: null, skipped };
}

const { isMajorFulltextOutlet, isRecentProductionShow } = require('./outlet-fulltext');
// A gap the full-text floor counts: a major outlet on a 2025/26 production (BRO-7702).
const isFloorGap = (c) => isMajorFulltextOutlet(c.outletId) && isRecentProductionShow(String(c.showId || String(c.reviewKey || '').split('/')[0]));
const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

/**
 * Is a URL_WRONG_PAGE record's STORED url worth re-fetching (Stage 4)? A
 * cheap pre-filter only, never an identity decision (CLAUDE.md §3: no
 * metadata from urls; the acceptance gate judges the fetched text):
 *   - the show has started previews (a review of a show that has not begun
 *     is a different production: the Globe Seagull row holds a 2026 Barbican
 *     Seagull url, show previews 2027-01-15);
 *   - the url path is not proven to name another show or venue, using the
 *     guards the collector already applies (review-guards isUrlTitleMismatch
 *     / isVenueMismatch): deadline / variety / latimes rows point at
 *     unrelated news (Ben Affleck AI, a podcast) and need url rediscovery.
 * Pure (no IO).
 * @returns {{ok:boolean, reason:string}}
 */
function pathOf(url) { try { return new URL(url).pathname; } catch { return ''; } }
function storedUrlWorthRetry({ url, show, nowMs = Date.now() }) {
  if (!url) return { ok: false, reason: 'no_url' };
  if (!show) return { ok: false, reason: 'show_unknown' };
  const starts = [show.previewsStartDate, show.openingDate].map(ms).filter(Boolean);
  if (starts.length && Math.min(...starts) > nowMs) return { ok: false, reason: 'show_not_started' };
  const rg = require('./review-guards');
  // BRO-9534: "no title word in the slug" is not "names another show": a pun headline on a review path
  // (chicagoreader.com/arts-culture/theater-review/lycan-it-rough/ for Wolves) was read as another show and
  // stamped NOT_FINDABLE on a live page. A review-shaped path is retried; the page text is the judge.
  if (rg.isUrlTitleMismatch(url, show.title).isMismatch && !/\/(?:theat(?:er|re)-reviews?|reviews?)\//i.test(pathOf(url))) return { ok: false, reason: 'url_names_other_show' };
  if (rg.isVenueMismatch(url, show.venue, show.category).isMismatch) return { ok: false, reason: 'url_names_other_venue' };
  return { ok: true, reason: 'url_not_contradicted' };
}

/**
 * The collector's fetch gate (review-guards.shouldRetryFetch on the
 * failed-fetches.json entry) as seen by the gap engine's free refetch. Only
 * the cooldown blocks: 'abandoned' / 'max_retries_reached' mean the
 * COLLECTOR's route is spent, and the gap engine retries under its own ledger
 * cap (gap-recovery-ledger.strategyEligibility). Stage 4 measured plain fetch
 * working today on stage-west, londonlivinglarge, liamodell,
 * plays-international and all-that-dazzles-uk rows the old gate skipped.
 * @param {{shouldRetry:boolean, reason:string}} collectorDecision
 * @returns {{ok:boolean, reason:string}}
 */
function collectorRefetchGate(collectorDecision) {
  if (collectorDecision && !collectorDecision.shouldRetry && collectorDecision.reason === 'cooldown') {
    return { ok: false, reason: 'collector_cooldown' };
  }
  return { ok: true, reason: 'collector_route_spent_or_open' };
}

/**
 * Candidate order (BRO-7942, gap-plan-order.compareByBand): floor outlets on
 * recent shows, other recent, floor outlets on historic shows, the rest by
 * outlet tier; never-attempted before retries inside each band; then newest
 * show, cheapest planned strategy, a stable key.
 */
function compareCandidates(a, b) {
  // BRO-7942: the full band order lives in gap-plan-order (one comparator for the driver and URL_FIND).
  const cost = { F: 0, B: 1, P: 2, S: 2 };
  return require('./gap-plan-order').compareByBand({ costOf: (st) => (st ? cost[STRATEGY_FLAGS[st].cost] : 9) })(a, b);
}

/**
 * Live-run preflight. The acceptance gate's generic-title check reads the
 * repo's own data/shows.json and turns itself off (with only a warning) when
 * it is missing, and the cookie loader reads the repo's own data/cookies/.
 * A git worktree has neither (both are gitignored), so a live run from a
 * worktree would accept texts with a weaker gate and burn every subscriber
 * candidate on `no_cookies`. Found in the BRO-7171 Stage 2 pilot.
 * @param {{showsJsonReadable:boolean, cookieJarExists:boolean}} env
 * @returns {{fatal:string|null, runGates:object}}
 */
function liveEnvironmentGates({ showsJsonReadable, cookieJarExists }) {
  const runGates = {};
  if (!cookieJarExists) runGates.BROWSER_SESSION = { ok: false, reason: 'browser_unavailable:cookie_jar_missing' };
  const fatal = showsJsonReadable ? null
    : 'data/shows.json is not readable from this checkout, so the generic-title gate would be off; run from the main checkout or link data/shows.json';
  return { fatal, runGates };
}

module.exports = { browserRouteUsable, STRATEGY_FLAGS, CLASS_STRATEGIES, selectStrategy, compareCandidates, liveEnvironmentGates, storedUrlWorthRetry, collectorRefetchGate };
