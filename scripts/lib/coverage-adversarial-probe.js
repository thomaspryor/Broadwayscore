'use strict';

// Reused verbatim (not reimplemented) per the plan's "no new parallel
// machinery" rule and the day-one triage's own instruction: a canonical
// URL comparator already exists for exactly this problem (dedup comparison
// stripping scheme/www/trailing-slash/fragment/tracking-params — see its
// own header). Requiring it here keeps this module's own fs/path requires
// unexecuted at call time (module load only), so the "pure, fixture-testable"
// contract above still holds.
const { normalizeUrl: canonicalizeUrlForCompare } = require('./review-normalization');
// The canonical aggregator-domain set (show-score.com, stagedoor.com, etc.) —
// their OWN show-landing pages surface constantly in the naive census arm
// (they list every outlet's stars, so they rank for "<title> review") but are
// never themselves a review to gather; a real aggregator-sourced star-stub
// carries this URL on disk already and is matched by lookupRecord() before
// this ever runs. Reused verbatim, not re-derived, per the day-one triage's
// instruction to check existing aggregator/venue classifications first.
const { AGGREGATOR_DOMAINS } = require('./aggregator-domains');
// Ticketing/venue-production-page/event-listing patterns — canonical copy in
// non-review-url-patterns.js, shared with audit-show-review-gap.js's own
// discovery-time isReviewUrl() filter (task #907 ship-check finding: this
// module originally hand-duplicated a subset of these; two independently
// maintained copies of the same policy will drift).
const { namedNonReviewReason } = require('./non-review-url-patterns');
// Ingest-time's own canonical "never a review" block-list (social/ticket/
// aggregator-roundup/reference domains + feature/interview paths) — the SAME
// list explainExclusion() already stamps 'blockedReviewUrl' against once a
// candidate is on disk. Before this, a not-yet-captured URL on one of these
// domains (lovelondonloveculture.com, westendtheatre.com, etc.) fell through
// classifyNonReviewUrl() to 'gap' — the exact drift this module's own header
// warns two independently-maintained "is this a review" lists will produce
// (task #1036: the-car-man-west-end-2026's Love London Love Culture round-up
// read as an undiscovered gap for 2 days although review-guards.js already
// knows the domain is never a review).
const { isBlockedReviewUrl } = require('./domain-filters');
const { classifySample } = require('./census-recall.js');

/**
 * coverage-adversarial-probe.js — pure decision layer for the Coverage
 * Verdict S5 weekly adversarial probe (task #903, the FINAL sprint).
 *
 * The plan's acceptance bar (S5) is deliberately NOT "the owner found nothing
 * wrong this week" — that passes vacuously the moment the owner stops
 * checking, which is the exact failure mode #872 exists to end (four
 * consecutive spot-checks in a row found reviews the census had reported
 * absent). Instead: every week, take 5 shows the owner did NOT choose, run
 * the same naive Google query a human would type (S1's harness,
 * scripts/audit-serp-census-recall.js / scripts/lib/census-recall.js — reused
 * verbatim, not re-implemented), and assert every review URL that query
 * surfaces is either LIVE on the site or NAMED — explainExclusion() gives the
 * rule that kept it out. A URL that is neither is a real, current gap the
 * pipeline missed, which is exactly the class of incident the plan exists to
 * stop from recurring silently.
 *
 * "Two consecutive clean weeks = done" (plan S5) is judged here, not by the
 * cron: evaluateAcceptance() reads the trend ledger the CLI wrapper
 * (scripts/coverage-adversarial-probe.js) appends to weekly and decides
 * whether the run of evidence clears the bar. It is deliberately blind to
 * outage weeks (verdict:'inconclusive') — a dead SERP chain must not
 * manufacture two false "clean" weeks any more than it should manufacture a
 * false regression (the same #898 lesson census-recall.js already encodes).
 *
 * Pure — no fs, no network, no clock reads except via injected `now`. All I/O
 * (SERP calls, on-disk review lookups, trend file read/write) lives in the
 * CLI wrapper so this module is unit-testable against fixtures alone.
 */

/** Minimum days apart for two trend entries to count as separate weekly runs
 * rather than a manual re-trigger + its own re-run on the same day. */
const MIN_RUN_GAP_DAYS = 5;
/** Consecutive clean runs required before the probe calls the sprint proven. */
const REQUIRED_CLEAN_RUNS = 2;
const DEFAULT_SAMPLE = 5;
const DEFAULT_DAYS = 45;

/** Deterministic PRNG (mulberry32) so --seed makes the sample reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rand) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Random recent openings, with settling shows removed before they spend slots. */
function pickSample(shows, opts = {}) {
  const explicit = opts.showIds;
  if (explicit) {
    const ids = String(explicit).split(',').map(s => s.trim()).filter(Boolean);
    return { pool: ids.map(id => shows.find(s => s.id === id)).filter(Boolean), settlingSkipped: 0 };
  }
  const days = opts.days === undefined ? DEFAULT_DAYS : opts.days;
  const sample = opts.sample === undefined ? DEFAULT_SAMPLE : opts.sample;
  const now = opts.now === undefined ? Date.now() : opts.now;
  const settlingHours = opts.settlingHours;
  const cutoff = now - days * 86400000;
  const dated = shows.filter(s => s.openingDate && Date.parse(s.openingDate) >= cutoff && Date.parse(s.openingDate) <= now);
  // Match the measurement gate in probeOneShow, including date-only openings
  // whose settling window starts at the end of the opening day (BRO-5181).
  const measurable = dated.filter(s => classifySample(s, { now, settlingHours }).state === 'measured');
  const rand = opts.seed !== undefined ? mulberry32(Number(opts.seed)) : Math.random;
  return { pool: shuffle(measurable, rand).slice(0, sample), settlingSkipped: dated.length - measurable.length };
}

/**
 * Is this candidate URL a known not-a-review page? Two classes:
 *
 * 1. Ticketing/venue-production/event-listing hosts (namedNonReviewReason,
 *    shared with audit-show-review-gap.js's discovery-time isReviewUrl() —
 *    see non-review-url-patterns.js's own header). Evidence (task #907
 *    day-one triage, 6 of 9 first-run "gaps"): newyorkcitytheatre.com,
 *    nationaltheatre.org.uk/productions/, londontheatre.co.uk/show/NNNN,
 *    etc. None of these were ever a review to find, so a show missing a
 *    review-texts file for them is not a gap — it is exactly the class
 *    explainExclusion() names for on-disk records, just for a URL that
 *    never had a file to begin with.
 *
 * 2. Aggregator own-site show-landing pages (show-score.com, stagedoor.com,
 *    etc. — the canonical AGGREGATOR_DOMAINS set from aggregator-domains.js,
 *    reused verbatim, not re-derived). These list every outlet's stars in
 *    one place, so they rank for "<title> review", but are never themselves
 *    a review to gather. Deliberately NOT folded into namedNonReviewReason /
 *    isReviewUrl: a real aggregator-sourced star-stub legitimately carries
 *    this exact URL on disk (isAggregatorReviewSource in aggregator-
 *    domains.js), and lookupRecord() already matches it before this ever
 *    runs — excluding the whole domain at isReviewUrl's discovery-time gate
 *    would make onDiskByUrlFor() (scripts/coverage-adversarial-probe.js)
 *    silently stop indexing those legitimately-captured files, understating
 *    real "live" coverage. Show-score.com's own show pages are handled by
 *    their own dedicated integration (update-show-status.js /
 *    show-score-status.js), not the per-review discovery path this probe
 *    audits, so excluding them here (post-lookup, probe-only) is safe.
 *
 * @param {string} url
 * @returns {string|null} a reason label, or null if not a recognized pattern
 */
function classifyNonReviewUrl(url) {
  const named = namedNonReviewReason(url);
  if (named) return named;
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  // Checked before the general block-list below: star-rating aggregator own-
  // pages get their own distinct 'aggregator-own-page' label (see the header
  // comment on AGGREGATOR_DOMAINS above) even though domain-filters.js's
  // isBlockedReviewUrl() would also catch several of these same hosts.
  if (AGGREGATOR_DOMAINS.has(host)) return 'aggregator-own-page';
  if (isBlockedReviewUrl(url)) return 'blockedReviewUrl';
  return null;
}

/**
 * Find the on-disk record for a candidate URL, tolerant of scheme (http vs
 * https), www-prefix, and trailing-slash differences between the SERP-
 * discovered URL and the stored one (task #907: theartsdesk.com's Sinatra
 * review was counted a gap because the SERP result came back http:// while
 * the stored review is https://). Exact match first (the common case, O(1));
 * falls back to a canonicalized scan only on a miss — per-show maps are a
 * few dozen entries at most, so this never runs against the whole corpus.
 *
 * @param {Map<string,object>} onDiskByUrl
 * @param {string} url
 * @returns {object|null}
 */
function lookupRecord(onDiskByUrl, url) {
  if (onDiskByUrl.has(url)) return onDiskByUrl.get(url);
  const target = canonicalizeUrlForCompare(url);
  for (const [key, rec] of onDiskByUrl) {
    if (canonicalizeUrlForCompare(key) === target) return rec;
  }
  return null;
}

/** Words in a slug that do not say which article it is. */
const GENERIC_SLUG_WORDS = new Set(['a', 'an', 'the', 'and', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'review', 'reviews',
  'theatre', 'theater', 'musical', 'play', 'show', 'stage', 'broadway', 'west', 'end', 'london', 'new', 'york']);

/** The words of an address's last path segment, page extension dropped. */
function slugWords(u) {
  const last = u.pathname.split('/').filter(Boolean).pop() || '';
  return last.toLowerCase().replace(/\.(?:html?|php|aspx?|cfm)$/, '').split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Is `old`, an address a review file gave up, the same article as `current`, the one it holds?
 * A file is also repointed (or merged) from one critic's review to another's, or to a news page by
 * mistake, and then `old` can be a real missing review. So every sign has to agree, and a doubtful
 * pair stays a gap: same site; no other ?p= id; no other numbers in the path; never a review page
 * given up for one that is not, or for a roundup; and `current`'s slug keeps every word of `old`'s,
 * at least three of them telling (the critic's own name is not), and adds nothing that marks another
 * review (hamlet-review-2); and both name the same kind of run, in any part of the path.
 */
function isSameArticleAddress(old, current, criticName = '') {
  let a; let b;
  try { [a, b] = [old, current].map((u) => new URL(`https://${canonicalizeUrlForCompare(u).replace(/^https?:\/\//, '')}`)); } catch { return false; }
  if (a.hostname !== b.hostname) return false;
  if (a.search && a.search !== b.search) return false;
  const [numbersA, numbersB] = [a, b].map((u) => u.pathname.match(/\d+/g) || []);
  if (numbersA.some((n) => !numbersB.includes(n))) return false;
  const saysReview = (u) => /(?<!p)review|critic|critique/i.test(u.pathname);
  const saysRoundup = (u) => /round-?up/i.test(u.pathname);
  if ((saysReview(a) && !saysReview(b)) || (saysRoundup(b) && !saysRoundup(a))) return false;
  const run = (u) => [...new Set(u.pathname.toLowerCase().match(/\b(?:off|offbway|broadway|revival|tour|transfer|returns?)\b/g) || [])].sort().join();
  if (run(a) !== run(b)) return false;
  const words = new Set(slugWords(a));
  const kept = new Set(slugWords(b));
  if ([...words].some((w) => !kept.has(w)) || [...kept].some((w) => /^\d{1,3}$/.test(w) && !words.has(w))) return false;
  const critic = new Set(String(criticName || '').toLowerCase().split(/[^a-z]+/));
  return [...words].filter((w) => /^[a-z]{2,}$/.test(w) && !GENERIC_SLUG_WORDS.has(w) && !critic.has(w)).length >= 3;
}

/**
 * BRO-8830: also index the addresses a review file no longer uses: the one it was corrected from
 * (previousUrl, urlCorrectedFrom, urlUpdatedFrom, _urlChangedClear.from) and those it shares or had
 * merged into it (alternateUrls, mergedDuplicateUrls), when they read as the same article. A search
 * result on one was sent to ingest, which already holds the review, and was reported for ever
 * (Desire Under the Elms, Nov 2026: a mangled Guardian address of a live review).
 * Call it last: a file's own URL, quarantined files included, always wins. An address several files
 * gave up keeps them all; a duplicate file stands for the file it names.
 *
 * @param {Map<string,object>} onDiskByUrl changed in place
 * @param {Array<{name:string, data:object, filePath:string}>} files the show's review files
 * @param {(url:string)=>string} normalize the key rule onDiskByUrl was built with
 */
function indexMovedUrls(onDiskByUrl, files, normalize) {
  const byName = new Map(files.map((f) => [f.name, f]));
  const own = new Set([...onDiskByUrl.keys()].map(canonicalizeUrlForCompare));
  const moved = new Map();
  for (const f of files) {
    const { data } = f;
    const holder = data.duplicateOf ? byName.get(data.duplicateOf) : f;
    if (!holder || !holder.data.url) continue;
    const given = [data.previousUrl, data.urlCorrectedFrom, data.urlUpdatedFrom, data._urlChangedClear && data._urlChangedClear.from,
      data.alternateUrls, data.mergedDuplicateUrls].flat();
    for (const old of given) {
      if (typeof old !== 'string' || !/^https?:\/\//i.test(old)) continue;
      if (!isSameArticleAddress(old, holder.data.url, holder.data.criticName)) continue;
      const key = normalize(old);
      const id = canonicalizeUrlForCompare(key); // both rules, as lookupRecord compares: http/www variants are one address
      if (own.has(id)) continue;
      if (!moved.has(id)) { moved.set(id, []); onDiskByUrl.set(key, { movedTo: moved.get(id) }); }
      moved.get(id).push({ data: holder.data, filePath: holder.filePath });
    }
  }
}

/**
 * A page on the site that puts the show on (its official or ticket link's host) sells it, it does not review it.
 * Dec 28 2026: Melbourne Theatre Company's own ticket page for A Room with a View was reported as a missed review for
 * days, because the search result carries no sign that the host is the producer. A registered outlet's host never
 * counts (a paper can sell tickets).
 */
function isShowsOwnSite(url, show) {
  const hostOf = (v) => { try { return new URL(String(v && v.url ? v.url : v)).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
  const host = hostOf(url);
  if (!host || !show) return false;
  const own = [show.officialUrl, ...(Array.isArray(show.ticketLinks) ? show.ticketLinks : [])].map(hostOf);
  if (!own.includes(host)) return false;
  return !require('./review-normalization').resolveOutletFromUrl(url);
}

/**
 * Classify one SERP-discovered candidate URL against what the pipeline
 * already holds for the show.
 *
 * @param {string} url normalized candidate URL
 * @param {object} show shows.json record
 * @param {Map<string,{data:object, filePath:string|null, pending?:boolean, pendingReason?:string}>} onDiskByUrl
 *   normalized URL -> record for every review-texts file for this show,
 *   INCLUDING quarantined data/review-texts/_pending/<show>/ files (marked
 *   `pending: true`) — a URL correctly quarantined by the write-guard (e.g.
 *   date-implausible, prior-production) is a named exclusion, not a gap the
 *   probe doesn't know about (task #907: the-state-of-the-arts Car Man case).
 * @param {{isIncludableForRebuild: Function, explainExclusion: Function}} guards
 * @returns {{url:string, state:'live'|'excluded'|'gap', reason:string|null}}
 */
function classifyCandidate(url, show, onDiskByUrl, guards) {
  let rec = lookupRecord(onDiskByUrl, url);
  if (rec && rec.movedTo) {
    const live = rec.movedTo.find((h) => {
      try { return guards.isIncludableForRebuild(h.data, show, h.filePath) === true; } catch { return false; }
    });
    if (live) return { url, state: 'excluded', reason: `url-moved: the review on file is live at ${live.data.url}` };
    rec = null; // the holder publishes nothing, so it settles nothing: judge the URL as unknown
  }
  if (!rec) {
    if (isShowsOwnSite(url, show)) return { url, state: 'excluded', reason: 'shows-own-site' };
    const nonReviewReason = classifyNonReviewUrl(url);
    if (nonReviewReason) return { url, state: 'excluded', reason: nonReviewReason };
    return { url, state: 'gap', reason: null };
  }
  if (rec.pending) {
    // 'no-byline' (gather-reviews.js) is an ACTIVE WORKING QUEUE item, not a
    // settled exclusion: the pipeline already captured this review's text,
    // it's just waiting on critic-name resolution (memory: the "_pending
    // no-byline strand" has its own drain process). Labeling it identically
    // to a permanent exclusion (date_implausible: wrong production/date,
    // never becomes live) would read as "handled forever" when it's really
    // "already known, still open" (Codex ship-check finding, task #907).
    // Both branches return 'excluded' — NOT 'gap' — because either way the
    // probe's only question here is "did the pipeline already discover this
    // URL", and the answer is yes for both.
    const reason = rec.pendingReason === 'no-byline'
      ? 'quarantined: no-byline (already captured, queued for byline resolution — not a new gap)'
      : `quarantined: ${rec.pendingReason || 'pending-review'}`;
    return { url, state: 'excluded', reason };
  }
  const { data, filePath } = rec;
  let includable = false;
  try { includable = guards.isIncludableForRebuild(data, show, filePath) === true; }
  catch { includable = false; }
  if (includable) return { url, state: 'live', reason: null };
  let reason = null;
  try { reason = guards.explainExclusion(data, show, filePath); }
  catch { reason = 'unknown-exclusion-error'; }
  return { url, state: 'excluded', reason: reason || 'unknown' };
}

/**
 * BRO-7975: a SERP hit whose page now 404s/410s is not a review the pipeline
 * can ingest (stale SERP index entry, mangled slug). It must not hold the
 * weekly verdict at 'gaps-found'. Only a CONFIRMED 404/410 demotes a gap to a
 * named exclusion; any other outcome (200, 403, timeout, throw) keeps it a gap
 * so a blocked-but-real review is never hidden.
 *
 * @param {Array<{url:string,state:string,reason:string|null}>} candidates
 * @param {(url:string)=>Promise<number|null>} statusOf resolves HTTP status or null
 */
async function demoteDeadGaps(candidates, statusOf) {
  const out = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c.state !== 'gap') { out.push(c); continue; }
    let status = null;
    // Two consecutive 404/410s: one flaky/CDN-lag 404 must not hide a real review.
    try {
      status = await statusOf(c.url);
      if (status === 404 || status === 410) { const again = await statusOf(c.url); if (again !== status) status = null; }
    } catch { status = null; }
    out.push(status === 404 || status === 410
      ? { url: c.url, state: 'excluded', reason: `dead-url: HTTP ${status} (stale search result, nothing to ingest)` }
      : c);
  }
  return out;
}

/**
 * BRO-8753: a SERP hit that is an OLD production's review (A Younger Theatre's
 * 2015 Cinderella review on the 2026 Lyric Hammersmith row) is refused by the
 * ingest write guard (oldProductionReviewReason) and never gets a file, so the
 * probe could not name it and held the weekly verdict at 'gaps-found' forever.
 * Demote a gap to a named exclusion only when the page's own publish date,
 * judged by the SAME guard ingest uses, says old production. No date, a fetch
 * failure or a current-run date keeps it a gap (a real missing review is never
 * hidden).
 *
 * @param {Array<{url:string,state:string,reason:string|null}>} candidates
 * @param {object} show shows.json record
 * @param {(url:string)=>Promise<string|null>} publishDateOf resolves the page's publish date or null
 * @param {(review:object, show:object)=>string|null} reasonOf oldProductionReviewReason
 */
async function demoteOldProductionGaps(candidates, show, publishDateOf, reasonOf, { maxFetches = 6 } = {}) {
  const out = [];
  let fetched = 0;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c.state !== 'gap') { out.push(c); continue; }
    // BRO-8830: the daily recheck must not pay for the same page read every day; a gap already checked stays checked.
    if (c.oldProductionCheckedAt) { out.push(c); continue; }
    let reason = null;
    let date = null;
    if (fetched >= maxFetches) { out.push(c); continue; } // paid fetch chain: bounded per call, an unchecked gap stays a gap
    fetched++;
    try {
      date = await publishDateOf(c.url);
      if (!date) console.warn(`  [probe] no readable publish date for ${c.url} (kept as a gap)`);
      if (date) reason = reasonOf({ url: c.url, publishDate: date }, show);
    } catch (e) { reason = null; console.warn(`  [probe] old-production check could not read ${c.url}: ${e && e.message} (kept as a gap)`); }
    out.push(reason
      ? { url: c.url, state: 'excluded', reason: `old-production: ${reason} (page dated ${date}, ingest refuses it)` }
      : (date ? { ...c, oldProductionCheckedAt: new Date().toISOString() } : c));
  }
  return out;
}

/** Publish date of a page via the ingest extractor chain; null when unfetchable or undated. */
async function publishDateOfUrl(url) {
  const { extractPublishDate } = require('./article-extractor');
  const { fetchPage } = require('./scraper');
  const r = await fetchPage(url);
  return r && r.content ? (extractPublishDate(r.content, url, { strictMetadata: true }) || null) : null;
}

/** Plain GET status check (no fallback chain: a 404 is only trusted from the origin itself). */
async function httpStatusOf(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; BroadwayScorecardProbe)' } });
    return r.status;
  } finally { clearTimeout(t); }
}

/**
 * Per-show probe verdict: PASS unless at least one candidate is a genuine,
 * undiscovered gap. A show contributing zero candidates (naive query found
 * nothing, or found only URLs already known) trivially passes — there is
 * nothing to be adversarial about.
 *
 * @param {Array<{url:string,state:string,reason:string|null}>} candidates
 * @returns {{pass:boolean, gaps:Array, live:number, excluded:number}}
 */
function summarizeShow(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const gaps = list.filter(c => c.state === 'gap');
  return {
    pass: gaps.length === 0,
    gaps,
    live: list.filter(c => c.state === 'live').length,
    excluded: list.filter(c => c.state === 'excluded').length,
  };
}

/**
 * Did the run's naive SERP queries actually reach a live provider? Mirrors
 * census-recall.js's detectProviderOutage exactly (task #903 ship-check
 * finding, Codex review): a missing key, an exhausted ScrapingBee cap, or a
 * dead Bright Data zone makes every query return zero raw results —
 * numerically identical to "every show has zero candidates", which
 * summarizeShow() reads as a trivial pass. Without this guard a dead SERP
 * chain reports 'clean' every week, which is worse than not probing at all.
 *
 * @param {Array<object>} rows {queries:[{ok, raw}]}
 * @returns {{outage:boolean, queries:number, productive:number}}
 */
function detectProviderOutage(rows, opts = {}) {
  const minProductiveFraction = opts.minProductiveFraction === undefined ? 0.34 : opts.minProductiveFraction;
  const queries = (Array.isArray(rows) ? rows : []).flatMap(r => Array.isArray(r.queries) ? r.queries : []);
  const productive = queries.filter(q => q && q.ok && (q.raw || 0) > 0).length;
  const fraction = queries.length ? productive / queries.length : 1;
  return { outage: queries.length > 0 && fraction < minProductiveFraction, queries: queries.length, productive };
}

/**
 * Did the run actually have the on-disk review corpus to classify against?
 * Mirrors census-recall.js's onDiskUnavailable guard (Codex review finding):
 * a missing/empty review-texts checkout makes onDiskByUrl empty for every
 * show, so EVERY discovered candidate reads as a gap — reporting a
 * corpus-wide collapse instead of the probe's own missing input. In a
 * 19,000+-review corpus, zero on-disk records across every measured show
 * means the checkout failed, not that the pipeline lost its corpus.
 *
 * @param {Array<object>} rows {onDiskCount:number}
 * @returns {boolean}
 */
function onDiskUnavailable(rows) {
  const measured = (Array.isArray(rows) ? rows : []).filter(r => (r.sampleState || 'measured') === 'measured');
  return measured.length > 0 && !measured.some(r => (r.onDiskCount || 0) > 0);
}

/**
 * Run-level verdict across every sampled show.
 *
 * 'inconclusive' — no show was actually measurable this run (every sample
 * was settling/undated), OR the run's own infrastructure could not answer
 * the question this week (a provider outage, or a missing on-disk corpus).
 * This must NEVER read as 'clean': a dead provider or an absent checkout
 * silently passing the probe every week would be worse than no probe at
 * all — indistinguishable from real health right up until the week it
 * matters.
 *
 * @param {Array<object>} rows {showId, sampleState, candidates:[...], queries, onDiskCount}
 * @returns {{verdict:'clean'|'gaps-found'|'inconclusive', measured:number, gapCount:number, gapShows:string[], reason?:string}}
 */
function summarizeRun(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const measured = list.filter(r => (r.sampleState || 'measured') === 'measured');
  if (measured.length === 0) {
    return { verdict: 'inconclusive', measured: 0, gapCount: 0, gapShows: [], reason: 'no sampled show was in a measurable state this run (settling/undated)' };
  }
  const outage = detectProviderOutage(list);
  if (outage.outage) {
    return {
      verdict: 'inconclusive', measured: measured.length, gapCount: 0, gapShows: [],
      reason: `provider outage — only ${outage.productive}/${outage.queries} naive-query attempt(s) returned any raw result; the SERP chain is down, not the pipeline`,
    };
  }
  if (onDiskUnavailable(list)) {
    return {
      verdict: 'inconclusive', measured: measured.length, gapCount: 0, gapShows: [],
      reason: 'on-disk review corpus unavailable (review-texts checkout missing/empty) — every candidate would falsely read as a gap',
    };
  }
  const gapShows = [];
  let gapCount = 0;
  for (const r of measured) {
    const s = summarizeShow(r.candidates);
    if (!s.pass) { gapShows.push(r.showId); gapCount += s.gaps.length; }
  }
  return {
    verdict: gapCount === 0 ? 'clean' : 'gaps-found',
    measured: measured.length,
    gapCount,
    gapShows,
  };
}

/**
 * Judge the trend ledger against the plan's "two consecutive clean weeks"
 * acceptance bar.
 *
 * @param {Array<{date:string, generatedAt:string, verdict:string}>} entries
 *   chronological (oldest first), as appended by the CLI wrapper
 * @param {object} [opts] {requiredClean, minGapDays}
 * @returns {{accepted:boolean, reason:string, consideredRuns:Array}}
 */
function evaluateAcceptance(entries, opts = {}) {
  const requiredClean = opts.requiredClean || REQUIRED_CLEAN_RUNS;
  const minGapDays = opts.minGapDays === undefined ? MIN_RUN_GAP_DAYS : opts.minGapDays;
  const list = (Array.isArray(entries) ? entries : []).filter(e => e && typeof e === 'object');
  // Only runs that actually measured something are evidence. An outage week
  // (or a week where every sampled show was settling/undated) contributes
  // nothing either way — it must not count toward, or reset, a clean streak,
  // any more than it should be allowed to manufacture one.
  const measurable = list.filter(e => e.verdict === 'clean' || e.verdict === 'gaps-found');
  if (measurable.length < requiredClean) {
    return {
      accepted: false,
      reason: `only ${measurable.length} measurable run(s) on record (need ${requiredClean}) — no evidence window yet`,
      consideredRuns: measurable,
    };
  }
  const recent = measurable.slice(-requiredClean);
  const notClean = recent.find(e => e.verdict !== 'clean');
  if (notClean) {
    return {
      accepted: false,
      reason: `${notClean.date || notClean.generatedAt || 'a recent run'} found ${notClean.gapCount || 'unnamed'} gap(s) (${(notClean.gapShows || []).join(', ') || 'unlisted show(s)'}) — streak reset`,
      consideredRuns: recent,
    };
  }
  // The two runs must be genuinely separate weeks, not a same-day re-trigger
  // and its own retry — else a flaky manual re-run could clear the bar in an
  // afternoon instead of the two real weeks the plan asks for.
  for (let i = 1; i < recent.length; i++) {
    const prevMs = Date.parse(recent[i - 1].generatedAt || recent[i - 1].date || '');
    const curMs = Date.parse(recent[i].generatedAt || recent[i].date || '');
    if (!Number.isFinite(prevMs) || !Number.isFinite(curMs)) continue;
    const gapDays = (curMs - prevMs) / 86400000;
    if (gapDays < minGapDays) {
      return {
        accepted: false,
        reason: `the last ${requiredClean} clean-looking runs are only ${gapDays.toFixed(1)}d apart (need >=${minGapDays}d) — not two distinct weekly cadences yet`,
        consideredRuns: recent,
      };
    }
  }
  return {
    accepted: true,
    reason: `${requiredClean} consecutive clean weekly run(s): ${recent.map(e => e.date || e.generatedAt).join(', ')}`,
    consideredRuns: recent,
  };
}

/**
 * BRO-8830: the probe used to only REPORT gaps. Every gap became a Linear card
 * whose fix was a hand dispatch of ingest-urls.yml (BRO-7838, BRO-7975,
 * BRO-8753). The probe now hands its gaps to ingest itself; these are the
 * pure rules for that.
 */
const AUTO_INGEST_MAX_SHOWS = 4; // ingest-urls.yml's in-flight cap (workflow-queue-cap.js)
const AUTO_INGEST_MAX_URLS = 10;
/** A gap whose ingest was dispatched this recently is "in hand": the daily recheck will judge it. */
const AUTO_INGEST_GRACE_HOURS = 48;

/**
 * Pick the gap URLs to send to ingest-urls.yml, one entry per show.
 * A URL already dispatched once is never re-sent (the ingest ran; if the URL
 * is still a gap it needs a person, and re-dispatching would loop).
 *
 * @param {Array<{showId:string, sampleState?:string, candidates:Array}>} rows
 * @returns {Array<{showId:string, urls:string[], unresolved:string[]}>}
 */
function planGapIngests(rows, { maxShows = AUTO_INGEST_MAX_SHOWS, maxUrls = AUTO_INGEST_MAX_URLS, outletOf = null, reviewTextsDir, stagedHosts } = {}) {
  const { provisionalOutletForUrl, isOtherSite } = require('./outlet-canonicalize');
  // BRO-9850: an unregistered site is sent too, when ingest can file it under a provisional outlet.
  // Two sites that mint one id would become one outlet: the first keeps it (a URL already sent
  // holds its id before any unsent one), later ones wait for a person.
  const holders = new Map();
  const claims = (u) => {
    if (!outletOf || outletOf(u)) return true;
    const minted = provisionalOutletForUrl(u, { reviewTextsDir, stagedHosts }); // same check ingest-urls.js makes
    if (!minted) return false;
    if (!holders.has(minted.outletId)) holders.set(minted.outletId, minted.host);
    return !isOtherSite(holders.get(minted.outletId), minted.host);
  };
  for (const r of Array.isArray(rows) ? rows : []) {
    for (const c of r.candidates || []) if (c && c.state === 'gap' && c.ingestDispatchedAt) claims(c.url);
  }
  const plan = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if ((r.sampleState || 'measured') !== 'measured') continue;
    const open = (r.candidates || []).filter(c => c && c.state === 'gap' && !c.ingestDispatchedAt).map(c => c.url);
    // ingest-urls.js skips a URL it can give no outlet (exit 0, nothing written). Sending it would
    // read as "in hand" for the grace window while nothing can happen: keep it out so the health
    // row names it at once (a person decides what the site is).
    const urls = open.filter(claims);
    const unresolved = open.filter(u => !urls.includes(u));
    // Only shows with something to send count toward the cap: a show whose gaps are all
    // unknown-outlet must not starve a later show's sendable URLs (ship-check).
    const sending = plan.filter(p => p.urls.length).length;
    if (urls.length && sending >= maxShows) continue;
    if (urls.length || unresolved.length) plan.push({ showId: r.showId, urls: urls.slice(0, maxUrls), unresolved });
  }
  return plan;
}

/**
 * Carry dispatch/check stamps from the previous report onto a fresh run's
 * candidates (same URL). Without this the weekly SERP run rebuilt every
 * candidate unstamped, so a URL ingest had refused was re-sent each Monday and
 * its 48h grace restarted: the health row never warned on it (ship-check).
 */
function carryStamps(rows, prevRows) {
  const prev = new Map();
  for (const r of Array.isArray(prevRows) ? prevRows : []) {
    for (const c of r.candidates || []) if (c && (c.ingestDispatchedAt || c.oldProductionCheckedAt)) prev.set(`${r.showId} ${c.url}`, c);
  }
  return (rows || []).map(r => ({
    ...r,
    candidates: (r.candidates || []).map(c => {
      const p = c.state === 'gap' ? prev.get(`${r.showId} ${c.url}`) : null;
      if (!p) return c;
      return { ...c, ...(p.ingestDispatchedAt ? { ingestDispatchedAt: p.ingestDispatchedAt } : {}), ...(p.oldProductionCheckedAt ? { oldProductionCheckedAt: p.oldProductionCheckedAt } : {}) };
    }),
  }));
}

/** Stamp the dispatch time on the gap candidates of a dispatched show (returns new rows). */
function markIngestDispatched(rows, showId, urls, at) {
  const sent = new Set(urls);
  return (rows || []).map(r => (r.showId !== showId ? r : {
    ...r,
    candidates: (r.candidates || []).map(c => (c.state === 'gap' && sent.has(c.url) ? { ...c, ingestDispatchedAt: at } : c)),
  }));
}

/**
 * Re-judge the remaining gaps against what is on disk NOW. An ingested URL
 * then reads live (or a named exclusion) and leaves the gap count without
 * waiting for next week's SERP run.
 */
function reclassifyGaps(candidates, show, onDiskByUrl, guards) {
  return (Array.isArray(candidates) ? candidates : []).map(c => {
    if (c.state !== 'gap') return c;
    const next = classifyCandidate(c.url, show, onDiskByUrl, guards);
    return next.state === 'gap' ? c : next;
  });
}

/**
 * Gaps the pipeline still owes nobody: never dispatched, or dispatched longer
 * than the grace window ago and still a gap (the ingest failed or refused it).
 * health-check.js warns only on these.
 *
 * @param {Array<{url:string, showId?:string, ingestDispatchedAt?:string}>} gaps
 */
function unhandledGaps(gaps, { nowMs = Date.now(), graceHours = AUTO_INGEST_GRACE_HOURS } = {}) {
  return (Array.isArray(gaps) ? gaps : []).filter(g => {
    const at = g && g.ingestDispatchedAt ? Date.parse(g.ingestDispatchedAt) : NaN;
    if (!Number.isFinite(at)) return true;
    return (nowMs - at) / 3600000 > graceHours;
  });
}

/** Flat list of the open gaps in a report's rows, for the status file. */
function listGaps(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if ((r.sampleState || 'measured') !== 'measured') continue;
    for (const c of r.candidates || []) {
      if (c && c.state === 'gap') out.push({ showId: r.showId, url: c.url, ingestDispatchedAt: c.ingestDispatchedAt || null });
    }
  }
  return out;
}

module.exports = {
  DEFAULT_SAMPLE,
  DEFAULT_DAYS,
  pickSample,
  MIN_RUN_GAP_DAYS,
  REQUIRED_CLEAN_RUNS,
  classifyCandidate,
  isShowsOwnSite,
  indexMovedUrls,
  isSameArticleAddress,
  demoteDeadGaps,
  demoteOldProductionGaps,
  publishDateOfUrl,
  httpStatusOf,
  classifyNonReviewUrl,
  lookupRecord,
  summarizeShow,
  summarizeRun,
  evaluateAcceptance,
  detectProviderOutage,
  onDiskUnavailable,
  AUTO_INGEST_GRACE_HOURS,
  planGapIngests,
  carryStamps,
  markIngestDispatched,
  reclassifyGaps,
  unhandledGaps,
  listGaps,
};
