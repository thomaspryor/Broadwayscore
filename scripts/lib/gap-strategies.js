'use strict';
/**
 * gap-strategies.js — the IO side of each gap-recovery strategy (BRO-7171
 * Stage 2). Each fetcher returns either
 *   { ok: true, rawText, url, html, via }        a candidate text for the gate, or
 *   { ok: false, outcome, reason }               a ledger outcome (gap-recovery-ledger OUTCOMES).
 * Nothing here writes a review file: the driver sends every candidate through
 * gap-acceptance.recoverReviewTextVerified (lock, fresh read, gate, one write).
 *
 * Evidence vs non-evidence reuses failed-fetch-policy: a thrown fetch is
 * classified with classifyFetchFailure, and a reason in NON_EVIDENCE_REASONS
 * (budget_capped, soft_404, route cap, code_error) is non_evidence.
 */

const FREE_TIERS = Object.freeze(['cookies-plain', 'playwright-first', 'playwright-last']);

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// BRO-9244: archivePriority 'urgent' puts the Wayback reads ahead of the shared queue (archive-rate-limiter). Only the
// driver's own ARCHIVE strategy asks for it; URL_FIND's candidate reads (fetchCandidateText) keep 'high', or its pool
// would crowd the urgent lane the same way it crowds the normal one.
function defaultDeps({ archivePriority = 'high' } = {}) {
  return {
    fetchPage: (url, opts) => require('./scraper').fetchPage(url, opts),
    freeTiersForUrl: (url) => require('./scraper').freeTiersForUrl(url),
    paidTierAvailable: (url) => require('./scraper').paidTierAvailable(url),
    bdBlockedCount: () => require('./scraper').getScraperStats().bdBlocked || 0,
    extractArticleText: (html, host) => require('./article-extractor').extractArticleText(html, host),
    isNotFoundHtml: (html) => require('./soft-404-body').isNotFoundHtml(html),
    listCaptureTimestamps: (url, opts) => require('./fetch-archive-fallback').listCaptureTimestamps(url, { priority: archivePriority, ...opts }),
    archiveSnapshotFetchUrl: (url, ts) => require('./archive-snapshot-url').archiveSnapshotFetchUrl(url, ts),
    // BRO-8898: Wayback snapshot reads share the archive limiter (they ran unpaced beside the paced lookups).
    fetchText: async (url) => {
      const r = await require('./fetch-archive-fallback').archiveFetch(url, { timeoutMs: 30000, priority: archivePriority, headers: { 'User-Agent': 'BroadwayScorecard/1.0' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    },
    discoverCorrectUrl: (review, sb, opts) => require('./url-discovery').discoverCorrectUrl(review, sb, opts),
  };
}

/** Ledger outcome for a fetch that threw (failed-fetch-policy classification). */
function outcomeForFetchError(message) {
  const { classifyFetchFailure, isNonEvidenceFailure } = require('./failed-fetch-policy');
  const reason = classifyFetchFailure({ message });
  // BRO-7944: keep the raw error + HTTP status so the ledger row says WHY (fetch_error rows were opaque).
  return { ok: false, outcome: isNonEvidenceFailure(reason) ? 'non_evidence' : 'no_evidence', reason, error: String(message || '').slice(0, 200), httpStatus: require('./gap-recovery-ledger').httpStatusFrom(message) };
}

/** Turn fetched HTML into a candidate, or the right refusal. */
function fromHtml(html, url, via, deps) {
  if (!html || typeof html !== 'string') return { ok: false, outcome: 'no_evidence', reason: 'fetch_error', error: `empty body via ${via || '?'} (${typeof html})` };
  // A 200 "page not found" template says nothing about the article: soft_404 is non-evidence.
  if (deps.isNotFoundHtml(html)) return { ok: false, outcome: 'non_evidence', reason: 'soft_404' };
  const text = deps.extractArticleText(html, hostOf(url));
  // BRO-7962: an unreadable page that is a bot check or a declared paywall still
  // counts as "no access" on this route (rejected keeps the caps and the
  // PAYWALL_NO_ACCESS write-off evidence), but it says nothing about whether the
  // LINK is this review, so the reason names it (URL_FIND must not refuse it).
  if (!text) return { ok: false, outcome: 'rejected', reason: walledReason(html) || 'extractor_null' };
  return { ok: true, rawText: text, url, html, via };
}

/**
 * BRO-7962: every tier answered with a bot check or wall (fetchPage puts the
 * page on err.challengeHtml). Same outcome as that page returned as content
 * (fromHtml): no access on this route, the link itself unjudged. Null when
 * the error carries no wall page. Pure.
 */
function walledFetchError(e) {
  // BRO-8629: the subscriber cookie fetch was refused with 401/402 (fetchPage's
  // err.authRefusedStatus): a login wall, the link unjudged. Only this typed
  // status counts; an untyped fetch error stays a fetch error (Bright Data may
  // still read it).
  // A later tier's unclassified page (an empty shell also lands in challengeHtml) must not hide the 401.
  const reason = (e && e.challengeHtml ? walledReason(e.challengeHtml) : null)
    || (e && (e.authRefusedStatus === 401 || e.authRefusedStatus === 402) ? 'login_required' : null);
  return reason ? { ok: false, outcome: 'rejected', reason, error: String(e.message || '').slice(0, 200) } : null;
}

// Unreadable-page reasons that describe the access, not the link (BRO-7962).
const WALLED_REASONS = new Set(['bot_challenge', 'paywalled', 'login_required']);
// schema.org paywall markup, also in its "isAccessibleForFree": "False" string form.
const NOT_FREE_RE = /"isAccessibleForFree"\s*:\s*(?:false|"false")/i;

/** 'bot_challenge' | 'paywalled' | null for an html page the extractor could not read. Pure. */
function walledReason(html) {
  if (require('./cookie-probes').isBotChallenge(html)) return 'bot_challenge';
  if (NOT_FREE_RE.test(String(html || ''))) return 'paywalled';
  return null;
}

/** Fetch `url` through the free fetchPage tiers only (no Bright Data / ScrapingBee). */
/**
 * BRO-8813: WSJ is read only by the logged-in browser (plain HTTPS gets the teaser or a 401
 * even with valid cookies, and its Playwright tier is domain-skipped), so it has no free tier
 * at all. Report the login wall a real WSJ 401 used to give (BRO-8629): URL_FIND hands the link
 * to the browser and skips Bright Data, instead of reading "no_free_tier" and paying for a teaser.
 */
function browserOnlyWall(url) {
  return require('./wsj-route').isBrowserOnlyUrl(url)
    ? { ok: false, outcome: 'rejected', reason: 'login_required', error: 'browser-only host: read by the logged-in browser (BRO-8813)' }
    : null;
}

async function fetchFree(url, deps) {
  const wall = browserOnlyWall(url);
  if (wall) return wall;
  // zero free tiers for this host: nothing would be fetched, so no evidence. Here, not only in
  // refetchFree, so every free-only fetch (urlRediscover's SERP url too) gets it (BRO-8092).
  if (deps.freeTiersForUrl && deps.freeTiersForUrl(url).length === 0) return { ok: false, outcome: 'non_evidence', reason: 'no_free_tier' };
  let res;
  try {
    res = await deps.fetchPage(url, { tiers: FREE_TIERS });
  } catch (e) {
    return walledFetchError(e) || outcomeForFetchError(e.message);
  }
  return fromHtml(res && res.content, url, `free:${(res && res.source) || '?'}`, deps);
}

async function refetchFree(c, deps = defaultDeps()) {
  if (!c.url) return { ok: false, outcome: 'non_evidence', reason: 'no_url' };
  const wall = browserOnlyWall(c.url);
  if (wall) return wall;
  // zero free tiers for this host: nothing would be fetched, so no evidence
  if (deps.freeTiersForUrl && deps.freeTiersForUrl(c.url).length === 0) return { ok: false, outcome: 'non_evidence', reason: 'no_free_tier' };
  const r = await fetchFree(c.url, deps);
  return r.ok ? { ...r, url: c.url } : r;
}

// Distinct captures tried per review (earliest first). Each costs one free
// archive.org fetch; 4 keeps a night's ARCHIVE work bounded.
const ARCHIVE_MAX_CAPTURES = 4;

/**
 * Earliest usable 200 Wayback capture of the stored url (pre-paywall copy). Free.
 * Three distinct failure outcomes (revised plan item 5):
 *   archive_unavailable  CDX or every snapshot fetch failed      -> non_evidence
 *   archive_empty        no 200 capture exists                   -> no_evidence
 *   archive_thin_copy /  captures exist but each one is a teaser,
 *   extractor_null       404 template or unextractable            -> rejected
 * A capture whose text is under archiveCopyDisposition's 1,000-char bar
 * (BRO-5874) is a teaser, not the review: skip it and try the next one.
 */
async function archive(c, deps = defaultDeps()) {
  if (!c.url) return { ok: false, outcome: 'non_evidence', reason: 'no_url' };
  let cdxError = null;
  const list = deps.listCaptureTimestamps
    ? await deps.listCaptureTimestamps(c.url, { limit: ARCHIVE_MAX_CAPTURES, onError: (e) => { cdxError = e; } })
    : [];
  if (!list.length) {
    if (cdxError) return { ok: false, outcome: 'non_evidence', reason: `archive_unavailable: ${String(cdxError.message).slice(0, 80)}` };
    return { ok: false, outcome: 'no_evidence', reason: 'archive_empty' };
  }
  const { archiveCopyDisposition } = require('./fetch-archive-fallback');
  let fetchedAny = false;
  let lastFetchError = null;
  let lastRefusal = null;
  let evidenceRefusal = null;
  for (const ts of list) {
    const snap = deps.archiveSnapshotFetchUrl(c.url, ts);
    if (!snap) continue;
    let html;
    try { html = await deps.fetchText(snap); } catch (e) { lastFetchError = e; continue; }
    fetchedAny = true;
    const r = fromHtml(html, c.url, `archive:${ts}`, deps);
    if (!r.ok) { lastRefusal = r; if (r.outcome === 'rejected' && !evidenceRefusal) evidenceRefusal = r; continue; }
    const disp = archiveCopyDisposition({ viaArchive: false, explicitSnapshot: true, stubOnFailure: false, textLength: r.rawText.length });
    if (disp !== 'ok') { evidenceRefusal = { ok: false, outcome: 'rejected', reason: 'archive_thin_copy' }; continue; }
    // The text is the stored url's article: the candidate url stays the original.
    return { ...r, url: c.url };
  }
  if (!fetchedAny) {
    return { ok: false, outcome: 'non_evidence', reason: `archive_unavailable: ${String((lastFetchError && lastFetchError.message) || 'bad snapshot url').slice(0, 80)}` };
  }
  // A thin copy or extractor miss on any capture is evidence; soft-404
  // snapshots alone say nothing about the review. But when some capture
  // could not be fetched at all, that one may have been the full copy: not
  // evidence, retry later.
  if (lastFetchError) return { ok: false, outcome: 'non_evidence', reason: `archive_unavailable: ${String(lastFetchError.message).slice(0, 80)}` };
  if (evidenceRefusal) return evidenceRefusal;
  return lastRefusal || { ok: false, outcome: 'non_evidence', reason: 'archive_unavailable: no usable snapshot' };
}

/**
 * Subscriber browser. `session` comes from browser-outlet-adapters.openSession
 * (opened once per outlet per run, auth probe passed). A body that will not
 * extract re-runs the probe: a lost session is auth_failed, not evidence.
 */
// Raw browser bodies under this length get a session re-probe before the
// acceptance gate can call them "too short" (gap-acceptance MIN_TEXT_CHARS is
// 300 after cleaning; the raw text is longer than the cleaned one).
const BROWSER_SHORT_BODY_CHARS = 500;

async function browserSession(c, session) {
  if (!session) return { ok: false, outcome: 'browser_unavailable', reason: 'no_session' };
  let r;
  try { r = await session.extract(c.url); } catch (e) {
    // A navigation timeout or a crashed page says nothing about the article.
    return { ok: false, outcome: 'non_evidence', reason: `navigation_error: ${String(e.message).split('\n')[0].slice(0, 80)}` };
  }
  // A body shorter than the acceptance floor would be refused as "too short",
  // which is evidence; a logged-out page reads the same way, so re-probe first.
  const shortBody = r && r.text && r.text.length < BROWSER_SHORT_BODY_CHARS;
  if (r && r.text && !shortBody) return { ok: true, rawText: r.text, url: c.url, html: r.html || '', via: 'browser' };
  // The outlet answered 404/410 to a logged-in session: evidence the stored url
  // is dead (Stage 4; it used to fall through to a probe and read as rejected).
  if (r && r.notFound) return { ok: false, outcome: 'no_evidence', reason: `url_not_found_${r.status || 404}` };
  // One policy with the recover-*-browser.js scripts (browser-outlet-adapters
  // resolveBrowserMiss): a bot check, an access wall or a lost session is never
  // evidence about the review.
  if (session.probe) {
    const { resolveBrowserMiss } = require('./browser-outlet-adapters');
    const v = await resolveBrowserMiss(r, { probe: session.probe, minAuthChars: session.minAuthChars || 1, refusalCode: shortBody ? 'too_short' : null });
    if (v.action === 'stop') return { ok: false, outcome: 'auth_failed', reason: v.reason };
    if (v.action === 'skip') return { ok: false, outcome: 'non_evidence', reason: v.reason };
  } else if (/robot|denied|too many|bot-check|challenge/i.test(String(r && r.error))) {
    return { ok: false, outcome: 'non_evidence', reason: 'bot_check' };
  } else if (r && r.authWall) {
    return { ok: false, outcome: 'non_evidence', reason: 'access_wall' };
  }
  // Session verified live: a short body goes to the acceptance gate as usual.
  if (shortBody) return { ok: true, rawText: r.text, url: c.url, html: r.html || '', via: 'browser' };
  return { ok: false, outcome: 'rejected', reason: 'extractor_null' };
}

/**
 * SERP url rediscovery, then a free fetch of the hit. The url change is proven
 * (or refused) later by the acceptance gate's identity proof.
 * @returns candidate | refusal, plus `serpRan` (true when a live search ran, so
 *   the driver advances the file's serpRetryCount)
 */
async function urlRediscover(c, { scrapingBeeKey = '', brightDataKey = '' } = {}, deps = defaultDeps()) {
  if (!scrapingBeeKey && !brightDataKey) return { ok: false, outcome: 'non_evidence', reason: 'no_serp_key', serpRan: false };
  let found;
  try {
    found = await deps.discoverCorrectUrl(
      { showId: c.showId, outletId: c.outletId, outlet: c.outlet, url: c.url || '', criticName: c.criticName, source: c.source },
      scrapingBeeKey, { brightDataKey },
    );
  } catch (e) {
    return { ok: false, outcome: 'non_evidence', reason: `code_error: ${String(e.message).slice(0, 80)}`, serpRan: false };
  }
  if (found === '__SERP_UNAVAILABLE__') return { ok: false, outcome: 'non_evidence', reason: 'serp_unavailable', serpRan: false };
  if (!found) return { ok: false, outcome: 'no_evidence', reason: 'no_serp_match', serpRan: true };
  const newUrl = require('./scraper').unwrapRedirectUrl(typeof found === 'string' ? found : found.url);
  if (c.url && !require('./url-change-invariant').urlCanonicallyChanged(c.url, newUrl)) {
    return { ok: false, outcome: 'no_evidence', reason: 'serp_returned_same_url', serpRan: true };
  }
  const r = await fetchFree(newUrl, deps);
  if (!r.ok) return { ...r, url: newUrl, serpRan: true };
  return { ...r, url: newUrl, serpRan: true };
}

const DEAD_URL_REASONS = Object.freeze({
  url_not_found_404: 404, url_not_found_410: 410, // logged-in subscriber browser (browserSession)
  url_dead_404: 404, url_dead_410: 410, // free refetch (failed-fetch-policy classification)
});

/**
 * Field patch that records a hard 404/410 on the review's CURRENT url, or null.
 * `httpStatus` is the field rediscover-review-urls.js Phase 3 already ranks
 * first for SERP url discovery, and text-gap-classify reads as URL_DEAD, so
 * the next run plans ARCHIVE / rediscovery instead of re-fetching a dead url
 * through the subscriber browser (BRO-7171: 31 WaPo, 16 WSJ, 12 New Yorker
 * and 5 NYT urls answered 404 to a logged-in session; the evidence stayed in
 * the engine ledger only). Url-bound: url-change-invariant clears it when the
 * url moves, and a record whose url moved since the fetch is left alone.
 * Pure.
 * @param {object} review  fresh on-disk record
 * @param {{url:string|null, outcome:string, reason:string}} result  strategy result for that url
 * @returns {object|null}
 */
function deadUrlStampPatch(review, { url, outcome, reason }) {
  if (!review || outcome !== 'no_evidence') return null;
  const status = DEAD_URL_REASONS[reason];
  if (!status || !url || review.url !== url) return null;
  if (review.contentTier === 'complete') return null;
  if (review.httpStatus === status) return null;
  return { httpStatus: status };
}

/**
 * Paid fetch of the stored url (Bright Data web unlocker, no login). The
 * Telegraph returned full premium text this way in Nov 2026 with the
 * subscription cancelled. Spend is capped by BD_REQ_BUDGET inside fetchPage;
 * a capped request is non_evidence (failed-fetch-policy).
 */
async function paidFetch(c, deps = defaultDeps()) {
  if (!c.url) return { ok: false, outcome: 'non_evidence', reason: 'no_url' };
  if (deps.paidTierAvailable && !deps.paidTierAvailable(c.url)) return { ok: false, outcome: 'non_evidence', reason: 'no_paid_tier' };
  let res;
  const blockedBefore = deps.bdBlockedCount ? deps.bdBlockedCount() : 0;
  try { res = await deps.fetchPage(c.url, { tiers: ['brightdata'] }); } catch (e) {
    // the night's BD budget / breaker withheld THIS request: not evidence
    const capped = !!deps.bdBlockedCount && deps.bdBlockedCount() > blockedBefore;
    // BRO-7962 cousin (BRO-8092): Bright Data answered with a bot check / wall
    // (err.challengeHtml): same no-access outcome as that page returned as
    // content (fromHtml) and as REFETCH_FREE, not a bare fetch_error.
    const walled = capped ? null : walledFetchError(e);
    if (walled) return walled;
    const { classifyFetchFailure, isNonEvidenceFailure } = require('./failed-fetch-policy');
    const reason = classifyFetchFailure({ message: e.message, bdWasCapped: capped });
    return { ok: false, outcome: isNonEvidenceFailure(reason) ? 'non_evidence' : 'no_evidence', reason, error: String(e.message || '').slice(0, 200), httpStatus: require('./gap-recovery-ledger').httpStatusFrom(e.message) };
  }
  const r = fromHtml(res && res.content, c.url, 'paid:brightdata', deps);
  return r.ok ? { ...r, url: c.url } : r;
}

// Paid SERP queries URL_FIND may spend per process (the rest of the night's
// SERP_QUERY_BUDGET stays with the other strategies).
let urlFindSerpUsed = 0;
const urlFindSerpMax = () => { const n = parseInt(process.env.GAP_URL_FIND_SERP_MAX || '15', 10); return Number.isFinite(n) ? n : 15; };
let urlFindEnv = null;
// Bright Data fetches URL_FIND may spend per process, so it cannot eat the
// night's BD_REQ_BUDGET before PAID_FETCH (the paywall route) runs.
let urlFindBdUsed = 0;
const urlFindBdLeft = () => { const n = parseInt(process.env.GAP_URL_FIND_BD_MAX || '8', 10); return urlFindBdUsed < (Number.isFinite(n) ? n : 8); };
// BRO-8690: URL_FIND searches run concurrently, so a paid slot is reserved
// (checked and counted in one synchronous step) before the await and handed
// back when it went unused. Check-then-count across an await let N parallel
// reviews all pass the check and overspend the cap by N-1.
function reserveUrlFindSerp() { if (urlFindSerpUsed >= urlFindSerpMax()) return false; urlFindSerpUsed++; return true; }
function reserveUrlFindBd() { if (!urlFindBdLeft()) return false; urlFindBdUsed++; return true; }
function urlFindPaidUsed() { return { serp: urlFindSerpUsed, bd: urlFindBdUsed }; }
// Candidate page fetches across concurrent searches share one scraper (and its
// Playwright browser, which a single hung page's timeout resets for everyone):
// at most GAP_URL_FIND_FETCH_CONCURRENCY (default 3) at a time. The index
// lookups, where the time goes, are not limited by this.
function semaphore(maxFn) {
  let active = 0; const q = [];
  return {
    acquire() { if (active < maxFn()) { active++; return Promise.resolve(); } return new Promise((r) => q.push(r)); },
    release() { const n = q.shift(); if (n) n(); else active--; },
    get active() { return active; },
  };
}
const fetchSlot = semaphore(() => { const n = parseInt(process.env.GAP_URL_FIND_FETCH_CONCURRENCY || '3', 10); return Number.isFinite(n) && n > 0 ? n : 3; });
function resetUrlFindPaid() { urlFindSerpUsed = 0; urlFindBdUsed = 0; }
const URL_FIND_CANDIDATES_PER_METHOD = 3;
// Gate refusals that say the page is NOT this review (vs. "is it, but unreadable").
const URL_IDENTITY_REFUSALS = new Set(['identity_unproven', 'url_change_refused', 'show_not_mentioned', 'wrong_article', 'byline_conflict', 'date_implausible', 'multi_show_no_section', 'blocklisted', 'non_review_url', 'non_review_text']);

/** Corpus index, shows and registry, built once per process. */
function urlFindEnvironment({ dir, rootDir }) {
  const showsPath = process.env.SHOWS_JSON_PATH || require('path').join(rootDir, 'data', 'shows.json');
  const key = `${dir}\0${rootDir}\0${showsPath}`;
  if (urlFindEnv && urlFindEnv.key === key) return urlFindEnv;
  const fs = require('fs');
  const path = require('path');
  const UF = require('./gap-url-find');
  const reg = JSON.parse(fs.readFileSync(path.join(rootDir, 'data', 'outlet-registry.json'), 'utf8'));
  // SHOWS_JSON_PATH first (BRO-8107), as every shared shows reader does.
  const showsRaw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const titles = new Map((showsRaw.shows || showsRaw).map((s) => [s.id, s.title]));
  urlFindEnv = { key, registry: reg.outlets || reg, corpus: UF.buildCorpusIndex(dir, (id) => titles.get(id)), archiveDir: path.join(rootDir, 'data', 'aggregator-archive') };
  return urlFindEnv;
}

/**
 * URL_FIND: find the original url of a review we hold no (or a dead) url for,
 * free methods first, fetch each found url (free, Wayback, then Bright Data
 * within budget), and return the first candidate the acceptance gate would
 * take (decide-only; the driver then runs the real locked write, LLM check
 * included). Every method's result goes in `methods` for the ledger: a review
 * is only written off once each method has run to the end
 * (gap-url-find.urlFindProgress, gap-terminal NOT_FINDABLE).
 * @returns candidate | refusal, plus `methods` {METHOD: status}
 */
// BRO-8099: the outlet has a logged-in browser adapter, so fetchCandidateText skips
// Bright Data once the free tier has shown the wall (the browser reads it instead).
const defaultSubscriberOutlet = (outletId) => !!require('./browser-outlet-adapters').adapterFor(outletId);

// BRO-8690: seeds {METHOD: [url]} re-reads links an earlier free-only pass of this review found but could not read
// without a paid fetch (its paidRetry), under their own method, with no index query; used by the in-place paid step.
// BRO-8632: method status when every link it found was a blocked (superseded) url: not done, not an error.
const SUPERSEDED_ONLY = 'superseded_only';
// BRO-8632: canonical match against the review's superseded urls.
function isBlockedUrl(url, blockedUrls) {
  if (!blockedUrls || !blockedUrls.length) return false;
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  return blockedUrls.some((b) => !urlCanonicallyChanged(b, url));
}

async function urlFind(c, { dir, rootDir, serpKeys = {}, refusedUrls = new Set(), methods: only = null, freeOnly = false, budgets = null, seeds = null, blockedUrls = [] } = {}, ufDeps = null) {
  const subscriberOutlet = (ufDeps && ufDeps.subscriberOutlet) || defaultSubscriberOutlet;
  const fs = require('fs');
  const path = require('path');
  const UF = require('./gap-url-find');
  const { recoverReviewTextVerified, pageHeadline, pagePublishDate, pageByline } = require('./gap-acceptance');
  const env = urlFindEnvironment({ dir, rootDir });
  let review;
  try { review = JSON.parse(fs.readFileSync(c.filePath, 'utf8')); } catch (e) { return { ok: false, outcome: 'non_evidence', reason: `code_error: ${e.message}`, methods: {} }; }
  const showId = c.showId || path.basename(path.dirname(c.filePath));
  const show = c.show || null;
  const title = (show && show.title) || review.showTitle || showId;
  const ce = env.corpus.get(review.outletId) || { urls: [], samples: [] };
  const profile = UF.learnOutletProfile(ce.urls);
  const hosts = UF.outletHosts(review.outletId, profile, env.registry);
  if (!profile.hosts.length) profile.hosts = hosts.slice(0, 2);
  // freeOnly (a free-only URL_FIND slot, BRO-7171 item c): no paid SERP, no
  // Bright Data fetch. SERP then reads 'skipped_paid', which never counts as done.
  // Paid SERP runs last (URL_FIND_RUN_ORDER); its slot is reserved when it runs.
  const serpLeft = !freeOnly && urlFindSerpUsed < urlFindSerpMax();
  const ctx = { review: { ...review, showId }, show, title, profile, hosts, archiveDir: env.archiveDir, templates: UF.learnSlugTemplates(ce.samples), titleDirs: UF.learnTitleStartDirs(ce.samples), serpKeys, allowPaid: serpLeft };
  const status = {};
  const tried = new Set([...refusedUrls].map((u) => u.replace(/\/$/, '')));
  const refusedCandidates = [];
  const foundUnreadable = [];
  // BRO-8000: each errored method's error text (the ledger kept none, so a week-long outage was invisible).
  const methodErrors = {};
  // BRO-9097: the Wayback pending breakdown (queued / parked / refused / over cap) when WAYBACK_CDX ends 'pending_index'.
  let waybackQueue = null;
  // BRO-7962 review: each method's status if its walled links turn out dead,
  // so a browser 404 never marks a method done that had unread or errored links.
  const methodsIfWalledRefused = {};
  // BRO-8950: for each found_unreadable method, what still keeps it open ([] = every candidate read or refused, every
  // query answered, only no-gain links left: an answer, gap-url-find urlFindRowMethods). Entries name their link so a
  // later browser 404 or paid re-read can clear just that one: 'more_candidates', 'query_error', 'pending_index',
  // 'walled <url>', 'unread <url>' (fetch failed), 'retry <url>' (short read), 'found <url>' (readable, refused, not no-gain).
  const methodsOpen = {};
  // BRO-8690: links a free-only pass could not read for want of a paid fetch (walled or a fetch error): the paid step re-reads them.
  const paidRetry = [];
  // BRO-8690: where each review's time goes (ms per method, candidate fetches included), for the ledger.
  const timings = {};
  const priorCands = []; // BRO-8827: candidates earlier methods produced (exact Wayback lookups on prefix-403 hosts)
  const order = only ? UF.URL_FIND_RUN_ORDER.filter((m) => only.includes(m)).concat(only.filter((m) => !UF.URL_FIND_RUN_ORDER.includes(m))) : UF.URL_FIND_RUN_ORDER;
  for (const m of order) {
    const mStart = Date.now();
    try {
    const seeded = seeds && Array.isArray(seeds[m]) && seeds[m].length ? seeds[m] : null;
    if (m === 'SERP' && !serpLeft) { status[m] = 'skipped_paid'; continue; }
    // BRO-8690: an open index breaker fails every query fast anyway; skip the
    // method with no call (no collinfo fetch, no pacing slot) while it is open.
    if (!seeded && (m === 'WAYBACK_CDX' || m === 'COMMON_CRAWL') && !(ufDeps && ufDeps.indexBreaker) && UF.indexBreakerOpen(m)) { status[m] = 'error'; methodErrors[m] = UF.INDEX_SKIP_LABEL; continue; }
    if (m === 'COMMON_CRAWL' && !seeded) { try { await ensureCcCollections(UF); } catch (e) { const f = ccCollinfoFailure(e, UF); status[m] = f.status; methodErrors[m] = f.error; continue; } }
    let serpHeld = false;
    if (m === 'SERP') { serpHeld = reserveUrlFindSerp(); if (!serpHeld) { status[m] = 'skipped_paid'; continue; } }
    // BRO-8690: per-method budget override (an in-place search's shorter index budgets, gap-url-find-pool.inPlaceMethodBudgets).
    const mBudget = budgets && budgets[m] != null ? { budgetMs: budgets[m] } : {};
    const r = seeded ? { candidates: seeded.map((url) => ({ url })), tried: [], error: null } : await UF.runMethod(m, { ...ctx, ...mBudget, priorCandidates: priorCands, allowPaid: m === 'SERP' ? serpHeld : ctx.allowPaid }, ufDeps || undefined);
    if (serpHeld && !r.paid) urlFindSerpUsed--;
    if (m !== 'WAYBACK_CDX') priorCands.push(...(r.candidates || []));
    if (r.error) methodErrors[m] = String(r.error).slice(0, 160);
    // A typed blocked route (IA CDX needs auth) is not evidence: its own status, never done.
    if (r.blocked && !r.candidates.length) { status[m] = r.blocked; continue; }
    // BRO-8827: Wayback prefix work queued for the slow lane (or a host that refuses prefix queries): open, not an error.
    // BRO-8949: when the ONLY open Wayback work is a host that refuses prefix scans (wayback-query-plan refusedHosts, recorded
    // only with IA keys sent), the method is not waiting on the lane: 'prefix_refused' is never an answer, but each such
    // night is a real refusal that the multi-night 'unavailable' rule (gap-route-exhaustion indexLookupFailed) may count.
    if (r.pending && !r.candidates.length && !r.blocked && !(r.error && !/partial:/.test(r.error))) { status[m] = r.pending === UF.PREFIX_REFUSED ? UF.PREFIX_REFUSED : 'pending_index'; if (m === 'WAYBACK_CDX' && status[m] === 'pending_index' && r.pendingParts) waybackQueue = r.pendingParts; continue; }
    if (r.error && !r.candidates.length) { status[m] = /no_serp_key/.test(r.error) ? 'skipped_paid' : 'error'; continue; }
    // BRO-8741: Wayback finished except scans too heavy to ever answer: typed and listed (waybackQueue), never a silent no_candidates.
    if (m === 'WAYBACK_CDX' && r.scanInfeasible && r.scanInfeasible.length && r.pendingParts) waybackQueue = r.pendingParts;
    if (!r.candidates.length) {
      status[m] = m === 'WAYBACK_CDX' && r.scanInfeasible && r.scanInfeasible.length ? UF.SCAN_INFEASIBLE : UF.methodNotApplicable(m, r, ctx) ? 'not_applicable' : 'no_candidates';
      continue;
    }
    // Links refused on earlier nights do not use up this night's slots.
    // BRO-8632: a url whose recovery another writer already superseded (gap-recovery-ledger
    // supersededBlockUrls) is never re-taken: it would re-push the same chrome nightly.
    const fresh = r.candidates.filter((x) => !tried.has(x.url.replace(/\/$/, '')) && !isBlockedUrl(x.url, blockedUrls));
    // A link skipped only because it is blocked is not refused on evidence: the block lifts once the
    // newer text degrades, so the method must not read as done (METHOD_DONE) or exhaust the route.
    const blockedSeen = r.candidates.some((x) => isBlockedUrl(x.url, blockedUrls));
    let st = fresh.length > URL_FIND_CANDIDATES_PER_METHOD ? 'more_candidates' : 'candidates_refused';
    const open = st === 'more_candidates' ? ['more_candidates'] : []; // BRO-8950 (methodsOpen)
    let walledSeen = false;
    for (const cand of fresh.slice(0, URL_FIND_CANDIDATES_PER_METHOD)) {
      tried.add(cand.url.replace(/\/$/, ''));
      // The Bright Data slot is reserved at the moment of paying (fetchCandidateText), never held through the free tiers.
      let got;
      await fetchSlot.acquire();
      try { got = await UF.fetchCandidateText(cand.url, { allowBd: freeOnly ? false : reserveUrlFindBd, subscriberOutlet: subscriberOutlet(review.outletId) }, (ufDeps && ufDeps.fetchDeps) || null); } finally { fetchSlot.release(); }
      if (!got.ok) {
        // Refused only when every route answered with evidence (404, no
        // capture, extractor null); a timeout or budget cap leaves it open.
        const walled = UF.walledFetchReason(got.tried);
        if (freeOnly && !UF.fetchRefusedOnEvidence(got.tried)) paidRetry.push({ url: cand.url, method: m });
        // BRO-7962: a link behind a paywall or bot check is found, not refused:
        // keep it (the driver hands it to the logged-in browser when the outlet has one).
        if (walled) { foundUnreadable.push({ url: cand.url, code: walled, method: m }); walledSeen = true; open.push(`walled ${cand.url}`); continue; }
        if (UF.fetchRefusedOnEvidence(got.tried)) refusedCandidates.push(cand.url);
        else {
          open.push(`unread ${cand.url}`); // BRO-8950: a candidate we could not read keeps the method open
          if (st !== 'found_unreadable') {
            st = 'error';
            // BRO-8880: an 'error' status always carries its reason (138 SLUG_GUESS errors in one round had none).
            if (!methodErrors[m]) methodErrors[m] = UF.candidateFetchOpenReason(m, got.tried);
          }
        }
        continue;
      }
      const d = await ((ufDeps && ufDeps.gate) || recoverReviewTextVerified)({
        filePath: c.filePath, rawText: got.rawText, url: cand.url, expectUrl: review.url || null, headline: pageHeadline(got.html), pageDate: pagePublishDate(got.html, cand.url), pageByline: pageByline(got.html, review.outletId),
        labels: { fetchMethod: 'x', sourceMethod: 'x' }, dryRun: true, show, ctxOpts: { reviewTextsDir: dir },
      });
      if (d.ok || d.code === 'dry_run_needs_llm') {
        status[m] = 'found';
        timings[m] = Date.now() - mStart;
        return { ok: true, rawText: got.rawText, url: cand.url, html: got.html, via: `url-find:${m}:${got.via}`, methods: status, foundBy: m, refusedCandidates, foundUnreadable, methodsIfWalledRefused, methodsOpen, methodErrors, waybackQueue, timings, paidRetry };
      }
      if (URL_IDENTITY_REFUSALS.has(d.code)) { refusedCandidates.push(cand.url); continue; }
      // BRO-7986: the record's url is pinned and this link is not a cosmetic
      // variant of it, so this record can never take it: refused for this
      // record (not identity evidence about the page), or the method stays
      // open and re-finds it every cooldown at SERP/BD cost.
      if (d.code === 'url_pinned') { refusedCandidates.push(cand.url); continue; }
      // The page may well be this review but cannot be taken (paywall, too
      // short, not longer, record locked): the link is found, never "not
      // findable". Keep it for the ledger; the method stays open.
      // BRO-8690: a short free read (a teaser) is what a paid-capable search would have sent to Bright Data (fetchCandidateText minChars).
      const shortRead = String(got.rawText || '').length < UF.CANDIDATE_MIN_CHARS;
      // BRO-8950: a short read is never proof (a free-only teaser, or a paid fetch that failed and left the free body),
      // unless the body judged is Bright Data's own read (gap-url-find judgedPaidRead) and not too_short: then it is the
      // page, judged like a full read. shortPaidRead marks such entries in the ledger (rollback / audit can find them).
      const paidShort = shortRead && d.code !== 'too_short' && UF.judgedPaidRead(got);
      foundUnreadable.push(paidShort ? { url: cand.url, code: d.code, method: m, shortPaidRead: true } : { url: cand.url, code: d.code, method: m });
      if (freeOnly && shortRead) paidRetry.push({ url: cand.url, method: m });
      st = 'found_unreadable';
      if (shortRead && !paidShort) open.push(`retry ${cand.url}`);
      else if (!UF.noGainRefusal(d.code, review.outletId)) open.push(`found ${cand.url}`);
    }
    // A query that errored left part of the index unsearched: refusing what
    // the other queries found does not finish the method (ship-check P1).
    if (r.error && st === 'candidates_refused') st = 'error';
    if (blockedSeen && st === 'candidates_refused') st = SUPERSEDED_ONLY;
    // BRO-8827: refusing what the exact lookups found does not finish Wayback while prefix work is pending.
    if (r.pending && st === 'candidates_refused') st = 'pending_index';
    // BRO-8741: a refusal keeps its 'candidates_refused' status (refusalTrusted gates read it); the infeasible scans
    // are still listed in waybackQueue (set above).
    if (r.error) open.push('query_error');
    if (r.pending) open.push('pending_index');
    if (walledSeen) methodsIfWalledRefused[m] = st;
    status[m] = walledSeen ? 'found_unreadable' : st;
    if (status[m] === 'found_unreadable') methodsOpen[m] = open;
    } finally { if (!(m in timings)) timings[m] = Date.now() - mStart; }
  }
  return { ok: false, ...UF.urlFindOutcome(status, foundUnreadable), methods: status, refusedCandidates, foundUnreadable, methodsIfWalledRefused, methodsOpen, methodErrors, waybackQueue, timings, paidRetry };
}

// BRO-8542 (COMMON_CRAWL half): one failed collinfo fetch used to fail Common
// Crawl for the whole process, so every later review that night wrote an errored
// row ('collinfo: fetch failed', 2223 of 2385 on the 2026-12-05 nightly). Now a
// failure cools down and is retried, like the index breaker (10 min, doubling
// per failed retry, capped at 60); reviews inside the cool-down are breaker skips
// (INDEX_SKIP_LABEL), not failed lookups. Single-flight: concurrent reviews
// (the URL_FIND pool runs 8) share ONE fetch, never one each (each proxied
// fetch was a paid proxy call before BRO-8822; now a data.commoncrawl.org read).
const CC_COLLINFO_COOLDOWN_MS = 10 * 60000;
const CC_COLLINFO_MAX_COOLDOWN_MS = 60 * 60000;
async function ensureCcCollections(UF, { now = Date.now, cooldownMs = CC_COLLINFO_COOLDOWN_MS, maxCooldownMs = CC_COLLINFO_MAX_COOLDOWN_MS } = {}) {
  const st = ensureCcCollections;
  if (st.done) return;
  if (st.inFlight) return st.inFlight;
  if (st.failed && now() < st.retryAt) {
    // A typed IP block stays a typed block (blocked route, not a skip).
    if (st.failed.kind === 'index_ip_blocked') throw st.failed;
    throw Object.assign(new Error('common crawl index list unavailable (cooling down)'), { breakerSkip: true });
  }
  st.inFlight = (async () => {
    try {
      UF.setCcCollections(JSON.parse(await UF.defaultDeps().fetchText('https://index.commoncrawl.org/collinfo.json', { timeoutMs: 60000 })));
      st.done = true; st.failed = null; st.failures = 0;
    } catch (e) {
      st.failures = (st.failures || 0) + 1;
      st.failed = e instanceof Error ? e : new Error(String(e));
      st.retryAt = now() + Math.min(cooldownMs * 2 ** (st.failures - 1), maxCooldownMs);
      throw e;
    } finally { st.inFlight = null; }
  })();
  return st.inFlight;
}
/** Ledger status + error for a review whose collinfo fetch failed. Pure. A cool-down skip is a breaker skip, not a failed lookup. */
function ccCollinfoFailure(e, UF) {
  if (e && e.kind === 'index_ip_blocked') return { status: 'index_ip_blocked', error: 'index_ip_blocked' };
  return { status: 'error', error: e && e.breakerSkip ? UF.INDEX_SKIP_LABEL : `collinfo: ${String(e && e.message).slice(0, 140)}` };
}
function resetCcCollections() { Object.assign(ensureCcCollections, { done: false, failed: null, retryAt: 0, failures: 0, inFlight: null }); }

module.exports = { ensureCcCollections, ccCollinfoFailure, resetCcCollections, CC_COLLINFO_COOLDOWN_MS, CC_COLLINFO_MAX_COOLDOWN_MS, reserveUrlFindSerp, reserveUrlFindBd, urlFindPaidUsed, resetUrlFindPaid, semaphore, FREE_TIERS, WALLED_REASONS, URL_IDENTITY_REFUSALS, walledReason, walledFetchError, refetchFree, archive, browserSession, urlRediscover, paidFetch, urlFind, outcomeForFetchError, fromHtml, defaultDeps, deadUrlStampPatch, DEAD_URL_REASONS };
